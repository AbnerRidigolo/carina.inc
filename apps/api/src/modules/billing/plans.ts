/**
 * Catálogo de planos da mensalidade (spec 2026-12-01-mensalidade, §4.1). Valores em BRL como
 * string decimal de 2 casas; nenhum dinheiro passa por `number`.
 */
import { PLAN_IDS, type PlanId } from "@carina/shared";
import { ValidationError } from "../../core/errors/domain-errors.js";

// Uma só lista de planos (a de @carina/shared), reexportada para o módulo de cobrança.
export { PLAN_IDS };
export type { PlanId };

export interface PlanTerms {
  plan: PlanId;
  /** Mensalidade (BRL). */
  monthlyFeeBrl: string;
  /** Créditos incluídos na mensalidade. */
  includedCredits: number;
  /** Preço de cada crédito acima da franquia (BRL; pode ter mais de 2 casas no contrato). */
  overagePriceBrl: string;
  /** Teto de excedente padrão (BRL); `null` = sem teto. */
  defaultCapBrl: string | null;
}

/** Campos do tenant que definem o plano (os `contract*` só valem no enterprise). */
export interface TenantPlanFields {
  plan: string;
  contractFeeBrl: string | null;
  contractCredits: number | null;
  contractOverageBrl: string | null;
}

const CATALOG = {
  essencial: {
    monthlyFeeBrl: "990.00",
    includedCredits: 500,
    overagePriceBrl: "2.50",
    defaultCapBrl: "990.00",
  },
  profissional: {
    monthlyFeeBrl: "2990.00",
    includedCredits: 2000,
    overagePriceBrl: "2.00",
    defaultCapBrl: "2990.00",
  },
} as const;

// Formatos que as colunas do contrato (numeric(18,2) e int, CHECK >= 0 na migração 0014) podem
// devolver: decimal sem sinal nem expoente. O excedente aceita até 6 casas (SubscriptionPlanSchema).
const CONTRACT_FEE_RE = /^\d{1,16}(\.\d{1,2})?$/;
const CONTRACT_OVERAGE_RE = /^\d{1,16}(\.\d{1,6})?$/;

/**
 * Condições do plano do tenant. Plano fora do catálogo, enterprise sem contrato completo ou com
 * valor malformado (negativo, não decimal, créditos não inteiros) → ValidationError.
 */
export function planTerms(tenant: TenantPlanFields): PlanTerms {
  if (tenant.plan === "essencial" || tenant.plan === "profissional") {
    return { plan: tenant.plan, ...CATALOG[tenant.plan] };
  }
  if (tenant.plan === "enterprise") {
    const { contractFeeBrl, contractCredits, contractOverageBrl } = tenant;
    if (contractFeeBrl === null || contractCredits === null || contractOverageBrl === null) {
      throw new ValidationError(
        "Plano enterprise exige mensalidade, créditos e excedente contratados",
      );
    }
    if (
      !CONTRACT_FEE_RE.test(contractFeeBrl) ||
      !CONTRACT_OVERAGE_RE.test(contractOverageBrl) ||
      !Number.isSafeInteger(contractCredits) ||
      contractCredits < 0
    ) {
      throw new ValidationError("Contrato enterprise com valor malformado");
    }
    return {
      plan: "enterprise",
      monthlyFeeBrl: contractFeeBrl,
      includedCredits: contractCredits,
      overagePriceBrl: contractOverageBrl,
      defaultCapBrl: null,
    };
  }
  throw new ValidationError(`Plano desconhecido: ${tenant.plan}`);
}
