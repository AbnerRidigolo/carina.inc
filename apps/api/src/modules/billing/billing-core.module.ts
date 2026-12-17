import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../core/database/database.module.js";
import { RedisModule } from "../../core/redis/redis.module.js";
import { LimitsCoreModule } from "../limits/limits-core.module.js";
import { BillingService } from "./billing.service.js";
import { CreditsService } from "./credits.service.js";
import { InvoiceJob } from "./invoice.job.js";
import { InvoiceRepository } from "./invoice.repository.js";
import { InvoiceService } from "./invoice.service.js";

/**
 * BillingService, CreditsService (reserva de créditos e teto), InvoiceRepository, InvoiceService
 * (fatura aberta/fechada) e InvoiceJob (fechamento mensal a cada `INVOICE_TICK_MS` com lock global
 * `billing:invoice-tick`; só liga com WORKERS_ENABLED !== "false") sem rotas nem guards globais
 * (módulos de serviço e WorkerModule).
 */
@Module({
  imports: [DatabaseModule, RedisModule, LimitsCoreModule],
  providers: [BillingService, CreditsService, InvoiceRepository, InvoiceService, InvoiceJob],
  exports: [BillingService, CreditsService, InvoiceRepository, InvoiceService, InvoiceJob],
})
export class BillingCoreModule {}
