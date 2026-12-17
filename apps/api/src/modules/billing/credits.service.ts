/**
 * Reserva atômica de créditos e teto de excedente (spec 2026-12-01-mensalidade §4.4 e §7, itens
 * 2–4 e 8–10).
 *
 * Contador `credits:<tenantId>:<YYYY-MM>` (mês em America/Sao_Paulo, TTL de 40 dias) no Redis:
 *  - `reserve`: um único EVAL soma o pior caso do ponto de entrada (`RESERVE_CREDITS`) se
 *    `créditos do mês + reserva <= incluídos + floor(teto ÷ preço do excedente)`; senão
 *    `OverageCapReachedError` (429 + `Retry-After` até o próximo mês) e nada é somado. Como
 *    comparar e somar acontecem no mesmo script, réplicas concorrentes nunca passam do limite.
 *    Plano e teto são lidos do tenant a cada reserva (sem cache): mudança vale na reserva seguinte.
 *    O teto só vem de `effectiveCapBrl` (null = `overage_uncapped`; NULL sem ele lança);
 *  - chave ausente (flush, TTL, deploy no meio do mês): o primeiro EVAL devolve "sem chave", a
 *    semente `SUM(credits)` do mês é lida do banco (`InvoiceRepository.monthCredits`, sob RLS) e o
 *    segundo EVAL a grava com `SET NX` antes de comparar. Com a chave presente o banco não é lido;
 *  - `settle`: depois do `usage_record` gravado, acerta para os créditos reais no mês do registro
 *    (`created_at`); se o mês mudou entre a reserva e o registro, estorna a reserva no mês dela e
 *    soma o real no mês do registro;
 *  - `release`: estorno integral (trabalho falhou sem registro); nunca abaixo de 0.
 * `settle`/`release` só ajustam chave existente (ausente → a próxima reserva semeia pelo banco, que
 * já tem o registro) e são melhor esforço: a falha é logada (só ids) e nunca sobe. O contador só
 * decide o bloqueio; a fatura vem sempre do banco. Uma divergência (ex.: reservas em voo quando a
 * chave sumiu) só desloca o bloqueio, nunca a fatura.
 *
 * Reserva de 0 crédito (`data_*`) não toca Redis nem banco: dados nunca são bloqueados pelo teto.
 *
 * Mês antes do início da cobrança (`InvoiceRepository.billingStartMonth`, a mesma fonte da fatura,
 * em cache por `START_MONTH_TTL_MS`): sem teto (limite -1). O mês não é faturado e a semente pelo
 * banco traria o histórico de antes do deploy (backfill da 0014). A reserva ainda soma e
 * `settle`/`release` não mudam.
 */
import { Inject, Injectable, Logger } from "@nestjs/common";
import type { Redis } from "ioredis";
import { TenantContext } from "../../core/context/tenant-context.js";
import { TenantPrismaService } from "../../core/database/tenant-prisma.service.js";
import { OverageCapReachedError } from "../../core/errors/domain-errors.js";
import { REDIS } from "../../core/redis/redis.tokens.js";
import { CLOCK, type Clock } from "../limits/clock.js";
import { localTime, monthKey, monthRange } from "../limits/month.js";
import { capCredits } from "./invoice-math.js";
import { InvoiceRepository } from "./invoice.repository.js";
import { effectiveCapBrl, planTerms } from "./plans.js";

const KEY_TTL_SECONDS = 40 * 24 * 60 * 60;
/** Por quanto tempo o mês de início da cobrança fica em cache no processo. */
export const START_MONTH_TTL_MS = 60_000;

/** Créditos reservados para uma resolução, no mês (`YYYY-MM`, São Paulo) em que foi reservada. */
export interface Reservation {
  tenantId: string;
  month: string;
  credits: number;
}

/** Créditos reais da resolução gravada e o mês (`YYYY-MM`) do `created_at` dela. */
export interface ActualCredits {
  credits: number;
  month: string;
}

export const creditsKey = (tenantId: string, month: string): string =>
  `credits:${tenantId}:${month}`;

/** O `settle` a partir do `usage_record` gravado (créditos gravados e mês do `created_at`). */
export function actualCredits(record: { credits: number; createdAt: Date }): ActualCredits {
  return { credits: record.credits, month: monthKey(record.createdAt.getTime()) };
}

/**
 * reserve — KEYS[1] = chave; ARGV = créditos, limite (-1 = sem teto), TTL, semente ('' = sem).
 * Com semente: `SET NX EX` (só grava se ausente). Sem chave e sem semente → -1 (o serviço lê a
 * semente no banco e repete). Passou do limite → 0, sem somar. Senão INCRBY + EXPIRE → 1.
 *
 * adjust — KEYS[1] = chave; ARGV[1] = delta. Só ajusta chave existente (-1 se ausente); se o
 * resultado ficaria negativo, devolve o contador a 0.
 */
export const CREDITS_LUA = {
  reserve: `
if ARGV[4] ~= '' then
  redis.call('SET', KEYS[1], ARGV[4], 'NX', 'EX', tonumber(ARGV[3]))
end
local cur = redis.call('GET', KEYS[1])
if not cur then return -1 end
local credits = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
if limit >= 0 and tonumber(cur) + credits > limit then return 0 end
redis.call('INCRBY', KEYS[1], credits)
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))
return 1
`,
  adjust: `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
local v = redis.call('INCRBY', KEYS[1], tonumber(ARGV[1]))
if v < 0 then
  redis.call('INCRBY', KEYS[1], -v)
  return 0
end
return v
`,
} as const;

const SEED_MISSING = -1;
const BLOCKED = 0;

@Injectable()
export class CreditsService {
  private readonly logger = new Logger(CreditsService.name);

