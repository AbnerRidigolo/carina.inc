import { describe, expect, it } from "vitest";
import { createChannels } from "./channel.js";
import { EmailChannel } from "./email.channel.js";
import { alertPayload } from "../../../../test/fixtures/notifications/payloads.js";
import { MockChannel } from "./mock.channel.js";
import { WebhookChannel } from "./webhook.channel.js";

const base = {
  NOTIFY_ALLOW_PRIVATE_NETWORKS: false,
  SMTP_HOST: undefined,
  SMTP_PORT: 587,
  SMTP_SECURE: false,
  SMTP_USER: undefined,
  SMTP_PASSWORD: undefined,
  SMTP_FROM: undefined,
};

describe("createChannels", () => {
  it("mock: webhook e e-mail são o mesmo MockChannel", () => {
    const channels = createChannels({ ...base, NOTIFY_MODE: "mock" });
    expect(channels.webhook).toBeInstanceOf(MockChannel);
    expect(channels.email).toBe(channels.webhook);
  });

  it("live: canais reais", () => {
    const channels = createChannels({ ...base, NOTIFY_MODE: "live" });
    expect(channels.webhook).toBeInstanceOf(WebhookChannel);
    expect(channels.email).toBeInstanceOf(EmailChannel);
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
