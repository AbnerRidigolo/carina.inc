import type { NotificationPayload } from "@carina/shared";
import { createTransport } from "nodemailer";
import type { ChannelTarget, NotificationChannel, SendResult } from "./channel.js";
import { renderEmail } from "./email-templates.js";

export type MailMessage = { from: string; to: string[]; subject: string; text: string };

/** O pedaço do transporte do nodemailer que usamos (injetável nos testes). */
export interface MailTransport {
  sendMail(message: MailMessage): Promise<unknown>;
}

export type SmtpConfig = {
  host: string | undefined;
  port: number;
  secure: boolean;
  user?: string | undefined;
  password?: string | undefined;
  from: string | undefined;
};

/** Opções do transporte SMTP: STARTTLS obrigatório quando há usuário (a senha nunca vai em claro). */
export function smtpOptions(config: SmtpConfig) {
  return {
    host: config.host,
    port: config.port,
    secure: config.secure,
    requireTLS: !config.secure && config.user !== undefined,
    ...(config.user !== undefined ? { auth: { user: config.user, pass: config.password } } : {}),
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  };
}

/**
 * E-mail via SMTP (`nodemailer`): uma mensagem por destino, todos os endereços em `To`. Resultado:
 * aceito → `sent`; código SMTP 4xx (transitório) → `retry`; 5xx (permanente) → `fail`; sem código
 * (conexão, timeout, TLS) → `retry`, todos com `smtp_error` (o código diz que foi o lado SMTP, não a
 * rede do receptor). Sem `SMTP_HOST` → `fail/config_missing`.
 */
export class EmailChannel implements NotificationChannel {
  private transport: MailTransport | undefined;

  constructor(private readonly config: SmtpConfig & { transport?: MailTransport }) {
    this.transport = config.transport;
  }

  async send(target: ChannelTarget, payload: NotificationPayload): Promise<SendResult> {
    if (target.kind !== "email") throw new TypeError("EmailChannel só envia para destino email");
    const { host, from } = this.config;
    if (host === undefined || from === undefined)
      return { outcome: "fail", error: "config_missing" };
    this.transport ??= createTransport(smtpOptions(this.config));
    const { subject, text } = renderEmail(payload);
    try {
      await this.transport.sendMail({ from, to: target.emails, subject, text });
      return { outcome: "sent" };
    } catch (err) {
      const code = (err as { responseCode?: unknown }).responseCode;
      if (typeof code === "number" && code >= 500) return { outcome: "fail", error: "smtp_error" };
      return { outcome: "retry", error: "smtp_error" };
    }
  }
}
