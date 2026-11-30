import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../core/database/database.module.js";
import { LimitsModule } from "../limits/limits.module.js";
import { TenancyModule } from "../tenancy/tenancy.module.js";
import { NotificationsController } from "./notifications.controller.js";
import { NotificationsCoreModule } from "./notifications-core.module.js";

/**
 * Rotas das notificações (destinos e entregas, escopo `notifications:manage`). Importa o
 * TenancyModule antes do LimitsModule (ordem dos guards globais, ver billing.module.ts). O
 * NotificationsCoreModule traz o repositório, os canais, a cifra do segredo, o enfileirador e o
 * NotificationJob (que só liga com WORKERS_ENABLED !== "false"); o WorkerModule importa só o core.
 */
@Module({
  imports: [TenancyModule, LimitsModule, DatabaseModule, NotificationsCoreModule],
  controllers: [NotificationsController],
  exports: [NotificationsCoreModule],
})
export class NotificationsModule {}
