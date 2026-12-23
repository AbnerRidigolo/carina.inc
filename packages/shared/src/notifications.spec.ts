import { describe, expect, it } from "vitest";
import { StreamEventSchema } from "./ingestion.js";
import {
  DeliveryErrorCodeSchema,
  DestinationCreateSchema,
  DestinationPatchSchema,
  DestinationSchema,
  NotificationDeliveryTypeSchema,
  NotificationEventDataSchema,
  NotificationPayloadSchema,
} from "./notifications.js";

const base = {
  eventId: "3f2b8c1e-5d4a-4b7e-9c1a-2e6f8a0b1c3d",
  tenantId: "ten1",
  clientId: "c1",
  type: "notification",
  occurredAt: "2026-11-27T10:00:00.000Z",
};
const alert = {
  id: "3f2b8c1e-5d4a-4b7e-9c1a-2e6f8a0b1c3d",
  assetCode: "PETR4",
  direction: "up",
  changePct: "5.10",
  price: "38.50",
  tradingDay: "2026-11-27",
  createdAt: "2026-11-27T10:00:00.000Z",
};
const aop = {
  aopId: "3f2b8c1e-5d4a-4b7e-9c1a-2e6f8a0b1c3d",
  fireAt: "2026-11-27T10:00:00.000Z",
  trigger: "schedule",
  ok: 2,
  failed: 0,
  skipped: 1,
};
const stream = (e: Record<string, unknown>) => StreamEventSchema.safeParse({ ...base, ...e });

describe("evento notification no stream", () => {
  it("aceita os três kinds com o data certo", () => {
    expect(stream({ kind: "monitor.alert", data: { alert } }).success).toBe(true);
    expect(stream({ kind: "aop.finished", clientId: "", data: aop }).success).toBe(true);
    expect(stream({ kind: "action.executed", data: { action: "create_alert" } }).success).toBe(
      true,
    );
  });

  it("mantém kind e data no topo do evento", () => {
    const r = stream({ kind: "action.executed", data: { action: "create_alert" } });
    expect(r.success && r.data).toMatchObject({
      kind: "action.executed",
      data: { action: "create_alert" },
    });
  });

  it("recusa kind + text do formato antigo", () => {
    expect(stream({ kind: "info", text: "x" }).success).toBe(false);
    expect(stream({ kind: "action.executed", text: "x" }).success).toBe(false);
  });

  it("recusa ping no stream", () => {
    expect(stream({ kind: "ping", data: {} }).success).toBe(false);
    expect(NotificationEventDataSchema.safeParse({ kind: "ping", data: {} }).success).toBe(false);
    expect(NotificationDeliveryTypeSchema.safeParse("ping").success).toBe(true);
  });

  it("recusa data de outro kind, contagens negativas e occurredAt ausente", () => {
    expect(stream({ kind: "aop.finished", clientId: "", data: { action: "x" } }).success).toBe(
      false,
    );
    expect(stream({ kind: "aop.finished", clientId: "", data: { ...aop, ok: -1 } }).success).toBe(
      false,
    );
    expect(stream({ kind: "aop.finished", clientId: "", data: { ...aop, ok: 1.5 } }).success).toBe(
      false,
    );
    expect(
      StreamEventSchema.safeParse({
        ...base,
        occurredAt: undefined,
        kind: "action.executed",
        data: { action: "a" },
      }).success,
    ).toBe(false);
  });

  it("clientId vazio só para aop.finished", () => {
    expect(stream({ kind: "action.executed", clientId: "", data: { action: "a" } }).success).toBe(
      false,
    );
    expect(stream({ kind: "monitor.alert", clientId: "", data: { alert } }).success).toBe(false);
    expect(stream({ kind: "aop.finished", clientId: "c1", data: aop }).success).toBe(false);
  });
});

