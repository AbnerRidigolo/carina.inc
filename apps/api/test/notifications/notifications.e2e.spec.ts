/**
 * Rotas /api/notifications/*: escopo `notifications:manage`, destinos por tenant (RLS), segredo do
 * webhook só na criação e na rotação, checagem de endereço na criação (422), limite de 10, PATCH só
 * de `enabled`/`events`/`name`, disparo de teste (`ping`, 202, 1 por minuto por destino → 409) e
 * listagem de entregas sem payload.
 *
 * Três apps: o principal com `NOTIFY_MODE=live` e `NOTIFY_ALLOW_PRIVATE_NETWORKS=true` (o receptor
 * local em 127.0.0.1 é aceito e o envio é de verdade, com a volta do NotificationJob chamada direto
 * pelo teste) e o `estrito`, com a checagem de endereço padrão (recusa endereço interno). Workers
 * desligados nos dois: nada consome o stream `notifications` nem roda o timer. O terceiro (`seam`,
 * no último bloco) liga o consumidor do grupo `notify` à mão (`job.start()`, timer de 1 h) para
 * provar a costura publicação → enfileiramento → envio.
 *
 * Redis: divide o DB de routes/route-scopes.e2e.spec.ts (SHARED_REDIS_DBS); nenhum dos dois
 * esvazia o DB nem consome grupos do `jobs`. Aqui só se usam o lock `notify:tick`, as chaves de
 * limite dos próprios tenants e o stream `notifications` (grupo `notify`, eventos só dos próprios
 * tenants).
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  DeliveryPageSchema,
  DestinationCreatedSchema,
  DestinationSchema,
  NotificationPayloadSchema,
  SecretRotatedSchema,
} from "@carina/shared";
import request from "supertest";
import type { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { REDIS } from "../../src/core/redis/redis.tokens.js";
import { StreamsService } from "../../src/core/redis/streams.service.js";
import { MockChannel } from "../../src/modules/notifications/channels/mock.channel.js";
import { WebhookChannel } from "../../src/modules/notifications/channels/webhook.channel.js";
import { NotificationJob } from "../../src/modules/notifications/notification.job.js";
import { NotificationsModule } from "../../src/modules/notifications/notifications.module.js";
import { NOTIFICATION_CHANNELS } from "../../src/modules/notifications/notifications.tokens.js";
import { alertPayload, aopPayload } from "../fixtures/notifications/payloads.js";
import { createTestApp, type SeededTenant, type TestApp } from "../setup/app.js";
import { migratorSql, must } from "../setup/db.js";
import { redisDbOf } from "../setup/redis-dbs.js";

const REDIS_DB = redisDbOf("notifications/notifications.e2e.spec.ts");
const BASE = "/api/notifications/destinations";
const DELIVERIES = "/api/notifications/deliveries";
const UNKNOWN_ID = "11111111-1111-4111-8111-111111111111";
const BLOCKED_DETAIL = "O host do webhook não resolve para um endereço público";

interface Received {
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
}

type Server_ = Parameters<typeof request>[0];

describe("Notificações E2E", () => {
  let t: TestApp;
  let strict: TestApp;
  let A: SeededTenant;
  let B: SeededTenant;
  let server: Server_;
  let strictServer: Server_;
  let receiver: Server;
  let receiverUrl: string;
  let receiverBase: string;
  const received: Received[] = [];

  beforeAll(async () => {
    receiver = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push({
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        if (req.url?.endsWith("/messages") === true) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ messages: [{ id: "wamid.e2e" }] }));
        } else {
          res.writeHead(204).end();
        }
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
    receiverBase = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}`;
    receiverUrl = `${receiverBase}/hook`;
    t = await createTestApp({
      imports: [NotificationsModule],
      redisDb: REDIS_DB,
      env: {
        NOTIFY_MODE: "live",
        NOTIFY_ALLOW_PRIVATE_NETWORKS: "true",
        // `live` recusa as chaves públicas (dev e demo): uma própria, só deste teste.
        NOTIFICATIONS_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
        WHATSAPP_TOKEN: "token-de-teste",
        WHATSAPP_PHONE_NUMBER_ID: "1055",
        WHATSAPP_BASE_URL: receiverBase,
      },
    });
    strict = await createTestApp({ imports: [NotificationsModule], redisDb: REDIS_DB });
    server = t.app.getHttpServer() as Server_;
    strictServer = strict.app.getHttpServer() as Server_;
    A = await t.seedTenant({ name: "Notificações A" });
    B = await t.seedTenant({ name: "Notificações B" });
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
    await strict?.close();
    await t?.close();
  });

  const auth = (k?: string): Record<string, string> => (k ? { Authorization: `Bearer ${k}` } : {});
  const get = (path: string, k?: string) => request(server).get(path).set(auth(k));
  const post = (path: string, body: unknown, k?: string, s: Server_ = server) =>
    request(s)
      .post(path)
      .set(auth(k))
      .send(body as object);
  const patch = (path: string, body: unknown, k?: string) =>
    request(server)
      .patch(path)
      .set(auth(k))
      .send(body as object);
  const del = (path: string, k?: string) => request(server).delete(path).set(auth(k));

  const webhook = (url = receiverUrl, events = ["monitor.alert"]) => ({
    kind: "webhook",
    name: "Sistema interno",
    url,
    events,
  });
  const email = (events = ["aop.finished"]) => ({
    kind: "email",
    name: "Equipe",
    emails: ["ops@example.com", "risco@example.com"],
    events,
  });
  const create = async (T: SeededTenant, body: object) =>
    DestinationCreatedSchema.parse((await post(BASE, body, T.keys.notify).expect(201)).body);
  const typeOf = (res: request.Response) => (res.body as { type: string }).type;

  it("sem notifications:manage → 403 problem+json; sem chave → 401", async () => {
    const res = await get(BASE, A.keys.aops);
    expect(res.status).toBe(403);
    expect(res.headers["content-type"]).toContain("application/problem+json");
    await post(BASE, email(), A.keys.ingest).expect(403);
    await get(`${BASE}/${UNKNOWN_ID}`, A.keys.chat).expect(403);
    await patch(`${BASE}/${UNKNOWN_ID}`, { enabled: false }, A.keys.aops).expect(403);
    await del(`${BASE}/${UNKNOWN_ID}`, A.keys.aops).expect(403);
    await post(`${BASE}/${UNKNOWN_ID}/rotate-secret`, {}, A.keys.aops).expect(403);
    await post(`${BASE}/${UNKNOWN_ID}/test`, {}, A.keys.aops).expect(403);
    await get(DELIVERIES, A.keys.aops).expect(403);
    await get(BASE).expect(401);
  });

  it("cria webhook (201) com `secret`; GET e lista não devolvem o segredo", async () => {
    const created = await create(A, webhook());
    expect(created.kind).toBe("webhook");
    expect(created.url).toBe(receiverUrl);
    expect(created.emails).toBeNull();
    expect(created.events).toEqual(["monitor.alert"]);
    expect(created.enabled).toBe(true);
    expect(must(created.secret)).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);

    const read = await get(`${BASE}/${created.id}`, A.keys.notify).expect(200);
    expect(read.body).not.toHaveProperty("secret");
    expect({ ...DestinationSchema.parse(read.body), secret: created.secret }).toEqual(created);

    const listed = (await get(BASE, A.keys.notify).expect(200)).body as Record<string, unknown>[];
    const mine = listed.find((d) => d.id === created.id);
    expect(mine).toBeDefined();
    expect(mine).not.toHaveProperty("secret");
    expect(JSON.stringify(listed)).not.toContain(must(created.secret));
  });

  it("URL com espaço na frente → 201 com a URL normalizada (nunca 500 pelo CHECK do banco)", async () => {
    const C = await t.seedTenant({ name: "Notificações URL com espaço" });
    const res = await post(BASE, webhook(` ${receiverUrl}`), C.keys.notify);
    expect(res.status).toBe(201);
    expect((res.body as { url: string }).url).toBe(receiverUrl);
    // No modo estrito (sem redes privadas), o mesmo formato dá 422, nunca 500.
    const strictRes = await post(
      BASE,
      webhook(" https://example.com/hook"),
      C.keys.notify,
      strictServer,
    );
    expect([201, 422]).toContain(strictRes.status);
  });

  it("cria email (201) sem `secret`", async () => {
    const created = await create(A, email());
    expect(created.kind).toBe("email");
    expect(created.url).toBeNull();
    expect(created.emails).toEqual(["ops@example.com", "risco@example.com"]);
    expect(created).not.toHaveProperty("secret");
  });

  it("corpo inválido → 422 (kind desconhecido, URL com credencial, e-mails demais)", async () => {
    await post(BASE, { ...email(), kind: "sms" }, A.keys.notify).expect(422);
    await post(BASE, webhook("https://u:p@example.com/x"), A.keys.notify).expect(422);
    await post(
      BASE,
      { ...email(), emails: ["a@x.com", "b@x.com", "c@x.com", "d@x.com", "e@x.com", "f@x.com"] },
      A.keys.notify,
    ).expect(422);
  });

  it("URL que resolve para endereço interno → 422 com mensagem fixa (sem NOTIFY_ALLOW_PRIVATE_NETWORKS)", async () => {
    const C = await strict.seedTenant({ name: "Notificações estrito" });
    for (const url of [
      "http://127.0.0.1:9/hook",
      "http://localhost:9/hook",
      "http://[::1]:9/hook",
      "http://169.254.169.254/latest/meta-data",
      "http://10.0.0.1/hook",
    ]) {
      const res = await post(BASE, webhook(url), C.keys.notify, strictServer);
      expect(res.status, url).toBe(422);
      expect((res.body as { detail: string }).detail, url).toBe(BLOCKED_DETAIL);
    }
    // Erro de DNS também é 422 (nunca 500), com a mesma mensagem fixa.
    const dns = await post(
      BASE,
      webhook("http://nao-existe.invalid/hook"),
      C.keys.notify,
      strictServer,
    );
    expect(dns.status).toBe(422);
    expect((dns.body as { detail: string }).detail).toBe(BLOCKED_DETAIL);
    // Nada foi gravado.
    const listed = (await request(strictServer).get(BASE).set(auth(C.keys.notify)).expect(200))
      .body as unknown[];
    expect(listed).toEqual([]);
  });

  it("11º destino do tenant → 422", async () => {
    const C = await t.seedTenant({ name: "Notificações limite" });
    for (let i = 0; i < 10; i++) await create(C, email());
    const res = await post(BASE, email(), C.keys.notify).expect(422);
    expect(typeOf(res)).toMatch(/\/validation_error$/);
  });

  it("PATCH muda events/enabled/name; url, emails, kind, chave desconhecida ou vazio → 422", async () => {
    const created = await create(A, webhook());
    const res = await patch(
      `${BASE}/${created.id}`,
      { enabled: false, events: ["aop.finished", "action.executed"], name: "Outro nome" },
      A.keys.notify,
    ).expect(200);
    const updated = DestinationSchema.parse(res.body);
    expect(updated).toMatchObject({
      id: created.id,
      enabled: false,
      events: ["aop.finished", "action.executed"],
      name: "Outro nome",
      url: receiverUrl,
    });
    expect(res.body).not.toHaveProperty("secret");
    const only = DestinationSchema.parse(
      (await patch(`${BASE}/${created.id}`, { enabled: true }, A.keys.notify).expect(200)).body,
    );
    expect(only).toMatchObject({ enabled: true, name: "Outro nome" });

    for (const body of [
      { url: "https://example.com/outro" },
      { emails: ["x@example.com"] },
      { kind: "email" },
      { name: "ok", foo: 1 },
      {},
      { events: [] },
      { events: ["ping"] },
    ]) {
      const bad = await patch(`${BASE}/${created.id}`, body, A.keys.notify);
      expect(bad.status, JSON.stringify(body)).toBe(422);
    }
    const after = DestinationSchema.parse(
      (await get(`${BASE}/${created.id}`, A.keys.notify).expect(200)).body,
    );
    expect(after.url).toBe(receiverUrl);
  });

  it("DELETE → 204, o destino some e as entregas dele também", async () => {
    const created = await create(A, email());
    await post(`${BASE}/${created.id}/test`, {}, A.keys.notify).expect(202);
    const before = DeliveryPageSchema.parse(
      (await get(`${DELIVERIES}?destinationId=${created.id}`, A.keys.notify).expect(200)).body,
    );
    expect(before.items).toHaveLength(1);

    await del(`${BASE}/${created.id}`, A.keys.notify).expect(204);
    await get(`${BASE}/${created.id}`, A.keys.notify).expect(404);
    await del(`${BASE}/${created.id}`, A.keys.notify).expect(404);
    const [left] = await migratorSql<{ n: number }>(
      `SELECT count(*)::int AS n FROM notification_delivery WHERE destination_id = $1`,
      [created.id],
      { tenantId: A.tenantId },
    );
    expect(must(left).n).toBe(0);
  });

  it("rotate-secret devolve outro segredo (e nenhum GET o mostra); em email → 422", async () => {
    const created = await create(A, webhook());
    const rotated = SecretRotatedSchema.parse(
      (await post(`${BASE}/${created.id}/rotate-secret`, {}, A.keys.notify).expect(200)).body,
    );
    expect(rotated.secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(rotated.secret).not.toBe(created.secret);
    const read = await get(`${BASE}/${created.id}`, A.keys.notify).expect(200);
    expect(JSON.stringify(read.body)).not.toContain(rotated.secret);

    const mail = await create(A, email());
    const res = await post(`${BASE}/${mail.id}/rotate-secret`, {}, A.keys.notify).expect(422);
    expect(typeOf(res)).toMatch(/\/validation_error$/);
  });

  const whatsapp = {
    kind: "whatsapp",
    name: "Plantão",
    phone: "+5511988887777",
    optIn: true,
    events: ["monitor.alert"],
  };

  it("whatsapp: sem opt-in, com número fora do E.164 ou lista de números → 422", async () => {
    for (const body of [
      { ...whatsapp, optIn: undefined },
      { ...whatsapp, optIn: false },
      { ...whatsapp, phone: "11 98888-7777" },
      { ...whatsapp, phone: ["+5511988887777"] },
    ]) {
      const res = await post(BASE, body, B.keys.notify).expect(422);
      expect(typeOf(res)).toMatch(/\/validation_error$/);
    }
  });

  it("whatsapp: cria sem `secret`, o número não muda, rotate-secret → 422 e o test sai pelo template", async () => {
    const created = await create(B, whatsapp);
    expect(created).toMatchObject({ kind: "whatsapp", phone: whatsapp.phone, url: null });
    expect(created).not.toHaveProperty("secret");
    await patch(`${BASE}/${created.id}`, { phone: "+5511900000000" }, B.keys.notify).expect(422);
    await post(`${BASE}/${created.id}/rotate-secret`, {}, B.keys.notify).expect(422);

    received.length = 0;
    await post(`${BASE}/${created.id}/test`, {}, B.keys.notify).expect(202);
    await t.app.get(NotificationJob).runOnce({ onlyTenants: [B.tenantId] });
    expect(received).toHaveLength(1);
    const got = must(received[0]);
    expect(got.url).toBe("/1055/messages");
    expect(got.headers.authorization).toBe("Bearer token-de-teste");
    expect(JSON.parse(got.body)).toMatchObject({
      to: whatsapp.phone,
      type: "template",
      template: {
        name: "carina_teste",
        language: { code: "pt_BR" },
        components: [
          {
            type: "body",
            parameters: [{ type: "text", parameter_name: "destino", text: "Plantão" }],
          },
        ],
      },
    });
    const page = DeliveryPageSchema.parse(
      (await get(`${DELIVERIES}?destinationId=${created.id}`, B.keys.notify).expect(200)).body,
    );
    expect(must(page.items[0])).toMatchObject({ status: "sent", lastStatusCode: 200 });
  });

  it("destino de outro tenant (ou id malformado) → 404 em todas as rotas", async () => {
    const created = await create(A, webhook());
    for (const id of [created.id, UNKNOWN_ID, "nao-e-uuid"]) {
      await get(`${BASE}/${id}`, B.keys.notify).expect(404);
      await patch(`${BASE}/${id}`, { enabled: false }, B.keys.notify).expect(404);
      await post(`${BASE}/${id}/rotate-secret`, {}, B.keys.notify).expect(404);
      await post(`${BASE}/${id}/test`, {}, B.keys.notify).expect(404);
      await del(`${BASE}/${id}`, B.keys.notify).expect(404);
    }
    const listed = (await get(BASE, B.keys.notify).expect(200)).body as { id: string }[];
    expect(listed.map((d) => d.id)).not.toContain(created.id);
    const page = DeliveryPageSchema.parse(
      (await get(`${DELIVERIES}?destinationId=${created.id}`, B.keys.notify).expect(200)).body,
    );
    expect(page.items).toEqual([]);
    // Continua intacto para o dono.
    const mine = DestinationSchema.parse(
      (await get(`${BASE}/${created.id}`, A.keys.notify).expect(200)).body,
    );
    expect(mine.enabled).toBe(true);
  });

  it("test → 202 e o receptor local recebe o ping com assinatura válida pelo segredo da criação", async () => {
    // Assina outro tipo: o teste vai mesmo para destino que não assina `ping`.
    const created = await create(A, webhook(receiverUrl, ["aop.finished"]));
    const secret = must(created.secret);
    received.length = 0;
    await post(`${BASE}/${created.id}/test`, {}, A.keys.notify).expect(202);

    const tick = await t.app.get(NotificationJob).runOnce({ onlyTenants: [A.tenantId] });
    expect(tick.sent).toBeGreaterThanOrEqual(1);
    expect(received).toHaveLength(1);
    const got = must(received[0]);
    const ts = String(got.headers["x-carina-timestamp"]);
    expect(ts).toMatch(/^\d+$/);
    expect(Math.abs(Date.now() / 1000 - Number(ts))).toBeLessThan(300);
    const expected = createHmac("sha256", secret).update(`${ts}.${got.body}`).digest("hex");
    expect(got.headers["x-carina-signature"]).toBe(`v1=${expected}`);

    const payload = NotificationPayloadSchema.parse(JSON.parse(got.body));
    expect(payload).toMatchObject({ type: "ping", clientExternalId: null, data: {} });
    expect(got.headers["x-carina-event-id"]).toBe(payload.eventId);
    expect(got.body).not.toContain("tenantId");

    const page = DeliveryPageSchema.parse(
      (await get(`${DELIVERIES}?destinationId=${created.id}`, A.keys.notify).expect(200)).body,
    );
    expect(page.items).toHaveLength(1);
    expect(must(page.items[0])).toMatchObject({
      destinationId: created.id,
      eventId: payload.eventId,
      eventType: "ping",
      status: "sent",
      attempts: 1,
      lastError: null,
      lastStatusCode: 204,
    });
  });

  it("segundo test no mesmo minuto → 409 `test_too_soon` com Retry-After", async () => {
    const created = await create(A, email());
    await post(`${BASE}/${created.id}/test`, {}, A.keys.notify).expect(202);
    const again = await post(`${BASE}/${created.id}/test`, {}, A.keys.notify);
    expect(again.status).toBe(409);
    expect(again.headers["content-type"]).toContain("application/problem+json");
    expect(typeOf(again)).toMatch(/\/test_too_soon$/);
    const retryAfter = Number(again.headers["retry-after"]);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    // O limite é por destino: outro destino do mesmo tenant testa normalmente.
    const other = await create(A, email());
    await post(`${BASE}/${other.id}/test`, {}, A.keys.notify).expect(202);
    // Um ping de mais de um minuto atrás não bloqueia.
    await migratorSql(
      `UPDATE notification_delivery SET created_at = now() - interval '61 seconds'
        WHERE destination_id = $1`,
      [created.id],
      { tenantId: A.tenantId },
    );
    await post(`${BASE}/${created.id}/test`, {}, A.keys.notify).expect(202);
  });

  it("listagem de entregas: sem payload, mais novas primeiro, filtro por destino e status, cursor", async () => {
    const C = await t.seedTenant({ name: "Notificações entregas" });
    const d1 = await create(C, email());
    const d2 = await create(C, email());
    const rows: [string, string, number][] = [
      [d1.id, "sent", 4],
      [d1.id, "failed", 3],
      [d1.id, "pending", 2],
      [d2.id, "failed", 1],
    ];
    for (const [destinationId, status, minutesAgo] of rows) {
      const eventId = randomUUID();
      await migratorSql(
        `INSERT INTO notification_delivery
           (tenant_id, destination_id, event_id, event_type, payload, status, last_error,
            sent_at, created_at)
         VALUES ($1, $2, $3, 'ping', $4::jsonb, $5,
                 CASE WHEN $5 = 'failed' THEN 'http_5xx' END,
                 CASE WHEN $5 = 'sent' THEN now() END,
                 now() - make_interval(mins => $6))`,
        [
          C.tenantId,
          destinationId,
          eventId,
          JSON.stringify({
            eventId,
            type: "ping",
            occurredAt: new Date().toISOString(),
            clientExternalId: null,
            data: {},
          }),
          status,
          minutesAgo,
        ],
        { tenantId: C.tenantId },
      );
    }

    const all = await get(DELIVERIES, C.keys.notify).expect(200);
    const page = DeliveryPageSchema.parse(all.body);
    expect(page.items).toHaveLength(4);
    expect(page.nextCursor).toBeNull();
    for (const item of all.body.items as Record<string, unknown>[]) {
      expect(item).not.toHaveProperty("payload");
    }
    expect(page.items.map((i) => i.status)).toEqual(["failed", "pending", "failed", "sent"]);

    const first = DeliveryPageSchema.parse(
      (await get(`${DELIVERIES}?destinationId=${d1.id}&limit=2`, C.keys.notify).expect(200)).body,
    );
    expect(first.items.map((i) => i.status)).toEqual(["pending", "failed"]);
    expect(first.nextCursor).not.toBeNull();
    const second = DeliveryPageSchema.parse(
      (
        await get(
          `${DELIVERIES}?destinationId=${d1.id}&limit=2&cursor=${must(first.nextCursor)}`,
          C.keys.notify,
        ).expect(200)
      ).body,
    );
    expect(second.items.map((i) => i.status)).toEqual(["sent"]);
    expect(second.nextCursor).toBeNull();

    const failed = DeliveryPageSchema.parse(
      (await get(`${DELIVERIES}?status=failed`, C.keys.notify).expect(200)).body,
    );
    expect(failed.items.map((i) => [i.destinationId, i.lastError])).toEqual([
      [d2.id, "http_5xx"],
      [d1.id, "http_5xx"],
    ]);

    await get(`${DELIVERIES}?limit=51`, C.keys.notify).expect(422);
    await get(`${DELIVERIES}?limit=0`, C.keys.notify).expect(422);
    await get(`${DELIVERIES}?status=lost`, C.keys.notify).expect(422);
    await get(`${DELIVERIES}?cursor=lixo!`, C.keys.notify).expect(422);
    // Outro tenant não enxerga nada disso.
    const fromA = DeliveryPageSchema.parse(
      (await get(`${DELIVERIES}?destinationId=${d1.id}`, A.keys.notify).expect(200)).body,
    );
    expect(fromA.items).toEqual([]);
  });

  /**
   * A costura real: o NotificationJob do app (consumidor do grupo `notify` com o StreamsService de
   * verdade, `startId: "$"`) recebe o que os produtores publicam em `notifications`, o
   * NotificationEnqueuer grava as entregas e a volta envia: webhook de verdade ao receptor local e
   * e-mail pelo MockChannel. O timer fica com 1 h (só a volta chamada pelo teste roda).
   */
  describe("costura stream → consumidor → volta de envio", () => {
    let seam: TestApp;
    let job: NotificationJob;
    let streams: StreamsService;
    const mail = new MockChannel();
    let hook: Server;
    let hookBase: string;
    const hooked: { path: string; body: string }[] = [];

    beforeAll(async () => {
      hook = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const path = req.url ?? "";
          hooked.push({ path, body: Buffer.concat(chunks).toString("utf8") });
          const status = path.startsWith("/500") ? 500 : path.startsWith("/410") ? 410 : 204;
          res.writeHead(status).end();
        });
      });
      await new Promise<void>((resolve) => hook.listen(0, "127.0.0.1", resolve));
      hookBase = `http://127.0.0.1:${String((hook.address() as AddressInfo).port)}`;
      seam = await createTestApp({
        imports: [NotificationsModule],
        redisDb: REDIS_DB,
        env: { NOTIFY_ALLOW_PRIVATE_NETWORKS: "true", NOTIFY_TICK_MS: "3600000" },
        overrides: [
          {
            token: NOTIFICATION_CHANNELS,
            useValue: {
              webhook: new WebhookChannel({ allowPrivate: true }),
              email: mail,
              whatsapp: mail,
            },
          },
        ],
      });
      job = seam.app.get(NotificationJob);
      streams = seam.app.get(StreamsService);
      const redis = seam.app.get<Redis>(REDIS);
      job.start();
      // O grupo nasce em `$`: só o que for publicado depois de ele existir é consumido.
      await vi.waitFor(
        async () => {
          const groups = (await redis.xinfo("GROUPS", "notifications")) as unknown[][];
          expect(groups.some((g) => g.includes("notify"))).toBe(true);
        },
        { timeout: 5000, interval: 50 },
      );
    });
    afterAll(async () => {
      await job?.stop();
      await seam?.close();
      await new Promise<void>((resolve) => hook.close(() => resolve()));
    });

    const seamPost = (body: unknown, k: string) =>
      request(seam.app.getHttpServer() as Server_)
        .post(BASE)
        .set(auth(k))
        .send(body as object);

    async function clientOf(tenantId: string, externalId: string): Promise<string> {
      const id = randomUUID();
      await migratorSql(
        `INSERT INTO client (id, tenant_id, external_id) VALUES ($1, $2, $3)`,
        [id, tenantId, externalId],
        { tenantId },
      );
      return id;
    }

    const rowsOf = (tenantId: string) =>
      migratorSql<{
        event_type: string;
        status: string;
        attempts: number;
        last_error: string | null;
        last_status_code: number | null;
        next_attempt_at: Date;
      }>(
        `SELECT event_type, status, attempts, last_error, last_status_code, next_attempt_at
           FROM notification_delivery ORDER BY created_at, id`,
        [],
        { tenantId },
      );

    /** Espera o consumidor gravar `n` entregas do tenant. */
    const enqueuedFor = (tenantId: string, n: number) =>
      vi.waitFor(async () => expect(await rowsOf(tenantId)).toHaveLength(n), {
        timeout: 5000,
        interval: 50,
      });

    it("monitor.alert e aop.finished publicados chegam ao webhook e ao e-mail", async () => {
      const T = await seam.seedTenant({ name: "Notificações costura" });
      const cli = await clientOf(T.tenantId, "cli-costura");
      await seamPost(webhook(`${hookBase}/ok`, ["monitor.alert"]), T.keys.notify).expect(201);
      await seamPost(email(["aop.finished"]), T.keys.notify).expect(201);
      const alertId = randomUUID();
      const aopId = randomUUID();
      await streams.publish("notifications", {
        eventId: alertId,
        type: "notification",
        tenantId: T.tenantId,
        clientId: cli,
        occurredAt: new Date().toISOString(),
        kind: "monitor.alert",
        data: alertPayload.data as { alert: never },
      });
      await streams.publish("notifications", {
        eventId: aopId,
        type: "notification",
        tenantId: T.tenantId,
        clientId: "",
        occurredAt: new Date().toISOString(),
        kind: "aop.finished",
        data: aopPayload.data as never,
      });
      await enqueuedFor(T.tenantId, 2);

      expect(await job.runOnce({ onlyTenants: [T.tenantId] })).toEqual({
        sent: 2,
        retried: 0,
        failed: 0,
        expired: 0,
      });
      const atHook = hooked.filter((h) => h.path === "/ok");
      expect(atHook).toHaveLength(1);
      expect(NotificationPayloadSchema.parse(JSON.parse(must(atHook[0]).body))).toMatchObject({
        eventId: alertId,
        type: "monitor.alert",
        clientExternalId: "cli-costura",
      });
      const atMail = mail.sent.filter((m) => m.payload.eventId === aopId);
      expect(atMail).toHaveLength(1);
      expect(must(atMail[0])).toMatchObject({
        target: { kind: "email", emails: ["ops@example.com", "risco@example.com"] },
        payload: { type: "aop.finished", clientExternalId: null },
      });
      for (const r of await rowsOf(T.tenantId)) {
        expect(r).toMatchObject({ status: "sent", attempts: 1, last_error: null });
      }
    });

    it("receptor responde 500 → pending, 1 tentativa, próxima em +1 min; 410 → failed/http_4xx", async () => {
      const T = await seam.seedTenant({ name: "Notificações costura erros" });
      const cli = await clientOf(T.tenantId, "cli-erros");
      await seamPost(webhook(`${hookBase}/500`, ["monitor.alert"]), T.keys.notify).expect(201);
      await seamPost(webhook(`${hookBase}/410`, ["monitor.alert"]), T.keys.notify).expect(201);
      await streams.publish("notifications", {
        eventId: randomUUID(),
        type: "notification",
        tenantId: T.tenantId,
        clientId: cli,
        occurredAt: new Date().toISOString(),
        kind: "monitor.alert",
        data: alertPayload.data as { alert: never },
      });
      await enqueuedFor(T.tenantId, 2);

      const before = Date.now();
      expect(await job.runOnce({ onlyTenants: [T.tenantId] })).toEqual({
        sent: 0,
        retried: 1,
        failed: 1,
        expired: 0,
      });
      const after = Date.now();
      const rows = await rowsOf(T.tenantId);
      const retried = rows.find((r) => r.last_status_code === 500);
      expect(retried).toMatchObject({ status: "pending", attempts: 1, last_error: "http_5xx" });
      const next = must(retried).next_attempt_at.getTime();
      expect(next).toBeGreaterThanOrEqual(before + 60_000 - 1000);
      expect(next).toBeLessThanOrEqual(after + 60_000 + 1000);
      expect(rows.find((r) => r.last_status_code === 410)).toMatchObject({
        status: "failed",
        attempts: 1,
        last_error: "http_4xx",
      });
    });
  });
});
