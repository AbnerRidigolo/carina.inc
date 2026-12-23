import { Logger } from "@nestjs/common";
import { ENV } from "../../core/config/config.module.js";
import type { Env } from "../../core/config/env.js";
import { type ChannelsEnv, type NotificationChannel, createChannels } from "./channels/channel.js";
import { type SecretBox, createSecretBox } from "./secret-box.js";

/** Logger das notificações (enfileirador e job), provido por `notifyLoggerProvider`. */
export const NOTIFY_LOGGER = Symbol("NOTIFY_LOGGER");
/** Canais de envio (`{ webhook, email, whatsapp }`), por `NOTIFY_MODE`. */
export const NOTIFICATION_CHANNELS = Symbol("NOTIFICATION_CHANNELS");
/** Resolução DNS da criação de webhook (opcional; só os testes a fornecem). */
export const NOTIFY_DNS_LOOKUP = Symbol("NOTIFY_DNS_LOOKUP");
/** Cifra do segredo dos webhooks (`NOTIFICATIONS_ENCRYPTION_KEY`). */
export const NOTIFICATION_SECRET_BOX = Symbol("NOTIFICATION_SECRET_BOX");

/** Forma de OBJETO no 1º argumento (nestjs-pino). Só ids, tipos, códigos e host do webhook. */
export interface NotifyLogFields {
  msg: string;
  [field: string]: unknown;
}

export interface NotifyLogger {
  info(fields: NotifyLogFields): void;
  warn(fields: NotifyLogFields): void;
  error(fields: NotifyLogFields): void;
}

export interface NotificationChannels {
  webhook: NotificationChannel;
  email: NotificationChannel;
  whatsapp: NotificationChannel;
}

export const notifyLoggerProvider = {
  provide: NOTIFY_LOGGER,
  useFactory: (): NotifyLogger => {
    const logger = new Logger("Notifications");
    return {
      info: (fields) => logger.log(fields),
      warn: (fields) => logger.warn(fields),
      error: (fields) => logger.error(fields),
    };
  },
};

export const notificationChannelsProvider = {
  provide: NOTIFICATION_CHANNELS,
  inject: [ENV],
  useFactory: (env: ChannelsEnv): NotificationChannels => createChannels(env),
};

export const notificationSecretBoxProvider = {
  provide: NOTIFICATION_SECRET_BOX,
  inject: [ENV],
  // A chave sempre existe depois do loadEnv (fora de produção cai na de desenvolvimento).
  useFactory: (env: Pick<Env, "NOTIFICATIONS_ENCRYPTION_KEY">): SecretBox =>
    createSecretBox(env.NOTIFICATIONS_ENCRYPTION_KEY),
};
