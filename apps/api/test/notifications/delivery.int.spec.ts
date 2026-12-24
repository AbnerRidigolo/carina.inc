/**
 * Notificações fim a fim no banco (spec §4.1, §4.2, §4.7): o NotificationEnqueuer (handler do
 * stream `notifications`, chamado direto) grava as entregas sob RLS e o NotificationJob (`runOnce`)
 * as reivindica e envia pelos canais (fakes: `MockChannel` ou roteiros). Postgres real como
 * carina_app (NOBYPASSRLS); o lock é um fake sempre livre (o LockService tem os próprios testes) e
 * o relógio é fixado em cada teste. O banco é compartilhado com os outros arquivos int: cada teste
 * usa tenants próprios e o job roda só neles (`onlyTenants`); o `purgeOld` (global) é espionado
 * aqui para não apagar as linhas antigas de notifications.int.spec.ts no meio do teste de lá.
 */
import { randomUUID } from "node:crypto";
import type { NotificationKind, NotificationPayload, StreamEvent } from "@carina/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEV_NOTIFICATIONS_KEY } from "../../src/core/config/env.js";
import { TenantContext } from "../../src/core/context/tenant-context.js";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { TenantPrismaService } from "../../src/core/database/tenant-prisma.service.js";
import type {
  ChannelTarget,
  NotificationChannel,
  SendResult,
} from "../../src/modules/notifications/channels/channel.js";
import { MockChannel } from "../../src/modules/notifications/channels/mock.channel.js";
import { NotificationEnqueuer } from "../../src/modules/notifications/notification-enqueuer.js";
import { NotificationJob } from "../../src/modules/notifications/notification.job.js";
import type { NotifyLogger } from "../../src/modules/notifications/notifications.tokens.js";
import {
  NotificationsRepository,
  type NewDestination,
} from "../../src/modules/notifications/notifications.repository.js";
import { createSecretBox } from "../../src/modules/notifications/secret-box.js";
import { alertPayload } from "../fixtures/notifications/payloads.js";
import { appUrl, migratorSql, must, withPgClient } from "../setup/db.js";

const box = createSecretBox(DEV_NOTIFICATIONS_KEY);
const SECRET = "whsec_segredo_do_teste";
const HOOK_URL = "https://hooks.example.com/carina/recebe?token=abc";
const EMAILS = ["mesa@example.com", "risco@example.com"];

interface DeliveryRow {
  id: string;
  destination_id: string;
  event_id: string;
  event_type: string;
  payload: Record<string, unknown>;
  status: string;
  attempts: number;
  last_error: string | null;
  last_status_code: number | null;
  next_attempt_at: Date;
  sent_at: Date | null;
}

