import { describe, expect, it } from "vitest";
import { createChannels } from "./channel.js";
import { EmailChannel } from "./email.channel.js";
import { alertPayload } from "../../../../test/fixtures/notifications/payloads.js";
import { MockChannel } from "./mock.channel.js";
import { WebhookChannel } from "./webhook.channel.js";
import { WhatsAppChannel } from "./whatsapp.channel.js";

const base = {
  NOTIFY_ALLOW_PRIVATE_NETWORKS: false,
  SMTP_HOST: undefined,
  SMTP_PORT: 587,
  SMTP_SECURE: false,
  SMTP_USER: undefined,
  SMTP_PASSWORD: undefined,
  SMTP_FROM: undefined,
  WHATSAPP_TOKEN: undefined,
  WHATSAPP_PHONE_NUMBER_ID: undefined,
  WHATSAPP_BASE_URL: "https://graph.facebook.com/v25.0",
  WHATSAPP_TEMPLATE_PREFIX: "carina_",
};

describe("createChannels", () => {
  it("mock: os três canais são o mesmo MockChannel", () => {
    const channels = createChannels({ ...base, NOTIFY_MODE: "mock" });
    expect(channels.webhook).toBeInstanceOf(MockChannel);
    expect(channels.email).toBe(channels.webhook);
    expect(channels.whatsapp).toBe(channels.webhook);
  });

  it("live: canais reais", () => {
    const channels = createChannels({ ...base, NOTIFY_MODE: "live" });
    expect(channels.webhook).toBeInstanceOf(WebhookChannel);
    expect(channels.email).toBeInstanceOf(EmailChannel);
    expect(channels.whatsapp).toBeInstanceOf(WhatsAppChannel);
  });
});

describe("MockChannel", () => {
  it("guarda o que recebe, responde sent e limpa com clear()", async () => {
    const mock = new MockChannel();
    const target = { kind: "email" as const, emails: ["a@x.com"] };
    expect(await mock.send(target, alertPayload)).toEqual({ outcome: "sent" });
    expect(mock.sent).toEqual([{ target, payload: alertPayload }]);
    mock.clear();
    expect(mock.sent).toEqual([]);
  });
});
