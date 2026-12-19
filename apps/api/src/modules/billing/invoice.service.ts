/**
 * Fatura da mensalidade (spec 2026-12-01-mensalidade §4.3 e §7, itens 1, 6 e 7). Tudo sob RLS,
 * com o tenant do TenantContext atual.
 *
 * - `get(month)`: mês corrente → calculada na hora com o plano ATUAL do tenant (`status: "open"`,
 *   `closedAt: null`; troca de plano vale na hora); mês passado → a fatura fechada, ou 404 se não
 *   existir (ainda não fechada, antes de `BILLING_START_MONTH` ou da criação do tenant); mês
 *   corrente antes de `BILLING_START_MONTH` → 404 (nunca terá fatura); mês futuro ou malformado
 *   → 422;
 * - `list(q)`: faturas fechadas, mais novas primeiro (paginação do repositório);
 * - `close(month)` (InvoiceJob): congela o mês com o plano do tenant no momento do fechamento, os
 *   preços desse plano e o `usage_record` do mês (`created_at` em São Paulo). INSERT com
 *   `ON CONFLICT DO NOTHING`: fechar o mesmo mês de novo não muda nada (`false`). Só fecha meses
 *   anteriores ao corrente; a carência de 1 h depois da virada é do job.
 */
import type { Invoice, InvoicePage } from "@carina/shared";
import { Inject, Injectable } from "@nestjs/common";
import { TenantContext } from "../../core/context/tenant-context.js";
import { TenantPrismaService } from "../../core/database/tenant-prisma.service.js";
import { NotFoundError, ValidationError } from "../../core/errors/domain-errors.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { CLOCK, type Clock } from "../limits/clock.js";
import { monthKey, monthRange } from "../limits/month.js";
import { computeInvoice, type InvoiceTotals } from "./invoice-math.js";
import { type ClosedInvoiceQuery, InvoiceRepository } from "./invoice.repository.js";
import { type PlanTerms, planTerms } from "./plans.js";

type Tx = Prisma.TransactionClient;

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

@Injectable()
export class InvoiceService {
  constructor(
    @Inject(TenantPrismaService) private readonly db: Pick<TenantPrismaService, "tx">,
    @Inject(InvoiceRepository)
    private readonly repo: Pick<
      InvoiceRepository,
      | "getClosed"
      | "listClosed"
      | "monthLines"
      | "insertClosed"
      | "closedMonths"
      | "billingStartMonth"
    >,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** A fatura do mês `YYYY-MM` do tenant atual (aberta no mês corrente, fechada nos passados). */
  async get(month: string): Promise<Invoice> {
    if (!MONTH_RE.test(month)) throw new ValidationError("month precisa estar no formato YYYY-MM");
    const current = monthKey(this.clock());
    // YYYY-MM: a ordem de texto é a cronológica.
    if (month > current) throw new ValidationError("Não há fatura de mês futuro");
    if (month === current) {
      if (month < (await this.repo.billingStartMonth())) {
        throw new NotFoundError("Fatura não encontrada: a cobrança começa depois deste mês");
      }
      const { terms, totals } = await this.db.tx((tx) => this.compute(tx, month));
      return { month, status: "open", plan: terms.plan, ...totals, closedAt: null };
    }
    const closed = await this.db.tx((tx) => this.repo.getClosed(tx, month));
    if (closed === null) throw new NotFoundError("Fatura não encontrada");
    return closed;
  }

  /** Faturas fechadas do tenant atual, mais novas primeiro. */
  list(query: ClosedInvoiceQuery): Promise<InvoicePage> {
    return this.db.tx((tx) => this.repo.listClosed(tx, query));
  }

  /** Meses já fechados do tenant atual, de `fromMonth` em diante. */
  async closedMonths(fromMonth: string): Promise<Set<string>> {
    return new Set(await this.db.tx((tx) => this.repo.closedMonths(tx, fromMonth)));
  }

  /**
   * Fecha o mês passado `month` do tenant atual. `true` se gravou; `false` se já estava fechado
   * (a fatura existente fica como está).
   */
  async close(month: string): Promise<boolean> {
    if (!MONTH_RE.test(month) || month >= monthKey(this.clock())) {
      throw new Error(`Só meses passados são fechados: ${month}`);
    }
    return this.db.tx(async (tx) => {
      const { terms, totals } = await this.compute(tx, month);
      return this.repo.insertClosed(tx, {
        month,
        plan: terms.plan,
        overagePriceBrl: terms.overagePriceBrl,
        ...totals,
      });
    });
  }

  /** Totais do mês com o plano atual do tenant e o `usage_record` do mês (São Paulo). */
  private async compute(
    tx: Tx,
    month: string,
  ): Promise<{ terms: PlanTerms; totals: InvoiceTotals }> {
    const range = monthRange(month);
    if (!range) throw new ValidationError("month precisa estar no formato YYYY-MM");
    const { tenantId } = TenantContext.current();
    const row = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { plan: true, contractFeeBrl: true, contractCredits: true, contractOverageBrl: true },
    });
    if (row === null) throw new NotFoundError("Tenant não encontrado");
    const terms = planTerms({
      plan: row.plan,
      contractFeeBrl: row.contractFeeBrl?.toFixed() ?? null,
      contractCredits: row.contractCredits,
      contractOverageBrl: row.contractOverageBrl?.toFixed() ?? null,
    });
    const lines = await this.repo.monthLines(tx, range);
    return { terms, totals: computeInvoice({ terms, lines }) };
  }
}
