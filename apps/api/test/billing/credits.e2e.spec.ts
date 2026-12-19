/**
 * Teto de excedente pela API (spec 2026-12-01-mensalidade §4.4 e §7): chat com o teto atingido
 * recebe 429 `overage_cap_reached` sem cobrança; um turno que falha estorna a reserva; um turno
 * concluído acerta a reserva para os créditos reais; ingestão de dados (0 crédito) nunca é
 * bloqueada. Postgres, Redis e o grafo reais em LLM_MODE=mock.
 *
 * Redis: divide o DB de billing/billing.e2e.spec.ts (test/setup/redis-dbs.ts); só lê e grava as
 * chaves `credits:`/`quota:` dos próprios tenants.
 */
import { ChatResponseSchema, ProblemSchema } from "@carina/shared";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TenantContext } from "../../src/core/context/tenant-context.js";
import { BillingService } from "../../src/modules/billing/billing.service.js";
import { creditsKey } from "../../src/modules/billing/credits.service.js";
import { ChatModule } from "../../src/modules/chat/chat.module.js";
import { DataIngestionModule } from "../../src/modules/data-ingestion/data-ingestion.module.js";
import { localTime, monthKey } from "../../src/modules/limits/month.js";
import { MockResponderRegistry } from "../../src/modules/llm/mock-models.js";
import { createTestApp, type SeededTenant, type TestApp } from "../setup/app.js";
import { migratorSql, must, redisDbUrl } from "../setup/db.js";
import { redisDbOf } from "../setup/redis-dbs.js";
import { FailingMockRegistry } from "../chat/helpers.js";

const REDIS_DB = redisDbOf("billing/credits.e2e.spec.ts");

describe("Teto de excedente (E2E)", () => {
  let t: TestApp;
  let redis: Redis;
  let server: Parameters<typeof request>[0];
  let billing: BillingService;
  const mocks = new FailingMockRegistry();
  const tenants: string[] = [];

  const seed = async (): Promise<SeededTenant> => {
    const s = await t.seedTenant({ name: "Teto" });
    tenants.push(s.tenantId);
    return s;
  };
  const key = (tenantId: string) => creditsKey(tenantId, monthKey(Date.now()));
  const usageCount = async (tenantId: string) =>
    Number(
      must(
        (
          await migratorSql<{ n: string }>(`SELECT count(*)::text AS n FROM usage_record`, [], {
            tenantId,
          })
        )[0],
      ).n,
    );
  /** Franquia esgotada (25 execuções = 500 créditos do essencial) e teto 0. */
  const exhaust = async (tenantId: string) => {
    await migratorSql(`UPDATE tenant SET overage_cap_brl = 0 WHERE id = $1`, [tenantId]);
    await TenantContext.run({ tenantId }, async () => {
      for (let i = 0; i < 25; i++) {
        await billing.record({ workType: "execution", agents: [], durationMs: 1 });
      }
    });
  };
  const chat = (apiKey: string, message: string) =>
    request(server)
      .post("/api/chat")
      .set("Authorization", `Bearer ${apiKey}`)
      .send({ clientId: "cli-teto", message });

  beforeAll(async () => {
    t = await createTestApp({
      imports: [ChatModule, DataIngestionModule],
      redisDb: REDIS_DB,
      // Cobrança (e teto) já valendo no mês corrente: no banco de teste o início é o mês seguinte.
      env: { BILLING_START_MONTH: "2020-01" },
      overrides: [{ token: MockResponderRegistry, useValue: mocks }],
    });
    server = t.app.getHttpServer() as Parameters<typeof request>[0];
    billing = t.app.get(BillingService);
    redis = new Redis(redisDbUrl(REDIS_DB));
  });

  afterAll(async () => {
    for (const tenantId of tenants) {
      const keys = [
        ...(await redis.keys(`credits:${tenantId}:*`)),
        ...(await redis.keys(`quota:${tenantId}:*`)),
      ];
      if (keys.length > 0) await redis.del(...keys);
    }
    await t?.close();
    await redis?.quit();
  });

  beforeEach(() => {
    mocks.failing = false;
  });

  it("chat com o teto atingido → 429 overage_cap_reached com Retry-After, sem usage_record", async () => {
    const A = await seed();
    await exhaust(A.tenantId);
    const before = await usageCount(A.tenantId);
    // Antes da requisição: o servidor calcula o Retry-After num instante entre este e a resposta.
    const now = Date.now();
    const res = await chat(A.keys.chat, "olá");
    expect(res.status).toBe(429);
    expect(res.headers["content-type"]).toMatch(/^application\/problem\+json/);
    expect(ProblemSchema.parse(res.body).type).toMatch(/\/overage_cap_reached$/);
    const retryAfter = Number(res.headers["retry-after"]);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(
      Math.ceil((localTime(now).nextMonthStartMs - now) / 1000),
    );
    expect(await usageCount(A.tenantId)).toBe(before);
    // A chave foi semeada pelo banco e a reserva recusada não somou nada.
    expect(await redis.get(key(A.tenantId))).toBe("500");
  });

  it("turno concluído acerta a reserva (6) para os créditos reais (query = 1)", async () => {
    const A = await seed();
    const res = await chat(A.keys.chat, "olá");
    expect(res.status).toBe(200);
    expect(ChatResponseSchema.parse(res.body).usage.workType).toBe("query");
    expect(await redis.get(key(A.tenantId))).toBe("1");
  });

  it("falha do chat estorna a reserva e não cobra", async () => {
    const A = await seed();
    mocks.failing = true;
    const res = await chat(A.keys.chat, "olá");
    expect(res.status).toBe(503);
    expect(await usageCount(A.tenantId)).toBe(0);
    expect(await redis.get(key(A.tenantId))).toBe("0");
  });

  it("ingestão de dados com teto 0 e franquia esgotada segue 201 (data_* nunca bloqueia)", async () => {
    const A = await seed();
    await exhaust(A.tenantId);
    const res = await request(server)
      .post("/api/clients/c1/positions")
      .set("X-API-Key", A.keys.ingest)
      .send({
        items: [
          {
            externalId: "p1",
            institution: "XP",
            kind: "investment",
            assetClass: "acao",
            assetCode: "PETR4",
            name: "Ativo p1",
            quantity: "100",
            valueBrl: "3500.50",
            asOf: "2026-11-10",
          },
        ],
      });
    expect(res.status).toBe(201);
    const [row] = await migratorSql<{ work_type: string; credits: number }>(
      `SELECT work_type, credits FROM usage_record WHERE work_type = 'data_ingestion'`,
      [],
      { tenantId: A.tenantId },
    );
    expect(row).toEqual({ work_type: "data_ingestion", credits: 0 });
  });
});
