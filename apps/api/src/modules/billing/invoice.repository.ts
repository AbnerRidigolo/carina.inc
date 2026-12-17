/**
 * SQL da mensalidade (spec 2026-12-01-mensalidade §4.3 e §7; migração 0014): faturas fechadas
 * (`invoice`), as somas do mês em `usage_record` e o início da cobrança. Tudo sob RLS por tenant:
 * cada método com `tx` recebe a transação aberta por `TenantPrismaService.tx` com o tenant fixado
 * (o repositório não guarda estado nem abre transação).
 *
 * - `insertClosed`: `ON CONFLICT (tenant_id, month) DO NOTHING` — fechar o mesmo mês duas vezes
 *   (réplica concorrente, volta repetida do job) grava uma fatura só; a primeira vale;
 * - `invoice` é só SELECT e INSERT para o carina_app (sem UPDATE/DELETE): a fatura não muda depois
 *   de fechada. Os CHECKs da 0014 são a última barreira (total = soma dos componentes etc.);
 * - dinheiro sai do banco como texto (`::text` de numeric(18,2)), nunca por `number`;
 * - `tenantsToClose` e `billingStartMonth`: únicos pontos sem tenant fixado (função SECURITY
 *   DEFINER `billing_tenants_to_close()` e a tabela `billing_config`, de leitura aberta);
 *   `BILLING_START_MONTH` da env, se definida, tem precedência sobre `billing_config`.
 */
import type { Invoice, InvoiceLine, InvoicePage, WorkType } from "@carina/shared";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { ENV } from "../../core/config/config.module.js";
import type { Env } from "../../core/config/env.js";
import { TenantContext } from "../../core/context/tenant-context.js";
import { TenantPrismaService } from "../../core/database/tenant-prisma.service.js";
import { ValidationError } from "../../core/errors/domain-errors.js";
import { Prisma } from "../../generated/prisma/client.js";
import type { InvoiceLineInput, InvoiceTotals } from "./invoice-math.js";
import type { PlanId } from "./plans.js";

type Tx = Prisma.TransactionClient;

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Fatura a congelar: o mês, o plano e o preço do excedente usados, e os totais calculados. */
export interface NewClosedInvoice extends InvoiceTotals {
  month: string;
  plan: PlanId;
  overagePriceBrl: string;
}

/** Linha do mês por tipo de trabalho: a entrada de `computeInvoice`. */
export type MonthLine = InvoiceLineInput;

/** Intervalo do mês em ms epoch (o de `monthRange`): início inclusivo, fim exclusivo. */
export interface MonthRangeMs {
  startMs: number;
  endMs: number;
}

export interface ClosedInvoiceQuery {
  cursor?: string;
  limit: number;
}

interface InvoiceRow {
  month: string;
  plan: PlanId;
  monthly_fee_brl: string;
  included_credits: number;
  credits_used: number;
  overage_credits: number;
  overage_brl: string;
  execution_fees_brl: string;
  total_brl: string;
  lines: InvoiceLine[];
  closed_at: Date;
}

// Colunas da fatura com o dinheiro como texto (2 casas) e o fechamento como timestamptz.
const INVOICE_COLUMNS = Prisma.sql`
  month, plan, monthly_fee_brl::text AS monthly_fee_brl, included_credits, credits_used,
  overage_credits, overage_brl::text AS overage_brl, execution_fees_brl::text AS execution_fees_brl,
  total_brl::text AS total_brl, lines, closed_at`;

function toInvoice(row: InvoiceRow): Invoice {
  return {
    month: row.month,
    status: "closed",
    plan: row.plan,
    creditsUsed: row.credits_used,
    includedCredits: row.included_credits,
    overageCredits: row.overage_credits,
    overageBrl: row.overage_brl,
    executionFeesBrl: row.execution_fees_brl,
    monthlyFeeBrl: row.monthly_fee_brl,
    totalBrl: row.total_brl,
    lines: row.lines,
    closedAt: row.closed_at.toISOString(),
  };
}

/** Cursor da lista de faturas: o mês da última da página, em base64url. */
function encodeMonthCursor(month: string): string {
  return Buffer.from(month, "utf8").toString("base64url");
}

/** Decodifica e valida o cursor; qualquer coisa fora do formato → ValidationError (422). */
function decodeMonthCursor(cursor: string): string {
  const month = /^[A-Za-z0-9_-]+$/.test(cursor)
    ? Buffer.from(cursor, "base64url").toString("utf8")
    : "";
  if (!MONTH_RE.test(month)) throw new ValidationError("cursor inválido");
  return month;
}

const isoOf = (ms: number): string => new Date(ms).toISOString();

@Injectable()
export class InvoiceRepository {
  private readonly logger = new Logger(InvoiceRepository.name);
  private envChecked = false;

  constructor(
    @Inject(TenantPrismaService) private readonly db: TenantPrismaService,
    @Inject(ENV) private readonly env: Pick<Env, "BILLING_START_MONTH">,
  ) {}

  /**
   * Grava a fatura fechada do tenant fixado. `true` se gravou; `false` se o mês já tinha fatura
   * (a existente fica como está).
   */
  async insertClosed(tx: Tx, invoice: NewClosedInvoice): Promise<boolean> {
    const { tenantId } = TenantContext.current();
    const n = await tx.$executeRaw`
      INSERT INTO invoice (tenant_id, month, plan, monthly_fee_brl, included_credits,
        overage_price_brl, credits_used, overage_credits, overage_brl, execution_fees_brl,
        total_brl, lines)
      VALUES (${tenantId}::uuid, ${invoice.month}, ${invoice.plan},
        ${invoice.monthlyFeeBrl}::numeric, ${invoice.includedCredits},
        ${invoice.overagePriceBrl}::numeric, ${invoice.creditsUsed}, ${invoice.overageCredits},
        ${invoice.overageBrl}::numeric, ${invoice.executionFeesBrl}::numeric,
        ${invoice.totalBrl}::numeric, ${JSON.stringify(invoice.lines)}::jsonb)
      ON CONFLICT (tenant_id, month) DO NOTHING`;
    return n === 1;
  }

