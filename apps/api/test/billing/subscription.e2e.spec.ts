/**
 * Rotas /api/billing/* da mensalidade (spec 2026-12-01-mensalidade §4.5 e §7, item 5): plano,
 * fatura do mês (aberta no corrente, fechada nos passados), lista de faturas fechadas (escopo
 * `chat`) e o teto de excedente (`PATCH`, escopo `admin`, com evento de auditoria). Fatura e teto
 * de outro tenant são inacessíveis (RLS). `GET /api/usage` continua igual.
 *
 * Dois apps, ambos sem workers: o principal com `BILLING_START_MONTH` = mês corrente e o `tarde`
 * com o início no mês seguinte (o mês corrente ainda não é cobrado → 404).
 *
 * Redis: divide o DB de billing/billing.e2e.spec.ts (SHARED_REDIS_DBS); nenhum dos dois esvazia o
 * DB nem consome o stream `jobs`. Aqui só se usam as chaves de limite dos próprios tenants.
 */
import {
  InvoicePageSchema,
  InvoiceSchema,
  ProblemSchema,
  SubscriptionPlanSchema,
  UsageSummarySchema,
} from "@carina/shared";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TenantContext } from "../../src/core/context/tenant-context.js";
import { Prisma } from "../../src/generated/prisma/client.js";
import { BillingModule } from "../../src/modules/billing/billing.module.js";
import { BillingService } from "../../src/modules/billing/billing.service.js";
import { InvoiceService } from "../../src/modules/billing/invoice.service.js";
import { monthKey, shiftMonth } from "../../src/modules/limits/month.js";
import { createTestApp, type SeededTenant, type TestApp } from "../setup/app.js";
import { migratorSql, must } from "../setup/db.js";
import { redisDbOf } from "../setup/redis-dbs.js";

const REDIS_DB = redisDbOf("billing/subscription.e2e.spec.ts");
// Os registros levam created_at = now() do banco; o mês corrente vem do CLOCK do app (o real).
const MONTH = monthKey(Date.now());

type Server_ = Parameters<typeof request>[0];

interface AuditRow {
  channel: string;
  query: string;
  agents: string[];
  client_id: string | null;
  response_digest: string | null;
}

