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

  it("plano desconhecido é erro", () => {
    expect(() => planTerms({ plan: "free", ...semContrato })).toThrow(ValidationError);
  });
});
