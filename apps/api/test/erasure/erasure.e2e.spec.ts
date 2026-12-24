/**
 * Exclusão dos dados de um cliente final (LGPD): `DELETE /api/clients/:clientId`, a função
 * `erase_client` (migração 0018) e a varredura das conversas gravadas depois.
 *
 * O teste principal grava o cliente em TODAS as tabelas que podem citá-lo e depois procura o
 * externalId e o uuid em todas as tabelas do banco: uma tabela nova com dado de cliente que a exclusão
 * não alcance quebra a guarda do catálogo ou a busca.
 */
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ClientErasureSchema, InvoiceSchema, ProblemSchema } from "@carina/shared";
import { BillingModule } from "../../src/modules/billing/billing.module.js";
import { ErasureModule } from "../../src/modules/erasure/erasure.module.js";
import { ErasureSweepJob } from "../../src/modules/erasure/erasure-sweep.job.js";
import { createTestApp, type SeededTenant, type TestApp } from "../setup/app.js";
import { appUrl, inRlsTransaction, migratorSql, must, withPgClient } from "../setup/db.js";
import { redisDbOf } from "../setup/redis-dbs.js";

interface Seeded {
  id: string;
  externalId: string;
}

/** Tabelas com `client_id`, mais as que citam o cliente de outro jeito. */
const WITH_CLIENT_ID = [
  "aop_run",
  "approval_request",
  "audit_event",
  "client_erasure",
  "executed_action",
  "import_file",
  "import_job",
  "kg_chunk",
  "kg_document",
  "kg_entity",
  "kg_mention",
  "kg_relation",
  "portfolio_alert",
  "position",
  "transaction",
  "usage_record",
];
const THREAD_TABLES = ["checkpoints", "checkpoint_blobs", "checkpoint_writes"];