describe("Mensalidade E2E: /api/billing/*", () => {
  let t: TestApp;
  let late: TestApp;
  let server: Server_;
  let lateServer: Server_;
  let A: SeededTenant;
  let B: SeededTenant;

  beforeAll(async () => {
    t = await createTestApp({
      imports: [BillingModule],
      redisDb: REDIS_DB,
      env: { BILLING_START_MONTH: MONTH },
    });
    late = await createTestApp({
      imports: [BillingModule],
      redisDb: REDIS_DB,
      env: { BILLING_START_MONTH: shiftMonth(MONTH, 1) },
    });
    server = t.app.getHttpServer() as Server_;
    lateServer = late.app.getHttpServer() as Server_;
    A = await t.seedTenant({ name: "A", plan: "profissional" });
    B = await t.seedTenant({ name: "B", plan: "essencial" });

    const billing = t.app.get(BillingService);
    await TenantContext.run({ tenantId: A.tenantId }, async () => {
      await billing.record({ workType: "query", agents: [], durationMs: 1 });
      await billing.record({ workType: "analysis", agents: [], durationMs: 1 });
      await billing.record({
        workType: "execution",
        agents: [],
        valueBrl: new Prisma.Decimal("100000"),
        durationMs: 1,
      });
    });
    await TenantContext.run({ tenantId: B.tenantId }, async () => {
      await billing.record({ workType: "backtest", agents: [], durationMs: 1 });
    });
    // Três meses passados fechados de A (sem uso: só a mensalidade).
    const invoices = t.app.get(InvoiceService);
    await TenantContext.run({ tenantId: A.tenantId }, async () => {
      for (const delta of [-3, -2, -1]) await invoices.close(shiftMonth(MONTH, delta));
    });
  });

  afterAll(async () => {
    await t?.close();
    await late?.close();
  });

  const get = (path: string, key?: string, srv: Server_ = server) =>
    request(srv)
      .get(path)
      .set(key ? { Authorization: `Bearer ${key}` } : {});
  const patchCap = (body: unknown, key?: string) =>
    request(server)
      .patch("/api/billing/overage-cap")
      .set(key ? { Authorization: `Bearer ${key}` } : {})
      .send(body as object);

  const expect422 = (res: request.Response) => {
    expect(res.status).toBe(422);
    expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(ProblemSchema.parse(res.body).status).toBe(422);
  };

  const audits = (tenantId: string) =>
    migratorSql<AuditRow>(
      `SELECT channel, query, agents, client_id, response_digest FROM audit_event
        WHERE channel = 'billing' ORDER BY created_at, id`,
      [],
      { tenantId },
    );

  describe("GET /api/billing/plan", () => {
    it("plano profissional com os valores do catálogo e o teto padrão", async () => {
      const res = await get("/api/billing/plan", A.keys.chat);
      expect(res.status).toBe(200);
      expect(SubscriptionPlanSchema.parse(res.body)).toEqual({
        plan: "profissional",
        monthlyFeeBrl: "2990.00",
        includedCredits: 2000,
        overagePriceBrl: "2.00",
        overageCapBrl: "2990.00",
      });
    });

    it("essencial com os valores do catálogo", async () => {
      const res = await get("/api/billing/plan", B.keys.chat);
      expect(SubscriptionPlanSchema.parse(res.body)).toEqual({
        plan: "essencial",
        monthlyFeeBrl: "990.00",
        includedCredits: 500,
        overagePriceBrl: "2.50",
        overageCapBrl: "990.00",
      });
    });

    it("enterprise lê o contrato do tenant; sem teto (overage_uncapped) → overageCapBrl null", async () => {
      const E = await t.seedTenant({ name: "E" });
      await migratorSql(
        `UPDATE tenant SET plan = 'enterprise', contract_fee_brl = 15000, contract_credits = 12000,
                contract_overage_brl = 1.5, overage_cap_brl = NULL, overage_uncapped = true
          WHERE id = $1`,
        [E.tenantId],
      );
      const res = await get("/api/billing/plan", E.keys.chat);
      expect(res.status).toBe(200);
      expect(SubscriptionPlanSchema.parse(res.body)).toEqual({
        plan: "enterprise",
        monthlyFeeBrl: "15000.00",
        includedCredits: 12000,
        overagePriceBrl: "1.50",
        overageCapBrl: null,
      });
    });

    it("sem chave: 401; sem o escopo chat: 403", async () => {
      expect((await get("/api/billing/plan")).status).toBe(401);
      expect((await get("/api/billing/plan", A.keys.ingest)).status).toBe(403);
      expect((await get("/api/billing/plan", A.keys.admin)).status).toBe(403);
    });
  });

  describe("GET /api/billing/invoice", () => {
    it("fatura do mês corrente (padrão) aberta, com linhas por tipo, só do tenant da chave", async () => {
      const res = await get("/api/billing/invoice", A.keys.chat);
      expect(res.status).toBe(200);
      expect(InvoiceSchema.parse(res.body)).toEqual({
        month: MONTH,
        status: "open",
        plan: "profissional",
        creditsUsed: 24,
        includedCredits: 2000,
        overageCredits: 0,
        overageBrl: "0.00",
        executionFeesBrl: "500.00",
        monthlyFeeBrl: "2990.00",
        totalBrl: "3490.00",
        lines: [
          { workType: "analysis", count: 1, credits: 3, feeBrl: "0.00" },
          { workType: "execution", count: 1, credits: 20, feeBrl: "500.00" },
          { workType: "query", count: 1, credits: 1, feeBrl: "0.00" },
        ],
        closedAt: null,
      });

      const same = await get(`/api/billing/invoice?month=${MONTH}`, A.keys.chat);
      expect(same.body).toEqual(res.body);

      const resB = await get("/api/billing/invoice", B.keys.chat);
      expect(InvoiceSchema.parse(resB.body)).toMatchObject({
        plan: "essencial",
        creditsUsed: 3,
        totalBrl: "990.00",
        lines: [{ workType: "backtest", count: 1, credits: 3, feeBrl: "0.00" }],
      });
    });

    it("mês passado: a fatura fechada; de outro tenant é inacessível (404)", async () => {
      const prev = shiftMonth(MONTH, -1);
      const res = await get(`/api/billing/invoice?month=${prev}`, A.keys.chat);
      expect(res.status).toBe(200);
      const inv = InvoiceSchema.parse(res.body);
      expect(inv).toMatchObject({
        month: prev,
        status: "closed",
        plan: "profissional",
        creditsUsed: 0,
        totalBrl: "2990.00",
        lines: [],
      });
      expect(inv.closedAt).not.toBeNull();

      const other = await get(`/api/billing/invoice?month=${prev}`, B.keys.chat);
      expect(other.status).toBe(404);
      expect(ProblemSchema.parse(other.body).status).toBe(404);
    });

    it("mês futuro: 422; mês malformado: 422", async () => {
      expect422(await get(`/api/billing/invoice?month=${shiftMonth(MONTH, 1)}`, A.keys.chat));
      expect422(await get("/api/billing/invoice?month=2026-13", A.keys.chat));
      expect422(await get("/api/billing/invoice?month=abc", A.keys.chat));
    });

    it("mês antes do início da cobrança: 404 (passado sem fatura, e o corrente antes do início)", async () => {
      const before = await get("/api/billing/invoice?month=2020-01", A.keys.chat);
      expect(before.status).toBe(404);
      const current = await get("/api/billing/invoice", A.keys.chat, lateServer);
      expect(current.status).toBe(404);
      expect(ProblemSchema.parse(current.body).status).toBe(404);
    });

    it("sem o escopo chat: 403", async () => {
      expect((await get("/api/billing/invoice", A.keys.ingest)).status).toBe(403);
    });
  });

  describe("GET /api/billing/invoices", () => {
    it("faturas fechadas, mais novas primeiro, paginadas pelo cursor", async () => {
      const first = await get("/api/billing/invoices?limit=2", A.keys.chat);
      expect(first.status).toBe(200);
      const page1 = InvoicePageSchema.parse(first.body);
      expect(page1.items.map((i) => i.month)).toEqual([
        shiftMonth(MONTH, -1),
        shiftMonth(MONTH, -2),
      ]);
      expect(page1.items.every((i) => i.status === "closed")).toBe(true);
      const cursor = must(page1.nextCursor, "nextCursor");

      const second = await get(
        `/api/billing/invoices?limit=2&cursor=${encodeURIComponent(cursor)}`,
        A.keys.chat,
      );
      const page2 = InvoicePageSchema.parse(second.body);
      expect(page2.items.map((i) => i.month)).toEqual([shiftMonth(MONTH, -3)]);
      expect(page2.nextCursor).toBeNull();

      const all = InvoicePageSchema.parse((await get("/api/billing/invoices", A.keys.chat)).body);
      expect(all.items).toHaveLength(3);
    });

    it("outro tenant não vê as faturas de A", async () => {
      const res = await get("/api/billing/invoices", B.keys.chat);
      expect(res.status).toBe(200);
      expect(InvoicePageSchema.parse(res.body)).toEqual({ items: [], nextCursor: null });
    });

    it("limit fora de 1..50 ou cursor inválido: 422", async () => {
      for (const q of ["limit=0", "limit=51", "limit=abc", "limit=1.5", "cursor=%21%21"]) {
        expect422(await get(`/api/billing/invoices?${q}`, A.keys.chat));
      }
    });

    it("sem o escopo chat: 403", async () => {
      expect((await get("/api/billing/invoices", A.keys.ingest)).status).toBe(403);
    });
  });

  describe("PATCH /api/billing/overage-cap", () => {
    it("sem admin: 403 e o teto não muda; sem chave: 401", async () => {
      expect((await patchCap({ capBrl: "10" })).status).toBe(401);
      expect((await patchCap({ capBrl: "10" }, A.keys.chat)).status).toBe(403);
      expect((await patchCap({ capBrl: "10" }, A.keys.approver)).status).toBe(403);
      const plan = SubscriptionPlanSchema.parse((await get("/api/billing/plan", A.keys.chat)).body);
      expect(plan.overageCapBrl).toBe("2990.00");
      expect(await audits(A.tenantId)).toEqual([]);
    });

    it("com admin muda o teto (normalizado em 2 casas) e grava um evento de auditoria com o anterior e o novo", async () => {
      const res = await patchCap({ capBrl: "1500.5" }, A.keys.admin);
      expect(res.status).toBe(200);
      expect(SubscriptionPlanSchema.parse(res.body)).toEqual({
        plan: "profissional",
        monthlyFeeBrl: "2990.00",
        includedCredits: 2000,
        overagePriceBrl: "2.00",
        overageCapBrl: "1500.50",
      });
      const plan = SubscriptionPlanSchema.parse((await get("/api/billing/plan", A.keys.chat)).body);
      expect(plan.overageCapBrl).toBe("1500.50");

      const zero = await patchCap({ capBrl: "0" }, A.keys.admin);
      expect(SubscriptionPlanSchema.parse(zero.body).overageCapBrl).toBe("0.00");

      const rows = await audits(A.tenantId);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual({
        channel: "billing",
        query: expect.stringMatching(/^overage_cap key=[0-9a-f-]{36} de=2990\.00 para=1500\.50$/),
        agents: [],
        client_id: null,
        response_digest: null,
      });
      expect(rows[1]?.query).toMatch(/ de=1500\.50 para=0\.00$/);
      // B não foi tocado.
      const planB = SubscriptionPlanSchema.parse(
        (await get("/api/billing/plan", B.keys.chat)).body,
      );
      expect(planB.overageCapBrl).toBe("990.00");
      expect(await audits(B.tenantId)).toEqual([]);
    });

    it("tenant sem teto (overage_uncapped): o PATCH põe o teto informado (o anterior aparece como `sem_teto`)", async () => {
      const U = await t.seedTenant({ name: "U", plan: "essencial" });
      await migratorSql(
        `UPDATE tenant SET overage_cap_brl = NULL, overage_uncapped = true WHERE id = $1`,
        [U.tenantId],
      );
      const res = await patchCap({ capBrl: "250.00" }, U.keys.admin);
      expect(res.status).toBe(200);
      expect(SubscriptionPlanSchema.parse(res.body).overageCapBrl).toBe("250.00");
      const [row] = await migratorSql<{ cap: string | null; uncapped: boolean }>(
        `SELECT overage_cap_brl::text AS cap, overage_uncapped AS uncapped FROM tenant WHERE id = $1`,
        [U.tenantId],
      );
      expect(row).toEqual({ cap: "250.00", uncapped: false });
      const rows = await audits(U.tenantId);
      expect(rows.map((r) => r.query)).toEqual([
        expect.stringMatching(/ de=sem_teto para=250\.00$/),
      ]);
    });

    it("valor fora de 0..1000000.00, null, número, negativo ou campo extra: 422 sem mudar nem auditar", async () => {
      const before = (await audits(A.tenantId)).length;
      for (const body of [
        { capBrl: "1000000.01" },
        { capBrl: null },
        {},
        { capBrl: 100 },
        { capBrl: "-1" },
        { capBrl: "1.234" },
        { capBrl: "abc" },
        { capBrl: "10", overageUncapped: true },
      ]) {
        expect422(await patchCap(body, A.keys.admin));
      }
      const ok = await patchCap({ capBrl: "1000000.00" }, A.keys.admin);
      expect(SubscriptionPlanSchema.parse(ok.body).overageCapBrl).toBe("1000000.00");
      expect(await audits(A.tenantId)).toHaveLength(before + 1);
    });
  });

  it("GET /api/usage continua igual (resumo por resolução)", async () => {
    const res = await get("/api/usage", B.keys.chat);
    expect(res.status).toBe(200);
    expect(UsageSummarySchema.parse(res.body)).toEqual({
      month: MONTH,
      resolutions: 1,
      totalBrl: "7.50",
      byWorkType: { backtest: { count: 1, totalBrl: "7.50" } },
    });
  });
});
