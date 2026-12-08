/**
 * Cálculo da fatura (spec 2026-12-01-mensalidade, §4.1–4.3) em decimal exato. Preço do excedente e
 * fees entram sem arredondar; só os totais monetários saem com 2 casas (meio para cima), no fim.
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

const money = (d: InstanceType<typeof ExactDecimal>): string =>
  d.toDecimalPlaces(2, ExactDecimal.ROUND_HALF_UP).toFixed(2);

export function computeInvoice(input: {
  terms: PlanTerms;
  lines: InvoiceLineInput[];
}): InvoiceTotals {
  const { terms, lines } = input;
  const creditsUsed = lines.reduce((sum, l) => sum + l.credits, 0);
  const overageCredits = Math.max(0, creditsUsed - terms.includedCredits);
  const overage = new ExactDecimal(terms.overagePriceBrl).mul(overageCredits);
  const fees = lines.reduce((sum, l) => sum.plus(new ExactDecimal(l.feeBrl)), new ExactDecimal(0));
  const monthlyFee = new ExactDecimal(terms.monthlyFeeBrl);
  return {
    creditsUsed,
    includedCredits: terms.includedCredits,
    overageCredits,
    overageBrl: money(overage),
    executionFeesBrl: money(fees),
    monthlyFeeBrl: money(monthlyFee),
    totalBrl: money(monthlyFee.plus(overage).plus(fees)),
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
