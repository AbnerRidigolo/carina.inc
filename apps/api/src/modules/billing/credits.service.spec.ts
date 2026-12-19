import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { OverageCapReachedError } from "../../core/errors/domain-errors.js";
import type { TenantPrismaService } from "../../core/database/tenant-prisma.service.js";
import { Prisma } from "../../generated/prisma/client.js";
import { localTime, monthKey } from "../limits/month.js";
import { CREDITS, RESERVE_CREDITS } from "./credits.js";
import { CREDITS_LUA, CreditsService, actualCredits, creditsKey } from "./credits.service.js";
import type { InvoiceRepository } from "./invoice.repository.js";

const TENANT = "6f1c1d1e-8a3b-4c2d-9e0f-0123456789ab";
// Meio de um mês em São Paulo (15/03/2026 12:00 -03).
const NOW = Date.parse("2026-03-15T15:00:00Z");
const MONTH = monthKey(NOW);

interface TenantRow {
  plan: string;
  contractFeeBrl: Prisma.Decimal | null;
  contractCredits: number | null;
  contractOverageBrl: Prisma.Decimal | null;
  overageCapBrl: Prisma.Decimal | null;
  overageUncapped: boolean;
}

const essencial = (over: Partial<TenantRow> = {}): TenantRow => ({
  plan: "essencial",
  contractFeeBrl: null,
  contractCredits: null,
  contractOverageBrl: null,
  overageCapBrl: new Prisma.Decimal("990.00"),
  overageUncapped: false,
  ...over,
});

/**
 * Redis falso com a mesma semântica dos dois scripts Lua (o int roda os scripts de verdade):
 * reserva (semeia com SET NX se veio semente, compara, INCRBY) e ajuste (só chave existente,
 * nunca abaixo de 0).
 */
function fakeRedis() {
  const store = new Map<string, number>();
  const evalFn = vi.fn((script: string, _n: number, key: string, ...args: string[]) => {
    if (script === CREDITS_LUA.reserve) {
      const [credits, limit, , seed] = args as [string, string, string, string];
      if (seed !== "" && !store.has(key)) store.set(key, Number(seed));
      const cur = store.get(key);
      if (cur === undefined) return Promise.resolve(-1);
      const n = cur + Number(credits);
      if (Number(limit) >= 0 && n > Number(limit)) return Promise.resolve(0);
      store.set(key, n);
      return Promise.resolve(1);
    }
    if (script === CREDITS_LUA.adjust) {
      const cur = store.get(key);
      if (cur === undefined) return Promise.resolve(-1);
      const v = Math.max(0, cur + Number(args[0]));
      store.set(key, v);
      return Promise.resolve(v);
    }
    return Promise.reject(new Error("script desconhecido"));
  });
  return { store, eval: evalFn };
}

function setup(
  opts: { tenant?: TenantRow | null; seed?: number; now?: number; startMonth?: string } = {},
) {
  const redis = fakeRedis();
  let row = opts.tenant === undefined ? essencial() : opts.tenant;
  const findUnique = vi.fn(() => Promise.resolve(row));
  const tx = { tenant: { findUnique } };
  const db = { tx: vi.fn((fn: (t: unknown) => Promise<unknown>) => fn(tx)) };
  const monthCredits = vi.fn(() => Promise.resolve(opts.seed ?? 0));
  // Padrão: cobrança já começou (o teto vale no mês do teste).
  let startMonth = opts.startMonth ?? "2026-01";
  const billingStartMonth = vi.fn(() => Promise.resolve(startMonth));
  let now = opts.now ?? NOW;
  const service = new CreditsService(
    redis as never,
    () => now,
    db as unknown as TenantPrismaService,
    { monthCredits, billingStartMonth } as unknown as InvoiceRepository,
  );
  return {
    service,
    redis,
    db,
    monthCredits,
    billingStartMonth,
    setStartMonth: (m: string) => (startMonth = m),
    key: (month = MONTH) => creditsKey(TENANT, month),
    setTenant: (r: TenantRow | null) => (row = r),
    setNow: (ms: number) => (now = ms),
  };
}

