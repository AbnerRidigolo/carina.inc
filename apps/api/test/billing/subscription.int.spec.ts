/**
 * Mensalidade, dados (spec 2026-12-01-mensalidade §4 e §7; migração 0014): plano e contrato no
 * tenant (CHECKs), `usage_record.credits` com backfill pelos pesos, `billing_config`, a tabela
 * `invoice` (RLS com FORCE, só SELECT e INSERT para o carina_app), a função SECURITY DEFINER
 * `billing_tenants_to_close()` e o InvoiceRepository/BillingService conectados como carina_app.
 *
 * O backfill e a migração dos planos rodam o PRÓPRIO arquivo da migração 0014 num schema de
 * rascunho com tenant/usage_record no formato de antes dela (cópia das colunas de public sem as
 * da 0014, mesma RLS), dentro de uma transação desfeita no fim: o banco compartilhado com os
 * outros arquivos int não é tocado.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { InvoicePageSchema, InvoiceSchema } from "@carina/shared";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TenantContext } from "../../src/core/context/tenant-context.js";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { TenantPrismaService } from "../../src/core/database/tenant-prisma.service.js";
import { ValidationError } from "../../src/core/errors/domain-errors.js";
import { Prisma } from "../../src/generated/prisma/client.js";
import { BillingService } from "../../src/modules/billing/billing.service.js";
import { computeInvoice } from "../../src/modules/billing/invoice-math.js";
import {
  InvoiceRepository,
  type NewClosedInvoice,
} from "../../src/modules/billing/invoice.repository.js";
import { planTerms } from "../../src/modules/billing/plans.js";
import { monthKey, monthRange } from "../../src/modules/limits/month.js";
import {
  appUrl,
  inRlsTransaction,
  migratorSql,
  migratorUrl,
  must,
  withPgClient,
} from "../setup/db.js";

const MIGRATION_0014 = readFileSync(
  new URL("../../prisma/migrations/0014_subscription/migration.sql", import.meta.url),
  "utf8",
);

const semContrato = { contractFeeBrl: null, contractCredits: null, contractOverageBrl: null };

/** Mês `YYYY-MM` seguinte. */
function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

