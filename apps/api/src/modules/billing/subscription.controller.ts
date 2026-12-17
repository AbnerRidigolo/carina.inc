import {
  OverageCapPatchSchema,
  type Invoice,
  type InvoicePage,
  type OverageCapPatch,
  type SubscriptionPlan,
} from "@carina/shared";
import { Body, Controller, Get, Inject, Patch, Query } from "@nestjs/common";
import { ZodValidationPipe } from "nestjs-zod";
import { z } from "zod";
import { CLOCK, type Clock } from "../limits/clock.js";
import { monthKey } from "../limits/month.js";
import type { AuthTenant } from "../tenancy/api-key.guard.js";
import { CurrentTenant } from "../tenancy/current-tenant.decorator.js";
import { RequireScopes } from "../tenancy/scopes.decorator.js";
import { InvoiceService } from "./invoice.service.js";
import { SubscriptionService } from "./subscription.service.js";

export const DEFAULT_INVOICES_LIMIT = 20;
export const MAX_INVOICES_LIMIT = 50;

/** `?cursor=&limit=` (1 a 50, padrão 20). O cursor é validado pelo repositório (inválido → 422). */
const InvoicesQuerySchema = z.object({
  limit: z
    .string()
    .regex(/^\d{1,3}$/, "precisa ser um inteiro")
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_INVOICES_LIMIT))
    .default(DEFAULT_INVOICES_LIMIT),
  cursor: z.string().min(1).max(64).optional(),
});
type InvoicesQuery = z.output<typeof InvoicesQuerySchema>;

/** `?month=YYYY-MM` opcional (padrão: o mês corrente); o formato é conferido pelo serviço. */
const InvoiceQuerySchema = z.object({ month: z.string().max(16).optional() });
type InvoiceQuery = z.output<typeof InvoiceQuerySchema>;

/** PATCH estrito: só `capBrl` (string decimal); `null`, número ou outra chave → 422. */
export const OverageCapBodySchema = z.strictObject(OverageCapPatchSchema.shape);

/**
 * Mensalidade do tenant da chave (spec 2026-12-01-mensalidade §4.5): plano, fatura do mês, faturas
 * fechadas (escopo `chat`, como o `GET /api/usage`) e o teto de excedente (escopo `admin`).
 * Fatura de outro tenant é indistinguível de inexistente (404, RLS).
 *
 * - `GET plan`: plano, mensalidade, créditos incluídos, preço do excedente e teto (`null` só para
 *   tenant sem teto, definido por seed/SQL);
 * - `GET invoice?month=`: mês corrente → aberta (calculada com o plano atual); passado → a fechada;
 *   futuro ou malformado → 422; sem fatura (antes do início da cobrança ou da criação do tenant,
 *   ou ainda não fechada) → 404;
 * - `GET invoices?cursor=&limit=`: faturas fechadas, mais novas primeiro;
 * - `PATCH overage-cap` `{ capBrl }`: 0 a 1.000.000,00 (gravado com 2 casas), com auditoria.
 */
@Controller("billing")
export class SubscriptionController {
  constructor(
    @Inject(SubscriptionService) private readonly subscription: SubscriptionService,
    @Inject(InvoiceService) private readonly invoices: InvoiceService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get("plan")
  @RequireScopes("chat")
  plan(): Promise<SubscriptionPlan> {
    return this.subscription.plan();
  }

  @Get("invoice")
  @RequireScopes("chat")
  invoice(@Query(new ZodValidationPipe(InvoiceQuerySchema)) query: InvoiceQuery): Promise<Invoice> {
    return this.invoices.get(query.month ?? monthKey(this.clock()));
  }

  @Get("invoices")
  @RequireScopes("chat")
  list(
    @Query(new ZodValidationPipe(InvoicesQuerySchema)) query: InvoicesQuery,
  ): Promise<InvoicePage> {
    return this.invoices.list({
      limit: query.limit,
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    });
  }

  @Patch("overage-cap")
  @RequireScopes("admin")
  setOverageCap(
    @CurrentTenant() tenant: AuthTenant,
    @Body(new ZodValidationPipe(OverageCapBodySchema)) body: OverageCapPatch,
  ): Promise<SubscriptionPlan> {
    return this.subscription.setOverageCap(body.capBrl, tenant.keyId);
  }
}