describe("CreditsService.reserve", () => {
  it("dentro da franquia passa e soma a reserva no contador do mês", async () => {
    const s = setup();
    const r = await s.service.reserve(TENANT, RESERVE_CREDITS.chat);
    expect(r).toEqual({ tenantId: TENANT, month: MONTH, credits: 6 });
    expect(s.redis.store.get(s.key())).toBe(6);
  });

  it("teto atingido → 429 overage_cap_reached com Retry-After até o mês seguinte, sem somar", async () => {
    // essencial: 500 incluídos + floor(990 ÷ 2,50) = 896.
    const s = setup();
    s.redis.store.set(s.key(), 891);
    const err = await s.service.reserve(TENANT, 6).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OverageCapReachedError);
    const e = err as OverageCapReachedError;
    expect(e.status).toBe(429);
    expect(e.code).toBe("overage_cap_reached");
    expect(e.retryAfterSeconds).toBe(Math.ceil((localTime(NOW).nextMonthStartMs - NOW) / 1000));
    expect(s.redis.store.get(s.key())).toBe(891);
    // Exatamente no limite ainda passa.
    await s.service.reserve(TENANT, 5);
    expect(s.redis.store.get(s.key())).toBe(896);
  });

  it("antes do mês de início da cobrança não há teto (o mês não é faturado), mas a reserva soma", async () => {
    const s = setup({ startMonth: "2026-04" });
    s.redis.store.set(s.key(), 100_000);
    await s.service.reserve(TENANT, 20);
    expect(s.redis.store.get(s.key())).toBe(100_020);
    // No mês de início (e depois) o teto vale.
    s.setStartMonth(MONTH);
    s.setNow(NOW + 10 * 60_000); // passado o cache do mês de início
    await expect(s.service.reserve(TENANT, 20)).rejects.toThrow(OverageCapReachedError);
  });

  it("mês de início da cobrança em cache por processo (TTL curto): não lê a cada reserva", async () => {
    const s = setup();
    await s.service.reserve(TENANT, 6);
    await s.service.reserve(TENANT, 6);
    expect(s.billingStartMonth).toHaveBeenCalledTimes(1);
    s.setNow(NOW + 10 * 60_000);
    await s.service.reserve(TENANT, 6);
    expect(s.billingStartMonth).toHaveBeenCalledTimes(2);
  });

  it("teto 0 bloqueia só o excedente: dentro da franquia segue", async () => {
    const s = setup({ tenant: essencial({ overageCapBrl: new Prisma.Decimal("0.00") }) });
    s.redis.store.set(s.key(), 494);
    await s.service.reserve(TENANT, 6);
    expect(s.redis.store.get(s.key())).toBe(500);
    await expect(s.service.reserve(TENANT, 1)).rejects.toThrow(OverageCapReachedError);
  });

  it("teto null (overage_uncapped) nunca bloqueia, mas o contador continua somando", async () => {
    const s = setup({ tenant: essencial({ overageCapBrl: null, overageUncapped: true }) });
    s.redis.store.set(s.key(), 1_000_000);
    await s.service.reserve(TENANT, 20);
    expect(s.redis.store.get(s.key())).toBe(1_000_020);
  });

  it("teto NULL sem overage_uncapped falha fechado (nada reservado), logado como erro com o tenant", async () => {
    const logged = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const s = setup({ tenant: essencial({ overageCapBrl: null }) });
    await expect(s.service.reserve(TENANT, 6)).rejects.toThrow(/teto/);
    expect(s.redis.eval).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }));
    logged.mockRestore();
  });

  it("tenant não encontrado: lança, logado como erro com o tenant, nada reservado", async () => {
    const logged = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const s = setup({ tenant: null });
    await expect(s.service.reserve(TENANT, 6)).rejects.toThrow(/não encontrado/);
    expect(s.redis.eval).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }));
    logged.mockRestore();
  });

  it("enterprise usa o contrato: incluídos + floor(teto ÷ excedente)", async () => {
    const s = setup({
      tenant: essencial({
        plan: "enterprise",
        contractFeeBrl: new Prisma.Decimal("5000.00"),
        contractCredits: 100,
        contractOverageBrl: new Prisma.Decimal("3.00"),
        overageCapBrl: new Prisma.Decimal("10.00"),
      }),
    });
    s.redis.store.set(s.key(), 100);
    await s.service.reserve(TENANT, 3); // 103 = 100 + floor(10 ÷ 3)
    await expect(s.service.reserve(TENANT, 1)).rejects.toThrow(OverageCapReachedError);
  });

  it("chave ausente: semeia com os créditos do mês no banco antes de reservar", async () => {
    const s = setup({ seed: 893 });
    await expect(s.service.reserve(TENANT, 6)).rejects.toThrow(OverageCapReachedError);
    expect(s.monthCredits).toHaveBeenCalledTimes(1);
    expect(s.redis.store.get(s.key())).toBe(893);
    // Com a chave presente, o banco não é lido de novo.
    await s.service.reserve(TENANT, 3);
    expect(s.monthCredits).toHaveBeenCalledTimes(1);
    expect(s.redis.store.get(s.key())).toBe(896);
  });

  it("plano e teto lidos do tenant a cada reserva (sem cache)", async () => {
    const s = setup();
    s.redis.store.set(s.key(), 600);
    await s.service.reserve(TENANT, 6);
    s.setTenant(essencial({ overageCapBrl: new Prisma.Decimal("0.00") }));
    await expect(s.service.reserve(TENANT, 6)).rejects.toThrow(OverageCapReachedError);
    s.setTenant(essencial({ plan: "profissional" }));
    await s.service.reserve(TENANT, 6);
    expect(s.redis.store.get(s.key())).toBe(612);
  });

  it("data_* não reservam: 0 crédito não toca Redis nem banco, mesmo com o teto estourado", async () => {
    const s = setup({ tenant: essencial({ overageCapBrl: new Prisma.Decimal("0.00") }) });
    s.redis.store.set(s.key(), 10_000);
    const r = await s.service.reserve(TENANT, CREDITS.data_ingestion);
    expect(r).toEqual({ tenantId: TENANT, month: MONTH, credits: 0 });
    await s.service.reserve(TENANT, CREDITS.data_query);
    await s.service.settle(r, actualCredits({ credits: 0, createdAt: new Date(NOW) }));
    await s.service.release(r);
    expect(s.redis.eval).not.toHaveBeenCalled();
    expect(s.db.tx).not.toHaveBeenCalled();
  });
});

