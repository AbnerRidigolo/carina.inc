/**
 * Fechamento mensal das faturas (spec 2026-12-01-mensalidade §4.3 e §7, itens 1, 6 e 7), no worker.
 *
 * A cada `INVOICE_TICK_MS`:
 *   1. lock global no Redis (`billing:invoice-tick`, com heartbeat): outra réplica com o lock →
 *      volta pulada;
 *   2. último mês fechável: o mês M só fecha 1 h depois do início de M+1 em São Paulo
 *      (`lastClosableMonth`), para registros em voo terminarem;
 *   3. tenants criados até o fim desse mês, inclusive suspensos (`billing_tenants_to_close()`,
 *      SECURITY DEFINER); cada um sob `TenantContext.run` (RLS);
 *   4. para cada tenant, fecha (`InvoiceService.close`) todo mês ainda sem fatura de
 *      `max(início da cobrança, mês de criação)` até o último fechável — mensalidade inteira no mês
 *      da criação (sem pró-rata) e também sem uso. Nada antes do início nem da criação.
 * O fechamento é idempotente pelo único `(tenant_id, month)`: réplica concorrente com o lock já
 * expirado ou volta repetida não gravam uma segunda fatura. Um tenant que falha é logado (só ids)
 * e não impede os demais (os meses dele ficam para a volta seguinte); lock perdido aborta a volta
 * (`assertHeld` antes de cada tenant e de cada fechamento).
 *
 * Ciclo de vida: timer `unref` só com WORKERS_ENABLED !== "false"; `stop` (no
 * `onModuleDestroy`/`beforeApplicationShutdown`) para o timer e espera a volta em andamento.
 */
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from "@nestjs/common";
import { ENV } from "../../core/config/config.module.js";
import type { Env } from "../../core/config/env.js";
import { TenantContext } from "../../core/context/tenant-context.js";
import { type LockHandle, LockLostError, LockService } from "../../core/redis/lock.service.js";
import { errorFields } from "../imports/import.worker.js";
import { CLOCK, type Clock } from "../limits/clock.js";
import { monthKey, shiftMonth } from "../limits/month.js";
import { InvoiceRepository } from "./invoice.repository.js";
import { InvoiceService } from "./invoice.service.js";

export const INVOICE_LOCK_KEY = "billing:invoice-tick";
/** TTL do lock; o heartbeat do LockService o renova enquanto a volta roda. */
const LOCK_TTL_MS = 2 * 60_000;
/** Carência depois da virada do mês antes de fechá-lo. */
const CLOSE_GRACE_MS = 60 * 60_000;

export type InvoiceJobEnv = Pick<Env, "WORKERS_ENABLED" | "INVOICE_TICK_MS">;

export interface InvoiceTick {
  /** Outra réplica estava com o lock. */
  skipped: boolean;
  tenants: number;
  /** Faturas gravadas nesta volta. */
  closed: number;
  /** Tenants cujo fechamento falhou (logados). */
  failed: number;
}

/** Último mês (`YYYY-MM`) fechável no instante: o anterior ao mês de `now − 1 h` (São Paulo). */
export function lastClosableMonth(nowMs: number): string {
  return shiftMonth(monthKey(nowMs - CLOSE_GRACE_MS), -1);
}

@Injectable()
export class InvoiceJob
  implements OnApplicationBootstrap, OnModuleDestroy, BeforeApplicationShutdown
{
  private readonly logger = new Logger(InvoiceJob.name);
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<unknown> | undefined;

  constructor(
    @Inject(ENV) private readonly env: InvoiceJobEnv,
    @Inject(InvoiceRepository)
    private readonly repo: Pick<InvoiceRepository, "tenantsToClose" | "billingStartMonth">,
    @Inject(InvoiceService)
    private readonly invoices: Pick<InvoiceService, "closedMonths" | "close">,
    @Inject(LockService) private readonly locks: Pick<LockService, "acquire">,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** O timer está ligado. */
  get running(): boolean {
    return this.timer !== undefined;
  }

  onApplicationBootstrap(): void {
    if (this.env.WORKERS_ENABLED === "false") return;
    this.start();
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  /** Liga o timer (idempotente). */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.inflight) return; // volta anterior ainda rodando
      const tick = this.runOnce()
        .catch((err: unknown) => {
          this.logger.error({ msg: "Volta do fechamento das faturas falhou", ...errorFields(err) });
        })
        .finally(() => {
          if (this.inflight === tick) this.inflight = undefined;
        });
      this.inflight = tick;
    }, this.env.INVOICE_TICK_MS);
    this.timer.unref();
  }

  /** Para o timer e espera a volta em andamento (idempotente). */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.inflight;
  }

  /**
   * Uma volta do fechamento (também chamada direto pelos testes).
   *
   * @internal `onlyTenants` existe só para os testes (o banco é compartilhado).
   */
  async runOnce(opts: { onlyTenants?: readonly string[] } = {}): Promise<InvoiceTick> {
    const lock = await this.locks.acquire(INVOICE_LOCK_KEY, LOCK_TTL_MS);
    if (!lock) return { skipped: true, tenants: 0, closed: 0, failed: 0 };
    try {
      const tick: InvoiceTick = { skipped: false, tenants: 0, closed: 0, failed: 0 };
      const last = lastClosableMonth(this.clock());
      const start = await this.repo.billingStartMonth();
      if (start > last) return tick; // YYYY-MM: a ordem de texto é a cronológica
      const only = opts.onlyTenants?.map((id) => id.toLowerCase());
      const found = await this.repo.tenantsToClose(last);
      const tenants = only ? found.filter((t) => only.includes(t.tenantId.toLowerCase())) : found;
      tick.tenants = tenants.length;
      for (const { tenantId, createdAt } of tenants) {
        await lock.assertHeld(); // perdeu o lock: aborta a volta (LockLostError)
        const created = monthKey(createdAt.getTime());
        const from = created > start ? created : start;
        try {
          await TenantContext.run({ tenantId }, () => this.closeTenant(from, last, lock, tick));
        } catch (err) {
          if (err instanceof LockLostError) throw err;
          tick.failed++;
          this.logger.error({
            msg: "Fechamento das faturas do tenant falhou",
            ...errorFields(err),
            tenantId,
          });
        }
      }
      this.logger.log({
        msg: "Volta do fechamento das faturas",
        upto: last,
        tenants: tick.tenants,
        closed: tick.closed,
        failed: tick.failed,
      });
      return tick;
    } finally {
      await lock.release().catch(() => undefined);
    }
  }

  /** Fecha, sob o tenant atual, os meses de `from` a `last` ainda sem fatura (em ordem). */
  private async closeTenant(
    from: string,
    last: string,
    lock: Pick<LockHandle, "assertHeld">,
    tick: InvoiceTick,
  ): Promise<void> {
    const done = await this.invoices.closedMonths(from);
    for (let month = from; month <= last; month = shiftMonth(month, 1)) {
      if (done.has(month)) continue;
      await lock.assertHeld();
      if (await this.invoices.close(month)) tick.closed++;
    }
  }
}
