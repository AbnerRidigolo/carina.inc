/**
 * Fatura do mês e fechamento mensal (spec 2026-12-01-mensalidade §4.3 e §7, itens 1, 6 e 7; Review
 * Focus 3 e 5 do plano) com Postgres (carina_app, sob RLS) e Redis (lock) reais. O relógio é
 * fixado por teste; `BILLING_START_MONTH` vem da env do repositório. O banco é compartilhado com
 * os outros arquivos int: cada teste usa tenants próprios (criação com `created_at` no passado) e
 * o job roda com `onlyTenants`.
 *
 * Redis: o DB é DIVIDIDO com app/app-graph.int.spec.ts (test/setup/redis-dbs.ts,
 * SHARED_REDIS_DBS): aqui só se usa o lock `billing:invoice-tick`, apagado no fim.
 */
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TenantContext } from "../../src/core/context/tenant-context.js";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { TenantPrismaService } from "../../src/core/database/tenant-prisma.service.js";
import { NotFoundError, ValidationError } from "../../src/core/errors/domain-errors.js";
import { LockService } from "../../src/core/redis/lock.service.js";
import { INVOICE_LOCK_KEY, InvoiceJob } from "../../src/modules/billing/invoice.job.js";
import { InvoiceRepository } from "../../src/modules/billing/invoice.repository.js";
import { InvoiceService } from "../../src/modules/billing/invoice.service.js";
import type { Clock } from "../../src/modules/limits/clock.js";
import { appUrl, migratorSql, must, redisDbUrl } from "../setup/db.js";
import { redisDbOf } from "../setup/redis-dbs.js";

const REDIS_DB = redisDbOf("billing/invoice.int.spec.ts");

// Viradas em São Paulo (-03): 01/02/2026 00:00 = 03:00Z.
const FEB_1_0059 = Date.parse("2026-02-01T03:59:00Z");
const FEB_1_0100 = Date.parse("2026-02-01T04:00:00Z");
const MAY_1_0200 = Date.parse("2026-05-01T05:00:00Z");
const JUN_15 = Date.parse("2026-06-15T15:00:00Z");

