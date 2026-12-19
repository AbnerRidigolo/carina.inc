/**
 * CreditsService com Redis e Postgres reais (carina_app, sob RLS): os scripts Lua de verdade, a
 * semente pelo banco e o plano/teto lidos do tenant a cada reserva (spec 2026-12-01-mensalidade
 * §4.4 e §7; Review Focus 1–4 do plano).
 *
 * Redis: divide o DB de app/app-graph.int.spec.ts (test/setup/redis-dbs.ts); só apaga as chaves
 * `credits:` dos próprios tenants.
 */
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TenantContext } from "../../src/core/context/tenant-context.js";
import { PrismaService } from "../../src/core/database/prisma.service.js";
import { TenantPrismaService } from "../../src/core/database/tenant-prisma.service.js";
import { OverageCapReachedError } from "../../src/core/errors/domain-errors.js";
import { BillingService } from "../../src/modules/billing/billing.service.js";
import {
  CreditsService,
  actualCredits,
  creditsKey,
} from "../../src/modules/billing/credits.service.js";
import { InvoiceRepository } from "../../src/modules/billing/invoice.repository.js";
import type { Clock } from "../../src/modules/limits/clock.js";
import { localTime, monthKey } from "../../src/modules/limits/month.js";
import { appUrl, migratorSql, must, redisDbUrl } from "../setup/db.js";
import { redisDbOf } from "../setup/redis-dbs.js";

const REDIS_DB = redisDbOf("billing/credits.int.spec.ts");

