import { Module } from "@nestjs/common";
import { ConfigModule } from "./core/config/config.module.js";
import { LoggingModule } from "./core/logging/logging.module.js";
import { RedisModule } from "./core/redis/redis.module.js";
import { AopsCoreModule } from "./modules/aops/aops-core.module.js";
import { BillingCoreModule } from "./modules/billing/billing-core.module.js";
import { DataIngestionCoreModule } from "./modules/data-ingestion/data-ingestion-core.module.js";
import { ErasureCoreModule } from "./modules/erasure/erasure-core.module.js";
import { ImportsCoreModule } from "./modules/imports/imports-core.module.js";
import { InboxCoreModule } from "./modules/inbox/inbox-core.module.js";
import { MarketCoreModule } from "./modules/market/market-core.module.js";
import { MonitorCoreModule } from "./modules/monitor/monitor-core.module.js";
import { NotificationsCoreModule } from "./modules/notifications/notifications-core.module.js";
import { OrchestratorModule } from "./modules/orchestrator/orchestrator.module.js";
import { StreamsCoreModule } from "./modules/streams/streams-core.module.js";

/**
 * Módulo raiz do processo de workers (main.worker.ts, sem HTTP): só os módulos de SERVIÇO de que
 * os workers precisam, sem controllers, sem guards globais, sem gateway e sem InboxBroadcast.
 *
 * - DataIngestionCoreModule → SyncWorker (grupo `sync` do stream `jobs`);
 * - OrchestratorModule → ResumeWorker (grupo `resumers` do stream `jobs`);
 * - MarketCoreModule → MarketService e provedores (por MARKET_MODE), sem rotas;
 * - InboxCoreModule → ReconciliationJob (timer; um lock Redis global por tick evita ticks simultâneos);
 * - ImportsCoreModule → ImportWorker (grupo `imports` do stream `jobs`) e ImportCleanupJob (timer
 *   de 5 min com lock global `imports:cleanup`);
 * - ErasureCoreModule → ErasureSweepJob (timer de 10 min com lock global `erasure:sweep`: conversas
 *   gravadas depois da exclusão de um cliente);
 * - MonitorCoreModule → MonitorJob (timer de MONITOR_INTERVAL_MS, só no pregão, com lock global
 *   `monitor:tick`; grava portfolio_alert e publica `monitor.alert` em `inbox.events` e em
 *   `notifications`);
 * - AopsCoreModule → AopJob (agenda dos AOPs a cada AOP_TICK_MS com lock global `aops:tick` e
 *   disparo idempotente; disparos manuais pelo grupo `aops` do stream `jobs`).
 * - NotificationsCoreModule → NotificationJob (grupo `notify` do stream `notifications` grava as
 *   entregas; envio a cada NOTIFY_TICK_MS com lock global `notify:tick`).
 * - BillingCoreModule → InvoiceJob (fechamento mensal das faturas a cada INVOICE_TICK_MS com lock
 *   global `billing:invoice-tick`; o mês M fecha 1 h depois do início de M+1 em São Paulo).
 * - StreamsCoreModule → StreamCleanupJob (de hora em hora, lock global `streams:cleanup`).
 */
@Module({
  imports: [
    ConfigModule,
    LoggingModule.forRoot(),
    RedisModule,
    AopsCoreModule,
    BillingCoreModule,
    DataIngestionCoreModule,
    ErasureCoreModule,
    ImportsCoreModule,
    InboxCoreModule,
    MarketCoreModule,
    MonitorCoreModule,
    NotificationsCoreModule,
    OrchestratorModule,
    StreamsCoreModule,
  ],
})
export class WorkerModule {}