describe("DestinationCreateSchema", () => {
  const wh = {
    kind: "webhook",
    name: "n",
    url: "https://example.com/hook",
    events: ["monitor.alert"],
  };
  const em = { kind: "email", name: "n", emails: ["a@b.com"], events: ["aop.finished"] };

  it("webhook exige url https/http, ≤ 2048, sem usuário:senha", () => {
    expect(DestinationCreateSchema.safeParse(wh).success).toBe(true);
    expect(DestinationCreateSchema.safeParse({ ...wh, url: "http://example.com/x" }).success).toBe(
      true,
    );
    expect(DestinationCreateSchema.safeParse({ ...wh, url: "ftp://example.com/x" }).success).toBe(
      false,
    );
    expect(
      DestinationCreateSchema.safeParse({ ...wh, url: "https://u:p@example.com/" }).success,
    ).toBe(false);
    expect(
      DestinationCreateSchema.safeParse({ ...wh, url: "https://u@example.com/" }).success,
    ).toBe(false);
    expect(DestinationCreateSchema.safeParse({ ...wh, url: "não é url" }).success).toBe(false);
    const longo = `https://example.com/${"a".repeat(2048)}`;
    expect(DestinationCreateSchema.safeParse({ ...wh, url: longo }).success).toBe(false);
    const limite = `https://example.com/${"a".repeat(2048 - 20)}`;
    expect(limite).toHaveLength(2048);
    expect(DestinationCreateSchema.safeParse({ ...wh, url: limite }).success).toBe(true);
  });

  it("url com espaços nas pontas é aparada (e a checagem de usuário:senha vale do mesmo jeito)", () => {
    const parsed = DestinationCreateSchema.parse({ ...wh, url: "  https://example.com/hook\n" });
    expect(parsed.kind === "webhook" && parsed.url).toBe("https://example.com/hook");
    expect(
      DestinationCreateSchema.safeParse({ ...wh, url: " https://u:p@example.com/" }).success,
    ).toBe(false);
  });

  it("email exige 1..5 endereços válidos", () => {
    expect(DestinationCreateSchema.safeParse(em).success).toBe(true);
    expect(DestinationCreateSchema.safeParse({ ...em, emails: [] }).success).toBe(false);
    expect(DestinationCreateSchema.safeParse({ ...em, emails: ["x"] }).success).toBe(false);
    const cinco = ["a", "b", "c", "d", "e"].map((x) => `${x}@b.com`);
    expect(DestinationCreateSchema.safeParse({ ...em, emails: cinco }).success).toBe(true);
    expect(
      DestinationCreateSchema.safeParse({ ...em, emails: [...cinco, "f@b.com"] }).success,
    ).toBe(false);
  });

  it("events 1..3 sem repetição", () => {
    expect(DestinationCreateSchema.safeParse({ ...wh, events: [] }).success).toBe(false);
    expect(
      DestinationCreateSchema.safeParse({ ...wh, events: ["monitor.alert", "monitor.alert"] })
        .success,
    ).toBe(false);
    expect(
      DestinationCreateSchema.safeParse({
        ...wh,
        events: ["monitor.alert", "aop.finished", "action.executed"],
      }).success,
    ).toBe(true);
    expect(DestinationCreateSchema.safeParse({ ...wh, events: ["ping"] }).success).toBe(false);
  });

  it("name 1..120", () => {
    expect(DestinationCreateSchema.safeParse({ ...wh, name: "" }).success).toBe(false);
    expect(DestinationCreateSchema.safeParse({ ...wh, name: "a".repeat(120) }).success).toBe(true);
    expect(DestinationCreateSchema.safeParse({ ...wh, name: "a".repeat(121) }).success).toBe(false);
  });

  it("webhook não aceita emails e e-mail não aceita url (sem campos do outro tipo)", () => {
    expect(
      DestinationCreateSchema.safeParse({ kind: "webhook", name: "n", events: ["monitor.alert"] })
        .success,
    ).toBe(false);
    expect(
      DestinationCreateSchema.safeParse({ kind: "email", name: "n", events: ["monitor.alert"] })
        .success,
    ).toBe(false);
  });
});

describe("DestinationPatchSchema", () => {
  it("patch vazio → erro", () => {
    expect(DestinationPatchSchema.safeParse({}).success).toBe(false);
    expect(DestinationPatchSchema.safeParse({ enabled: false }).success).toBe(true);
    expect(DestinationPatchSchema.safeParse({ events: ["aop.finished"] }).success).toBe(true);
    expect(DestinationPatchSchema.safeParse({ name: "" }).success).toBe(false);
  });
});