describe("CreditsService (Redis e Postgres reais)", () => {
  const tenants: string[] = [];
  const redises: Redis[] = [];
  let prisma: PrismaService;
  let db: TenantPrismaService;
  let repo: InvoiceRepository;
  let billing: BillingService;
  let redis: Redis;

  const newRedis = () => {
    const r = new Redis(redisDbUrl(REDIS_DB));
    redises.push(r);
    return r;
  };
  /** Uma "réplica": conexão própria do Redis, o mesmo banco. */
  const replica = (clock: Clock = () => Date.now()) =>
    new CreditsService(newRedis(), clock, db, repo);

  const newTenant = async (plan = "essencial", cap: string | null = null): Promise<string> => {
    const id = randomUUID();
    await migratorSql(
      `INSERT INTO tenant (id, name, plan, overage_cap_brl) VALUES ($1, 'Créditos', $2, $3)`,
      [id, plan, cap],
    );
    tenants.push(id);
    return id;
  };

  /** `n` execuções (20 créditos cada) gravadas agora no tenant. */
  const recordExecutions = (tenantId: string, n: number) =>
    TenantContext.run({ tenantId }, async () => {
      for (let i = 0; i < n; i++) {
        await billing.record({ workType: "execution", agents: [], durationMs: 1 });
      }
    });

  beforeAll(async () => {
    prisma = new PrismaService({ DATABASE_URL: appUrl() });
    db = new TenantPrismaService(prisma);
    // Cobrança já começou no mês corrente (no banco de teste, billing_config é o mês seguinte).
    repo = new InvoiceRepository(db, { BILLING_START_MONTH: monthKey(Date.now()) });
    billing = new BillingService(db, { EXECUTION_FEE_PCT: 0.5 }, () => Date.now());
    redis = newRedis();
  });

  afterAll(async () => {
    for (const tenantId of tenants) {
      const keys = await redis.keys(`credits:${tenantId}:*`);
      if (keys.length > 0) await redis.del(...keys);
    }
    await Promise.all(redises.map((r) => r.quit()));
    await prisma.$disconnect();
  });

  it("20 reservas concorrentes de 6 créditos com folga para 10, em 4 réplicas → exatamente 10 passam", async () => {
    // Teto 0: limite = 500 incluídos. 22 execuções = 440 créditos no banco → folga de 60 = 10 × 6.
    // Sem chave no Redis: as réplicas também disputam a semente (SET NX: uma só vale).
    const tenantId = await newTenant("essencial", "0.00");
    await recordExecutions(tenantId, 22);
    const replicas = Array.from({ length: 4 }, () => replica());
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => must(replicas[i % 4]).reserve(tenantId, 6)),
    );
    const ok = results.filter((r) => r.status === "fulfilled");
    const blocked = results.filter(
      (r) => r.status === "rejected" && r.reason instanceof OverageCapReachedError,
    );
    expect(ok).toHaveLength(10);
    expect(blocked).toHaveLength(10);
    expect(await redis.get(creditsKey(tenantId, monthKey(Date.now())))).toBe("500");
  });

  it("antes do mês de início da cobrança um tenant muito acima do teto não é bloqueado; no mês de início e depois, é", async () => {
    // essencial com teto padrão (990): limite 896. 60 execuções = 1.200 créditos no banco.
    const tenantId = await newTenant();
    await recordExecutions(tenantId, 60);
    const month = monthKey(Date.now());
    const [y, m] = month.split("-").map(Number) as [number, number];
    const next = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
    const key = creditsKey(tenantId, month);

    const antes = new CreditsService(
      newRedis(),
      () => Date.now(),
      db,
      new InvoiceRepository(db, { BILLING_START_MONTH: next }),
    );
    await antes.reserve(tenantId, 20);
    // A semente veio do banco (histórico incluído) e a reserva somou.
    expect(await redis.get(key)).toBe("1220");

    for (const start of [month, "2020-01"]) {
      const cobrado = new CreditsService(
        newRedis(),
        () => Date.now(),
        db,
        new InvoiceRepository(db, { BILLING_START_MONTH: start }),
      );
      await expect(cobrado.reserve(tenantId, 20)).rejects.toThrow(OverageCapReachedError);
    }
    expect(await redis.get(key)).toBe("1220");
  });

  it("chave ausente no meio do mês é semeada com SUM(credits) do banco (o teto não zera)", async () => {
    // essencial com teto padrão (990): limite 500 + 396 = 896. 45 execuções = 900 créditos.
    const tenantId = await newTenant();
    await recordExecutions(tenantId, 45);
    const service = replica();
    const key = creditsKey(tenantId, monthKey(Date.now()));
    expect(await redis.exists(key)).toBe(0);
    await expect(service.reserve(tenantId, 2)).rejects.toThrow(OverageCapReachedError);
    expect(await redis.get(key)).toBe("900");
    // Flush/deploy no meio do mês: a chave some e volta semeada pelo banco.
    await redis.del(key);
    await expect(service.reserve(tenantId, 2)).rejects.toThrow(OverageCapReachedError);
    expect(await redis.get(key)).toBe("900");
    expect(await redis.ttl(key)).toBeGreaterThan(0);
  });

  it("mudar plano ou teto vale na reserva seguinte", async () => {
    const tenantId = await newTenant();
    const service = replica();
    const key = creditsKey(tenantId, monthKey(Date.now()));
    await redis.set(key, "600");
    await service.reserve(tenantId, 6);
    await migratorSql(`UPDATE tenant SET overage_cap_brl = 0 WHERE id = $1`, [tenantId]);
    await expect(service.reserve(tenantId, 6)).rejects.toThrow(OverageCapReachedError);
    // profissional: 2.000 créditos incluídos.
    await migratorSql(`UPDATE tenant SET plan = 'profissional' WHERE id = $1`, [tenantId]);
    await service.reserve(tenantId, 6);
    await migratorSql(
      `UPDATE tenant SET overage_uncapped = true, overage_cap_brl = NULL WHERE id = $1`,
      [tenantId],
    );
    await redis.set(key, "999999");
    await service.reserve(tenantId, 20);
    expect(await redis.get(key)).toBe("1000019");
  });

  it("reserva no último segundo do mês e settle no mês seguinte: estorna lá, soma no mês do registro", async () => {
    const tenantId = await newTenant();
    // Último segundo de janeiro/2026 em São Paulo (tenant novo: nada gravado nesse mês).
    const nextStart = localTime(Date.parse("2026-01-20T12:00:00Z")).nextMonthStartMs;
    const service = replica(() => nextStart - 1000);
    const r = await service.reserve(tenantId, 6);
    expect(r.month).toBe("2026-01");
    const jan = creditsKey(tenantId, "2026-01");
    const feb = creditsKey(tenantId, "2026-02");
    expect(await redis.get(jan)).toBe("6");
    await redis.set(feb, "10");
    await service.settle(r, actualCredits({ credits: 3, createdAt: new Date(nextStart) }));
    expect(await redis.get(jan)).toBe("0");
    expect(await redis.get(feb)).toBe("13");
  });

  it("release estorna e nunca deixa o contador negativo (Lua real)", async () => {
    const tenantId = await newTenant();
    const service = replica();
    const key = creditsKey(tenantId, monthKey(Date.now()));
    const r = await service.reserve(tenantId, 6);
    await redis.set(key, "2");
    await service.release(r);
    expect(await redis.get(key)).toBe("0");
    // settle para menos devolve só a diferença.
    const r2 = await service.reserve(tenantId, 6);
    await service.settle(r2, actualCredits({ credits: 1, createdAt: new Date() }));
    expect(await redis.get(key)).toBe("1");
  });
});