  constructor(
    @Inject(REDIS) private readonly redis: Pick<Redis, "eval">,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(TenantPrismaService) private readonly db: Pick<TenantPrismaService, "tx">,
    @Inject(InvoiceRepository)
    private readonly invoices: Pick<InvoiceRepository, "monthCredits" | "billingStartMonth">,
  ) {}

  private startMonth: { value: string; until: number } | undefined;

  /**
   * Reserva `credits` no mês corrente do tenant; `OverageCapReachedError` se passaria do limite
   * do teto. Roda sob o próprio tenant (RLS), com ou sem contexto do chamador.
   */
  async reserve(tenantId: string, credits: number): Promise<Reservation> {
    const now = this.clock();
    const t = localTime(now);
    const month = monthKey(now);
    const reservation: Reservation = { tenantId, month, credits };
    if (credits <= 0) return reservation;

    // Mês antes do início da cobrança não é faturado (GET /billing/invoice dá 404): sem teto, e a
    // semente do contador pode trazer histórico de antes do deploy. A reserva ainda soma.
    const limit = month < (await this.billingStartMonth(now)) ? -1 : await this.limitOf(tenantId);
    const key = creditsKey(tenantId, month);
    let reply = await this.evalReserve(key, credits, limit, "");
    if (reply === SEED_MISSING) {
      const seed = await this.seedOf(tenantId, month);
      reply = await this.evalReserve(key, credits, limit, String(seed));
    }
    if (reply === BLOCKED) {
      throw new OverageCapReachedError(
        "Teto de excedente do mês atingido",
        Math.max(1, Math.ceil((t.nextMonthStartMs - now) / 1000)),
      );
    }
    if (reply !== 1) throw new Error(`Resposta inesperada da reserva de créditos: ${reply}`);
    return reservation;
  }

  /** Acerta a reserva para os créditos reais do registro, no mês do registro. Melhor esforço. */
  async settle(r: Reservation, actual: ActualCredits): Promise<void> {
    if (actual.month === r.month) {
      await this.adjust(r, r.month, actual.credits - r.credits);
      return;
    }
    await this.adjust(r, r.month, -r.credits);
    await this.adjust(r, actual.month, actual.credits);
  }

  /** Estorno integral da reserva (o trabalho falhou sem registro). Melhor esforço. */
  async release(r: Reservation): Promise<void> {
    await this.adjust(r, r.month, -r.credits);
  }

  /**
   * `InvoiceRepository.billingStartMonth` (a mesma fonte da fatura), em cache por
   * `START_MONTH_TTL_MS` no processo: o valor só muda por deploy (env) ou migração.
   */
  private async billingStartMonth(now: number): Promise<string> {
    const cached = this.startMonth;
    if (cached && now >= cached.until - START_MONTH_TTL_MS && now < cached.until) {
      return cached.value;
    }
    const value = await this.invoices.billingStartMonth();
    this.startMonth = { value, until: now + START_MONTH_TTL_MS };
    return value;
  }

  /** Limite de créditos do mês pelo plano e teto ATUAIS do tenant; -1 = sem teto. */
  private async limitOf(tenantId: string): Promise<number> {
    const row = await TenantContext.run({ tenantId }, () =>
      this.db.tx((tx) =>
        tx.tenant.findUnique({
          where: { id: tenantId },
          select: {
            plan: true,
            contractFeeBrl: true,
            contractCredits: true,
            contractOverageBrl: true,
            overageCapBrl: true,
            overageUncapped: true,
          },
        }),
      ),
    );
    try {
      if (row === null) throw new Error("Tenant da reserva de créditos não encontrado");
      const terms = planTerms({
        plan: row.plan,
        contractFeeBrl: row.contractFeeBrl?.toFixed() ?? null,
        contractCredits: row.contractCredits,
        contractOverageBrl: row.contractOverageBrl?.toFixed() ?? null,
      });
      const cap = effectiveCapBrl({
        overageCapBrl: row.overageCapBrl?.toFixed() ?? null,
        overageUncapped: row.overageUncapped,
      });
      return capCredits(terms, cap) ?? -1;
    } catch (err) {
      // Tenant sumido, teto NULL sem uncapped (fail-closed) ou contrato malformado: dado errado no
      // banco, não erro do cliente. Só ids no log.
      this.logger.error({ msg: "Limite de créditos do tenant indisponível", err, tenantId });
      throw err;
    }
  }

  /** `SUM(credits)` do mês no banco, sob o tenant (semente do contador ausente). */
  private async seedOf(tenantId: string, month: string): Promise<number> {
    const range = monthRange(month);
    if (!range) throw new Error(`Mês inválido: ${month}`);
    return TenantContext.run({ tenantId }, () =>
      this.db.tx((tx) => this.invoices.monthCredits(tx, range)),
    );
  }

  private async evalReserve(
    key: string,
    credits: number,
    limit: number,
    seed: string,
  ): Promise<number> {
    const reply = await this.redis.eval(
      CREDITS_LUA.reserve,
      1,
      key,
      String(credits),
      String(limit),
      String(KEY_TTL_SECONDS),
      seed,
    );
    return Number(reply);
  }

  private async adjust(r: Reservation, month: string, delta: number): Promise<void> {
    if (delta === 0) return;
    try {
      await this.redis.eval(CREDITS_LUA.adjust, 1, creditsKey(r.tenantId, month), String(delta));
    } catch (err) {
      // O contador só decide o bloqueio; a fatura vem do banco. Só ids no log.
      this.logger.error({
        msg: "Falha ao ajustar o contador de créditos",
        err,
        tenantId: r.tenantId,
        month,
        delta,
      });
    }
  }
}
