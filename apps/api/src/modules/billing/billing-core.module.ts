import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../core/database/database.module.js";
import { RedisModule } from "../../core/redis/redis.module.js";
import { LimitsCoreModule } from "../limits/limits-core.module.js";
import { BillingService } from "./billing.service.js";
import { CreditsService } from "./credits.service.js";
import { InvoiceRepository } from "./invoice.repository.js";

/**
 * BillingService, CreditsService (reserva de créditos e teto) e InvoiceRepository sem rotas nem
 * guards globais (módulos de serviço e WorkerModule).
 */
@Module({
  imports: [DatabaseModule, RedisModule, LimitsCoreModule],
  providers: [BillingService, CreditsService, InvoiceRepository],
  exports: [BillingService, CreditsService, InvoiceRepository],
})
export class BillingCoreModule {}