describe("Notificações: enfileiramento pelo stream e envio no worker", () => {
  let prisma: PrismaService;
  let db: TenantPrismaService;
  let repo: NotificationsRepository;
  const logged: Record<string, unknown>[] = [];
  const logger: NotifyLogger = {
    info: (f) => logged.push(f),
    warn: (f) => logged.push(f),
    error: (f) => logged.push(f),
  };
  let enqueuer: NotificationEnqueuer;

  const inTx = <T>(tenantId: string, fn: Parameters<TenantPrismaService["tx"]>[0]) =>
    TenantContext.run({ tenantId }, () => db.tx(fn)) as Promise<T>;

  async function tenant(opts: { suspended?: boolean } = {}): Promise<string> {
    const id = randomUUID();
    await migratorSql(
      `INSERT INTO tenant (id, name, plan, suspended_at) VALUES ($1, 'Notif envio', 'essencial', $2)`,
      [id, opts.suspended ? new Date() : null],
    );
    return id;
  }

  async function client(tenantId: string, externalId: string): Promise<string> {
    const id = randomUUID();
    await migratorSql(
      `INSERT INTO client (id, tenant_id, external_id) VALUES ($1, $2, $3)`,
      [id, tenantId, externalId],
      { tenantId },
    );
    return id;
  }

  const webhook = (events: NotificationKind[] = ["monitor.alert"]): NewDestination => ({
    kind: "webhook",
    name: "ERP",
    url: HOOK_URL,
    secretSealed: box.seal(SECRET),
    events,
  });
  const email = (events: NotificationKind[] = ["monitor.alert"]): NewDestination => ({
    kind: "email",
    name: "Mesa",
    emails: EMAILS,
    events,
  });
  const PHONE = "+5511988887777";
  const whatsapp = (events: NotificationKind[] = ["monitor.alert"]): NewDestination => ({
    kind: "whatsapp",
    name: "Plantão",
    phone: PHONE,
    events,
  });
  const destination = (tenantId: string, input: NewDestination) =>
    inTx<{ id: string }>(tenantId, (tx) => repo.createDestination(tx, input));

  const alertEvent = (tenantId: string, clientId: string, eventId = randomUUID()): StreamEvent => ({
    eventId,
    type: "notification",
    tenantId,
    clientId,
    occurredAt: "2026-11-27T13:00:00.000Z",
    kind: "monitor.alert",
    data: alertPayload.data as { alert: never },
  });

  const deliveriesOf = (tenantId: string) =>
    migratorSql<DeliveryRow>(
      `SELECT id::text, destination_id::text, event_id::text, event_type, payload, status,
              attempts, last_error, last_status_code, next_attempt_at, sent_at
         FROM notification_delivery ORDER BY created_at, id`,
      [],
      { tenantId },
    );

  const ownerSql = (tenantId: string, sql: string, params: unknown[]) =>
    migratorSql(sql, params, { tenantId });

  /** Canal com roteiro: cada envio devolve o que `script` disser. */
  function scripted(
    script: (target: ChannelTarget, payload: NotificationPayload) => Promise<SendResult>,
  ): NotificationChannel & { send: ReturnType<typeof vi.fn> } {
    return { send: vi.fn(script) };
  }

  function makeJob(
    opts: {
      webhook?: NotificationChannel;
      email?: NotificationChannel;
      whatsapp?: NotificationChannel;
      dailyLimit?: number;
      sentSince?: NotificationsRepository["sentSince"];
      /** ordem fixa dos tenants vencidos (padrão: a do banco) */
      dueTenantIds?: () => Promise<string[]>;
    } = {},
  ) {
    const mock = new MockChannel();
    const channels = {
      webhook: opts.webhook ?? mock,
      email: opts.email ?? mock,
      whatsapp: opts.whatsapp ?? mock,
    };
    let nowMs = Date.now() + 1000;
    const purgeOld = vi.fn<(now: Date) => Promise<number>>(() => Promise.resolve(0));
    const facade = {
      dueTenantIds: opts.dueTenantIds ?? (() => repo.dueTenantIds()),
      expireStale: repo.expireStale.bind(repo),
      claimDue: repo.claimDue.bind(repo),
      complete: repo.complete.bind(repo),
      sentSince: opts.sentSince ?? repo.sentSince.bind(repo),
      purgeOld,
    };
    const lock = {
      assertHeld: vi.fn(() => Promise.resolve()),
      release: vi.fn(() => Promise.resolve()),
    };
    const locks = { acquire: vi.fn(() => Promise.resolve(lock as never)) };
    const job = new NotificationJob(
      {
        WORKERS_ENABLED: "false",
        NOTIFY_TICK_MS: 10_000,
        WHATSAPP_DAILY_LIMIT: opts.dailyLimit ?? 50,
      },
      db,
      facade,
      enqueuer,
      channels,
      box,
      { consume: vi.fn() } as never,
      locks as never,
      () => nowMs,
      logger,
    );
    return {
      job,
      mock,
      locks,
      purgeOld,
      setNow: (ms: number) => (nowMs = ms),
      now: () => nowMs,
      run: (tenants: string[]) => {
        nowMs = Date.now() + 1000;
        return job.runOnce({ onlyTenants: tenants });
      },
    };
  }

  beforeAll(() => {
    prisma = new PrismaService({ DATABASE_URL: appUrl() });
    db = new TenantPrismaService(prisma);
    repo = new NotificationsRepository(db);
    enqueuer = new NotificationEnqueuer(db, repo, logger);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  describe("enfileiramento (NotificationEnqueuer.handle)", () => {
    it("monitor.alert gera uma entrega por destino assinante, com clientExternalId e sem tenantId", async () => {
      const t = await tenant();
      const c = await client(t, "cli-1");
      const hook = await destination(t, webhook(["monitor.alert", "aop.finished"]));
      const mail = await destination(t, email(["monitor.alert"]));
      const event = alertEvent(t, c);

      await enqueuer.handle(event);

      const rows = await deliveriesOf(t);
      expect(rows.map((r) => r.destination_id).sort()).toEqual([hook.id, mail.id].sort());
      for (const r of rows) {
        expect(r).toMatchObject({
          event_id: event.eventId,
          event_type: "monitor.alert",
          status: "pending",
          attempts: 0,
        });
        expect(r.payload).toEqual({
          eventId: event.eventId,
          type: "monitor.alert",
          occurredAt: "2026-11-27T13:00:00.000Z",
          clientExternalId: "cli-1",
          data: alertPayload.data,
        });
        expect(r.payload).not.toHaveProperty("tenantId");
        expect(JSON.stringify(r.payload)).not.toContain(t);
        expect(JSON.stringify(r.payload)).not.toContain(c);
      }
    });

    it("destino que não assina o kind, ou desligado, não recebe", async () => {
      const t = await tenant();
      const c = await client(t, "cli-2");
      await destination(t, webhook(["aop.finished", "action.executed"]));
      const off = await destination(t, email(["monitor.alert"]));
      await inTx(t, (tx) => repo.patchDestination(tx, off.id, { enabled: false }));
      const on = await destination(t, email(["monitor.alert"]));

      await enqueuer.handle(alertEvent(t, c));

      expect((await deliveriesOf(t)).map((r) => r.destination_id)).toEqual([on.id]);
    });

    it("mesmo evento entregue duas vezes pelo stream → uma entrega por destino", async () => {
      const t = await tenant();
      const c = await client(t, "cli-3");
      await destination(t, webhook());
      await destination(t, email());
      const event = alertEvent(t, c);

      await enqueuer.handle(event);
      await enqueuer.handle(event);
      await Promise.all([enqueuer.handle(event), enqueuer.handle(event)]);

      expect(await deliveriesOf(t)).toHaveLength(2);
    });

    it("tenant suspenso → nada enfileirado (log só com ids)", async () => {
      const t = await tenant();
      const c = await client(t, "cli-4");
      await destination(t, webhook());
      await migratorSql(`UPDATE tenant SET suspended_at = now() WHERE id = $1`, [t]);
      logged.length = 0;

      await enqueuer.handle(alertEvent(t, c));

      expect(await deliveriesOf(t)).toEqual([]);
      expect(logged).toContainEqual(expect.objectContaining({ tenantId: t }));
      expect(JSON.stringify(logged)).not.toContain("cli-4");
    });

    it("cliente sumido ou id malformado → descartado com log, sem lançar", async () => {
      const t = await tenant();
      await destination(t, webhook());
      logged.length = 0;

      await enqueuer.handle(alertEvent(t, randomUUID()));
      await enqueuer.handle(alertEvent(t, "nao-e-uuid"));
      await enqueuer.handle(alertEvent("nao-e-uuid", randomUUID()));

      expect(await deliveriesOf(t)).toEqual([]);
      expect(logged.length).toBeGreaterThanOrEqual(3);
    });

    it("cliente sendo apagado ao mesmo tempo → espera a exclusão e não enfileira nada", async () => {
      const t = await tenant();
      const c = await client(t, "cli-saindo");
      await destination(t, webhook());
      await withPgClient(appUrl(), async (db) => {
        await db.query("BEGIN");
        await db.query("SELECT set_config('app.tenant_id', $1, true)", [t]);
        await db.query("SELECT erase_client($1)", [c]);
        const handled = enqueuer.handle(alertEvent(t, c));
        // Com a exclusão ainda aberta, a notificação espera em vez de ler o código do cliente.
        const first = await Promise.race([
          handled.then(() => "enfileirou"),
          new Promise((resolve) => setTimeout(() => resolve("esperando"), 300)),
        ]);
        expect(first).toBe("esperando");
        await db.query("COMMIT");
        await handled;
      });
      expect(await deliveriesOf(t)).toEqual([]);
    });

    it("aop.finished vai com clientExternalId nulo; action.executed com o externalId", async () => {
      const t = await tenant();
      const c = await client(t, "cli-5");
      await destination(t, webhook(["aop.finished", "action.executed"]));
      const aopData = {
        aopId: randomUUID(),
        fireAt: "2026-11-27T12:00:00.000Z",
        trigger: "schedule" as const,
        ok: 2,
        failed: 1,
        skipped: 0,
      };
      await enqueuer.handle({
        eventId: randomUUID(),
        type: "notification",
        tenantId: t,
        clientId: "",
        occurredAt: "2026-11-27T12:01:00.000Z",
        kind: "aop.finished",
        data: aopData,
      });
      await enqueuer.handle({
        eventId: randomUUID(),
        type: "notification",
        tenantId: t,
        clientId: c,
        occurredAt: "2026-11-27T12:02:00.000Z",
        kind: "action.executed",
        data: { action: "create_alert" },
      });

      const payloads = (await deliveriesOf(t)).map((r) => r.payload);
      expect(payloads).toEqual([
        expect.objectContaining({ type: "aop.finished", clientExternalId: null, data: aopData }),
        expect.objectContaining({
          type: "action.executed",
          clientExternalId: "cli-5",
          data: { action: "create_alert" },
        }),
      ]);
    });

    it("outros tipos de evento são ignorados", async () => {
      const t = await tenant();
      await destination(t, webhook());
      await enqueuer.handle({
        eventId: randomUUID(),
        type: "data.ingested",
        tenantId: t,
        clientId: randomUUID(),
        source: "api",
      });
      expect(await deliveriesOf(t)).toEqual([]);
    });
  });

  describe("envio (NotificationJob.runOnce)", () => {
    async function enqueued(destinations: NewDestination[]) {
      const t = await tenant();
      const c = await client(t, "cli-env");
      const ids = [];
      for (const d of destinations) ids.push((await destination(t, d)).id);
      await enqueuer.handle(alertEvent(t, c));
      return { t, c, ids };
    }

    it("runOnce envia e marca sent (segredo aberto só para o webhook; purgeOld uma vez)", async () => {
      const { t } = await enqueued([webhook(), email()]);
      const s = makeJob();

      expect(await s.run([t])).toEqual({ sent: 2, retried: 0, failed: 0, expired: 0 });

      expect(s.purgeOld).toHaveBeenCalledTimes(1);
      expect(s.mock.sent.map((x) => x.target)).toEqual(
        expect.arrayContaining([
          { kind: "webhook", url: HOOK_URL, secret: SECRET },
          { kind: "email", emails: EMAILS },
        ]),
      );
      for (const x of s.mock.sent) expect(x.payload).toMatchObject({ clientExternalId: "cli-env" });
      const rows = await deliveriesOf(t);
      for (const r of rows) {
        expect(r).toMatchObject({ status: "sent", attempts: 1, last_error: null });
        expect(r.sent_at).not.toBeNull();
      }
      // nada mais a enviar
      expect(await s.run([t])).toEqual({ sent: 0, retried: 0, failed: 0, expired: 0 });
      expect(s.mock.sent).toHaveLength(2);
    });

    it("whatsapp: o canal recebe o número e o nome do destino", async () => {
      const { t } = await enqueued([whatsapp()]);
      const s = makeJob();
      expect(await s.run([t])).toMatchObject({ sent: 1, failed: 0 });
      expect(s.mock.sent.map((x) => x.target)).toEqual([
        { kind: "whatsapp", phone: PHONE, destinationName: "Plantão" },
      ]);
    });

    it("whatsapp no limite de 24 h → failed/daily_limit sem envio; os outros destinos seguem", async () => {
      const { t, ids } = await enqueued([whatsapp(), whatsapp(), email()]);
      const cheio = must(ids[0]);
      const enviadas = (at: string) =>
        ownerSql(
          t,
          `INSERT INTO notification_delivery
             (tenant_id, destination_id, event_id, event_type, payload, status, sent_at)
           SELECT $1, $2, gen_random_uuid(), 'ping', '{}', 'sent', now() - $3::interval
             FROM generate_series(1, 2)`,
          [t, cheio, at],
        );
      await enviadas("23 hours");
      const s = makeJob({ dailyLimit: 2 });
      expect(await s.run([t])).toEqual({ sent: 2, retried: 0, failed: 1, expired: 0 });
      expect((await deliveriesOf(t)).find((r) => r.last_error !== null)).toMatchObject({
        destination_id: cheio,
        status: "failed",
        attempts: 1,
        last_error: "daily_limit",
      });
      expect(s.mock.sent).toHaveLength(2);
    });

    it("whatsapp: falha ao contar o limite → nada enviado, entrega segue pendente e as outras saem", async () => {
      const { t, ids } = await enqueued([whatsapp(), email()]);
      const s = makeJob({ sentSince: () => Promise.reject(new Error("banco fora")) });
      expect(await s.run([t])).toEqual({ sent: 1, retried: 0, failed: 0, expired: 0 });
      expect(s.mock.sent.map((x) => x.target.kind)).toEqual(["email"]);
      const row = (await deliveriesOf(t)).find((r) => r.destination_id === ids[0]);
      expect(row).toMatchObject({ status: "pending", attempts: 1, last_error: null });
    });

    it("whatsapp: enviadas há mais de 24 h não contam no limite", async () => {
      const { t, ids } = await enqueued([whatsapp()]);
      await ownerSql(
        t,
        `INSERT INTO notification_delivery
           (tenant_id, destination_id, event_id, event_type, payload, status, sent_at)
         VALUES ($1, $2, gen_random_uuid(), 'ping', '{}', 'sent', now() - interval '25 hours')`,
        [t, must(ids[0])],
      );
      expect(await makeJob({ dailyLimit: 1 }).run([t])).toMatchObject({ sent: 1, failed: 0 });
    });

    it("whatsapp: token ou template recusado é logado como erro, com o código da Meta e sem o número", async () => {
      const a = await enqueued([whatsapp()]);
      const b = await enqueued([whatsapp()]);
      const errors: Record<string, unknown>[] = [];
      const spy = vi.spyOn(logger, "error").mockImplementation((f) => void errors.push(f));
      logged.length = 0;
      try {
        const auth = scripted(() =>
          Promise.resolve({
            outcome: "retry",
            error: "provider_auth",
            statusCode: 401,
            providerCode: 190,
          }),
        );
        const template = scripted(() =>
          Promise.resolve({
            outcome: "fail",
            error: "template_rejected",
            statusCode: 404,
            providerCode: 132001,
          }),
        );
        expect(await makeJob({ whatsapp: auth }).run([a.t])).toMatchObject({ retried: 1 });
        expect(await makeJob({ whatsapp: template }).run([b.t])).toMatchObject({ failed: 1 });
      } finally {
        spy.mockRestore();
      }
      expect(errors).toEqual([
        expect.objectContaining({ code: "provider_auth", providerCode: 190, kind: "whatsapp" }),
        expect.objectContaining({ code: "template_rejected", providerCode: 132001 }),
      ]);
      expect(JSON.stringify([...errors, ...logged])).not.toContain("5511988887777");
    });

    it("resultado retry → pending com next_attempt_at +1 min; na 5ª → failed", async () => {
      const { t } = await enqueued([webhook()]);
      const channel = scripted(() =>
        Promise.resolve({ outcome: "retry", error: "http_5xx", statusCode: 503 }),
      );
      const s = makeJob({ webhook: channel });

      expect(await s.run([t])).toEqual({ sent: 0, retried: 1, failed: 0, expired: 0 });
      let [row] = await deliveriesOf(t);
      expect(row).toMatchObject({
        status: "pending",
        attempts: 1,
        last_error: "http_5xx",
        last_status_code: 503,
      });
      expect(must(row).next_attempt_at.getTime()).toBe(s.now() + 60_000);

      // 4 tentativas já feitas e vencida: a 5ª falha de vez
      await ownerSql(
        t,
        `UPDATE notification_delivery SET attempts = 4, next_attempt_at = now() - interval '1 second'`,
        [],
      );
      expect(await s.run([t])).toEqual({ sent: 0, retried: 0, failed: 1, expired: 0 });
      [row] = await deliveriesOf(t);
      expect(row).toMatchObject({
        status: "failed",
        attempts: 5,
        last_error: "http_5xx",
        last_status_code: 503,
      });
      expect(channel.send).toHaveBeenCalledTimes(2);
    });

    it("resultado fail → failed com o código, sem nova tentativa", async () => {
      const { t } = await enqueued([webhook()]);
      const channel = scripted(() =>
        Promise.resolve({ outcome: "fail", error: "http_4xx", statusCode: 410 }),
      );
      const s = makeJob({ webhook: channel });
      expect(await s.run([t])).toEqual({ sent: 0, retried: 0, failed: 1, expired: 0 });
      expect((await deliveriesOf(t))[0]).toMatchObject({
        status: "failed",
        last_error: "http_4xx",
        last_status_code: 410,
      });
    });

    it("destino desligado depois de enfileirar → failed/destination_disabled sem envio", async () => {
      const { t, ids } = await enqueued([webhook()]);
      await inTx(t, (tx) => repo.patchDestination(tx, must(ids[0]), { enabled: false }));
      const s = makeJob();

      expect(await s.run([t])).toEqual({ sent: 0, retried: 0, failed: 1, expired: 0 });
      expect(s.mock.sent).toEqual([]);
      expect((await deliveriesOf(t))[0]).toMatchObject({
        status: "failed",
        last_error: "destination_disabled",
      });
    });

    it("pending de 25 h → expired sem envio", async () => {
      const { t } = await enqueued([webhook()]);
      await ownerSql(
        t,
        `UPDATE notification_delivery SET created_at = now() - interval '25 hours'`,
        [],
      );
      const s = makeJob();

      expect(await s.run([t])).toEqual({ sent: 0, retried: 0, failed: 0, expired: 1 });
      expect(s.mock.sent).toEqual([]);
      expect((await deliveriesOf(t))[0]).toMatchObject({ status: "failed", last_error: "expired" });
    });

    it("falha de um destino não impede o envio dos outros; logs sem URL, e-mail nem segredo", async () => {
      const a = await enqueued([webhook(), email()]);
      const b = await enqueued([webhook()]);
      const hook = scripted(() => Promise.reject(new Error(`conexão caiu ${HOOK_URL} ${SECRET}`)));
      const s = makeJob({ webhook: hook });
      logged.length = 0;

      expect(await s.run([a.t, b.t])).toEqual({ sent: 1, retried: 2, failed: 0, expired: 0 });

      const rowsA = await deliveriesOf(a.t);
      const byDest = new Map(rowsA.map((r) => [r.destination_id, r]));
      expect(byDest.get(must(a.ids[1]))).toMatchObject({ status: "sent" });
      expect(byDest.get(must(a.ids[0]))).toMatchObject({
        status: "pending",
        last_error: "network",
      });
      expect((await deliveriesOf(b.t))[0]).toMatchObject({
        status: "pending",
        last_error: "network",
      });
      // A exceção do canal é logada com os ids da entrega e o tipo do erro (nunca a mensagem).
      const thrown = logged.filter((l) => l.msg === "Canal lançou exceção no envio");
      expect(thrown).toHaveLength(2);
      for (const l of thrown) {
        expect(l).toMatchObject({
          errName: "Error",
          deliveryId: expect.any(String),
          eventId: expect.any(String),
          kind: "webhook",
          host: "hooks.example.com",
        });
      }
      const logs = JSON.stringify(logged);
      expect(logs).toContain("hooks.example.com");
      for (const leaked of ["/carina", "token=abc", SECRET, "mesa@example.com", "cli-env"]) {
        expect(logs).not.toContain(leaked);
      }
    });

    it("concorrência de até 5 envios e teto de 100 por volta", async () => {
      const tenants: string[] = [];
      for (let i = 0; i < 6; i++) {
        const t = await tenant();
        tenants.push(t);
        const d = await destination(t, email(["aop.finished"]));
        const rows = Array.from({ length: 20 }, () => {
          const eventId = randomUUID();
          return {
            destinationId: d.id,
            eventId,
            eventType: "aop.finished" as const,
            payload: { eventId, type: "ping", occurredAt: "2026-11-27T12:00:00.000Z" } as never,
          };
        });
        await inTx(t, (tx) => repo.enqueue(tx, rows));
      }
      let inFlight = 0;
      let peak = 0;
      const mail = scripted(async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return { outcome: "sent" };
      });
      const s = makeJob({ email: mail });

      expect(await s.run(tenants)).toEqual({ sent: 100, retried: 0, failed: 0, expired: 0 });
      expect(peak).toBeLessThanOrEqual(5);
      expect(peak).toBeGreaterThan(1);
      expect(await s.run(tenants)).toEqual({ sent: 20, retried: 0, failed: 0, expired: 0 });
    });

    /** Tenant com `n` entregas `aop.finished` pendentes para um destino de e-mail. */
    async function busyTenant(n: number, input: NewDestination = email(["aop.finished"])) {
      const t = await tenant();
      const d = await destination(t, input);
      const rows = Array.from({ length: n }, () => {
        const eventId = randomUUID();
        return {
          destinationId: d.id,
          eventId,
          eventType: "aop.finished" as const,
          payload: { eventId, type: "ping", occurredAt: "2026-11-27T12:00:00.000Z" } as never,
        };
      });
      await inTx(t, (tx) => repo.enqueue(tx, rows));
      return t;
    }

    it("com 8 tenants cheios, uma volta serve todos (parte justa do teto, não os 5 primeiros)", async () => {
      const tenants: string[] = [];
      for (let i = 0; i < 8; i++) tenants.push(await busyTenant(20));
      const mail = scripted(() => Promise.resolve({ outcome: "sent" }));
      const s = makeJob({ email: mail });

      expect(await s.run(tenants)).toEqual({ sent: 100, retried: 0, failed: 0, expired: 0 });
      for (const t of tenants) {
        const sent = (await deliveriesOf(t)).filter((r) => r.status === "sent").length;
        // ceil(100 / 8) = 13 por tenant (o último fica com o que sobrou do teto)
        expect(sent, t).toBeGreaterThanOrEqual(9);
        expect(sent, t).toBeLessThanOrEqual(13);
      }
    });

    it("webhook preso de um tenant não segura o envio dos outros na mesma volta", async () => {
      const slow = await busyTenant(2, webhook(["aop.finished"]));
      const fast = await busyTenant(6);
      let release: () => void = () => undefined;
      const held = new Promise<void>((r) => (release = r));
      const hook = scripted(async () => {
        await held;
        return { outcome: "retry", error: "timeout" };
      });
      const mail = scripted(() => Promise.resolve({ outcome: "sent" }));
      // O tenant preso vem primeiro na lista (pior caso da ordem antiga, sequencial por tenant).
      const s = makeJob({
        webhook: hook,
        email: mail,
        dueTenantIds: () => Promise.resolve([slow, fast]),
      });

      const tick = s.run([slow, fast]);
      try {
        await vi.waitFor(() => expect(mail.send).toHaveBeenCalledTimes(6), { timeout: 3000 });
        expect(hook.send).toHaveBeenCalledTimes(2);
      } finally {
        release();
      }
      expect(await tick).toEqual({ sent: 6, retried: 2, failed: 0, expired: 0 });
    });

    it("lock com outra réplica → volta vazia, sem purgar nem enviar", async () => {
      const { t } = await enqueued([webhook()]);
      const s = makeJob();
      s.locks.acquire.mockResolvedValueOnce(null as never);
      expect(await s.run([t])).toEqual({ sent: 0, retried: 0, failed: 0, expired: 0 });
      expect(s.purgeOld).not.toHaveBeenCalled();
      expect(s.mock.sent).toEqual([]);
      expect(s.locks.acquire).toHaveBeenCalledWith("notify:tick", expect.any(Number));
    });
  });
});
