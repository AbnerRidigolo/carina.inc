/**
 * Plano contratado e teto de excedente do tenant atual (spec 2026-12-01-mensalidade §4.5 e §7,
 * item 5). Tudo sob RLS, com o tenant do TenantContext.
 *
 * - `plan()`: as condições do plano (`planTerms`) e o teto efetivo (`effectiveCapBrl`, fail-closed):
 *   `overageCapBrl: null` só para tenant `overage_uncapped` (sem teto, decisão por seed/SQL); um
 *   tenant com teto nunca sai como null (teto NULL sem uncapped é erro de dado, nunca "sem teto");
 * - `setOverageCap(capBrl, keyId)`: grava o teto pela função `set_overage_cap` (migração 0015, a
 *   única escrita do carina_app em `tenant`), que também desliga `overage_uncapped`, e na MESMA
 *   transação grava um evento de auditoria (`audit_event`, canal `billing`) só com o id da chave e
 *   os valores anterior e novo. Vale na hora: a reserva de créditos lê o teto a cada chamada.
 */
import type { SubscriptionPlan } from "@carina/shared";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { TenantContext } from "../../core/context/tenant-context.js";
import { TenantPrismaService } from "../../core/database/tenant-prisma.service.js";
import { NotFoundError } from "../../core/errors/domain-errors.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { ExactDecimal } from "./exact-decimal.js";
import { effectiveCapBrl, planTerms } from "./plans.js";

type Tx = Prisma.TransactionClient;

/** Texto do teto anterior na auditoria quando o tenant não tinha teto (`overage_uncapped`). */
export const UNCAPPED_AUDIT_LABEL = "sem_teto";

/** Dinheiro com pelo menos 2 casas (o preço do excedente pode ter até 6 no contrato). */
function money(value: string, minDecimals = 2): string {
  const d = new ExactDecimal(value);
  return d.toFixed(Math.max(minDecimals, d.decimalPlaces()));
}

@Injectable()
export class SubscriptionService {
  private readonly logger = new Logger(SubscriptionService.name);

  constructor(@Inject(TenantPrismaService) private readonly db: Pick<TenantPrismaService, "tx">) {}

  /** Plano, valores e teto efetivo do tenant atual. */
  plan(): Promise<SubscriptionPlan> {
    return this.db.tx((tx) => this.read(tx));
  }

  /**
   * Define o teto de excedente do tenant atual (`capBrl` já validado: 0 a 1.000.000,00, até 2
   * casas) e audita a mudança. Devolve o plano com o teto novo.
   */
  async setOverageCap(capBrl: string, keyId: string): Promise<SubscriptionPlan> {
    const { tenantId } = TenantContext.current();
    const newCap = new ExactDecimal(capBrl).toFixed(2);
    const { previous, plan } = await this.db.tx(async (tx) => {
      const rows = await tx.$queryRaw<
        { previous_cap: string | null; previous_uncapped: boolean }[]
      >`SELECT previous_cap, previous_uncapped FROM set_overage_cap(${newCap}::numeric)`;
      const row = rows[0];
      if (row === undefined) throw new NotFoundError("Tenant não encontrado");
      const prev =
        row.previous_uncapped || row.previous_cap === null
          ? UNCAPPED_AUDIT_LABEL
          : row.previous_cap;
      await tx.auditEvent.create({
        data: {
          tenantId,
          clientId: null,
          channel: "billing",
          // Só ids e valores: nada de nome, e-mail ou texto livre do cliente.
          query: `overage_cap key=${keyId} de=${prev} para=${newCap}`,
          agents: [],
          responseDigest: null,
          flags: [],
          durationMs: 0,
        },
      });
      return { previous: prev, plan: await this.read(tx) };
    });
    this.logger.log({
      msg: "Teto de excedente alterado",
      tenantId,
      keyId,
      previousCapBrl: previous,
      capBrl: newCap,
    });
    return plan;
  }

  private async read(tx: Tx): Promise<SubscriptionPlan> {
    const { tenantId } = TenantContext.current();
    const row = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: {
        plan: true,
        contractFeeBrl: true,
        contractCredits: true,
        contractOverageBrl: true,
        overageCapBrl: true,
        overageUncapped: true,
      },
    });
    if (row === null) throw new NotFoundError("Tenant não encontrado");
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
    return {
      plan: terms.plan,
      monthlyFeeBrl: money(terms.monthlyFeeBrl),
      includedCredits: terms.includedCredits,
      overagePriceBrl: money(terms.overagePriceBrl),
      overageCapBrl: cap === null ? null : money(cap),
    };
  }
}