  /** Fatura fechada do mês `YYYY-MM` do tenant fixado, ou `null`. */
  async getClosed(tx: Tx, month: string): Promise<Invoice | null> {
    if (!MONTH_RE.test(month)) return null;
    const rows = await tx.$queryRaw<InvoiceRow[]>`
      SELECT ${INVOICE_COLUMNS} FROM invoice WHERE month = ${month}`;
    const row = rows[0];
    return row === undefined ? null : toInvoice(row);
  }

  /** Meses (`YYYY-MM`) com fatura fechada do tenant fixado, de `fromMonth` em diante. */
  async closedMonths(tx: Tx, fromMonth: string): Promise<string[]> {
    if (!MONTH_RE.test(fromMonth)) {
      throw new ValidationError("month precisa estar no formato YYYY-MM");
    }
    // `month` é YYYY-MM: a ordem de texto em COLLATE "C" é a cronológica, em qualquer locale.
    const rows = await tx.$queryRaw<{ month: string }[]>`
      SELECT month FROM invoice WHERE month COLLATE "C" >= ${fromMonth}
       ORDER BY month COLLATE "C"`;
    return rows.map((r) => r.month);
  }

  /**
   * Faturas fechadas do tenant fixado, mais novas primeiro (keyset por mês, único por tenant).
   * `cursor` é o `nextCursor` da página anterior (inválido → ValidationError); pede `limit + 1`
   * para saber se há próxima.
   */
  async listClosed(tx: Tx, query: ClosedInvoiceQuery): Promise<InvoicePage> {
    const after = query.cursor === undefined ? null : decodeMonthCursor(query.cursor);
    // `month` é YYYY-MM: a ordem de texto em COLLATE "C" é a cronológica, em qualquer locale.
    const where = after === null ? Prisma.empty : Prisma.sql`WHERE month COLLATE "C" < ${after}`;
    const rows = await tx.$queryRaw<InvoiceRow[]>`
      SELECT ${INVOICE_COLUMNS} FROM invoice ${where}
       ORDER BY month COLLATE "C" DESC
       LIMIT ${query.limit + 1}`;
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map(toInvoice),
      nextCursor:
        rows.length > query.limit && last !== undefined ? encodeMonthCursor(last.month) : null,
    };
  }

  /** Uso do tenant fixado no intervalo, por tipo de trabalho (créditos gravados e fees somados). */
  async monthLines(tx: Tx, range: MonthRangeMs): Promise<MonthLine[]> {
    const rows = await tx.$queryRaw<
      { work_type: WorkType; count: number; credits: bigint; fee_brl: string }[]
    >`
      SELECT work_type, count(*)::int AS count, sum(credits)::bigint AS credits,
             sum(fee_brl)::numeric(18,2)::text AS fee_brl
        FROM usage_record
       WHERE created_at >= ${isoOf(range.startMs)}::timestamptz
         AND created_at < ${isoOf(range.endMs)}::timestamptz
       GROUP BY work_type
       ORDER BY work_type COLLATE "C"`;
    return rows.map((r) => ({
      workType: r.work_type,
      count: r.count,
      credits: Number(r.credits),
      feeBrl: r.fee_brl,
    }));
  }

  /** Créditos gravados do tenant fixado no intervalo (semente do contador do teto). */
  async monthCredits(tx: Tx, range: MonthRangeMs): Promise<number> {
    const rows = await tx.$queryRaw<{ credits: bigint }[]>`
      SELECT coalesce(sum(credits), 0)::bigint AS credits
        FROM usage_record
       WHERE created_at >= ${isoOf(range.startMs)}::timestamptz
         AND created_at < ${isoOf(range.endMs)}::timestamptz`;
    return Number(rows[0]?.credits ?? 0n);
  }

  /** Tenants criados até o fim de `uptoMonth` (São Paulo), inclusive suspensos (só id e criação). */
  tenantsToClose(uptoMonth: string): Promise<{ tenantId: string; createdAt: Date }[]> {
    return this.db.billingTenantsToClose(uptoMonth);
  }

  /**
   * Primeiro mês cobrado: `BILLING_START_MONTH` da env ou, sem ela, `billing_config.start_month`.
   * Na primeira leitura com a env definida, avisa (uma vez por processo) se ela é ANTERIOR a
   * `billing_config.start_month`: meses com histórico de antes do deploy passariam a ser cobrados e
   * a ter teto (a dica `$(date +%Y-%m)` do README é só para demo). Falha nessa conferência não muda
   * o valor devolvido.
   */
  async billingStartMonth(): Promise<string> {
    const fromEnv = this.env.BILLING_START_MONTH;
    if (fromEnv === undefined) return this.db.billingConfigStartMonth();
    if (!this.envChecked) {
      this.envChecked = true;
      try {
        const configStartMonth = await this.db.billingConfigStartMonth();
        if (fromEnv < configStartMonth) {
          this.logger.warn({
            msg: "BILLING_START_MONTH anterior a billing_config.start_month: meses de antes do deploy serão cobrados e terão teto",
            envStartMonth: fromEnv,
            configStartMonth,
          });
        }
      } catch (err) {
        this.logger.warn({ msg: "Não foi possível conferir BILLING_START_MONTH", err });
      }
    }
    return fromEnv;
  }
}
