/**
 * Cálculo da fatura (spec 2026-12-01-mensalidade, §4.1–4.3) em decimal exato. Preço do excedente e
 * fees entram sem arredondar; cada componente exibido (excedente, fees, mensalidade) sai com 2 casas
 * (meio para cima) no fim da sua conta, e o total é a soma desses componentes já arredondados: a
 * fatura sempre fecha (total = soma do que ela mostra).
 */
import type { WorkType } from "@carina/shared";
import { ExactDecimal } from "./exact-decimal.js";
import type { PlanTerms } from "./plans.js";

export interface InvoiceLineInput {
  workType: WorkType;
  count: number;
  credits: number;
  feeBrl: string;
}

export interface InvoiceTotals {
  creditsUsed: number;
  includedCredits: number;
  overageCredits: number;
  overageBrl: string;
  executionFeesBrl: string;
  monthlyFeeBrl: string;
  totalBrl: string;
  lines: InvoiceLineInput[];
}

type Exact = InstanceType<typeof ExactDecimal>;

const cents = (d: Exact): Exact => d.toDecimalPlaces(2, ExactDecimal.ROUND_HALF_UP);

export function computeInvoice(input: {
  terms: PlanTerms;
  lines: InvoiceLineInput[];
}): InvoiceTotals {
  const { terms, lines } = input;
  const creditsUsed = lines.reduce((sum, l) => sum + l.credits, 0);
  const overageCredits = Math.max(0, creditsUsed - terms.includedCredits);
  const overage = cents(new ExactDecimal(terms.overagePriceBrl).mul(overageCredits));
  const fees = cents(
    lines.reduce((sum, l) => sum.plus(new ExactDecimal(l.feeBrl)), new ExactDecimal(0)),
  );
  const monthlyFee = cents(new ExactDecimal(terms.monthlyFeeBrl));
  return {
    creditsUsed,
    includedCredits: terms.includedCredits,
    overageCredits,
    overageBrl: overage.toFixed(2),
    executionFeesBrl: fees.toFixed(2),
    monthlyFeeBrl: monthlyFee.toFixed(2),
    totalBrl: monthlyFee.plus(overage).plus(fees).toFixed(2),
    lines,
  };
}

/**
 * Limite de créditos do mês com o teto de excedente: `incluídos + floor(teto ÷ preço do excedente)`.
 * `null` = sem teto (teto `null`, ou excedente de preço zero, que nunca custa nada).
 */
export function capCredits(terms: PlanTerms, capBrl: string | null): number | null {
  if (capBrl === null) return null;
  const price = new ExactDecimal(terms.overagePriceBrl);
  if (price.lte(0)) return null;
  const extra = new ExactDecimal(capBrl).div(price).floor();
  return terms.includedCredits + extra.toNumber();
}