describe("exclusão dos dados de um cliente final", () => {
  let t: TestApp;
  let server: Parameters<typeof request>[0];
  let A: SeededTenant;
  let B: SeededTenant;

  beforeAll(async () => {
    t = await createTestApp({
      imports: [BillingModule, ErasureModule],
      redisDb: redisDbOf("erasure/erasure.e2e.spec.ts"),
      env: { BILLING_START_MONTH: "2020-01" },
    });
    server = t.app.getHttpServer() as Parameters<typeof request>[0];
    A = await t.seedTenant({ name: "Exclusão A" });
    B = await t.seedTenant({ name: "Exclusão B" });
  });
  afterAll(async () => {
    await t?.close();
  });

  const erase = (externalId: string, key = A.keys.admin) =>
    request(server)
      .delete(`/api/clients/${encodeURIComponent(externalId)}`)
      .set("Authorization", `Bearer ${key}`);

  const thread = async (tenantId: string, clientId: string) => {
    const id = `${tenantId}:${clientId}:${randomUUID()}`;
    await migratorSql(
      `INSERT INTO langgraph.checkpoints (thread_id, checkpoint_id, checkpoint) VALUES ($1, '1', '{}')`,
      [id],
    );
    await migratorSql(
      `INSERT INTO langgraph.checkpoint_blobs (thread_id, channel, version, type, blob)
       VALUES ($1, 'messages', '1', 'json', 'conversa')`,
      [id],
    );
    await migratorSql(
      `INSERT INTO langgraph.checkpoint_writes (thread_id, checkpoint_id, task_id, idx, channel, blob)
       VALUES ($1, '1', 't', 0, 'messages', 'conversa')`,
      [id],
    );
    return id;
  };
  const threadRows = async (tenantId: string, clientId: string) => {
    let n = 0;
    for (const table of THREAD_TABLES) {
      const [row] = await migratorSql<{ n: number }>(
        `SELECT count(*)::int AS n FROM langgraph.${table} WHERE starts_with(thread_id, $1)`,
        [`${tenantId}:${clientId}:`],
      );
      n += must(row).n;
    }
    return n;
  };

  /** Um cliente com uma linha em cada tabela que pode citá-lo. */
  const seedClient = async (
    tenantId: string,
    externalId = `cliente-${randomUUID()}`,
    execution = "succeeded",
  ): Promise<Seeded> => {
    const id = randomUUID();
    const sql = (text: string, params: unknown[]) =>
      migratorSql<{ id: string }>(text, params, { tenantId, clientId: id });
    const insert = async (text: string, params: unknown[]) => must((await sql(text, params))[0]).id;
    await sql(`INSERT INTO client (id, tenant_id, external_id) VALUES ($1, $2, $3)`, [
      id,
      tenantId,
      externalId,
    ]);
    const threadId = await thread(tenantId, id);
    const approval = await insert(
      `INSERT INTO approval_request (id, tenant_id, client_id, thread_id, agent, action, risk, payload,
         status, expires_at)
       VALUES ($1, $2, $3, $4, 'executor', 'place_trade', 'high', '{}', 'approved', now()) RETURNING id`,
      [randomUUID(), tenantId, id, threadId],
    );
    await sql(
      `INSERT INTO executed_action (approval_request_id, tenant_id, client_id, status)
       VALUES ($1, $2, $3, $4)`,
      [approval, tenantId, id, execution],
    );
    await sql(
      `INSERT INTO position (tenant_id, client_id, source, external_id, institution, kind,
         asset_class, name, value_brl, as_of)
       VALUES ($1, $2, 'synthetic', 'p', 'XP', 'investment', 'stock', 'X', 100, current_date)`,
      [tenantId, id],
    );
    await sql(
      `INSERT INTO transaction (tenant_id, client_id, source, external_id, institution, account, date,
         description, amount_brl, kind)
       VALUES ($1, $2, 'synthetic', 't', 'XP', 'c', current_date, 'pix', 10, 'cash')`,
      [tenantId, id],
    );
    const job = await insert(
      `INSERT INTO import_job (tenant_id, client_id, format, file_name, file_sha256)
       VALUES ($1, $2, 'ofx', 'extrato.ofx', $3) RETURNING id`,
      [tenantId, id, randomUUID()],
    );
    await sql(
      `INSERT INTO import_file (import_job_id, tenant_id, client_id, bytes) VALUES ($1, $2, $3, 'x')`,
      [job, tenantId, id],
    );
    const doc = await insert(
      `INSERT INTO kg_document (tenant_id, client_id, source, title) VALUES ($1, $2, 's', 't') RETURNING id`,
      [tenantId, id],
    );
    const chunk = await insert(
      `INSERT INTO kg_chunk (tenant_id, client_id, document_id, content) VALUES ($1, $2, $3, 'c') RETURNING id`,
      [tenantId, id, doc],
    );
    const entity = await insert(
      `INSERT INTO kg_entity (tenant_id, client_id, type, name) VALUES ($1, $2, 'asset', 'X') RETURNING id`,
      [tenantId, id],
    );
    await sql(
      `INSERT INTO kg_relation (tenant_id, client_id, source_id, target_id, type, chunk_id)
       VALUES ($1, $2, $3, $3, 'r', $4)`,
      [tenantId, id, entity, chunk],
    );
    await sql(
      `INSERT INTO kg_mention (tenant_id, client_id, chunk_id, entity_id) VALUES ($1, $2, $3, $4)`,
      [tenantId, id, chunk, entity],
    );
    await sql(
      `INSERT INTO portfolio_alert (tenant_id, client_id, asset_code, direction, change_pct, price, trading_day)
       VALUES ($1, $2, 'PETR4', 'up', 6, 30, current_date)`,
      [tenantId, id],
    );
    await sql(
      `INSERT INTO usage_record (tenant_id, client_id, work_type, price_brl, duration_ms, credits)
       VALUES ($1, $2, 'analysis', 1, 1, 3)`,
      [tenantId, id],
    );
    await sql(
      `INSERT INTO audit_event (tenant_id, client_id, channel, query, flags, agents, response_digest)
       VALUES ($1, $2, 'rest', $3, '[{"code":"x"}]', ARRAY['insight'], 'abc')`,
      [tenantId, id, `Como está a carteira de ${externalId}?`],
    );
    const aop = await insert(
      `INSERT INTO aop (tenant_id, name, description, agents, frequency, weekday, day, hour, client_ids)
       VALUES ($1, 'só dele', 'd', ARRAY['insight'], 'daily', 0, 1, 9, ARRAY[$2]) RETURNING id`,
      [tenantId, externalId],
    );
    await sql(
      `INSERT INTO aop_run (tenant_id, aop_id, client_id, fire_at, trigger, status, failure_code)
       VALUES ($1, $2, $3, now(), 'schedule', 'failed', 'agents_failed')`,
      [tenantId, aop, id],
    );
    const destination = await insert(
      `INSERT INTO notification_destination (tenant_id, kind, name, emails, events)
       VALUES ($1, 'email', 'equipe', ARRAY['a@example.com'], ARRAY['monitor.alert']) RETURNING id`,
      [tenantId],
    );
    await sql(
      `INSERT INTO notification_delivery (tenant_id, destination_id, event_id, event_type, payload)
       VALUES ($1, $2, $3, 'monitor.alert', jsonb_build_object('clientExternalId', $4::text))`,
      [tenantId, destination, randomUUID(), externalId],
    );
    return { id, externalId };
  };

  /** Tabelas de `public` e `langgraph` com alguma linha do tenant que cite `text`. */
  const tablesCiting = async (tenantId: string, clientId: string, text: string) => {
    const tables = await migratorSql<{ t: string }>(
      `SELECT schemaname || '.' || tablename AS t FROM pg_tables
        WHERE schemaname IN ('public', 'langgraph') ORDER BY 1`,
    );
    const found: string[] = [];
    for (const { t: table } of tables) {
      const [row] = await migratorSql<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${table} x WHERE strpos(x::text, $1) > 0`,
        [text],
        { tenantId, clientId },
      );
      if (must(row).n > 0) found.push(table);
    }
    return found;
  };

  it("guarda do catálogo: toda tabela com client_id está no seed deste teste", async () => {
    const rows = await migratorSql<{ t: string }>(
      `SELECT table_name AS t FROM information_schema.columns c
        WHERE table_schema = 'public' AND column_name = 'client_id' ORDER BY table_name COLLATE "C"`,
    );
    expect(rows.map((r) => r.t)).toEqual(WITH_CLIENT_ID);
  });

  it("não sobra o externalId nem o uuid em tabela nenhuma, só o registro da exclusão", async () => {
    const c = await seedClient(A.tenantId);
    // O seed cita mesmo o cliente em todas elas (senão a busca abaixo não provaria nada).
    const before = await tablesCiting(A.tenantId, c.id, c.id);
    expect(before).toEqual(
      expect.arrayContaining(
        WITH_CLIENT_ID.filter((x) => x !== "client_erasure")
          .map((x) => `public.${x}`)
          .concat(THREAD_TABLES.map((x) => `langgraph.${x}`)),
      ),
    );
    expect(await tablesCiting(A.tenantId, c.id, c.externalId)).toEqual([
      "public.aop",
      "public.audit_event",
      "public.client",
      "public.notification_delivery",
    ]);

    const res = await erase(c.externalId);
    expect(res.status).toBe(200);
    expect(ClientErasureSchema.parse(res.body).id).toBe(c.id);
    expect(await tablesCiting(A.tenantId, c.id, c.externalId)).toEqual([]);
    expect(await tablesCiting(A.tenantId, c.id, c.id)).toEqual(["public.client_erasure"]);
    const [record] = await migratorSql<{ requested_by_key_id: string | null }>(
      `SELECT requested_by_key_id FROM client_erasure WHERE client_id = $1`,
      [c.id],
      { tenantId: A.tenantId },
    );
    expect(must(record).requested_by_key_id).not.toBeNull();
    // Repetir: o cliente não existe mais.
    expect((await erase(c.externalId)).status).toBe(404);
  });

  it("não toca nos outros clientes do tenant, nem no homônimo de outro tenant", async () => {
    const c = await seedClient(A.tenantId);
    const vizinho = await seedClient(A.tenantId);
    const homonimo = await seedClient(B.tenantId, c.externalId);
    const shared = must(
      (
        await migratorSql<{ id: string }>(
          `INSERT INTO aop (tenant_id, name, description, agents, frequency, weekday, day, hour, client_ids)
           VALUES ($1, 'dois', 'd', ARRAY['insight'], 'daily', 0, 1, 9, $2) RETURNING id`,
          [A.tenantId, [c.externalId, vizinho.externalId]],
          { tenantId: A.tenantId },
        )
      )[0],
    ).id;
    const state = async (tenantId: string, x: Seeded) => [
      await tablesCiting(tenantId, x.id, x.id),
      await tablesCiting(tenantId, x.id, x.externalId),
      await threadRows(tenantId, x.id),
    ];
    const antes = [await state(A.tenantId, vizinho), await state(B.tenantId, homonimo)];
    expect((await erase(c.externalId)).status).toBe(200);
    expect([await state(A.tenantId, vizinho), await state(B.tenantId, homonimo)]).toEqual(antes);
    const [aop] = await migratorSql<{ client_ids: string[] }>(
      `SELECT client_ids FROM aop WHERE id = $1`,
      [shared],
      { tenantId: A.tenantId },
    );
    expect(must(aop).client_ids).toEqual([vizinho.externalId]);
  });

  it("a fatura do mês não muda e a auditoria fica sem o texto", async () => {
    const C = await t.seedTenant({ name: "Exclusão C" });
    const c = await seedClient(C.tenantId);
    const invoice = async () => {
      const res = await request(server)
        .get("/api/billing/invoice")
        .set("Authorization", `Bearer ${C.keys.chat}`);
      return InvoiceSchema.parse(res.body);
    };
    const antes = await invoice();
    expect(antes.creditsUsed).toBe(3);
    expect((await erase(c.externalId, C.keys.admin)).status).toBe(200);
    expect(await invoice()).toEqual(antes);
    const audit = await migratorSql(
      `SELECT client_id, query, response_digest, channel, agents, flags FROM audit_event WHERE tenant_id = $1`,
      [C.tenantId],
      { tenantId: C.tenantId },
    );
    expect(audit).toEqual([
      {
        client_id: null,
        query: "[eliminado]",
        response_digest: null,
        channel: "rest",
        agents: ["insight"],
        flags: [{ code: "x" }],
      },
    ]);
  });

  it("com uma ação em execução → 409 client_busy, e nada é apagado", async () => {
    const c = await seedClient(A.tenantId, undefined, "started");
    const antes = await tablesCiting(A.tenantId, c.id, c.id);
    const res = await erase(c.externalId);
    expect(res.status).toBe(409);
    expect(ProblemSchema.parse(res.body).type).toMatch(/client_busy$/);
    expect(await tablesCiting(A.tenantId, c.id, c.id)).toEqual(antes);
  });

  it("sem escopo admin → 403; cliente de outro tenant ou inexistente → 404 idênticos", async () => {
    const c = await seedClient(A.tenantId);
    for (const key of [A.keys.chat, A.keys.ingest, A.keys.approver]) {
      expect((await erase(c.externalId, key)).status).toBe(403);
    }
    const alheio = await erase(c.externalId, B.keys.admin);
    const nenhum = await erase(`nao-existe-${randomUUID()}`, B.keys.admin);
    expect([alheio.status, nenhum.status]).toEqual([404, 404]);
    const semTrace = (body: object) => ({ ...body, traceId: undefined, instance: undefined });
    expect(semTrace(alheio.body as object)).toEqual(semTrace(nenhum.body as object));
    expect((await tablesCiting(A.tenantId, c.id, c.id)).length).toBeGreaterThan(10);
  });

  it("gravação concorrente do mesmo cliente espera e falha: nada nasce órfão", async () => {
    const c = await seedClient(A.tenantId);
    const audit = `INSERT INTO audit_event (tenant_id, client_id, channel, query)
                   VALUES ($1, $2, 'rest', 'tarde demais')`;
    await withPgClient(appUrl(), async (one) => {
      await one.query("BEGIN");
      await one.query("SELECT set_config('app.tenant_id', $1, true)", [A.tenantId]);
      expect((await one.query("SELECT erase_client($1)", [c.id])).rows).toEqual([
        { erase_client: "erased" },
      ]);
      const late = migratorSql(audit, [A.tenantId, c.id], { tenantId: A.tenantId }).then(
        () => "gravou",
        (err: { code?: string }) => err.code,
      );
      await one.query("COMMIT");
      expect(await late).toBe("23503");
    });
  });

  it("a varredura apaga a conversa gravada depois da exclusão, e só a dos excluídos", async () => {
    const c = await seedClient(A.tenantId);
    const vivo = await seedClient(A.tenantId);
    expect((await erase(c.externalId)).status).toBe(200);
    await thread(A.tenantId, c.id); // um turno que ainda rodava
    const outros = await threadRows(A.tenantId, vivo.id);
    const job = t.app.get(ErasureSweepJob);
    expect(await job.runOnce()).toEqual({ skipped: false, rows: 3 });
    expect(await threadRows(A.tenantId, c.id)).toBe(0);
    expect(await threadRows(A.tenantId, vivo.id)).toBe(outros);
  });

  it("carina_app não grava client_erasure, não mexe na auditoria e não chama a função interna", async () => {
    await withPgClient(appUrl(), async (db) => {
      for (const sql of [
        `INSERT INTO client_erasure (tenant_id, client_id) VALUES ('${A.tenantId}', gen_random_uuid())`,
        `DELETE FROM client_erasure`,
        `UPDATE audit_event SET query = 'x'`,
        `SELECT erase_client_threads('${A.tenantId}', gen_random_uuid())`,
      ]) {
        await expect(
          inRlsTransaction(db, { tenantId: A.tenantId }, () => db.query(sql)),
        ).rejects.toMatchObject({ code: "42501" });
      }
      await expect(db.query("SELECT erase_client(gen_random_uuid())")).rejects.toThrow(
        /app\.tenant_id/,
      );
    });
  });

  it("refazer na restauração: ignora execução em curso e registra mesmo sem o cliente", async () => {
    const c = await seedClient(A.tenantId, undefined, "started");
    const sumido = randomUUID();
    for (const id of [c.id, sumido, sumido]) {
      const [r] = await migratorSql<{ r: string }>(
        `SELECT erase_client($1, NULL, true) AS r`,
        [id],
        { tenantId: A.tenantId },
      );
      expect(must(r).r).toBe("erased");
      expect(await tablesCiting(A.tenantId, id, id)).toEqual(["public.client_erasure"]);
    }
  });
});