describe("CreditsService.settle e release", () => {
  it("settle para menos devolve a diferença", async () => {
    const s = setup();
    const r = await s.service.reserve(TENANT, RESERVE_CREDITS.chat);
    await s.service.settle(r, actualCredits({ credits: CREDITS.query, createdAt: new Date(NOW) }));
    expect(s.redis.store.get(s.key())).toBe(1);
  });

  it("settle no mês seguinte: estorna a reserva no mês dela e soma no mês do registro", async () => {
    const s = setup();
    const r = await s.service.reserve(TENANT, 6);
    const next = localTime(NOW).nextMonthStartMs;
    const nextMonth = monthKey(next);
    s.redis.store.set(s.key(nextMonth), 10);
    await s.service.settle(r, actualCredits({ credits: 3, createdAt: new Date(next) }));
    expect(s.redis.store.get(s.key())).toBe(0);
    expect(s.redis.store.get(s.key(nextMonth))).toBe(13);
  });

  it("settle num mês sem chave não a cria (a próxima reserva semeia pelo banco)", async () => {
    const s = setup();
    const r = await s.service.reserve(TENANT, 6);
    const next = localTime(NOW).nextMonthStartMs;
    await s.service.settle(r, actualCredits({ credits: 3, createdAt: new Date(next) }));
    expect(s.redis.store.has(s.key(monthKey(next)))).toBe(false);
  });

  it("release estorna e nunca deixa o contador negativo", async () => {
    const s = setup();
    const r = await s.service.reserve(TENANT, 6);
    await s.service.release(r);
    expect(s.redis.store.get(s.key())).toBe(0);
    s.redis.store.set(s.key(), 2);
    await s.service.release(r);
    expect(s.redis.store.get(s.key())).toBe(0);
  });

  it("settle e release são melhor esforço: falha do Redis não sobe", async () => {
    const s = setup();
    const r = await s.service.reserve(TENANT, 6);
    const logged = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    s.redis.eval.mockRejectedValue(new Error("redis fora"));
    await expect(s.service.release(r)).resolves.toBeUndefined();
    await expect(
      s.service.settle(r, actualCredits({ credits: 1, createdAt: new Date(NOW) })),
    ).resolves.toBeUndefined();
    expect(logged).toHaveBeenCalledTimes(2);
    logged.mockRestore();
  });
});
