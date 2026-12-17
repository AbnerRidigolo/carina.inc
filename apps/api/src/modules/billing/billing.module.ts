import { Module } from "@nestjs/common";
import { LimitsModule } from "../limits/limits.module.js";
import { TenancyModule } from "../tenancy/tenancy.module.js";
import { BillingController } from "./billing.controller.js";
import { BillingCoreModule } from "./billing-core.module.js";
import { SubscriptionController } from "./subscription.controller.js";

/**
 * Billing (rotas): `GET /api/usage` (resumo por resolução) e `/api/billing/*` (plano, fatura e teto
 * de excedente da mensalidade). Importa o TenancyModule antes do LimitsModule (que traz o
 * RateLimitGuard global) para que a ordem dos guards globais fique correta, qualquer que seja a
 * ordem em que o módulo raiz importe este. Os serviços vêm do BillingCoreModule (reexportado).
 */
@Module({
  imports: [TenancyModule, LimitsModule, BillingCoreModule],
  controllers: [BillingController, SubscriptionController],
  exports: [BillingCoreModule],
})
export class BillingModule {}
