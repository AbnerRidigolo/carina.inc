import { type DynamicModule, Module } from "@nestjs/common";
import { ConfigModule } from "./core/config/config.module.js";
import { LoggingModule, type LoggingOptions } from "./core/logging/logging.module.js";
import { RedisModule } from "./core/redis/redis.module.js";
import { AgentsModule } from "./modules/agents/agents.module.js";
import { AopsModule } from "./modules/aops/aops.module.js";
import { BillingModule } from "./modules/billing/billing.module.js";
import { BuilderModule } from "./modules/builder/builder.module.js";
import { ChatModule } from "./modules/chat/chat.module.js";
import { DataIngestionModule } from "./modules/data-ingestion/data-ingestion.module.js";
import { HealthModule } from "./modules/health/health.module.js";
import { ImportsModule } from "./modules/imports/imports.module.js";
import { InboxModule } from "./modules/inbox/inbox.module.js";
import { KnowledgeModule } from "./modules/knowledge/knowledge.module.js";
import { LimitsModule } from "./modules/limits/limits.module.js";
import { LlmModule } from "./modules/llm/llm.module.js";
import { ErasureModule } from "./modules/erasure/erasure.module.js";
import { EvaluationModule } from "./modules/evaluation/evaluation.module.js";
import { MarketModule } from "./modules/market/market.module.js";
import { MonitorModule } from "./modules/monitor/monitor.module.js";
import { NotificationsModule } from "./modules/notifications/notifications.module.js";
import { OrchestratorModule } from "./modules/orchestrator/orchestrator.module.js";
import { StreamsCoreModule } from "./modules/streams/streams-core.module.js";
import { TenancyModule } from "./modules/tenancy/tenancy.module.js";
import { WatchtowerModule } from "./modules/watchtower/watchtower.module.js";

export interface AppModuleOptions {
  /** Destino dos logs (padrão: stdout); os testes do bootstrap passam um stream em memória. */
  logDestination?: LoggingOptions["destination"];
}

/**
 * Módulo raiz do processo HTTP (main.ts): rotas REST, gateway WebSocket, health e — com
 * WORKERS_ENABLED !== "false" — também os workers de fundo (SyncWorker, ResumeWorker,
 * ReconciliationJob, NotificationJob…), para rodar tudo num processo só em desenvolvimento.
 *
 * Ordem dos imports: TenancyModule ANTES do LimitsModule. Os guards globais rodam na ordem de
 * registro, e o RateLimitGuard precisa de `req.tenant` já preenchido pelo ApiKeyGuard (ver
 * billing.module.ts; cada módulo com rotas também importa os dois nessa ordem). Depois, os
 * módulos de domínio e o ChatModule (que traz o InboxBroadcast, um tail de `inbox.events` por
 * processo HTTP, e o ChatGateway).
 */
@Module({})
export class AppModule {
  static register(opts: AppModuleOptions = {}): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule,
        LoggingModule.forRoot(opts.logDestination ? { destination: opts.logDestination } : {}),
        RedisModule,
        TenancyModule,
        LimitsModule,
        BillingModule,
        WatchtowerModule,
        DataIngestionModule,
        ImportsModule,
        ErasureModule,
        MarketModule,
        EvaluationModule,
        BuilderModule,
        AopsModule,
        MonitorModule,
        NotificationsModule,
        KnowledgeModule,
        LlmModule,
        AgentsModule,
        InboxModule,
        OrchestratorModule,
        StreamsCoreModule,
        ChatModule,
        HealthModule,
      ],
    };
  }
}
