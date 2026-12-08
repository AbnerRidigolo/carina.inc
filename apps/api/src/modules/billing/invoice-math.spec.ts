import { describe, expect, it } from "vitest";
import { capCredits, computeInvoice } from "./invoice-math.js";
import { planTerms, type PlanTerms } from "./plans.js";

const sem = { contractFeeBrl: null, contractCredits: null, contractOverageBrl: null };
const essencial = planTerms({ plan: "essencial", ...sem });
const profissional = planTerms({ plan: "profissional", ...sem });

describe("computeInvoice", () => {
  it("sem uso, o total é a mensalidade", () => {
    expect(computeInvoice({ terms: essencial, lines: [] })).toEqual({
      creditsUsed: 0,
      includedCredits: 500,
      overageCredits: 0,
      overageBrl: "0.00",
      executionFeesBrl: "0.00",
      monthlyFeeBrl: "990.00",
      totalBrl: "990.00",
      lines: [],
    });
  });

  it("500 créditos no essencial: sem excedente", () => {
    const r = computeInvoice({
      terms: essencial,
      lines: [{ workType: "query", count: 500, credits: 500, feeBrl: "0.00" }],
    });
    expect(r.overageCredits).toBe(0);
    expect(r.overageBrl).toBe("0.00");
    expect(r.totalBrl).toBe("990.00");
  });

  it("501 créditos no essencial: excedente de R$ 2,50", () => {
    const r = computeInvoice({
      terms: essencial,
      lines: [{ workType: "query", count: 501, credits: 501, feeBrl: "0.00" }],
    });
    expect(r.creditsUsed).toBe(501);
    expect(r.overageCredits).toBe(1);
    expect(r.overageBrl).toBe("2.50");
    expect(r.totalBrl).toBe("992.50");
  });

  it("profissional com 2.010 créditos e uma execução com fee de 12,34", () => {
    const lines = [
      { workType: "analysis" as const, count: 663, credits: 1990, feeBrl: "0.00" },
      { workType: "execution" as const, count: 1, credits: 20, feeBrl: "12.34" },
    ];
    const r = computeInvoice({ terms: profissional, lines });
    expect(r.creditsUsed).toBe(2010);
    expect(r.overageCredits).toBe(10);
    expect(r.overageBrl).toBe("20.00");
    expect(r.executionFeesBrl).toBe("12.34");
    // 2990,00 + 10 × 2,00 + 12,34 (o brief citava 3015.34, que não fecha com a fórmula do plano)
    expect(r.totalBrl).toBe("3022.34");
    expect(r.lines).toEqual(lines);
  });

  it("cada componente arredonda no fim da sua conta (preço com mais de 2 casas)", () => {
    const terms: PlanTerms = {
      plan: "enterprise",
      monthlyFeeBrl: "100.00",
      includedCredits: 0,
      overagePriceBrl: "0.333",
      defaultCapBrl: "100.00",
    };
    // 3 × 0,333 = 0,999 → 1,00; arredondar o preço antes daria 3 × 0,33 = 0,99.
    const r = computeInvoice({
      terms,
      lines: [{ workType: "query", count: 3, credits: 3, feeBrl: "0.005" }],
    });
    expect(r.overageBrl).toBe("1.00");
    expect(r.executionFeesBrl).toBe("0.01");
    expect(r.monthlyFeeBrl).toBe("100.00");
    // A fatura fecha: o total é a soma dos componentes exibidos (1,00 + 0,01 + 100,00 = 101,01),
    // não o arredondamento da soma sem arredondar (101,004 → 101,00).
    expect(r.totalBrl).toBe("101.01");
  });

  it("o total é sempre a soma dos componentes exibidos", () => {
    const terms: PlanTerms = {
      plan: "enterprise",
      monthlyFeeBrl: "0.005",
      includedCredits: 0,
      overagePriceBrl: "0.000001",
      defaultCapBrl: "100.00",
    };
    const r = computeInvoice({
      terms,
      lines: [
        { workType: "query", count: 5000, credits: 5000, feeBrl: "0.004" },
        { workType: "execution", count: 1, credits: 20, feeBrl: "0.001" },
      ],
    });
    // excedente 5020 × 0,000001 = 0,00502 → 0,01; fees 0,005 → 0,01; mensalidade 0,005 → 0,01
    expect([r.overageBrl, r.executionFeesBrl, r.monthlyFeeBrl]).toEqual(["0.01", "0.01", "0.01"]);
    expect(r.totalBrl).toBe("0.03");
  });
});

describe("capCredits", () => {
  it("créditos incluídos + floor(teto ÷ preço do excedente)", () => {
    expect(capCredits(essencial, "990.00")).toBe(896);
    expect(capCredits(essencial, "0.00")).toBe(500);
    expect(capCredits(essencial, "1.00")).toBe(500);
    expect(capCredits(profissional, "2990.00")).toBe(3495);
  });

  it("null é sem teto", () => {
    expect(capCredits(essencial, null)).toBeNull();
  });
});
