import { z } from "zod";
import { WorkTypeSchema } from "./billing.js";
import { MoneySchema } from "./money.js";

export const PLAN_IDS = ["essencial", "profissional", "enterprise"] as const;
export const PlanIdSchema = z.enum(PLAN_IDS);
export type PlanId = z.infer<typeof PlanIdSchema>;

const MonthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

/** (Não chamado PlanSchema: o nome já é do plano de agentes em agents.ts.) Plano contratado e teto de excedente do tenant (`overageCapBrl: null` = sem teto). */
export const SubscriptionPlanSchema = z.object({
  plan: PlanIdSchema,
  monthlyFeeBrl: MoneySchema,
  includedCredits: z.number().int().nonnegative(),
  overagePriceBrl: z.string().regex(/^\d{1,16}(\.\d{1,6})?$/),
  overageCapBrl: MoneySchema.nullable(),
});
export type SubscriptionPlan = z.infer<typeof SubscriptionPlanSchema>;

export const InvoiceLineSchema = z.object({
  workType: WorkTypeSchema,
  count: z.number().int().nonnegative(),
  credits: z.number().int().nonnegative(),
  feeBrl: MoneySchema,
});
export type InvoiceLine = z.infer<typeof InvoiceLineSchema>;

export const InvoiceSchema = z.object({
  month: MonthSchema,
  status: z.enum(["open", "closed"]),
  plan: PlanIdSchema,
  creditsUsed: z.number().int().nonnegative(),
  includedCredits: z.number().int().nonnegative(),
  overageCredits: z.number().int().nonnegative(),
  overageBrl: MoneySchema,
  executionFeesBrl: MoneySchema,
  monthlyFeeBrl: MoneySchema,
  totalBrl: MoneySchema,
  lines: z.array(InvoiceLineSchema),
  closedAt: z.string().nullable(),
});
export type Invoice = z.infer<typeof InvoiceSchema>;

export const InvoicePageSchema = z.object({
  items: z.array(InvoiceSchema),
  nextCursor: z.string().nullable(),
});
export type InvoicePage = z.infer<typeof InvoicePageSchema>;

/** Novo teto de excedente (BRL): 0 a 1.000.000,00 com até 2 casas; `null` não é aceito pela API. */
export const OverageCapPatchSchema = z.object({
  capBrl: z
    .string()
    .regex(/^\d{1,7}(\.\d{1,2})?$/)
    .refine((v) => Number(v) <= 1_000_000, "Máximo de 1000000.00"),
});
export type OverageCapPatch = z.infer<typeof OverageCapPatchSchema>;
