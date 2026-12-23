/**
 * Notificações (spec §4.3, §4.7): tabelas notification_destination e notification_delivery
 * (migrações 0012 e 0017) sob RLS com FORCE por tenant, CHECKs espelhando o DestinationSchema/DeliverySchema,
 * a função `notification_due_tenant_ids()` (SECURITY DEFINER) e o NotificationsRepository conectado
 * como carina_app (NOBYPASSRLS). Os dados de preparo são gravados como carina_migrator com o tenant
 * fixado. O banco é compartilhado com os outros arquivos int: cada teste usa tenants próprios, e as
 * asserções sobre `dueTenantIds` olham só os tenants deste arquivo.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  DeliverySchema,
  DestinationSchema,
  type NotificationDeliveryType,
  type NotificationPayload,
} from "@carina/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEV_NOTIFICATIONS_KEY } from "../../src/core/config/env.js";
import { TenantContext } from "../../src/core/context/tenant-context.js";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { TenantPrismaService } from "../../src/core/database/tenant-prisma.service.js";
import { ValidationError } from "../../src/core/errors/domain-errors.js";
import type { Prisma } from "../../src/generated/prisma/client.js";
import {
  NotificationsRepository,
  type DeliveryResult,
  type NewDestination,
} from "../../src/modules/notifications/notifications.repository.js";
import { createSecretBox } from "../../src/modules/notifications/secret-box.js";
import {
  appUrl,
  inRlsTransaction,
  migratorSql,
  migratorUrl,
  must,
  withPgClient,
} from "../setup/db.js";

const MIGRATION_0017 = readFileSync(
  new URL("../../prisma/migrations/0017_whatsapp_destination/migration.sql", import.meta.url),
  "utf8",
);

describe("Notificações: tabelas de destinos/entregas e NotificationsRepository (carina_app, sob RLS)", () => {
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const tenantCheio = randomUUID();
  const tenantCorrida = randomUUID();
  const tenantSuspenso = randomUUID();
  const tenantSemVencida = randomUUID();
  const tenantVencida = randomUUID();
  const tenantWhats = randomUUID();

  const box = createSecretBox(DEV_NOTIFICATIONS_KEY);

  let prisma: PrismaService;
  let db: TenantPrismaService;
  let repo: NotificationsRepository;

  const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
    TenantContext.run({ tenantId }, fn);
  const inTx = <T>(tenantId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
    inTenant(tenantId, () => db.tx(fn));

  const webhookInput = (over: Partial<NewDestination> = {}): NewDestination => ({
    kind: "webhook",
    name: "ERP do escritório",
    url: "https://hooks.example.com/carina",
    secretSealed: box.seal("whsec_teste"),
    events: ["monitor.alert", "aop.finished"],
    ...over,
  });
  const emailInput = (over: Partial<NewDestination> = {}): NewDestination => ({
    kind: "email",
    name: "Mesa de operações",
    emails: ["mesa@example.com", "risco@example.com"],
    events: ["action.executed"],
    ...over,
  });

  const whatsappInput = (over: Partial<NewDestination> = {}): NewDestination => ({
    kind: "whatsapp",
    name: "Plantão",
    phone: "+5511988887777",
    events: ["monitor.alert"],
    ...over,
  });

  const create = (tenantId: string, input: NewDestination = webhookInput()) =>
    inTx(tenantId, (tx) => repo.createDestination(tx, input));

  const payload = (eventId: string, type: NotificationDeliveryType = "monitor.alert") =>
    ({
      eventId,
      type,
      occurredAt: "2026-11-27T12:00:00.000Z",
      clientExternalId: null,
      data: {},
    }) as unknown as NotificationPayload;

  const enqueueOne = (
    tenantId: string,
    destinationId: string,
    eventId = randomUUID(),
    eventType: NotificationDeliveryType = "monitor.alert",
  ) =>
    inTx(tenantId, (tx) =>
      repo.enqueue(tx, [
        { destinationId, eventId, eventType, payload: payload(eventId, eventType) },
      ]),
    );

  /** SQL como carina_app com o tenant fixado (direto no banco, sem o repositório). */
  const asApp = (tenantId: string, sql: string, params: unknown[] = []) =>
    withPgClient(appUrl(), (c) => inRlsTransaction(c, { tenantId }, () => c.query(sql, params)));

  /** SQL como dono com o tenant fixado (preparo e conferência). */
  const asOwner = <R extends Record<string, unknown>>(
    tenantId: string,
    sql: string,
    params: unknown[] = [],
  ) => migratorSql<R>(sql, params, { tenantId });

  const countOf = async (
    table: "notification_destination" | "notification_delivery",
    tenantId: string,
    where = "TRUE",
    params: unknown[] = [],
  ) =>
    Number(
      must(
        (
          await asOwner<{ n: string }>(
            tenantId,
            `SELECT count(*)::text AS n FROM ${table} WHERE ${where}`,
            params,
          )
        )[0],
      ).n,
    );

  /** Grava `n` destinos de e-mail direto no banco (como dono, com o tenant fixado). */
  const seedMany = (tenantId: string, n: number) =>
    asOwner(
      tenantId,
      `INSERT INTO notification_destination (tenant_id, kind, name, emails, events)
       SELECT $1, 'email', 'semente ' || g, ARRAY['x@example.com'], ARRAY['aop.finished']
         FROM generate_series(1, $2) g`,
      [tenantId, n],
    );

  beforeAll(async () => {
    await migratorSql(
      `INSERT INTO tenant (id, name, plan, suspended_at) VALUES
         ($1, 'Notif A', 'essencial', NULL), ($2, 'Notif B', 'essencial', NULL), ($3, 'Notif cheio', 'essencial', NULL),
         ($4, 'Notif corrida', 'essencial', NULL), ($5, 'Notif suspenso', 'essencial', now()),
         ($6, 'Notif sem vencida', 'essencial', NULL), ($7, 'Notif vencida', 'essencial', NULL),
         ($8, 'Notif WhatsApp', 'essencial', NULL)`,
      [
        tenantA,
        tenantB,
        tenantCheio,
        tenantCorrida,
        tenantSuspenso,
        tenantSemVencida,
        tenantVencida,
        tenantWhats,
      ],
    );
    prisma = new PrismaService({ DATABASE_URL: appUrl() });
    db = new TenantPrismaService(prisma);
    repo = new NotificationsRepository(db);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("cria, lê e lista sob o tenant; outro tenant não vê", async () => {
    const sealed = box.seal("whsec_abc");
    const hook = await create(tenantA, webhookInput({ secretSealed: sealed }));
    expect(DestinationSchema.strict().parse(hook)).toEqual(hook);
    expect(hook).toMatchObject({
      kind: "webhook",
      name: "ERP do escritório",
      url: "https://hooks.example.com/carina",
      emails: null,
      phone: null,
      events: ["monitor.alert", "aop.finished"],
      enabled: true,
    });
    expect(hook).not.toHaveProperty("secret");
    expect(hook).not.toHaveProperty("secretSealed");

    const mail = await create(tenantA, emailInput());
    expect(DestinationSchema.strict().parse(mail)).toEqual(mail);
    expect(mail).toMatchObject({
      kind: "email",
      url: null,
      emails: ["mesa@example.com", "risco@example.com"],
      events: ["action.executed"],
    });

    expect(await inTx(tenantA, (tx) => repo.getDestination(tx, hook.id))).toEqual(hook);
    // O segredo volta selado, e só pelo método próprio.
    const stored = must(await inTx(tenantA, (tx) => repo.getDestinationSecret(tx, hook.id)));
    expect(stored).toBe(sealed);
    expect(box.open(stored)).toBe("whsec_abc");
    expect(await inTx(tenantA, (tx) => repo.getDestinationSecret(tx, mail.id))).toBeNull();

    // Mais novos primeiro.
    const ids = (await inTx(tenantA, (tx) => repo.listDestinations(tx))).map((d) => d.id);
    expect(ids.indexOf(mail.id)).toBeLessThan(ids.indexOf(hook.id));

    // Patch muda só o pedido; URL e e-mails não mudam.
    const patched = must(
      await inTx(tenantA, (tx) =>
        repo.patchDestination(tx, hook.id, { enabled: false, events: ["action.executed"] }),
      ),
    );
    expect(patched).toEqual({ ...hook, enabled: false, events: ["action.executed"] });
    expect(
      await inTx(tenantA, (tx) => repo.patchDestination(tx, hook.id, { name: "Renomeado" })),
    ).toEqual({ ...patched, name: "Renomeado" });

    // Rotação do segredo: só webhook.
    const rotated = box.seal("whsec_novo");
    expect(await inTx(tenantA, (tx) => repo.setSecret(tx, hook.id, rotated))).toBe(true);
    expect(await inTx(tenantA, (tx) => repo.getDestinationSecret(tx, hook.id))).toBe(rotated);
    expect(await inTx(tenantA, (tx) => repo.setSecret(tx, mail.id, rotated))).toBe(false);

    // B não lê, não lista, não altera, não rotaciona nem remove o destino de A.
    expect(await inTx(tenantB, (tx) => repo.getDestination(tx, hook.id))).toBeNull();
    expect(await inTx(tenantB, (tx) => repo.getDestinationSecret(tx, hook.id))).toBeNull();
    expect(await inTx(tenantB, (tx) => repo.listDestinations(tx))).toEqual([]);
    expect(
      await inTx(tenantB, (tx) => repo.patchDestination(tx, hook.id, { enabled: true })),
    ).toBeNull();
    expect(await inTx(tenantB, (tx) => repo.setSecret(tx, hook.id, rotated))).toBe(false);
    expect(await inTx(tenantB, (tx) => repo.deleteDestination(tx, hook.id))).toBe(false);
    expect(await inTx(tenantA, (tx) => repo.getDestination(tx, hook.id))).not.toBeNull();

    // Direto no banco: B não vê a linha nem grava com o tenant_id de A.
    expect(
      (await asApp(tenantB, "SELECT id FROM notification_destination WHERE id = $1", [hook.id]))
        .rows,
    ).toEqual([]);
    await expect(
      asApp(
        tenantB,
        `INSERT INTO notification_destination (tenant_id, kind, name, emails, events)
         VALUES ($1, 'email', 'forjado', ARRAY['x@example.com'], ARRAY['aop.finished'])`,
        [tenantA],
      ),
    ).rejects.toMatchObject({ code: "42501" });

    // Remoção.
    expect(await inTx(tenantA, (tx) => repo.deleteDestination(tx, mail.id))).toBe(true);
    expect(await inTx(tenantA, (tx) => repo.getDestination(tx, mail.id))).toBeNull();
    expect(await inTx(tenantA, (tx) => repo.deleteDestination(tx, mail.id))).toBe(false);

    // Sem tenant fixado, o carina_app não vê nada.
    const none = await withPgClient(appUrl(), (c) =>
      c.query(
        `SELECT (SELECT count(*)::int FROM notification_destination)
              + (SELECT count(*)::int FROM notification_delivery) AS n`,
      ),
    );
    expect(none.rows[0]).toEqual({ n: 0 });
  });

  it("id malformado → null", async () => {
    for (const bad of ["nao-e-uuid", "", "1; DROP TABLE notification_destination"]) {
      expect(await inTx(tenantA, (tx) => repo.getDestination(tx, bad))).toBeNull();
      expect(await inTx(tenantA, (tx) => repo.getDestinationSecret(tx, bad))).toBeNull();
      expect(
        await inTx(tenantA, (tx) => repo.patchDestination(tx, bad, { enabled: false })),
      ).toBeNull();
      expect(await inTx(tenantA, (tx) => repo.deleteDestination(tx, bad))).toBe(false);
      expect(await inTx(tenantA, (tx) => repo.setSecret(tx, bad, "x"))).toBe(false);
      expect(await inTx(tenantA, (tx) => repo.lastTestAt(tx, bad))).toBeNull();
      expect(
        await inTx(tenantA, (tx) =>
          repo.complete(tx, bad, 1, { status: "sent", lastStatusCode: 200 }),
        ),
      ).toBe(false);
      expect(
        await inTx(tenantA, (tx) => repo.listDeliveries(tx, { destinationId: bad, limit: 10 })),
      ).toEqual({ items: [], nextCursor: null });
    }
    expect(await inTx(tenantA, (tx) => repo.getDestination(tx, randomUUID()))).toBeNull();
  });

  it("11º destino → ValidationError", async () => {
    await seedMany(tenantCheio, 9);
    // O 10º ainda entra.
    await expect(create(tenantCheio)).resolves.toMatchObject({ kind: "webhook" });
    expect(await countOf("notification_destination", tenantCheio)).toBe(10);

    await expect(create(tenantCheio, emailInput())).rejects.toBeInstanceOf(ValidationError);
    await expect(create(tenantCheio)).rejects.toThrow(
      "Limite de 10 destinos de notificação por tenant atingido",
    );
    expect(await countOf("notification_destination", tenantCheio)).toBe(10);
  });

  it("criações simultâneas com 9 gravados: só uma entra (limite atômico)", async () => {
    await seedMany(tenantCorrida, 9);
    const racers = 6;
    const results = await Promise.allSettled(
      Array.from({ length: racers }, (_, i) =>
        create(tenantCorrida, emailInput({ name: `corrida ${String(i + 1)}` })),
      ),
    );
    const failed = results.filter((r) => r.status === "rejected");
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(failed).toHaveLength(racers - 1);
    for (const f of failed) expect(f.reason).toBeInstanceOf(ValidationError);
    expect(await countOf("notification_destination", tenantCorrida)).toBe(10);
  });

  it("CHECK recusa webhook sem url ou com emails direto no banco", async () => {
    const insert = (cols: Record<string, unknown>) => {
      const v = {
        kind: "webhook",
        name: "direto",
        url: "https://x.example.com/h",
        secret_ciphertext: "v1.a.b.c",
        emails: null,
        events: ["aop.finished"],
        ...cols,
      };
      return asApp(
        tenantA,
        `INSERT INTO notification_destination
           (tenant_id, kind, name, url, secret_ciphertext, emails, events)
         VALUES ($1, $2, $3, $4, $5, $6::text[], $7::text[])`,
        [tenantA, v.kind, v.name, v.url, v.secret_ciphertext, v.emails, v.events],
      );
    };
    const email = { kind: "email", url: null, secret_ciphertext: null, emails: ["a@example.com"] };
    const rejected: Record<string, unknown>[] = [
      { url: null },
      { secret_ciphertext: null },
      { emails: ["a@example.com"] },
      { url: `https://x.example.com/${"a".repeat(2048)}` },
      { url: "ftp://x.example.com" },
      { kind: "sms" },
      { name: "" },
      { name: "n".repeat(121) },
      { events: [] },
      { events: ["aop.finished", "aop.finished"] },
      { events: ["monitor.alert", "aop.finished", "monitor.alert"] },
      { events: ["ping"] },
      { events: ["outro"] },
      { events: ["monitor.alert", "aop.finished", "action.executed", "monitor.alert"] },
      { ...email, emails: null },
      { ...email, emails: [] },
      { ...email, emails: ["a@x.com", "b@x.com", "c@x.com", "d@x.com", "e@x.com", "f@x.com"] },
      { ...email, url: "https://x.example.com/h" },
      { ...email, secret_ciphertext: "v1.a.b.c" },
    ];
    for (const cols of rejected) {
      await expect(insert(cols), JSON.stringify(cols)).rejects.toMatchObject({ code: "23514" });
    }
    // Controles: webhook e e-mail válidos passam (http também: produção é filtrada na aplicação).
    await expect(insert({})).resolves.toBeDefined();
    await expect(insert({ url: "http://localhost:9999/h" })).resolves.toBeDefined();
    await expect(
      insert({ ...email, events: ["monitor.alert", "aop.finished", "action.executed"] }),
    ).resolves.toBeDefined();
  });

  it("whatsapp: grava o número e quando o opt-in foi declarado; nada mais do destino muda", async () => {
    const created = await create(tenantWhats, whatsappInput());
    expect(created).toMatchObject({
      kind: "whatsapp",
      phone: "+5511988887777",
      url: null,
      emails: null,
    });
    const [row] = await asOwner<{ recente: boolean }>(
      tenantWhats,
      `SELECT opt_in_at BETWEEN now() - interval '1 minute' AND now() AS recente
         FROM notification_destination WHERE id = $1`,
      [created.id],
    );
    expect(row?.recente).toBe(true);
    const mail = await create(tenantWhats, emailInput());
    expect(mail.phone).toBeNull();
    for (const sql of [
      "UPDATE notification_destination SET phone = '+5511900000000' WHERE id = $1",
      "UPDATE notification_destination SET opt_in_at = now() WHERE id = $1",
    ]) {
      await expect(asApp(tenantWhats, sql, [created.id]), sql).rejects.toMatchObject({
        code: "42501",
      });
    }
  });

  it("CHECK recusa whatsapp sem número ou opt-in, número fora do E.164 e número em outro tipo", async () => {
    const insert = (cols: Record<string, unknown>) => {
      const v = {
        kind: "whatsapp",
        url: null,
        secret_ciphertext: null,
        emails: null,
        phone: "+5511988887777",
        opt_in_at: "2026-12-23T12:00:00Z",
        ...cols,
      };
      return asApp(
        tenantWhats,
        `INSERT INTO notification_destination
           (tenant_id, kind, name, url, secret_ciphertext, emails, phone, opt_in_at, events)
         VALUES ($1, $2, 'direto', $3, $4, $5::text[], $6, $7::timestamptz, ARRAY['aop.finished'])`,
        [tenantWhats, v.kind, v.url, v.secret_ciphertext, v.emails, v.phone, v.opt_in_at],
      );
    };
    const hook = { kind: "webhook", url: "https://x.example.com/h", secret_ciphertext: "v1.a.b.c" };
    const mail = { kind: "email", emails: ["a@example.com"] };
    for (const cols of [
      { phone: null },
      { opt_in_at: null },
      { phone: "5511988887777" },
      { phone: "+0511988887777" },
      { phone: "+5511988887777\n" },
      { phone: "+55119888877771234" },
      { url: "https://x.example.com/h" },
      { secret_ciphertext: "v1.a.b.c" },
      { emails: ["a@example.com"] },
      hook,
      mail,
      { ...mail, phone: null },
      { ...hook, opt_in_at: null },
    ]) {
      await expect(insert(cols), JSON.stringify(cols)).rejects.toMatchObject({ code: "23514" });
    }
    await expect(insert({})).resolves.toBeDefined();
    await expect(insert({ ...hook, phone: null, opt_in_at: null })).resolves.toBeDefined();
  });

  it("sentSince conta só as enviadas do destino depois do instante dado", async () => {
    const dest = await create(tenantWhats, whatsappInput());
    const other = await create(tenantWhats, whatsappInput());
    const put = (id: string, status: string, sentAt: string | null, error: string | null = null) =>
      asOwner(
        tenantWhats,
        `INSERT INTO notification_delivery
           (tenant_id, destination_id, event_id, event_type, payload, status, sent_at, last_error)
         VALUES ($1, $2, gen_random_uuid(), 'ping', '{}', $3, $4::timestamptz, $5)`,
        [tenantWhats, id, status, sentAt, error],
      );
    await put(dest.id, "sent", "2026-12-23T12:00:01Z");
    await put(dest.id, "sent", "2026-12-23T18:00:00Z");
    await put(dest.id, "sent", "2026-12-23T12:00:00Z");
    await put(dest.id, "failed", null, "timeout");
    await put(dest.id, "pending", null);
    await put(other.id, "sent", "2026-12-23T18:00:00Z");
    const since = new Date("2026-12-23T12:00:00Z");
    expect(await inTx(tenantWhats, (tx) => repo.sentSince(tx, dest.id, since))).toBe(2);
    expect(await inTx(tenantB, (tx) => repo.sentSince(tx, dest.id, since))).toBe(0);
  });

  it("a 0017 aplica sobre destinos e entregas já gravados, que continuam válidos", async () => {
    const schema = `mig0017_${randomUUID().replace(/-/g, "")}`;
    await withPgClient(migratorUrl(), async (c) => {
      await c.query("BEGIN");
      try {
        await c.query(`CREATE SCHEMA ${schema}`);
        await c.query(`SET LOCAL search_path = ${schema}, public`);
        // Formato da 0012: as colunas de public sem as da 0017 e os três CHECKs que ela troca.
        await c.query(`
          CREATE TABLE notification_destination (LIKE public.notification_destination INCLUDING DEFAULTS);
          ALTER TABLE notification_destination DROP COLUMN phone, DROP COLUMN opt_in_at,
            ADD CONSTRAINT notification_destination_kind_check CHECK (kind IN ('webhook', 'email')),
            ADD CONSTRAINT notification_destination_shape_check
              CHECK (kind <> 'webhook' OR url IS NOT NULL);
          CREATE TABLE notification_delivery (LIKE public.notification_delivery INCLUDING DEFAULTS);
          ALTER TABLE notification_delivery ADD CONSTRAINT notification_delivery_last_error_check
            CHECK (last_error IN ('timeout', 'expired'));
          INSERT INTO notification_destination
              (tenant_id, kind, name, url, secret_ciphertext, emails, events)
            VALUES (gen_random_uuid(), 'webhook', 'w', 'https://x.example.com', 'v1.a.b.c', NULL,
                    ARRAY['aop.finished']),
                   (gen_random_uuid(), 'email', 'e', NULL, NULL, ARRAY['a@example.com'],
                    ARRAY['aop.finished']);
          INSERT INTO notification_delivery
              (tenant_id, destination_id, event_id, event_type, payload, status, last_error)
            VALUES (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'ping', '{}', 'failed',
                    'expired');
        `);
        await c.query(MIGRATION_0017);
        const rows = await c.query(
          "SELECT kind, phone, opt_in_at FROM notification_destination ORDER BY kind",
        );
        expect(rows.rows).toEqual([
          { kind: "email", phone: null, opt_in_at: null },
          { kind: "webhook", phone: null, opt_in_at: null },
        ]);
        await c.query("UPDATE notification_delivery SET last_error = 'daily_limit'");
      } finally {
        await c.query("ROLLBACK");
      }
    });
  });

  it("CHECKs de notification_delivery recusam tipo, status, código e payload fora do contrato", async () => {
    const dest = await create(tenantA);
    const insert = (cols: Record<string, unknown>) => {
      const v = {
        event_type: "monitor.alert",
        payload: { a: 1 },
        status: "pending",
        last_error: null,
        last_status_code: null,
        sent_at: null,
        attempts: 0,
        ...cols,
      };
      return asApp(
        tenantA,
        `INSERT INTO notification_delivery
           (tenant_id, destination_id, event_id, event_type, payload, status, last_error,
            last_status_code, sent_at, attempts)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::timestamptz, $10)`,
        [
          tenantA,
          dest.id,
          randomUUID(),
          v.event_type,
          JSON.stringify(v.payload),
          v.status,
          v.last_error,
          v.last_status_code,
          v.sent_at,
          v.attempts,
        ],
      );
    };
    for (const cols of [
      { event_type: "outro" },
      { status: "sending" },
      { last_error: "boom" },
      { payload: [1, 2] },
      { attempts: -1 },
      { last_status_code: 99 },
      { last_status_code: 600 },
      { status: "sent" }, // sent sem sent_at
      { status: "pending", sent_at: "2026-11-27T12:00:00Z" },
      { status: "failed" }, // failed sem código
    ]) {
      await expect(insert(cols), JSON.stringify(cols)).rejects.toMatchObject({ code: "23514" });
    }
    for (const cols of [
      { event_type: "ping" },
      { event_type: "aop.finished" },
      { event_type: "action.executed" },
      { status: "sent", sent_at: "2026-11-27T12:00:00Z", last_status_code: 204 },
      { status: "failed", last_error: "expired" },
      { status: "failed", last_error: "provider_auth" },
      { status: "failed", last_error: "template_rejected" },
      { status: "failed", last_error: "recipient_rejected" },
      { status: "failed", last_error: "daily_limit" },
      { status: "pending", last_error: "timeout", attempts: 2 },
    ]) {
      await expect(insert(cols), JSON.stringify(cols)).resolves.toBeDefined();
    }
  });

  it("RLS de notification_delivery isola", async () => {
    const destA = await create(tenantA);
    // B também tem destino e entrega própria: o claim dele só vê a dele.
    const destB = await create(tenantB);
    const eventB = randomUUID();
    await enqueueOne(tenantB, destB.id, eventB);
    const eventId = randomUUID();
    expect(await enqueueOne(tenantA, destA.id, eventId)).toBe(1);

    // B não vê a entrega de A, nem pelo repositório nem direto no banco.
    expect(
      (await inTx(tenantB, (tx) => repo.listDeliveries(tx, { limit: 50 }))).items.map(
        (d) => d.eventId,
      ),
    ).not.toContain(eventId);
    expect(
      (await asApp(tenantB, "SELECT id FROM notification_delivery WHERE event_id = $1", [eventId]))
        .rows,
    ).toEqual([]);
    expect(
      (
        await asApp(tenantB, "UPDATE notification_delivery SET attempts = 9 WHERE event_id = $1", [
          eventId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(
      (await asApp(tenantB, "DELETE FROM notification_delivery WHERE event_id = $1", [eventId]))
        .rowCount,
    ).toBe(0);

    // B não grava entrega com o tenant de A, nem aponta para o destino de A com o próprio tenant.
    await expect(
      asApp(
        tenantB,
        `INSERT INTO notification_delivery (tenant_id, destination_id, event_id, event_type, payload)
         VALUES ($1, $2, $3, 'monitor.alert', '{}')`,
        [tenantA, destA.id, randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      inTx(tenantB, (tx) =>
        repo.enqueue(tx, [
          {
            destinationId: destA.id,
            eventId: randomUUID(),
            eventType: "monitor.alert",
            payload: payload(randomUUID()),
          },
        ]),
      ),
    ).rejects.toThrow();
    // O claim de B não pega a entrega de A.
    const claimedByB = await inTx(tenantB, (tx) => repo.claimDue(tx, new Date(), 100, 120_000));
    expect(claimedByB.map((c) => c.eventId)).not.toContain(eventId);
    expect(claimedByB.map((c) => c.eventId)).toContain(eventB);
    expect(await countOf("notification_delivery", tenantA, "event_id = $1", [eventId])).toBe(1);
  });

  it("enqueue duas vezes o mesmo evento → 1 linha", async () => {
    const d1 = await create(tenantA);
    const d2 = await create(tenantA, emailInput());
    const eventId = randomUUID();
    const rows = [d1.id, d2.id].map((destinationId) => ({
      destinationId,
      eventId,
      eventType: "aop.finished" as const,
      payload: payload(eventId, "aop.finished"),
    }));
    expect(await inTx(tenantA, (tx) => repo.enqueue(tx, rows))).toBe(2);
    expect(await inTx(tenantA, (tx) => repo.enqueue(tx, rows))).toBe(0);
    expect(await inTx(tenantA, (tx) => repo.enqueue(tx, rows.slice(0, 1)))).toBe(0);
    expect(await inTx(tenantA, (tx) => repo.enqueue(tx, []))).toBe(0);
    expect(await countOf("notification_delivery", tenantA, "event_id = $1", [eventId])).toBe(2);

    const page = await inTx(tenantA, (tx) =>
      repo.listDeliveries(tx, { destinationId: d1.id, limit: 50 }),
    );
    expect(page.items).toHaveLength(1);
    const item = must(page.items[0]);
    expect(DeliverySchema.strict().parse(item)).toEqual(item);
    expect(item).toMatchObject({
      destinationId: d1.id,
      eventId,
      eventType: "aop.finished",
      status: "pending",
      attempts: 0,
      lastError: null,
      lastStatusCode: null,
      sentAt: null,
    });
    // Payload gravado sem alteração.
    const [stored] = await asOwner<{ payload: unknown }>(
      tenantA,
      "SELECT payload FROM notification_delivery WHERE destination_id = $1 AND event_id = $2",
      [d1.id, eventId],
    );
    expect(stored?.payload).toEqual(payload(eventId, "aop.finished"));
  });

  it("subscribedDestinations traz só os ligados que assinam o tipo", async () => {
    const t = randomUUID();
    await migratorSql(
      `INSERT INTO tenant (id, name, plan) VALUES ($1, 'Notif assin', 'essencial')`,
      [t],
    );
    const alert = await create(t, webhookInput({ events: ["monitor.alert"] }));
    const both = await create(t, emailInput({ events: ["monitor.alert", "action.executed"] }));
    const off = await create(t, webhookInput({ events: ["monitor.alert"] }));
    await inTx(t, (tx) => repo.patchDestination(tx, off.id, { enabled: false }));
    await create(t, emailInput({ events: ["aop.finished"] }));

    const ids = (await inTx(t, (tx) => repo.subscribedDestinations(tx, "monitor.alert")))
      .map((d) => d.id)
      .sort();
    expect(ids).toEqual([alert.id, both.id].sort());
    // Outro tenant não enxerga os destinos deste.
    const fromB = await inTx(tenantB, (tx) => repo.subscribedDestinations(tx, "monitor.alert"));
    expect(fromB.map((d) => d.id)).not.toContain(alert.id);
  });

  it("dois claimDue concorrentes não pegam a mesma linha", async () => {
    const t = randomUUID();
    await migratorSql(
      `INSERT INTO tenant (id, name, plan) VALUES ($1, 'Notif claim', 'essencial')`,
      [t],
    );
    const sealed = box.seal("whsec_claim");
    const hook = await create(t, webhookInput({ secretSealed: sealed }));
    const mail = await create(t, emailInput());
    for (let i = 0; i < 2; i++) await enqueueOne(t, hook.id);
    for (let i = 0; i < 2; i++) await enqueueOne(t, mail.id);
    const now = new Date(Date.now() + 1_000);

    // A primeira transação segura as linhas dela enquanto a segunda reivindica: SKIP LOCKED pula
    // as travadas (sem esperar) e devolve as outras.
    const { first, second } = await inTx(t, async (tx1) => {
      const first = await repo.claimDue(tx1, now, 2, 120_000);
      const second = await inTx(t, (tx2) => repo.claimDue(tx2, now, 10, 120_000));
      return { first, second };
    });
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(2);
    const ids = [...first, ...second].map((c) => c.id);
    expect(new Set(ids).size).toBe(4);

    for (const c of [...first, ...second]) {
      expect(c.attempts).toBe(1);
      expect(c.payload).toEqual(payload(c.eventId));
      expect(c.eventType).toBe("monitor.alert");
      expect(c.createdAt).toBeInstanceOf(Date);
      expect(c.enabled).toBe(true);
      if (c.kind === "webhook") {
        expect(c).toMatchObject({
          url: "https://hooks.example.com/carina",
          secretSealed: sealed,
          emails: null,
        });
      } else {
        expect(c).toMatchObject({
          url: null,
          secretSealed: null,
          emails: ["mesa@example.com", "risco@example.com"],
        });
      }
    }
    // Posse gravada: nada mais vence agora.
    expect(await inTx(t, (tx) => repo.claimDue(tx, now, 10, 120_000))).toEqual([]);
    const [lease] = await asOwner<{ ok: boolean }>(
      t,
      `SELECT bool_and(next_attempt_at = $1::timestamptz + interval '120 seconds') AS ok
         FROM notification_delivery`,
      [now.toISOString()],
    );
    expect(lease?.ok).toBe(true);

    // Muitos concorrentes em paralelo: cada linha sai uma vez só.
    for (let i = 0; i < 6; i++) await enqueueOne(t, hook.id);
    const later = new Date(now.getTime() + 1_000);
    const racers = await Promise.all(
      Array.from({ length: 4 }, () => inTx(t, (tx) => repo.claimDue(tx, later, 3, 120_000))),
    );
    const raced = racers.flat().map((c) => c.id);
    expect(raced).toHaveLength(6);
    expect(new Set(raced).size).toBe(6);
  });

  it("posse vencida volta a ser reivindicada", async () => {
    const t = randomUUID();
    await migratorSql(
      `INSERT INTO tenant (id, name, plan) VALUES ($1, 'Notif posse', 'essencial')`,
      [t],
    );
    const hook = await create(t);
    await enqueueOne(t, hook.id);
    const now = new Date(Date.now() + 1_000);
    const [claimed] = await inTx(t, (tx) => repo.claimDue(tx, now, 20, 120_000));
    expect(claimed?.attempts).toBe(1);

    // Antes do fim da posse, nada; depois, a mesma entrega volta, com attempts 2.
    const before = new Date(now.getTime() + 119_000);
    expect(await inTx(t, (tx) => repo.claimDue(tx, before, 20, 120_000))).toEqual([]);
    const after = new Date(now.getTime() + 120_001);
    const [again] = await inTx(t, (tx) => repo.claimDue(tx, after, 20, 120_000));
    expect(again).toMatchObject({ id: must(claimed).id, attempts: 2 });
  });

  it("complete com posse vencida não sobrescreve a reivindicação seguinte (fencing por attempts)", async () => {
    const t = randomUUID();
    await migratorSql(
      `INSERT INTO tenant (id, name, plan) VALUES ($1, 'Notif cerca', 'essencial')`,
      [t],
    );
    const hook = await create(t);
    await enqueueOne(t, hook.id);
    const now = new Date(Date.now() + 1_000);
    // Worker A reivindica (attempts 1); a posse vence; worker B reivindica de novo (attempts 2).
    const [byA] = await inTx(t, (tx) => repo.claimDue(tx, now, 20, 120_000));
    expect(byA?.attempts).toBe(1);
    const later = new Date(now.getTime() + 120_001);
    const [byB] = await inTx(t, (tx) => repo.claimDue(tx, later, 20, 120_000));
    expect(byB).toMatchObject({ id: must(byA).id, attempts: 2 });

    // A termina atrasado: nada muda, e a posse de B continua intacta.
    expect(
      await inTx(t, (tx) =>
        repo.complete(tx, must(byA).id, 1, { status: "failed", lastError: "timeout" }),
      ),
    ).toBe(false);
    const [row] = await asOwner<{ status: string; attempts: number; next_attempt_at: Date }>(
      t,
      "SELECT status, attempts, next_attempt_at FROM notification_delivery WHERE id = $1",
      [must(byA).id],
    );
    expect(row).toMatchObject({ status: "pending", attempts: 2 });
    expect(row?.next_attempt_at.toISOString()).toBe(
      new Date(later.getTime() + 120_000).toISOString(),
    );

    // B conclui com a própria tentativa.
    expect(
      await inTx(t, (tx) =>
        repo.complete(tx, must(byA).id, 2, { status: "sent", lastStatusCode: 200 }),
      ),
    ).toBe(true);
  });

  it("complete grava sent, pending com nova espera e failed com código", async () => {
    const t = randomUUID();
    await migratorSql(`INSERT INTO tenant (id, name, plan) VALUES ($1, 'Notif fim', 'essencial')`, [
      t,
    ]);
    const hook = await create(t);
    for (let i = 0; i < 3; i++) await enqueueOne(t, hook.id);
    const now = new Date(Date.now() + 1_000);
    const claimed = await inTx(t, (tx) => repo.claimDue(tx, now, 20, 120_000));
    const [a, b, c] = claimed.map((x) => x.id);

    const next = new Date(now.getTime() + 60_000);
    expect(
      await inTx(t, (tx) => repo.complete(tx, must(a), 1, { status: "sent", lastStatusCode: 204 })),
    ).toBe(true);
    expect(
      await inTx(t, (tx) =>
        repo.complete(tx, must(b), 1, {
          status: "pending",
          nextAttemptAt: next,
          lastError: "http_5xx",
          lastStatusCode: 503,
        }),
      ),
    ).toBe(true);
    expect(
      await inTx(t, (tx) =>
        repo.complete(tx, must(c), 1, { status: "failed", lastError: "blocked_address" }),
      ),
    ).toBe(true);
    // `failed` sem código não compila (união discriminada).
    // @ts-expect-error -- `lastError` é obrigatório em `failed`
    const semCodigo: DeliveryResult = { status: "failed" };
    expect(semCodigo.status).toBe("failed");
    // Entrega já concluída não muda de novo.
    expect(
      await inTx(t, (tx) =>
        repo.complete(tx, must(a), 1, { status: "failed", lastError: "timeout" }),
      ),
    ).toBe(false);

    const byId = new Map(
      (await inTx(t, (tx) => repo.listDeliveries(tx, { limit: 50 }))).items.map((d) => [d.id, d]),
    );
    expect(byId.get(must(a))).toMatchObject({
      status: "sent",
      attempts: 1,
      lastError: null,
      lastStatusCode: 204,
    });
    expect(byId.get(must(a))?.sentAt).not.toBeNull();
    expect(byId.get(must(b))).toMatchObject({
      status: "pending",
      lastError: "http_5xx",
      lastStatusCode: 503,
      sentAt: null,
    });
    expect(byId.get(must(c))).toMatchObject({
      status: "failed",
      lastError: "blocked_address",
      lastStatusCode: null,
    });
    const [row] = await asOwner<{ next_attempt_at: Date }>(
      t,
      "SELECT next_attempt_at FROM notification_delivery WHERE id = $1",
      [must(b)],
    );
    expect(row?.next_attempt_at.toISOString()).toBe(next.toISOString());

    // Filtro por status e paginação do mais novo.
    const failed = await inTx(t, (tx) => repo.listDeliveries(tx, { status: "failed", limit: 50 }));
    expect(failed.items.map((d) => d.id)).toEqual([must(c)]);
  });

  it("listDeliveries pagina do mais novo e recusa cursor inválido", async () => {
    const t = randomUUID();
    await migratorSql(`INSERT INTO tenant (id, name, plan) VALUES ($1, 'Notif pág', 'essencial')`, [
      t,
    ]);
    const hook = await create(t);
    const other = await create(t, emailInput());
    const eventIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const eventId = randomUUID();
      eventIds.push(eventId);
      await enqueueOne(t, hook.id, eventId);
    }
    await enqueueOne(t, other.id);

    const newestFirst = [...eventIds].reverse();
    const list = (cursor: string | null) =>
      inTx(t, (tx) =>
        repo.listDeliveries(tx, { destinationId: hook.id, cursor: cursor ?? undefined, limit: 2 }),
      );
    const p1 = await list(null);
    expect(p1.items.map((d) => d.eventId)).toEqual(newestFirst.slice(0, 2));
    const p2 = await list(must(p1.nextCursor));
    expect(p2.items.map((d) => d.eventId)).toEqual(newestFirst.slice(2, 4));
    const p3 = await list(must(p2.nextCursor));
    expect(p3.items.map((d) => d.eventId)).toEqual(newestFirst.slice(4));
    expect(p3.nextCursor).toBeNull();
    expect((await inTx(t, (tx) => repo.listDeliveries(tx, { limit: 50 }))).items).toHaveLength(6);

    for (const bad of ["xyz", Buffer.from("nada|aqui").toString("base64url")]) {
      await expect(
        inTx(t, (tx) => repo.listDeliveries(tx, { cursor: bad, limit: 10 })),
      ).rejects.toBeInstanceOf(ValidationError);
    }
  });

  it("lastTestAt devolve o ping mais recente do destino", async () => {
    const t = randomUUID();
    await migratorSql(
      `INSERT INTO tenant (id, name, plan) VALUES ($1, 'Notif ping', 'essencial')`,
      [t],
    );
    const hook = await create(t);
    expect(await inTx(t, (tx) => repo.lastTestAt(tx, hook.id))).toBeNull();
    await enqueueOne(t, hook.id, randomUUID(), "monitor.alert");
    expect(await inTx(t, (tx) => repo.lastTestAt(tx, hook.id))).toBeNull();
    await enqueueOne(t, hook.id, randomUUID(), "ping");
    const at = must(await inTx(t, (tx) => repo.lastTestAt(tx, hook.id)));
    expect(at).toBeInstanceOf(Date);
    expect(Math.abs(at.getTime() - Date.now())).toBeLessThan(60_000);
    expect(await inTx(tenantB, (tx) => repo.lastTestAt(tx, hook.id))).toBeNull();
  });

  it("expireStale marca expired só o que passou de 24 h", async () => {
    const t = randomUUID();
    await migratorSql(
      `INSERT INTO tenant (id, name, plan) VALUES ($1, 'Notif expira', 'essencial')`,
      [t],
    );
    const hook = await create(t);
    const [old, fresh, oldSent] = [randomUUID(), randomUUID(), randomUUID()];
    for (const e of [old, fresh, oldSent]) await enqueueOne(t, hook.id, e);
    const now = new Date();
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
    await asOwner(t, "UPDATE notification_delivery SET created_at = $2 WHERE event_id = $1", [
      old,
      ago(24 * 3_600_000 + 1_000),
    ]);
    await asOwner(t, "UPDATE notification_delivery SET created_at = $2 WHERE event_id = $1", [
      fresh,
      ago(24 * 3_600_000 - 60_000),
    ]);
    await asOwner(
      t,
      `UPDATE notification_delivery SET created_at = $2, status = 'sent', sent_at = $2
        WHERE event_id = $1`,
      [oldSent, ago(48 * 3_600_000)],
    );

    expect(await inTx(t, (tx) => repo.expireStale(tx, now))).toBe(1);
    const rows = await asOwner<{ event_id: string; status: string; last_error: string | null }>(
      t,
      "SELECT event_id::text, status, last_error FROM notification_delivery",
    );
    const byEvent = new Map(rows.map((r) => [r.event_id, r]));
    expect(byEvent.get(old)).toMatchObject({ status: "failed", last_error: "expired" });
    expect(byEvent.get(fresh)).toMatchObject({ status: "pending", last_error: null });
    expect(byEvent.get(oldSent)).toMatchObject({ status: "sent", last_error: null });
    expect(await inTx(t, (tx) => repo.expireStale(tx, now))).toBe(0);
  });

  it("purgeOld apaga > 30 dias em todos os tenants, inclusive suspensos e sem pendente", async () => {
    const day = 86_400_000;
    const now = new Date();
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();

    // Tenant só com uma entrega enviada de 31 dias: o job nunca o visita por dueTenantIds.
    const sentOnly = randomUUID();
    await migratorSql(
      `INSERT INTO tenant (id, name, plan) VALUES ($1, 'Notif purga enviada', 'essencial')`,
      [sentOnly],
    );
    const hookS = await create(sentOnly);
    const oldSent = randomUUID();
    await enqueueOne(sentOnly, hookS.id, oldSent);
    await asOwner(
      sentOnly,
      `UPDATE notification_delivery SET created_at = $2, status = 'sent', sent_at = $2
        WHERE event_id = $1`,
      [oldSent, ago(31 * day)],
    );

    // Tenant suspenso com entrega de 31 dias (gravada como dono).
    const suspended = randomUUID();
    await migratorSql(
      `INSERT INTO tenant (id, name, plan, suspended_at) VALUES ($1, 'Notif purga susp', 'essencial', now())`,
      [suspended],
    );
    const [destX] = await asOwner<{ id: string }>(
      suspended,
      `INSERT INTO notification_destination (tenant_id, kind, name, emails, events)
       VALUES ($1, 'email', 's', ARRAY['x@example.com'], ARRAY['aop.finished']) RETURNING id::text`,
      [suspended],
    );
    const oldSuspended = randomUUID();
    await asOwner(
      suspended,
      `INSERT INTO notification_delivery (tenant_id, destination_id, event_id, event_type, payload,
                                          created_at)
       VALUES ($1, $2, $3, 'aop.finished', '{}', $4)`,
      [suspended, must(destX).id, oldSuspended, ago(31 * day)],
    );

    // Tenant comum: uma de 31 dias (falha) e uma de 29 dias (fica).
    const t = randomUUID();
    await migratorSql(
      `INSERT INTO tenant (id, name, plan) VALUES ($1, 'Notif purga', 'essencial')`,
      [t],
    );
    const hook = await create(t);
    const [old, recent] = [randomUUID(), randomUUID()];
    await enqueueOne(t, hook.id, old);
    await enqueueOne(t, hook.id, recent);
    await asOwner(
      t,
      `UPDATE notification_delivery SET created_at = $2, status = 'failed', last_error = 'expired'
        WHERE event_id = $1`,
      [old, ago(31 * day)],
    );
    await asOwner(t, "UPDATE notification_delivery SET created_at = $2 WHERE event_id = $1", [
      recent,
      ago(29 * day),
    ]);

    // Fora de contexto de tenant, como o job.
    expect(await repo.purgeOld(now)).toBeGreaterThanOrEqual(3);
    expect(await countOf("notification_delivery", sentOnly, "event_id = $1", [oldSent])).toBe(0);
    expect(await countOf("notification_delivery", suspended, "event_id = $1", [oldSuspended])).toBe(
      0,
    );
    expect(await countOf("notification_delivery", t, "event_id = $1", [old])).toBe(0);
    expect(await countOf("notification_delivery", t, "event_id = $1", [recent])).toBe(1);
    expect(await repo.purgeOld(now)).toBe(0);

    // O carina_app não manda no corte: um corte de agora (ou do futuro) ainda respeita os 30 dias
    // (a função usa LEAST(cutoff, now() - 30 dias)), então a de 29 dias fica.
    expect(await db.notificationPurgeOld(new Date())).toBe(0);
    expect(await db.notificationPurgeOld(new Date(now.getTime() + 365 * day))).toBe(0);
    expect(await countOf("notification_delivery", t, "event_id = $1", [recent])).toBe(1);

    // Endurecimento da função.
    const [fn] = await migratorSql<{ secdef: boolean; owner: string; public_exec: boolean }>(
      `SELECT p.prosecdef AS secdef, pg_get_userbyid(p.proowner) AS owner,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
         FROM pg_proc p WHERE p.proname = 'notification_purge_old'`,
    );
    expect(fn).toEqual({ secdef: true, owner: "carina_migrator", public_exec: false });
    const [cfg] = await migratorSql<{ config: string[] | null; app_exec: boolean }>(
      `SELECT p.proconfig AS config,
              has_function_privilege('carina_app', p.oid, 'EXECUTE') AS app_exec
         FROM pg_proc p WHERE p.proname = 'notification_purge_old'`,
    );
    expect(cfg).toEqual({ config: ["search_path=public, pg_temp"], app_exec: true });
  });

  it("remover destino apaga entregas", async () => {
    const t = randomUUID();
    await migratorSql(
      `INSERT INTO tenant (id, name, plan) VALUES ($1, 'Notif cascata', 'essencial')`,
      [t],
    );
    const hook = await create(t);
    const keep = await create(t, emailInput());
    await enqueueOne(t, hook.id);
    await enqueueOne(t, hook.id);
    await enqueueOne(t, keep.id);
    expect(await inTx(t, (tx) => repo.deleteDestination(tx, hook.id))).toBe(true);
    expect(await countOf("notification_delivery", t, "destination_id = $1", [hook.id])).toBe(0);
    expect(await countOf("notification_delivery", t, "destination_id = $1", [keep.id])).toBe(1);
  });

  it("carina_app não altera url, emails, kind nem o vínculo da entrega", async () => {
    const hook = await create(tenantA);
    await enqueueOne(tenantA, hook.id);
    const denied = [
      ["UPDATE notification_destination SET url = 'https://outro.example.com' WHERE id = $1"],
      ["UPDATE notification_destination SET kind = 'email' WHERE id = $1"],
      ["UPDATE notification_destination SET tenant_id = tenant_id WHERE id = $1"],
      ["UPDATE notification_delivery SET payload = '{}' WHERE destination_id = $1"],
      [
        "UPDATE notification_delivery SET destination_id = destination_id WHERE destination_id = $1",
      ],
      ["UPDATE notification_delivery SET event_id = event_id WHERE destination_id = $1"],
    ] as const;
    for (const [sql] of denied) {
      await expect(asApp(tenantA, sql, [hook.id]), sql).rejects.toMatchObject({ code: "42501" });
    }
    await expect(
      asApp(
        tenantA,
        `UPDATE notification_destination SET name = 'n', events = ARRAY['aop.finished'],
                enabled = false, secret_ciphertext = 'v1.x.y.z' WHERE id = $1`,
        [hook.id],
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
  });

  it("notification_due_tenant_ids() ignora tenant suspenso e o que não tem vencida", async () => {
    // Vencida: pending com next_attempt_at no passado.
    const hookV = await create(tenantVencida);
    await enqueueOne(tenantVencida, hookV.id);
    // Sem vencida: uma pending no futuro, uma enviada e uma falha antigas.
    const hookS = await create(tenantSemVencida);
    const [future, sent, failed] = [randomUUID(), randomUUID(), randomUUID()];
    for (const e of [future, sent, failed]) await enqueueOne(tenantSemVencida, hookS.id, e);
    await asOwner(
      tenantSemVencida,
      `UPDATE notification_delivery SET next_attempt_at = now() + interval '1 hour'
        WHERE event_id = $1`,
      [future],
    );
    await asOwner(
      tenantSemVencida,
      `UPDATE notification_delivery SET status = 'sent', sent_at = now() WHERE event_id = $1`,
      [sent],
    );
    await asOwner(
      tenantSemVencida,
      `UPDATE notification_delivery SET status = 'failed', last_error = 'http_4xx'
        WHERE event_id = $1`,
      [failed],
    );
    // Suspenso com entrega vencida (gravada como dono).
    const [destS] = await asOwner<{ id: string }>(
      tenantSuspenso,
      `INSERT INTO notification_destination (tenant_id, kind, name, emails, events)
       VALUES ($1, 'email', 's', ARRAY['x@example.com'], ARRAY['aop.finished']) RETURNING id::text`,
      [tenantSuspenso],
    );
    await asOwner(
      tenantSuspenso,
      `INSERT INTO notification_delivery (tenant_id, destination_id, event_id, event_type, payload,
                                          next_attempt_at)
       VALUES ($1, $2, $3, 'aop.finished', '{}', now() - interval '1 minute')`,
      [tenantSuspenso, must(destS).id, randomUUID()],
    );

    const ids = await repo.dueTenantIds();
    expect(ids).toContain(tenantVencida);
    expect(ids).not.toContain(tenantSemVencida);
    expect(ids).not.toContain(tenantSuspenso);
    expect(new Set(ids).size).toBe(ids.length);

    const [fn] = await migratorSql<{
      secdef: boolean;
      owner: string;
      public_exec: boolean;
      app_exec: boolean;
      config: string[];
    }>(
      `SELECT p.prosecdef AS secdef, pg_get_userbyid(p.proowner) AS owner,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
              has_function_privilege('carina_app', p.oid, 'EXECUTE') AS app_exec,
              p.proconfig AS config
         FROM pg_proc p WHERE p.proname = 'notification_due_tenant_ids'`,
    );
    expect(fn).toEqual({
      secdef: true,
      owner: "carina_migrator",
      public_exec: false,
      app_exec: true,
      config: ["search_path=public, pg_temp"],
    });
  });

  it("índice parcial das pendentes por next_attempt_at", async () => {
    const rows = await migratorSql<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'notification_delivery'`,
    );
    expect(
      rows.some(
        (r) =>
          /\(next_attempt_at\)/.test(r.indexdef) && /WHERE \(status = 'pending'/.test(r.indexdef),
      ),
    ).toBe(true);
  });
});
