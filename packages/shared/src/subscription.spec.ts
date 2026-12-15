import { describe, expect, it } from "vitest";
import {
  InvoicePageSchema,
  InvoiceSchema,
  OverageCapPatchSchema,
  PlanIdSchema,
  SubscriptionPlanSchema,
} from "./subscription.js";

const invoice = {
  month: "2026-12",
  status: "open" as const,
  plan: "essencial" as const,
  creditsUsed: 501,
  includedCredits: 500,
  overageCredits: 1,
  overageBrl: "2.50",
  executionFeesBrl: "0.00",
  monthlyFeeBrl: "990.00",
  totalBrl: "992.50",
  lines: [{ workType: "query" as const, count: 501, credits: 501, feeBrl: "0.00" }],
  closedAt: null,
};

describe("subscription", () => {
  it("PlanId", () => {
    expect(PlanIdSchema.safeParse("profissional").success).toBe(true);
    expect(PlanIdSchema.safeParse("free").success).toBe(false);
  });

  it("Plan aceita teto null", () => {
    const plan = {
      plan: "essencial",
      monthlyFeeBrl: "990.00",
      includedCredits: 500,
      overagePriceBrl: "2.50",
      overageCapBrl: null,
    };
    expect(SubscriptionPlanSchema.safeParse(plan).success).toBe(true);
    expect(SubscriptionPlanSchema.safeParse({ ...plan, overageCapBrl: "990.00" }).success).toBe(
      true,
    );
    expect(SubscriptionPlanSchema.safeParse({ ...plan, includedCredits: -1 }).success).toBe(false);
  });

  it("Invoice e página", () => {
    expect(InvoiceSchema.safeParse(invoice).success).toBe(true);
    expect(
      InvoiceSchema.safeParse({
        ...invoice,
        status: "closed",
        closedAt: "2027-01-01T03:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(InvoiceSchema.safeParse({ ...invoice, status: "paid" }).success).toBe(false);
    expect(InvoiceSchema.safeParse({ ...invoice, month: "2026-13" }).success).toBe(false);
    expect(InvoicePageSchema.safeParse({ items: [invoice], nextCursor: null }).success).toBe(true);
  });

  it("OverageCapPatch aceita 0..1000000.00 com até 2 casas", () => {
    for (const capBrl of ["0", "0.00", "990.00", "12.5", "1000000.00"]) {
      expect(OverageCapPatchSchema.safeParse({ capBrl }).success, capBrl).toBe(true);
    }
  });

  it("OverageCapPatch recusa negativo, acima do máximo, 3 casas e null", () => {
    for (const capBrl of ["-1.00", "1000000.01", "1000001", "1.001", null, "", "abc"]) {
      expect(OverageCapPatchSchema.safeParse({ capBrl }).success, String(capBrl)).toBe(false);
    }
  });
});
