import { describe, expect, it } from "vitest";
import { ValidationError } from "../../core/errors/domain-errors.js";
import { PLAN_IDS, planTerms } from "./plans.js";

const semContrato = { contractFeeBrl: null, contractCredits: null, contractOverageBrl: null };

describe("planTerms", () => {
  it("lista os três planos", () => {
    expect(PLAN_IDS).toEqual(["essencial", "profissional", "enterprise"]);
  });

  it("essencial", () => {
    expect(planTerms({ plan: "essencial", ...semContrato })).toEqual({
      plan: "essencial",
      monthlyFeeBrl: "990.00",
      includedCredits: 500,
      overagePriceBrl: "2.50",
      defaultCapBrl: "990.00",
    });
  });

  it("profissional", () => {
    expect(planTerms({ plan: "profissional", ...semContrato })).toEqual({
      plan: "profissional",
      monthlyFeeBrl: "2990.00",
      includedCredits: 2000,
      overagePriceBrl: "2.00",
      defaultCapBrl: "2990.00",
    });
  });

  it("enterprise lê o contrato do tenant, sem teto padrão", () => {
    expect(
      planTerms({
        plan: "enterprise",
        contractFeeBrl: "15000.00",
        contractCredits: 10000,
        contractOverageBrl: "1.50",
      }),
    ).toEqual({
      plan: "enterprise",
      monthlyFeeBrl: "15000.00",
      includedCredits: 10000,
      overagePriceBrl: "1.50",
      defaultCapBrl: null,
    });
  });

  it("enterprise sem contrato (qualquer campo ausente) é erro", () => {
    expect(() => planTerms({ plan: "enterprise", ...semContrato })).toThrow(ValidationError);
    expect(() =>
      planTerms({
        plan: "enterprise",
        contractFeeBrl: "1.00",
        contractCredits: null,
        contractOverageBrl: "1.00",
      }),
    ).toThrow(ValidationError);
  });

  it("enterprise com contrato malformado é erro (valores decimais não negativos, créditos inteiros)", () => {
    const valido = {
      contractFeeBrl: "15000.00",
      contractCredits: 10000,
      contractOverageBrl: "1.50",
    };
    const invalidos = [
      { contractFeeBrl: "-1.00" },
      { contractFeeBrl: "abc" },
      { contractFeeBrl: "1.234" },
      { contractFeeBrl: "1e3" },
      { contractFeeBrl: "" },
      { contractOverageBrl: "-0.50" },
      { contractOverageBrl: "NaN" },
      { contractOverageBrl: " 1.50" },
      { contractCredits: -1 },
      { contractCredits: 1.5 },
      { contractCredits: Number.NaN },
      { contractCredits: Number.POSITIVE_INFINITY },
    ];
    for (const over of invalidos) {
      expect(
        () => planTerms({ plan: "enterprise", ...valido, ...over }),
        JSON.stringify(over),
      ).toThrow(ValidationError);
    }
    // Sem casas decimais e zero são válidos (Prisma.Decimal.toString() não mantém os zeros).
    expect(
      planTerms({
        plan: "enterprise",
        contractFeeBrl: "0",
        contractCredits: 0,
        contractOverageBrl: "2",
      }),
    ).toMatchObject({ monthlyFeeBrl: "0", includedCredits: 0, overagePriceBrl: "2" });
  });

  it("plano desconhecido é erro", () => {
    expect(() => planTerms({ plan: "free", ...semContrato })).toThrow(ValidationError);
  });
});
