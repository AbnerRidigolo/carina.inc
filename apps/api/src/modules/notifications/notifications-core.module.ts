import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../core/database/database.module.js";
import { LimitsCoreModule } from "../limits/limits-core.module.js";
import { NotificationEnqueuer } from "./notification-enqueuer.js";
import { NotificationJob } from "./notification.job.js";
import { NotificationsRepository } from "./notifications.repository.js";
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_SECRET_BOX,
  notificationChannelsProvider,
  notificationSecretBoxProvider,
  notifyLoggerProvider,
} from "./notifications.tokens.js";

/**
 * Notificações sem rotas nem guards globais: o NotificationsRepository (tabelas de destinos e
 * entregas, sob RLS por tenant), os canais (`NOTIFY_MODE`), a cifra do segredo, o
 * NotificationEnqueuer (grupo `notify` do stream `notifications`) e o NotificationJob (envio a cada
 * `NOTIFY_TICK_MS` com lock global `notify:tick`, ligado só com WORKERS_ENABLED !== "false"). Usado
 * pelo WorkerModule e pelo AppModule. StreamsService e LockService vêm do RedisModule global; o
 * CLOCK, do LimitsCoreModule.
 */
@Module({
  imports: [DatabaseModule, LimitsCoreModule],
  providers: [
    NotificationsRepository,
    NotificationEnqueuer,
    NotificationJob,
    notifyLoggerProvider,
    notificationChannelsProvider,
    notificationSecretBoxProvider,
  ],
  exports: [
    NotificationsRepository,
    NotificationJob,
    NOTIFICATION_CHANNELS,
    NOTIFICATION_SECRET_BOX,
  ],
})
export class NotificationsCoreModule {}