describe("migração 0014 aplicada sobre dados antigos (schema de rascunho)", () => {
  const SCHEMA = `mig0014_${randomUUID().replace(/-/g, "")}`;

  interface Migrated {
    credits: Record<string, number>;
    plans: { name: string; plan: string; cap: string | null }[];
    notices: string[];
  }
  let migrated: Migrated;

  beforeAll(async () => {
    migrated = await withPgClient(migratorUrl(), async (c) => {
      const notices: string[] = [];
      c.on("notice", (n) => notices.push(n.message ?? ""));
      await c.query("BEGIN");
      try {
        await c.query(`CREATE SCHEMA ${SCHEMA}`);
        await c.query(`SET LOCAL search_path = ${SCHEMA}, public`);
        // Formato de antes da 0014: as colunas de public sem as que a 0014 cria, a mesma RLS
        // (tenant sem FORCE; usage_record com FORCE, o que esconde as linhas do próprio dono).
        await c.query(`
          CREATE TABLE tenant (LIKE public.tenant INCLUDING DEFAULTS);
          ALTER TABLE tenant DROP COLUMN contract_fee_brl, DROP COLUMN contract_credits,
            DROP COLUMN contract_overage_brl, DROP COLUMN overage_cap_brl,
            DROP COLUMN overage_uncapped;
          ALTER TABLE tenant ADD PRIMARY KEY (id);
          ALTER TABLE tenant ENABLE ROW LEVEL SECURITY;
          CREATE POLICY tenant_read ON tenant FOR SELECT USING (id = app_tenant());
          CREATE TABLE usage_record (LIKE public.usage_record INCLUDING DEFAULTS);
          ALTER TABLE usage_record DROP COLUMN credits;
          ALTER TABLE usage_record ADD PRIMARY KEY (id);
          ALTER TABLE usage_record ADD FOREIGN KEY (tenant_id) REFERENCES tenant(id);
          ALTER TABLE usage_record ENABLE ROW LEVEL SECURITY;
          ALTER TABLE usage_record FORCE ROW LEVEL SECURITY;
          CREATE POLICY tenant_only ON usage_record
            USING (tenant_id = app_tenant()) WITH CHECK (tenant_id = app_tenant());
        `);
        const ids = {
          pro: randomUUID(),
          demo: randomUUID(),
          prof: randomUUID(),
          ent: randomUUID(),
        };
        await c.query(
          `INSERT INTO tenant (id, name, plan) VALUES
             ($1, 'antigo pro', 'pro'), ($2, 'antigo demo', 'demo'),
             ($3, 'já profissional', 'profissional'), ($4, 'enterprise sem contrato', 'enterprise')`,
          [ids.pro, ids.demo, ids.prof, ids.ent],
        );
        const workTypes = [
          "query",
          "analysis",
          "multi_agent_analysis",
          "optimization",
          "evaluation",
          "backtest",
          "execution",
          "data_query",
          "data_ingestion",
        ];
        for (const tenantId of [ids.pro, ids.demo]) {
          await c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
          for (const wt of workTypes) {
            await c.query(
              `INSERT INTO usage_record (tenant_id, work_type, price_brl, duration_ms)
               VALUES ($1, $2, 1.00, 1)`,
              [tenantId, wt],
            );
          }
        }
        // Como no `prisma migrate deploy`: sem tenant fixado.
        await c.query("SELECT set_config('app.tenant_id', '', true)");

        await c.query(MIGRATION_0014);

        await c.query("SELECT set_config('app.tenant_id', $1, true)", [ids.pro]);
        const proRows = await c.query<{ work_type: string; credits: number }>(
          "SELECT work_type, credits FROM usage_record",
        );
        await c.query("SELECT set_config('app.tenant_id', $1, true)", [ids.demo]);
        const demoRows = await c.query<{ work_type: string; credits: number }>(
          "SELECT work_type, credits FROM usage_record",
        );
        // Os dois tenants têm os mesmos pesos; confere que o backfill viu as linhas dos dois.
        expect(proRows.rows).toHaveLength(9);
        expect(demoRows.rows).toHaveLength(9);
        for (const r of demoRows.rows) {
          expect(r.credits, r.work_type).toBe(
            proRows.rows.find((p) => p.work_type === r.work_type)?.credits,
          );
        }
        const plans = await c.query<{ name: string; plan: string; cap: string | null }>(
          'SELECT name, plan, overage_cap_brl::text AS cap FROM tenant ORDER BY name COLLATE "C"',
        );
        const forceAfter = await c.query<{ force: boolean }>(
          `SELECT relforcerowsecurity AS force FROM pg_class
            WHERE oid = '${SCHEMA}.usage_record'::regclass`,
        );
        expect(forceAfter.rows[0]?.force).toBe(true);
        return {
          credits: Object.fromEntries(proRows.rows.map((r) => [r.work_type, r.credits])),
          plans: plans.rows,
          notices,
        };
      } finally {
        await c.query("ROLLBACK");
      }
    });
  });

  it("backfill de credits pelos pesos (mesmo com a RLS FORCE de usage_record)", () => {
    expect(migrated.credits).toEqual({
      query: 1,
      analysis: 3,
      multi_agent_analysis: 6,
      optimization: 6,
      evaluation: 2,
      backtest: 3,
      execution: 20,
      data_query: 0,
      data_ingestion: 0,
    });
  });

  it("plano fora do catálogo vira essencial (enterprise sem contrato também), com o teto padrão do plano", () => {
    expect(migrated.plans).toEqual([
      { name: "antigo demo", plan: "essencial", cap: "990.00" },
      { name: "antigo pro", plan: "essencial", cap: "990.00" },
      { name: "enterprise sem contrato", plan: "essencial", cap: "990.00" },
      { name: "já profissional", plan: "profissional", cap: "2990.00" },
    ]);
  });

  it("a migração lista, em separado, quantos estavam fora do catálogo e quantos eram enterprise sem contrato", () => {
    const notices = migrated.notices.join("\n");
    expect(notices).toMatch(/2 tenant\(s\) com plano fora do catálogo migrado\(s\) para essencial/);
    expect(notices).toMatch(/1 tenant\(s\) enterprise sem contrato migrado\(s\) para essencial/);
  });
});