describe("DestinationSchema", () => {
  it("não tem campo secret", () => {
    expect(Object.keys(DestinationSchema.shape)).not.toContain("secret");
    const r = DestinationSchema.safeParse({
      id: "3f2b8c1e-5d4a-4b7e-9c1a-2e6f8a0b1c3d",
      kind: "webhook",
      name: "n",
      url: "https://example.com/x",
      emails: null,
      phone: null,
      events: ["monitor.alert"],
      enabled: true,
      createdAt: "2026-11-27T10:00:00.000Z",
      secret: "whsec_x",
    });
    expect(r.success && "secret" in r.data).toBe(false);
  });
});

describe("NotificationPayloadSchema", () => {
  const pb = {
    eventId: "3f2b8c1e-5d4a-4b7e-9c1a-2e6f8a0b1c3d",
    occurredAt: "2026-11-27T10:00:00.000Z",
    clientExternalId: "ext-1",
  };
  const p = (e: Record<string, unknown>) => NotificationPayloadSchema.safeParse({ ...pb, ...e });

  it("aceita os quatro tipos com o data certo", () => {
    expect(p({ type: "monitor.alert", data: { alert } }).success).toBe(true);
    expect(p({ type: "aop.finished", data: aop }).success).toBe(true);
    expect(p({ type: "action.executed", data: { action: "create_alert" } }).success).toBe(true);
    expect(p({ type: "ping", data: {} }).success).toBe(true);
  });

  it("recusa data inválido ou de outro tipo", () => {
    expect(p({ type: "monitor.alert", data: { alert: "lixo" } }).success).toBe(false);
    expect(p({ type: "aop.finished", data: {} }).success).toBe(false);
    expect(p({ type: "action.executed", data: aop }).success).toBe(false);
    expect(p({ type: "ping", data: { x: 1 } }).success).toBe(false);
  });

  it("aceita clientExternalId nulo ou string", () => {
    expect(p({ type: "ping", data: {}, clientExternalId: null }).success).toBe(true);
    expect(p({ type: "ping", data: {}, clientExternalId: "x" }).success).toBe(true);
    expect(p({ type: "ping", data: {}, clientExternalId: 1 }).success).toBe(false);
  });

  it("não devolve tenantId", () => {
    const r = p({ type: "ping", data: {}, tenantId: "ten1" });
    expect(r.success && "tenantId" in r.data).toBe(false);
  });
});

describe("destino whatsapp", () => {
  const base = {
    kind: "whatsapp",
    name: "Plantão",
    phone: "+5511988887777",
    optIn: true,
    events: ["monitor.alert"],
  };

  it("aceita um número E.164 com opt-in declarado", () => {
    expect(DestinationCreateSchema.parse(base)).toEqual(base);
  });

  it.each([
    ["sem +", "5511988887777"],
    ["com máscara", "+55 (11) 98888-7777"],
    ["curto demais", "+5511988"],
    ["longo demais", "+5511988887777000"],
    ["código de país com zero", "+0511988887777"],
    ["quebra de linha no fim", "+5511988887777\n"],
  ])("recusa número %s", (_nome, phone) => {
    expect(DestinationCreateSchema.safeParse({ ...base, phone }).success).toBe(false);
  });

  it("recusa lista de números e opt-in ausente, falso ou em texto", () => {
    expect(DestinationCreateSchema.safeParse({ ...base, phone: [base.phone] }).success).toBe(false);
    for (const optIn of [undefined, false, "true"]) {
      expect(DestinationCreateSchema.safeParse({ ...base, optIn }).success).toBe(false);
    }
  });

  it("os códigos de erro novos fazem parte do contrato", () => {
    for (const c of ["provider_auth", "template_rejected", "recipient_rejected", "daily_limit"]) {
      expect(DeliveryErrorCodeSchema.safeParse(c).success).toBe(true);
    }
  });
});
