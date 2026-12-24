import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { appUrl, inRlsTransaction, migratorSql, must, withPgClient } from "../setup/db.js";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const asApp = <T>(fn: (c: pg.Client) => Promise<T>) => withPgClient(appUrl(), fn);

describe("migrações: papéis, grants e RLS (conectado como carina_app)", () => {
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const clientA1 = randomUUID();
  const clientA2 = randomUUID();
  const entityA1 = randomUUID();
  const entityA2 = randomUUID();
  const keyHash = sha256(`sk-live-${randomUUID()}`);
  const revokedHash = sha256(`sk-live-${randomUUID()}`);

  beforeAll(async () => {
    await migratorSql(
      `INSERT INTO tenant (id, name, plan, rpm, monthly_quota)
       VALUES ($1, 'Tenant A', 'essencial', 120, 1000), ($2, 'Tenant B', 'essencial', 60, 0)`,
      [tenantA, tenantB],
    );
    await migratorSql(
      `INSERT INTO api_key (tenant_id, hash, prefix, scopes, revoked_at)
       VALUES ($1, $2, 'sk-live-aaaa', ARRAY['chat','inbox:decide'], NULL),
              ($1, $3, 'sk-live-bbbb', ARRAY['chat'], now())`,
      [tenantA, keyHash, revokedHash],
    );
    await migratorSql(
      `INSERT INTO client (id, tenant_id, external_id) VALUES ($1, $3, 'a1'), ($2, $3, 'a2')`,
      [clientA1, clientA2, tenantA],
      { tenantId: tenantA },
    );
    await migratorSql(
      `INSERT INTO position (tenant_id, client_id, source, external_id, institution, kind,
                             asset_class, asset_code, name, quantity, value_brl, as_of)
       VALUES ($1, $2, 'synthetic', 'p1', 'XP', 'investment', 'stock', 'PETR4', 'Petrobras PN',
               100, 3850.25, current_date)`,
      [tenantA, clientA1],
      { tenantId: tenantA },
    );
    await migratorSql(
      `INSERT INTO kg_entity (id, tenant_id, client_id, type, name) VALUES ($1, $2, $3, 'asset', 'PETR4')`,
      [entityA1, tenantA, clientA1],
      { tenantId: tenantA, clientId: clientA1 },
    );
    await migratorSql(
      `INSERT INTO kg_entity (id, tenant_id, client_id, type, name) VALUES ($1, $2, $3, 'asset', 'VALE3')`,
      [entityA2, tenantA, clientA2],
      { tenantId: tenantA, clientId: clientA2 },
    );
  });

  it("SELECT em position sem app.tenant_id não devolve nada (falha fechada)", async () => {
    await asApp(async (c) => {
      const without = await c.query<{ n: string }>("SELECT count(*) AS n FROM position");
      expect(without.rows[0]?.n).toBe("0");

      // A linha existe: com o tenant fixado, aparece.
      const withTenant = await inRlsTransaction(c, { tenantId: tenantA }, () =>
        c.query<{ n: string }>("SELECT count(*) AS n FROM position"),
      );
      expect(withTenant.rows[0]?.n).toBe("1");

      // Outro tenant não vê.
      const other = await inRlsTransaction(c, { tenantId: tenantB }, () =>
        c.query<{ n: string }>("SELECT count(*) AS n FROM position"),
      );
      expect(other.rows[0]?.n).toBe("0");
    });
  });

  // Append-only (REVOKE UPDATE, DELETE, TRUNCATE na 0002): o INSERT do carina_app passa e cada
  // alteração falha com 42501 (insufficient_privilege) citando a tabela, não com outro erro.
  const appendOnly = [
    {
      table: "audit_event",
      insert: `INSERT INTO audit_event (tenant_id, channel, query) VALUES ($1, 'chat', 'q')`,
      update: "UPDATE audit_event SET query = 'x'",
    },
    {
      table: "usage_record",
      insert: `INSERT INTO usage_record (tenant_id, work_type, price_brl, duration_ms, credits)
               VALUES ($1, 'query', 1.50, 1, 1)`,
      update: "UPDATE usage_record SET price_brl = 0",
    },
  ] as const;

  for (const { table, insert, update } of appendOnly) {
    it(`${table} é append-only: INSERT funciona; UPDATE, DELETE e TRUNCATE dão 42501 permission denied`, async () => {
      await asApp(async (c) => {
        await inRlsTransaction(c, { tenantId: tenantA }, () => c.query(insert, [tenantA]));
        for (const sql of [update, `DELETE FROM ${table}`, `TRUNCATE ${table}`]) {
          await expect(
            inRlsTransaction(c, { tenantId: tenantA }, () => c.query(sql)),
            sql,
          ).rejects.toMatchObject({
            code: "42501",
            message: `permission denied for table ${table}`,
          });
        }
        // A linha inserida continua lá (nada foi alterado nem apagado).
        const { rows } = await inRlsTransaction(c, { tenantId: tenantA }, () =>
          c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`),
        );
        expect(rows[0]?.n).toBeGreaterThanOrEqual(1);
      });
    });
  }

  it("api_key é inacessível para carina_app", async () => {
    await asApp(async (c) => {
      await expect(c.query("SELECT * FROM api_key")).rejects.toThrow(/permission denied/);
    });
  });

  it("resolve_api_key devolve o tenant da chave ativa e ignora a revogada", async () => {
    await asApp(async (c) => {
      const { rows } = await c.query("SELECT * FROM resolve_api_key($1)", [keyHash]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tenant_id: tenantA,
        tenant_name: "Tenant A",
        scopes: ["chat", "inbox:decide"],
        rpm: 120,
        monthly_quota: 1000,
      });
      expect(rows[0]?.key_id).toEqual(expect.any(String));

      const revoked = await c.query("SELECT * FROM resolve_api_key($1)", [revokedHash]);
      expect(revoked.rows).toHaveLength(0);
    });
  });

  it("resolve_api_key_by_id: chave ativa pelo id; revogada, inexistente ou de tenant suspenso → nada", async () => {
    const suspended = randomUUID();
    const suspendedHash = sha256(`sk-live-${randomUUID()}`);
    await migratorSql(
      `INSERT INTO tenant (id, name, plan, rpm, monthly_quota) VALUES ($1, 'Suspenso', 'essencial', 60, 0)`,
      [suspended],
    );
    await migratorSql(
      `INSERT INTO api_key (tenant_id, hash, prefix, scopes) VALUES ($1, $2, 'sk-live-cccc', ARRAY['chat'])`,
      [suspended, suspendedHash],
    );
    const ids = await migratorSql<{ id: string; hash: string }>(
      `SELECT id, hash FROM api_key WHERE hash = ANY($1::text[])`,
      [[keyHash, revokedHash, suspendedHash]],
    );
    const idOf = (h: string) => ids.find((r) => r.hash === h)?.id;
    await asApp(async (c) => {
      const active = await c.query("SELECT * FROM resolve_api_key_by_id($1)", [idOf(keyHash)]);
      expect(active.rows).toHaveLength(1);
      expect(active.rows[0]).toMatchObject({ tenant_id: tenantA, rpm: 120, monthly_quota: 1000 });
      const revoked = await c.query("SELECT * FROM resolve_api_key_by_id($1)", [idOf(revokedHash)]);
      expect(revoked.rows).toHaveLength(0);
      const missing = await c.query("SELECT * FROM resolve_api_key_by_id($1)", [randomUUID()]);
      expect(missing.rows).toHaveLength(0);
      // Ainda não suspenso: as duas funções resolvem.
      expect(
        (await c.query("SELECT * FROM resolve_api_key($1)", [suspendedHash])).rows,
      ).toHaveLength(1);
    });
    await migratorSql(`UPDATE tenant SET suspended_at = now() WHERE id = $1`, [suspended]);
    await asApp(async (c) => {
      const byId = await c.query("SELECT * FROM resolve_api_key_by_id($1)", [idOf(suspendedHash)]);
      expect(byId.rows).toHaveLength(0);
      const byHash = await c.query("SELECT * FROM resolve_api_key($1)", [suspendedHash]);
      expect(byHash.rows).toHaveLength(0);
    });
  });

  it("resolve_api_key e resolve_api_key_by_id não são sombreadas por tabelas temporárias de carina_app", async () => {
    const forgedTenant = randomUUID();
    const forgedHash = sha256(`sk-live-${randomUUID()}`);
    const forgedKeyId = randomUUID();
    const [realKey] = await migratorSql<{ id: string }>(`SELECT id FROM api_key WHERE hash = $1`, [
      keyHash,
    ]);
    const realKeyId = must(realKey).id;
    await asApp(async (c) => {
      // carina_app tem TEMPORARY (via PUBLIC): tenta sombrear api_key e tenant com pg_temp.
      await c.query(`CREATE TEMP TABLE api_key (id uuid, tenant_id uuid, hash text, prefix text,
                       scopes text[], label text, revoked_at timestamptz, created_at timestamptz)`);
      await c.query(`CREATE TEMP TABLE tenant (id uuid, name text, plan text, rpm int,
                       monthly_quota int, created_at timestamptz)`);
      await c.query(
        `INSERT INTO pg_temp.tenant VALUES ($1, 'Forjado', 'essencial', 9999, 0, now())`,
        [forgedTenant],
      );
      await c.query(
        `INSERT INTO pg_temp.api_key VALUES ($4, $1, $2, 'x', ARRAY['admin'], NULL, NULL, now()),
                                            ($5, $1, $3, 'x', ARRAY['admin'], NULL, NULL, now())`,
        [forgedTenant, forgedHash, keyHash, forgedKeyId, realKeyId],
      );
      // Dono das tabelas temporárias, o atacante libera a leitura para o definer da função.
      await c.query("GRANT SELECT ON pg_temp.api_key, pg_temp.tenant TO PUBLIC");

      const forged = await c.query("SELECT * FROM resolve_api_key($1)", [forgedHash]);
      expect(forged.rows).toHaveLength(0);

      const real = await c.query("SELECT * FROM resolve_api_key($1)", [keyHash]);
      expect(real.rows).toHaveLength(1);
      expect(real.rows[0]).toMatchObject({ tenant_id: tenantA, tenant_name: "Tenant A" });

      // Pelo id (revalidação dos sockets): a chave forjada não existe; a real volta com o tenant real.
      const forgedById = await c.query("SELECT * FROM resolve_api_key_by_id($1)", [forgedKeyId]);
      expect(forgedById.rows).toHaveLength(0);
      const realById = await c.query("SELECT * FROM resolve_api_key_by_id($1)", [realKeyId]);
      expect(realById.rows).toHaveLength(1);
      expect(realById.rows[0]).toMatchObject({ tenant_id: tenantA, tenant_name: "Tenant A" });
    });
  });

  it("toda tabela de dados tem RLS com FORCE e política (guarda para tabelas futuras)", async () => {
    const tables = await migratorSql<{
      relname: string;
      rls: boolean;
      force: boolean;
      policies: string;
    }>(
      `SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
              (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND c.relname NOT IN ('_prisma_migrations', 'tenant', 'api_key')
       ORDER BY c.relname`,
    );
    expect(tables.map((t) => t.relname)).toEqual([
      "aop",
      "aop_run",
      "approval_request",
      "audit_event",
      "billing_config",
      "client",
      "client_erasure",
      "executed_action",
      "import_file",
      "import_job",
      "invoice",
      "kg_chunk",
      "kg_document",
      "kg_entity",
      "kg_mention",
      "kg_relation",
      "notification_delivery",
      "notification_destination",
      "portfolio_alert",
      "position",
      "strategy",
      "transaction",
      "usage_record",
    ]);
    for (const t of tables) {
      expect({
        table: t.relname,
        rls: t.rls,
        force: t.force,
        hasPolicy: Number(t.policies) > 0,
      }).toEqual({ table: t.relname, rls: true, force: true, hasPolicy: true });
    }
  });

  it("toda função SECURITY DEFINER é do migrator, com search_path fixo e EXECUTE só para carina_app", async () => {
    const fns = await migratorSql<{
      name: string;
      owner: string;
      config: string[] | null;
      public_exec: boolean;
      app_exec: boolean;
    }>(
      `SELECT p.proname AS name, pg_get_userbyid(p.proowner) AS owner, p.proconfig AS config,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
              has_function_privilege('carina_app', p.oid, 'EXECUTE') AS app_exec
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prosecdef
        ORDER BY p.proname`,
    );
    expect(fns.map((f) => f.name)).toEqual([
      "active_tenant_ids",
      "aop_tenant_ids",
      "billing_tenants_to_close",
      "erase_client",
      "import_cleanup_tenant_ids",
      "monitor_tenant_ids",
      "notification_due_tenant_ids",
      "notification_purge_old",
      "resolve_api_key",
      "resolve_api_key_by_id",
      "set_overage_cap",
      "sweep_erased_threads",
    ]);
    for (const f of fns) {
      expect({ ...f, name: f.name }).toEqual({
        name: f.name,
        owner: "carina_migrator",
        config: ["search_path=public, pg_temp"],
        public_exec: false,
        app_exec: true,
      });
    }
  });

  it("kg_relation não aceita entidade de outro cliente (FK composta)", async () => {
    await asApp(async (c) => {
      const insert = (sourceId: string) =>
        inRlsTransaction(c, { tenantId: tenantA, clientId: clientA1 }, () =>
          c.query(
            `INSERT INTO kg_relation (tenant_id, client_id, source_id, target_id, type)
             VALUES ($1, $2, $3, $4, 'related_to')`,
            [tenantA, clientA1, sourceId, entityA1],
          ),
        );

      await expect(insert(entityA2)).rejects.toMatchObject({
        code: "23503", // foreign_key_violation
        message: expect.stringMatching(/foreign key/),
      });
      // Controle: com a entidade do próprio cliente, a inserção passa.
      await expect(insert(entityA1)).resolves.toBeDefined();
    });
  });
});

describe("migração 0007_imports: import_job (opções, falha, progresso) e import_file", () => {
  const tenantId = randomUUID();
  const clientId = randomUUID();
  const ctx = { tenantId, clientId };

  const insertJob = (c: pg.Client, over: { status?: string; format?: string } = {}) =>
    c.query<{ id: string }>(
      `INSERT INTO import_job (tenant_id, client_id, format, file_name, file_sha256, status)
       VALUES ($1, $2, $3, 'extrato', $4, $5) RETURNING id`,
      [tenantId, clientId, over.format ?? "ofx", sha256(randomUUID()), over.status ?? "queued"],
    );

  beforeAll(async () => {
    await migratorSql(`INSERT INTO tenant (id, name, plan) VALUES ($1, 'Tenant I', 'essencial')`, [
      tenantId,
    ]);
    await migratorSql(
      `INSERT INTO client (id, tenant_id, external_id) VALUES ($1, $2, 'i1')`,
      [clientId, tenantId],
      { tenantId },
    );
  });

  it("colunas novas existem com os defaults (options '{}', failure_code NULL, progress_at now())", async () => {
    await asApp(async (c) => {
      const { rows } = await inRlsTransaction(c, ctx, async () => {
        const job = await insertJob(c);
        return c.query<{ options: unknown; failure_code: string | null; fresh: boolean }>(
          `SELECT options, failure_code, progress_at > now() - interval '1 minute' AS fresh
           FROM import_job WHERE id = $1`,
          [must(job.rows[0]).id],
        );
      });
      expect(rows[0]).toEqual({ options: {}, failure_code: null, fresh: true });
    });
  });

  it("status fora do conjunto e format desconhecido são recusados (23514)", async () => {
    await asApp(async (c) => {
      await expect(
        inRlsTransaction(c, ctx, () => insertJob(c, { status: "x" })),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        inRlsTransaction(c, ctx, () => insertJob(c, { format: "pdf" })),
      ).rejects.toMatchObject({ code: "23514" });
      for (const status of ["queued", "parsing", "done", "failed"]) {
        await expect(
          inRlsTransaction(c, ctx, () => insertJob(c, { status })),
        ).resolves.toBeDefined();
      }
      for (const format of ["ofx", "csv", "b3_xlsx"]) {
        await expect(
          inRlsTransaction(c, ctx, () => insertJob(c, { format })),
        ).resolves.toBeDefined();
      }
    });
  });

  it("import_file: bytes acima de 10 MB são recusados (23514); 10 MB exatos passam", async () => {
    await asApp(async (c) => {
      const insertFile = (size: number) =>
        inRlsTransaction(c, ctx, async () => {
          const job = await insertJob(c);
          return c.query(
            `INSERT INTO import_file (import_job_id, tenant_id, client_id, bytes)
             VALUES ($1, $2, $3, $4)`,
            [must(job.rows[0]).id, tenantId, clientId, Buffer.alloc(size)],
          );
        });
      await expect(insertFile(10 * 1024 * 1024 + 1)).rejects.toMatchObject({ code: "23514" });
      await expect(insertFile(10 * 1024 * 1024)).resolves.toBeDefined();
    });
  });

  it("apagar o import_job apaga o import_file (ON DELETE CASCADE)", async () => {
    await asApp(async (c) => {
      const jobId = await inRlsTransaction(c, ctx, async () => {
        const job = await insertJob(c);
        const id = must(job.rows[0]).id;
        await c.query(
          `INSERT INTO import_file (import_job_id, tenant_id, client_id, bytes)
           VALUES ($1, $2, $3, $4)`,
          [id, tenantId, clientId, Buffer.from("abc")],
        );
        return id;
      });
      const count = () =>
        inRlsTransaction(c, ctx, async () =>
          Number(
            (
              await c.query<{ n: string }>(
                "SELECT count(*) AS n FROM import_file WHERE import_job_id = $1",
                [jobId],
              )
            ).rows[0]?.n,
          ),
        );
      expect(await count()).toBe(1);
      await inRlsTransaction(c, ctx, () =>
        c.query("DELETE FROM import_job WHERE id = $1", [jobId]),
      );
      expect(await count()).toBe(0);
    });
  });

  it("import_file tem índice em created_at (varredura de expiração)", async () => {
    const rows = await migratorSql<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE tablename = 'import_file'`,
    );
    expect(rows.some((r) => /\(created_at\)/.test(r.indexdef))).toBe(true);
  });
});