describe("Fatura do mês e fechamento mensal (Postgres e Redis reais)", () => {
  const redises: Redis[] = [];
  let prisma: PrismaService;
  let db: TenantPrismaService;

  const newRedis = () => {
    const r = new Redis(redisDbUrl(REDIS_DB));
    redises.push(r);
    return r;
  };

  /** Repositório, serviço e job de uma "réplica" com relógio e início da cobrança próprios. */
  const replica = (clock: Clock, start = "2026-01") => {
    const repo = new InvoiceRepository(db, { BILLING_START_MONTH: start });
    const service = new InvoiceService(db, repo, clock);
    const job = new InvoiceJob(
      { WORKERS_ENABLED: "false", INVOICE_TICK_MS: 600_000 },
      repo,
      service,
      new LockService(newRedis()),
      clock,
    );
    return { repo, service, job };
  };

  const newTenant = async (
    createdAt: string,
    opts: { plan?: string; suspended?: boolean } = {},
  ): Promise<string> => {
    const id = randomUUID();
    await migratorSql(
      `INSERT INTO tenant (id, name, plan, created_at, suspended_at)
       VALUES ($1, 'Fatura', $2, $3, $4)`,
      [id, opts.plan ?? "essencial", createdAt, opts.suspended ? createdAt : null],
    );
    return id;
  };

  /** Registro de uso com `created_at` forçado (como dono, sob o tenant). */
  const usage = (tenantId: string, at: string, workType: string, credits: number, fee = "0") =>
    migratorSql(
      `INSERT INTO usage_record (tenant_id, work_type, agents, price_brl, fee_brl, duration_ms,
                                 credits, created_at)
       VALUES ($1, $2, '{}', 0, $3, 1, $4, $5)`,
      [tenantId, workType, fee, credits, at],
      { tenantId },
    );

  const as = <T>(tenantId: string, fn: () => Promise<T>) => TenantContext.run({ tenantId }, fn);

  const invoiceCount = async (tenantId: string) =>
    must(
      (
        await migratorSql<{ n: number }>(`SELECT count(*)::int AS n FROM invoice`, [], {
          tenantId,
        })
      )[0],
    ).n;

  beforeAll(() => {
    prisma = new PrismaService({ DATABASE_URL: appUrl() });
    db = new TenantPrismaService(prisma);
  });

  afterAll(async () => {
    await must(redises[0] ?? newRedis()).del(INVOICE_LOCK_KEY);
    await Promise.all(redises.map((r) => r.quit()));
    await prisma.$disconnect();
  });

  it("fecha o mês anterior só depois de 1 h da virada (São Paulo)", async () => {
    const tenantId = await newTenant("2026-01-10T12:00:00Z");
    await usage(tenantId, "2026-01-20T12:00:00Z", "query", 1);
    // 31/01 23:30 em São Paulo (02:30Z de 01/02): ainda é janeiro.
    await usage(tenantId, "2026-02-01T02:30:00Z", "analysis", 3);

    const before = replica(() => FEB_1_0059);
    expect(await before.job.runOnce({ onlyTenants: [tenantId] })).toMatchObject({ closed: 0 });
    await expect(as(tenantId, () => before.service.get("2026-01"))).rejects.toThrow(NotFoundError);

    const after = replica(() => FEB_1_0100);
    expect(await after.job.runOnce({ onlyTenants: [tenantId] })).toEqual({
      skipped: false,
      tenants: 1,
      closed: 1,
      failed: 0,
    });
    const jan = await as(tenantId, () => after.service.get("2026-01"));
    expect(jan).toMatchObject({
      month: "2026-01",
      status: "closed",
      plan: "essencial",
      creditsUsed: 4,
      monthlyFeeBrl: "990.00",
      totalBrl: "990.00",
      lines: [
        { workType: "analysis", count: 1, credits: 3, feeBrl: "0.00" },
        { workType: "query", count: 1, credits: 1, feeBrl: "0.00" },
      ],
    });
    expect(jan.closedAt).not.toBeNull();
  });

  it("dois workers → uma fatura", async () => {
    const tenantId = await newTenant("2026-01-10T12:00:00Z");
    const a = replica(() => FEB_1_0100);
    const b = replica(() => FEB_1_0100);
    const [ra, rb] = await Promise.all([
      a.job.runOnce({ onlyTenants: [tenantId] }),
      b.job.runOnce({ onlyTenants: [tenantId] }),
    ]);
    expect(ra.closed + rb.closed).toBe(1);
    expect(await invoiceCount(tenantId)).toBe(1);
    // Sem o lock entre eles (lock expirado, réplica atrasada): o único (tenant, mês) segura.
    const both = await Promise.all([
      as(tenantId, () => a.service.close("2026-01")),
      as(tenantId, () => b.service.close("2026-01")),
    ]);
    expect(both).toEqual([false, false]);
    const other = await newTenant("2026-01-10T12:00:00Z");
    const raced = await Promise.all([
      as(other, () => a.service.close("2026-01")),
      as(other, () => b.service.close("2026-01")),
    ]);
    expect(raced.filter(Boolean)).toHaveLength(1);
    expect(await invoiceCount(other)).toBe(1);
  });

  it("tenant sem uso → fatura com só a mensalidade", async () => {
    const tenantId = await newTenant("2026-01-10T12:00:00Z", { plan: "profissional" });
    const r = replica(() => FEB_1_0100);
    await r.job.runOnce({ onlyTenants: [tenantId] });
    expect(await as(tenantId, () => r.service.get("2026-01"))).toMatchObject({
      status: "closed",
      plan: "profissional",
      creditsUsed: 0,
      includedCredits: 2000,
      overageCredits: 0,
      overageBrl: "0.00",
      executionFeesBrl: "0.00",
      monthlyFeeBrl: "2990.00",
      totalBrl: "2990.00",
      lines: [],
    });
  });

  it("tenant criado no meio do mês recebe a fatura desse mês inteira; nunca antes da criação nem de BILLING_START_MONTH", async () => {
    // Início da cobrança em fevereiro; último mês fechável: abril.
    const antigo = await newTenant("2026-01-15T12:00:00Z");
    const novo = await newTenant("2026-03-20T12:00:00Z");
    // 31/03 21:30 em São Paulo (00:30Z de 01/04): criado em março.
    const virada = await newTenant("2026-04-01T00:30:00Z");
    const r = replica(() => MAY_1_0200, "2026-02");
    expect(await r.job.runOnce({ onlyTenants: [antigo, novo, virada] })).toEqual({
      skipped: false,
      tenants: 3,
      closed: 3 + 2 + 2,
      failed: 0,
    });
    const months = async (tenantId: string) =>
      (await as(tenantId, () => r.service.list({ limit: 50 }))).items.map((i) => i.month);
    expect(await months(antigo)).toEqual(["2026-04", "2026-03", "2026-02"]);
    expect(await months(novo)).toEqual(["2026-04", "2026-03"]);
    expect(await months(virada)).toEqual(["2026-04", "2026-03"]);
    // Mês da criação: mensalidade inteira (sem pró-rata).
    expect(await as(novo, () => r.service.get("2026-03"))).toMatchObject({
      totalBrl: "990.00",
    });
    await expect(as(antigo, () => r.service.get("2026-01"))).rejects.toThrow(NotFoundError);
    await expect(as(novo, () => r.service.get("2026-02"))).rejects.toThrow(NotFoundError);
    // Volta seguinte: nada pendente.
    expect(await r.job.runOnce({ onlyTenants: [antigo, novo, virada] })).toMatchObject({
      closed: 0,
    });
  });

  it("fatura fechada não muda depois de novo usage_record com created_at forçado no mês, nem de troca de plano", async () => {
    const tenantId = await newTenant("2026-01-10T12:00:00Z");
    await usage(tenantId, "2026-01-12T12:00:00Z", "execution", 520, "7.50");
    const r = replica(() => FEB_1_0100);
    await r.job.runOnce({ onlyTenants: [tenantId] });
    const closed = await as(tenantId, () => r.service.get("2026-01"));
    expect(closed).toMatchObject({
      creditsUsed: 520,
      overageCredits: 20,
      overageBrl: "50.00",
      executionFeesBrl: "7.50",
      totalBrl: "1047.50",
    });

    await usage(tenantId, "2026-01-25T12:00:00Z", "execution", 20, "1.00");
    await migratorSql(`UPDATE tenant SET plan = 'profissional' WHERE id = $1`, [tenantId]);
    const later = replica(() => MAY_1_0200);
    await later.job.runOnce({ onlyTenants: [tenantId] });
    expect(await as(tenantId, () => later.service.get("2026-01"))).toEqual(closed);
    // Os meses seguintes, fechados depois da troca, saem com o plano novo.
    expect(await as(tenantId, () => later.service.get("2026-02"))).toMatchObject({
      plan: "profissional",
      totalBrl: "2990.00",
    });
  });

  it("suspenso é fechado", async () => {
    const tenantId = await newTenant("2026-01-10T12:00:00Z", { suspended: true });
    const r = replica(() => FEB_1_0100);
    expect(await r.job.runOnce({ onlyTenants: [tenantId] })).toMatchObject({ closed: 1 });
    expect(await as(tenantId, () => r.service.get("2026-01"))).toMatchObject({
      status: "closed",
      totalBrl: "990.00",
    });
  });

  it("mês aberto reflete troca de plano na hora", async () => {
    const tenantId = await newTenant("2026-05-10T12:00:00Z");
    await usage(tenantId, "2026-06-02T12:00:00Z", "execution", 600, "2.00");
    const r = replica(() => JUN_15);
    expect(await as(tenantId, () => r.service.get("2026-06"))).toEqual({
      month: "2026-06",
      status: "open",
      plan: "essencial",
      creditsUsed: 600,
      includedCredits: 500,
      overageCredits: 100,
      overageBrl: "250.00",
      executionFeesBrl: "2.00",
      monthlyFeeBrl: "990.00",
      totalBrl: "1242.00",
      lines: [{ workType: "execution", count: 1, credits: 600, feeBrl: "2.00" }],
      closedAt: null,
    });
    await migratorSql(`UPDATE tenant SET plan = 'profissional' WHERE id = $1`, [tenantId]);
    expect(await as(tenantId, () => r.service.get("2026-06"))).toMatchObject({
      status: "open",
      plan: "profissional",
      overageCredits: 0,
      totalBrl: "2992.00",
    });
  });

  it("get de mês futuro → 422", async () => {
    const tenantId = await newTenant("2026-05-10T12:00:00Z");
    const r = replica(() => JUN_15);
    await expect(as(tenantId, () => r.service.get("2026-07"))).rejects.toThrow(ValidationError);
    await expect(as(tenantId, () => r.service.get("2026-6"))).rejects.toThrow(ValidationError);
    // Passado sem fatura (ainda não fechado) → 404.
    await expect(as(tenantId, () => r.service.get("2026-05"))).rejects.toThrow(NotFoundError);
  });
});
