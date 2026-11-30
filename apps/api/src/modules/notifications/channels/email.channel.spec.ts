import { describe, expect, it } from "vitest";
import { alertPayload } from "../../../../test/fixtures/notifications/payloads.js";
import { EmailChannel, type MailMessage, type MailTransport } from "./email.channel.js";

/** Transporte falso do nodemailer: guarda as mensagens ou lança o erro dado. */
function fakeTransport(error?: Error): MailTransport & { messages: MailMessage[] } {
  const messages: MailMessage[] = [];
  return {
    messages,
    sendMail(message) {
      if (error !== undefined) return Promise.reject(error);
      messages.push(message);
      return Promise.resolve({ accepted: message.to });
    },
  };
}

const smtpError = (responseCode: number) =>
  Object.assign(new Error("smtp"), { code: "EENVELOPE", responseCode });

const config = {
  host: "smtp.example.com",
  port: 587,
  secure: false,
  from: "CARINA <no-reply@carina.inc>",
};
const target = { kind: "email" as const, emails: ["a@x.com", "b@y.com"] };

describe("EmailChannel", () => {
  it("envia a todos os endereços em To, From = SMTP_FROM, assunto `CARINA — …`", async () => {
    const transport = fakeTransport();
    const channel = new EmailChannel({ ...config, transport });
    expect(await channel.send(target, alertPayload)).toEqual({ outcome: "sent" });
    expect(transport.messages).toHaveLength(1);
    const [msg] = transport.messages;
    expect(msg?.to).toEqual(["a@x.com", "b@y.com"]);
    expect(msg?.from).toBe("CARINA <no-reply@carina.inc>");
    expect(msg?.subject.startsWith("CARINA — ")).toBe(true);
    expect(msg?.text).toContain("PETR4");
  });

  it("sem SMTP_HOST → fail/config_missing", async () => {
    const transport = fakeTransport();
    const channel = new EmailChannel({ ...config, host: undefined, transport });
    expect(await channel.send(target, alertPayload)).toEqual({
      outcome: "fail",
      error: "config_missing",
    });
    expect(transport.messages).toHaveLength(0);
  });

  it("erro SMTP 421 → retry/smtp_error", async () => {
    const channel = new EmailChannel({ ...config, transport: fakeTransport(smtpError(421)) });
    expect(await channel.send(target, alertPayload)).toEqual({
      outcome: "retry",
      error: "smtp_error",
    });
  });

  it("erro SMTP 550 → fail/smtp_error", async () => {
    const channel = new EmailChannel({ ...config, transport: fakeTransport(smtpError(550)) });
    expect(await channel.send(target, alertPayload)).toEqual({
      outcome: "fail",
      error: "smtp_error",
    });
  });

  it("erro de conexão sem código SMTP → retry/smtp_error", async () => {
    const err = Object.assign(new Error("conexão"), { code: "ECONNECTION" });
    const channel = new EmailChannel({ ...config, transport: fakeTransport(err) });
    expect(await channel.send(target, alertPayload)).toEqual({
      outcome: "retry",
      error: "smtp_error",
    });
  });
});

describe("createSmtpTransport (opções do nodemailer)", () => {
  it("exige STARTTLS quando há usuário e não usa TLS implícito", async () => {
    const { smtpOptions } = await import("./email.channel.js");
    expect(smtpOptions({ ...config, user: "u", password: "p" })).toMatchObject({
      host: "smtp.example.com",
      port: 587,
      secure: false,
      requireTLS: true,
      auth: { user: "u", pass: "p" },
    });
    expect(smtpOptions(config)).toMatchObject({ requireTLS: false });
    expect(smtpOptions(config)).not.toHaveProperty("auth");
  });
});