describe("tenant: plano e contrato (CHECKs da 0014)", () => {
  const insert = (plan: string, extra: Record<string, unknown> = {}) => {
    const cols = ["name", "plan", ...Object.keys(extra)];
    const values = ["CHECK", plan, ...Object.values(extra)];
    return migratorSql(
      `INSERT INTO tenant (${cols.join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
      values,
    );
  };
  const contrato = {
    contract_fee_brl: "15000.00",
    contract_credits: 10000,
    contract_overage_brl: "1.50",
  };

  it("plano fora do catálogo é recusado (23514)", async () => {
    await expect(insert("pro")).rejects.toMatchObject({ code: "23514" });
    for (const plan of ["essencial", "profissional"]) {
      await expect(insert(plan)).resolves.toBeDefined();
    }
  });

  it("enterprise sem contrato recusado pelo CHECK; com contrato completo passa", async () => {
    await expect(insert("enterprise")).rejects.toMatchObject({ code: "23514" });
    for (const k of Object.keys(contrato)) {
      const parcial = { ...contrato, [k]: null };
      await expect(insert("enterprise", parcial), k).rejects.toMatchObject({ code: "23514" });
    }
    await expect(insert("enterprise", contrato)).resolves.toBeDefined();
  });

  it("contrato negativo e teto fora de 0..1.000.000,00 são recusados; teto nos limites passa", async () => {
    for (const bad of [
      { contract_fee_brl: "-0.01" },
      { contract_credits: -1 },
      { contract_overage_brl: "-0.01" },
    ]) {
      await expect(
        insert("enterprise", { ...contrato, ...bad }),
        JSON.stringify(bad),
      ).rejects.toMatchObject({ code: "23514" });
    }
    for (const cap of ["-0.01", "1000000.01"]) {
      await expect(insert("essencial", { overage_cap_brl: cap }), cap).rejects.toMatchObject({
        code: "23514",
      });
    }
    for (const cap of ["0.00", "1000000.00"]) {
      await expect(
        insert("essencial", { overage_cap_brl: cap }),
        String(cap),
      ).resolves.toBeDefined();
    }
  });
});

describe("tenant: teto padrão obrigatório (fail-closed: trigger + CHECK da 0014)", () => {
  const create = async (plan: string, extra: Record<string, unknown> = {}) => {
    const cols = ["name", "plan", ...Object.keys(extra)];
    const values = ["Teto", plan, ...Object.values(extra)];
    const [row] = await migratorSql<{ id: string }>(
      `INSERT INTO tenant (${cols.join(", ")})
       VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`,
      values,
    );
    return must(row).id;
  };
  const read = async (id: string) =>
    must(
      (
        await migratorSql<{ plan: string; cap: string | null; uncapped: boolean }>(
          `SELECT plan, overage_cap_brl::text AS cap, overage_uncapped AS uncapped
             FROM tenant WHERE id = $1`,
          [id],
        )
      )[0],
    );
  const contrato = {
    contract_fee_brl: "15000.00",
    contract_credits: 10000,
    contract_overage_brl: "1.50",
  };

  it("tenant criado sem teto recebe o padrão do plano (enterprise: a mensalidade do contrato)", async () => {
    expect(await read(await create("essencial"))).toEqual({
      plan: "essencial",
      cap: "990.00",
      uncapped: false,
    });
    expect(await read(await create("profissional"))).toMatchObject({ cap: "2990.00" });
    expect(await read(await create("enterprise", contrato))).toMatchObject({ cap: "15000.00" });
    // Contrato acima do teto máximo: o padrão para em 1.000.000,00 (o CHECK do teto).
    expect(
      await read(await create("enterprise", { ...contrato, contract_fee_brl: "2000000.00" })),
    ).toMatchObject({ cap: "1000000.00" });
    // NULL explícito sem `overage_uncapped` também vira o padrão (nunca fica sem teto).
    expect(await read(await create("essencial", { overage_cap_brl: null }))).toMatchObject({
      cap: "990.00",
      uncapped: false,
    });
  });

  it("teto explícito é mantido", async () => {
    expect(await read(await create("essencial", { overage_cap_brl: "123.45" }))).toMatchObject({
      cap: "123.45",
    });
    expect(await read(await create("profissional", { overage_cap_brl: "0.00" }))).toMatchObject({
      cap: "0.00",
    });
  });

  it("sem teto só com overage_uncapped = true; zerar o teto sem ele é recusado (23514)", async () => {
    const uncapped = await create("essencial", { overage_uncapped: true });
    expect(await read(uncapped)).toEqual({ plan: "essencial", cap: null, uncapped: true });
    const capped = await create("essencial");
    await expect(
      migratorSql(`UPDATE tenant SET overage_cap_brl = NULL WHERE id = $1`, [capped]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      migratorSql(`UPDATE tenant SET overage_uncapped = false WHERE id = $1`, [uncapped]),
    ).rejects.toMatchObject({ code: "23514" });
    // Tirar o teto exige as duas colunas juntas (seed/SQL).
    await migratorSql(
      `UPDATE tenant SET overage_cap_brl = NULL, overage_uncapped = true WHERE id = $1`,
      [capped],
    );
    expect(await read(capped)).toMatchObject({ cap: null, uncapped: true });
  });

  it("mudar o plano mantém o teto existente; NULL junto com a troca de plano vira o padrão do novo plano", async () => {
    const id = await create("essencial", { overage_cap_brl: "500.00" });
    await migratorSql(`UPDATE tenant SET plan = 'profissional' WHERE id = $1`, [id]);
    expect(await read(id)).toMatchObject({ plan: "profissional", cap: "500.00" });
    await migratorSql(
      `UPDATE tenant SET plan = 'essencial', overage_cap_brl = NULL WHERE id = $1`,
      [id],
    );
    expect(await read(id)).toMatchObject({ plan: "essencial", cap: "990.00", uncapped: false });
    // Sem teto por decisão (uncapped): trocar o plano não impõe teto.
    const free = await create("essencial", { overage_uncapped: true });
    await migratorSql(`UPDATE tenant SET plan = 'profissional' WHERE id = $1`, [free]);
    expect(await read(free)).toMatchObject({ cap: null, uncapped: true });
  });
});

describe("invoice, billing_config e InvoiceRepository (carina_app, sob RLS)", () => {
  const tenantA = randomUUID();
  const tenantB = randomUUID();
  const tenantSuspenso = randomUUID();
  const tenantFuturo = randomUUID();
  const NOW = Date.now();
  const MONTH = monthKey(NOW);
  let prisma: PrismaService;
  let db: TenantPrismaService;
  let repo: InvoiceRepository;
  let billing: BillingService;

  const inTenant = <T>(tenantId: string, fn: () => Promise<T>) =>
    TenantContext.run({ tenantId }, fn);
  const inTx = <T>(tenantId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
    inTenant(tenantId, () => db.tx(fn));

  const closed = (month: string, over: Partial<NewClosedInvoice> = {}): NewClosedInvoice => {
    const terms = planTerms({ plan: "essencial", ...semContrato });
    const totals = computeInvoice({
      terms,
      lines: [
        { workType: "query", count: 10, credits: 10, feeBrl: "0.00" },
        { workType: "execution", count: 1, credits: 20, feeBrl: "12.34" },
      ],
    });
    return {
      month,
      plan: terms.plan,
      overagePriceBrl: terms.overagePriceBrl,
      ...totals,
      ...over,
    };
  };

  const asApp = <T>(fn: (c: pg.Client) => Promise<T>) => withPgClient(appUrl(), fn);

  beforeAll(async () => {
    await migratorSql(
      `INSERT INTO tenant (id, name, plan, created_at, suspended_at) VALUES
         ($1, 'Fatura A', 'essencial', '2026-01-15T12:00:00Z', NULL),
         ($2, 'Fatura B', 'profissional', '2026-01-15T12:00:00Z', NULL),
         ($3, 'Fatura suspenso', 'essencial', '2026-02-01T02:59:59Z', now()),
         ($4, 'Fatura futuro', 'essencial', '2026-02-01T03:00:00Z', NULL)`,
      [tenantA, tenantB, tenantSuspenso, tenantFuturo],
    );
    prisma = new PrismaService({ DATABASE_URL: appUrl() });
    db = new TenantPrismaService(prisma);
    repo = new InvoiceRepository(db, { BILLING_START_MONTH: undefined });
    billing = new BillingService(db, { EXECUTION_FEE_PCT: 0.5 }, () => NOW);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("record grava 6 créditos para multi_agent_analysis e 0 para data_query", async () => {
    const [multi, data] = await inTenant(tenantA, async () => [
      await billing.record({ workType: "multi_agent_analysis", agents: ["a", "b"], durationMs: 1 }),
      await billing.record({ workType: "data_query", agents: [], durationMs: 1 }),
    ]);
    expect(must(multi).credits).toBe(6);
    expect(must(data).credits).toBe(0);
  });

  it("0016: usage_record.credits sem DEFAULT depois do backfill (INSERT sem credits → 23502)", async () => {
    const [col] = await migratorSql<{ d: string | null; nn: string }>(
      `SELECT column_default AS d, is_nullable AS nn FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'usage_record' AND column_name = 'credits'`,
    );
    expect(col).toEqual({ d: null, nn: "NO" });
    await expect(
      migratorSql(
        `INSERT INTO usage_record (tenant_id, work_type, price_brl, duration_ms)
         VALUES ($1, 'query', 1.50, 1)`,
        [tenantA],
        { tenantId: tenantA },
      ),
    ).rejects.toMatchObject({ code: "23502" });
  });

  it("monthLines e monthCredits somam o mês do tenant fixado (linhas por tipo, ordem estável)", async () => {
    const tenant = randomUUID();
    await migratorSql(`INSERT INTO tenant (id, name, plan) VALUES ($1, 'Linhas', 'essencial')`, [
      tenant,
    ]);
    await inTenant(tenant, async () => {
      await billing.record({ workType: "query", agents: [], durationMs: 1 });
      await billing.record({ workType: "query", agents: [], durationMs: 1 });
      await billing.record({
        workType: "execution",
        agents: ["executor"],
        valueBrl: new Prisma.Decimal("1000"),
        durationMs: 1,
      });
      await billing.record({ workType: "data_ingestion", agents: [], durationMs: 1 });
    });
    const range = must(monthRange(MONTH));
    const [lines, credits] = await inTx(tenant, async (tx) => [
      await repo.monthLines(tx, range),
      await repo.monthCredits(tx, range),
    ]);
    expect(lines).toEqual([
      { workType: "data_ingestion", count: 1, credits: 0, feeBrl: "0.00" },
      { workType: "execution", count: 1, credits: 20, feeBrl: "5.00" },
      { workType: "query", count: 2, credits: 2, feeBrl: "0.00" },
    ]);
    expect(credits).toBe(22);
    // Outro mês: nada.
    const other = must(monthRange("2020-01"));
    expect(await inTx(tenant, (tx) => repo.monthLines(tx, other))).toEqual([]);
    expect(await inTx(tenant, (tx) => repo.monthCredits(tx, other))).toBe(0);
  });

  it("insertClosed duas vezes → uma linha (a segunda devolve false e não muda a primeira)", async () => {
    const first = closed("2026-03");
    expect(await inTx(tenantA, (tx) => repo.insertClosed(tx, first))).toBe(true);
    // Outra fatura válida (o CHECK roda antes do ON CONFLICT): perde para a primeira.
    const second = closed("2026-03", {
      plan: "profissional",
      monthlyFeeBrl: "2990.00",
      totalBrl: "3002.34",
    });
    expect(await inTx(tenantA, (tx) => repo.insertClosed(tx, second))).toBe(false);
    const rows = await migratorSql<{ n: number }>(
      "SELECT count(*)::int AS n FROM invoice WHERE month = '2026-03'",
      [],
      { tenantId: tenantA },
    );
    expect(rows[0]?.n).toBe(1);
    const got = must(await inTx(tenantA, (tx) => repo.getClosed(tx, "2026-03")));
    expect(InvoiceSchema.parse(got)).toEqual(got);
    expect(got).toMatchObject({
      month: "2026-03",
      status: "closed",
      plan: "essencial",
      creditsUsed: 30,
      includedCredits: 500,
      overageCredits: 0,
      overageBrl: "0.00",
      executionFeesBrl: "12.34",
      monthlyFeeBrl: "990.00",
      totalBrl: "1002.34",
      lines: [
        { workType: "query", count: 10, credits: 10, feeBrl: "0.00" },
        { workType: "execution", count: 1, credits: 20, feeBrl: "12.34" },
      ],
      closedAt: expect.any(String),
    });
  });

  it("RLS de invoice isola tenants (repositório e SQL direto como carina_app)", async () => {
    await inTx(tenantB, (tx) => repo.insertClosed(tx, closed("2026-04")));
    expect(await inTx(tenantA, (tx) => repo.getClosed(tx, "2026-04"))).toBeNull();
    expect(await inTx(tenantB, (tx) => repo.getClosed(tx, "2026-04"))).not.toBeNull();
    await asApp(async (c) => {
      const none = await c.query<{ n: number }>("SELECT count(*)::int AS n FROM invoice");
      expect(none.rows[0]?.n).toBe(0);
      const onlyA = await inRlsTransaction(c, { tenantId: tenantA }, () =>
        c.query<{ tenant_id: string }>("SELECT DISTINCT tenant_id FROM invoice"),
      );
      expect(onlyA.rows).toEqual([{ tenant_id: tenantA }]);
      // Gravar fatura de outro tenant com o contexto de A: a política recusa.
      await expect(
        inRlsTransaction(c, { tenantId: tenantA }, () =>
          c.query(
            `INSERT INTO invoice (tenant_id, month, plan, monthly_fee_brl, included_credits,
               overage_price_brl, credits_used, overage_credits, overage_brl, execution_fees_brl,
               total_brl, lines)
             VALUES ($1, '2026-05', 'essencial', 990, 500, 2.5, 0, 0, 0, 0, 990, '[]')`,
            [tenantB],
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("fatura fechada impede apagar o tenant (FK ON DELETE RESTRICT, 23503)", async () => {
    const tenant = randomUUID();
    const insertTenant = () =>
      migratorSql(`INSERT INTO tenant (id, name, plan) VALUES ($1, 'Apagar', 'essencial')`, [
        tenant,
      ]);
    const dropTenant = () => migratorSql(`DELETE FROM tenant WHERE id = $1`, [tenant]);
    await insertTenant();
    // Sem fatura, apaga.
    await dropTenant();
    await insertTenant();
    await inTx(tenant, (tx) => repo.insertClosed(tx, closed("2026-07")));
    await expect(dropTenant()).rejects.toMatchObject({ code: "23503" });
    const [row] = await migratorSql<{ n: number }>(
      "SELECT count(*)::int AS n FROM invoice WHERE tenant_id = $1",
      [tenant],
      { tenantId: tenant },
    );
    expect(row?.n).toBe(1);
  });

  it("invoice: carina_app não faz UPDATE nem DELETE (42501)", async () => {
    await asApp(async (c) => {
      for (const sql of [
        "UPDATE invoice SET total_brl = 0",
        "DELETE FROM invoice",
        "TRUNCATE invoice",
      ]) {
        await expect(
          inRlsTransaction(c, { tenantId: tenantA }, () => c.query(sql)),
          sql,
        ).rejects.toMatchObject({ code: "42501", message: "permission denied for table invoice" });
      }
    });
  });

  it("invoice: CHECKs recusam total que não fecha, excedente incoerente, mês e plano inválidos", async () => {
    const bad: Partial<NewClosedInvoice>[] = [
      { month: "2026-13" },
      { plan: "pro" as never },
      { totalBrl: "1002.35" },
      { overageCredits: 1 },
      { creditsUsed: -1, overageCredits: 0 },
    ];
    for (const over of bad) {
      await expect(
        inTx(tenantA, (tx) => repo.insertClosed(tx, closed("2026-06", over))),
        JSON.stringify(over),
      ).rejects.toThrow(/23514|check constraint/);
    }
  });

  it("listClosed: mais novas primeiro, paginado por cursor; cursor inválido → ValidationError", async () => {
    const tenant = randomUUID();
    await migratorSql(`INSERT INTO tenant (id, name, plan) VALUES ($1, 'Lista', 'essencial')`, [
      tenant,
    ]);
    for (const m of ["2026-01", "2026-03", "2026-02"]) {
      await inTx(tenant, (tx) => repo.insertClosed(tx, closed(m)));
    }
    const p1 = await inTx(tenant, (tx) => repo.listClosed(tx, { limit: 2 }));
    expect(InvoicePageSchema.parse(p1)).toEqual(p1);
    expect(p1.items.map((i) => i.month)).toEqual(["2026-03", "2026-02"]);
    const cursor = must(p1.nextCursor);
    const p2 = await inTx(tenant, (tx) => repo.listClosed(tx, { cursor, limit: 2 }));
    expect(p2.items.map((i) => i.month)).toEqual(["2026-01"]);
    expect(p2.nextCursor).toBeNull();
    for (const bad of ["x", "!!", Buffer.from("2026-13").toString("base64url")]) {
      await expect(
        inTx(tenant, (tx) => repo.listClosed(tx, { cursor: bad, limit: 2 })),
        bad,
      ).rejects.toBeInstanceOf(ValidationError);
    }
  });

  it("billing_tenants_to_close inclui suspenso e só os criados até o fim do mês (São Paulo)", async () => {
    const ours = new Set<string>([tenantA, tenantB, tenantSuspenso, tenantFuturo]);
    const pick = (rows: { tenantId: string; createdAt: Date }[]) =>
      rows.filter((r) => ours.has(r.tenantId)).sort((a, b) => a.tenantId.localeCompare(b.tenantId));
    // Fim de jan/2026 em São Paulo = 2026-02-01T03:00:00Z.
    const jan = pick(await repo.tenantsToClose("2026-01"));
    expect(jan.map((r) => r.tenantId).sort()).toEqual([tenantA, tenantB, tenantSuspenso].sort());
    const suspenso = must(jan.find((r) => r.tenantId === tenantSuspenso));
    expect(suspenso.createdAt.toISOString()).toBe("2026-02-01T02:59:59.000Z");
    const fev = pick(await repo.tenantsToClose("2026-02"));
    expect(fev.map((r) => r.tenantId).sort()).toEqual(
      [tenantA, tenantB, tenantSuspenso, tenantFuturo].sort(),
    );
    await expect(repo.tenantsToClose("2026-13")).rejects.toThrow();
  });

  it("billingStartMonth devolve o mês seguinte ao da migração; BILLING_START_MONTH tem precedência", async () => {
    const [applied] = await migratorSql<{ finished_at: Date }>(
      "SELECT finished_at FROM _prisma_migrations WHERE migration_name = '0014_subscription'",
    );
    const expected = nextMonth(monthKey(must(applied).finished_at.getTime()));
    expect(await repo.billingStartMonth()).toBe(expected);
    const [cfg] = await migratorSql<{ start_month: string }>(
      "SELECT start_month FROM billing_config",
    );
    expect(must(cfg).start_month).toBe(expected);
    const fromEnv = new InvoiceRepository(db, { BILLING_START_MONTH: "2027-03" });
    expect(await fromEnv.billingStartMonth()).toBe("2027-03");
  });

  it("billing_config: carina_app só lê (INSERT, UPDATE e DELETE dão 42501)", async () => {
    await asApp(async (c) => {
      const { rows } = await c.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM billing_config",
      );
      expect(rows[0]?.n).toBe(1);
      for (const sql of [
        "INSERT INTO billing_config (start_month) VALUES ('2030-01')",
        "UPDATE billing_config SET start_month = '2030-01'",
        "DELETE FROM billing_config",
      ]) {
        await expect(c.query(sql), sql).rejects.toMatchObject({ code: "42501" });
      }
    });
  });
});

describe("set_overage_cap (migração 0015, carina_app)", () => {
  const tenantA = randomUUID();
  const tenantB = randomUUID();

  const asApp = <T>(fn: (c: pg.Client) => Promise<T>) => withPgClient(appUrl(), fn);
  const capOf = async (id: string) =>
    must(
      (
        await migratorSql<{ cap: string | null; uncapped: boolean }>(
          `SELECT overage_cap_brl::text AS cap, overage_uncapped AS uncapped FROM tenant WHERE id = $1`,
          [id],
        )
      )[0],
    );
  const setCap = (c: pg.Client, tenantId: string | undefined, cap: string | null) =>
    inRlsTransaction(c, tenantId === undefined ? {} : { tenantId }, () =>
      c.query<{ previous_cap: string | null; previous_uncapped: boolean }>(
        `SELECT previous_cap, previous_uncapped FROM set_overage_cap($1::numeric)`,
        [cap],
      ),
    );

  beforeAll(async () => {
    await migratorSql(
      `INSERT INTO tenant (id, name, plan) VALUES ($1, 'Teto A', 'essencial'), ($2, 'Teto B', 'profissional')`,
      [tenantA, tenantB],
    );
  });

  it("muda só o teto do tenant fixado e devolve o anterior", async () => {
    await asApp(async (c) => {
      const { rows } = await setCap(c, tenantA, "123.4");
      expect(rows).toEqual([{ previous_cap: "990.00", previous_uncapped: false }]);
    });
    expect(await capOf(tenantA)).toEqual({ cap: "123.40", uncapped: false });
    expect(await capOf(tenantB)).toEqual({ cap: "2990.00", uncapped: false });
  });

  it("tenant sem teto (uncapped) passa a ter o teto informado", async () => {
    await migratorSql(
      `UPDATE tenant SET overage_cap_brl = NULL, overage_uncapped = true WHERE id = $1`,
      [tenantB],
    );
    await asApp(async (c) => {
      const { rows } = await setCap(c, tenantB, "0");
      expect(rows).toEqual([{ previous_cap: null, previous_uncapped: true }]);
    });
    expect(await capOf(tenantB)).toEqual({ cap: "0.00", uncapped: false });
  });

  it("sem tenant fixado (42501), NULL, fora de 0..1.000.000,00 ou com mais de 2 casas (22023): nada muda", async () => {
    await asApp(async (c) => {
      await expect(setCap(c, undefined, "10")).rejects.toMatchObject({ code: "42501" });
      for (const bad of [null, "-0.01", "1000000.01", "1.234"]) {
        await expect(setCap(c, tenantA, bad), String(bad)).rejects.toMatchObject({
          code: "22023",
        });
      }
    });
    expect(await capOf(tenantA)).toEqual({ cap: "123.40", uncapped: false });
  });

  it("carina_app continua sem UPDATE direto no tenant (RLS só de leitura: 0 linhas)", async () => {
    await asApp(async (c) => {
      const res = await inRlsTransaction(c, { tenantId: tenantA }, () =>
        c.query(`UPDATE tenant SET overage_cap_brl = 1 WHERE id = $1`, [tenantA]),
      );
      expect(res.rowCount).toBe(0);
    });
    expect(await capOf(tenantA)).toEqual({ cap: "123.40", uncapped: false });
  });
});
