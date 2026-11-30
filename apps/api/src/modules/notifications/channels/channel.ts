import type { DeliveryErrorCode, NotificationPayload } from "@carina/shared";
import type { Env } from "../../../core/config/env.js";
import { EmailChannel } from "./email.channel.js";
import { MockChannel } from "./mock.channel.js";
import { WebhookChannel } from "./webhook.channel.js";

/** Resultado de um envio: entregue, tentar de novo ou falha definitiva (com o código do erro). */
export type SendResult = {
  outcome: "sent" | "retry" | "fail";
  error?: DeliveryErrorCode;
  statusCode?: number;
};

/** Para onde vai a notificação: webhook (URL + segredo em claro) ou lista de e-mails. */
export type ChannelTarget =
  { kind: "webhook"; url: string; secret: string } | { kind: "email"; emails: string[] };

export interface NotificationChannel {
  send(target: ChannelTarget, payload: NotificationPayload): Promise<SendResult>;
}

export type ChannelsEnv = Pick<
  Env,
  | "NOTIFY_MODE"
  | "NOTIFY_ALLOW_PRIVATE_NETWORKS"
  | "SMTP_HOST"
  | "SMTP_PORT"
  | "SMTP_SECURE"
  | "SMTP_USER"
  | "SMTP_PASSWORD"
  | "SMTP_FROM"
>;

/** Canais conforme `NOTIFY_MODE`: em `mock`, os dois são o mesmo coletor `MockChannel`. */
export function createChannels(env: ChannelsEnv): {
  webhook: NotificationChannel;
  email: NotificationChannel;
} {
  if (env.NOTIFY_MODE === "mock") {
    const mock = new MockChannel();
    return { webhook: mock, email: mock };
  }
  return {
    webhook: new WebhookChannel({ allowPrivate: env.NOTIFY_ALLOW_PRIVATE_NETWORKS }),
    email: new EmailChannel({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      user: env.SMTP_USER,
      password: env.SMTP_PASSWORD,
      from: env.SMTP_FROM,
    }),
  };
}
