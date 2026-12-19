import { describe, expect, it, vi } from "vitest";
import { TenantContext } from "../../core/context/tenant-context.js";
import { LockLostError } from "../../core/redis/lock.service.js";
import { INVOICE_LOCK_KEY, InvoiceJob, lastClosableMonth } from "./invoice.job.js";

const T1 = "11111111-1111-4111-8111-111111111111";
const T2 = "22222222-2222-4222-8222-222222222222";
const T3 = "33333333-3333-4333-8333-333333333333";
// 01/05/2026 02:00 em São Paulo: abril fechável (1 h depois da virada) → último fechável 2026-04.
const MAY_1_0200 = Date.parse("2026-05-01T05:00:00Z");

describe("lastClosableMonth (São Paulo, 1 h depois da virada)", () => {
  it("o mês M só fecha 1 h depois do início de M+1", () => {
    // 01/03/2026 00:59:59 em São Paulo (-03): fevereiro ainda não fecha.
    expect(lastClosableMonth(Date.parse("2026-03-01T03:59:59.999Z"))).toBe("2026-01");
    // 01/03/2026 01:00 em São Paulo: fevereiro fecha.
    expect(lastClosableMonth(Date.parse("2026-03-01T04:00:00Z"))).toBe("2026-02");
    expect(lastClosableMonth(Date.parse("2026-03-20T12:00:00Z"))).toBe("2026-02");
  });

  it("atravessa o ano", () => {
    expect(lastClosableMonth(Date.parse("2027-01-01T03:30:00Z"))).toBe("2026-11");
    expect(lastClosableMonth(Date.parse("2027-01-01T04:00:00Z"))).toBe("2026-12");
  });
});

interface TenantSpec {
  createdAt: string;
  closed?: string[];
  fail?: boolean;
}

function setup(
  opts: { tenants?: Record<string, TenantSpec>; lock?: boolean; start?: string } = {},
) {
  const tenants = opts.tenants ?? { [T1]: { createdAt: "2026-01-10T12:00:00Z" } };
  const closedBy: Record<string, Set<string>> = {};
  for (const [id, t] of Object.entries(tenants)) closedBy[id] = new Set(t.closed ?? []);
  const lock = {
    assertHeld: vi.fn().mockResolvedValue(undefined),
    release: vi.fn().mockResolvedValue(true),
  };
  const locks = {
    acquire: vi.fn((key: string) => {
      expect(key).toBe(INVOICE_LOCK_KEY);
      return Promise.resolve(opts.lock === false ? null : lock);
    }),
  };
  const repo = {
    tenantsToClose: vi.fn((upto: string) => {
      expect(upto).toBe("2026-04");
      return Promise.resolve(
        Object.entries(tenants).map(([tenantId, t]) => ({
          tenantId,
          createdAt: new Date(t.createdAt),
        })),
      );
    }),
    billingStartMonth: vi.fn(() => Promise.resolve(opts.start ?? "2026-01")),
  };
  const calls: string[] = [];
  const invoices = {
    closedMonths: vi.fn((from: string) => {
      const { tenantId } = TenantContext.current();
      return Promise.resolve(new Set([...(closedBy[tenantId] ?? [])].filter((m) => m >= from)));
    }),
    close: vi.fn((month: string) => {
      const { tenantId } = TenantContext.current();
      if (tenants[tenantId]?.fail) return Promise.reject(new Error("contrato malformado"));
      calls.push(`${tenantId.slice(0, 2)}:${month}`);
      const set = closedBy[tenantId] ?? new Set<string>();
      if (set.has(month)) return Promise.resolve(false);
      set.add(month);
      return Promise.resolve(true);
    }),
  };
  const job = new InvoiceJob(
    { WORKERS_ENABLED: "false", INVOICE_TICK_MS: 600_000 },
    repo as never,
    invoices as never,
    locks as never,
    () => MAY_1_0200,
  );
  return { job, lock, locks, repo, invoices, calls };
}

describe("InvoiceJob.runOnce", () => {
  it("fecha os meses pendentes desde max(início, criação) até o último fechável", async () => {
    const s = setup({
      start: "2026-02",
      tenants: {
        // criado antes do início: de fevereiro em diante
        [T1]: { createdAt: "2026-01-10T12:00:00Z" },
        // criado em 31/03 21:30 em São Paulo (01/04 00:30Z): março inteiro
        [T2]: { createdAt: "2026-04-01T00:30:00Z", closed: ["2026-03"] },
      },
    });
    expect(await s.job.runOnce()).toEqual({ skipped: false, tenants: 2, closed: 4, failed: 0 });
    expect(s.calls).toEqual(["11:2026-02", "11:2026-03", "11:2026-04", "22:2026-04"]);
    expect(s.lock.assertHeld).toHaveBeenCalledTimes(4 + 2);
    expect(s.lock.release).toHaveBeenCalled();
    // segunda volta: nada pendente
    expect(await s.job.runOnce()).toMatchObject({ closed: 0 });
  });

  it("sem o lock → pula a volta sem ler nada", async () => {
    const s = setup({ lock: false });
    expect(await s.job.runOnce()).toEqual({ skipped: true, tenants: 0, closed: 0, failed: 0 });
    expect(s.repo.tenantsToClose).not.toHaveBeenCalled();
  });

  it("início depois do último mês fechável → nada a fechar", async () => {
    const s = setup({ start: "2026-05" });
    expect(await s.job.runOnce()).toEqual({ skipped: false, tenants: 0, closed: 0, failed: 0 });
    expect(s.repo.tenantsToClose).not.toHaveBeenCalled();
    expect(s.lock.release).toHaveBeenCalled();
  });

  it("um tenant que falha não impede os outros", async () => {
    const s = setup({
      start: "2026-04",
      tenants: {
        [T1]: { createdAt: "2026-01-10T12:00:00Z", fail: true },
        [T2]: { createdAt: "2026-01-10T12:00:00Z" },
      },
    });
    expect(await s.job.runOnce()).toEqual({ skipped: false, tenants: 2, closed: 1, failed: 1 });
    expect(s.calls).toEqual(["22:2026-04"]);
  });

  it("onlyTenants restringe os tenants (testes com banco compartilhado)", async () => {
    const s = setup({
      start: "2026-04",
      tenants: {
        [T1]: { createdAt: "2026-01-10T12:00:00Z" },
        [T3]: { createdAt: "2026-01-10T12:00:00Z" },
      },
    });
    expect(await s.job.runOnce({ onlyTenants: [T3.toUpperCase()] })).toMatchObject({
      tenants: 1,
      closed: 1,
    });
    expect(s.calls).toEqual(["33:2026-04"]);
  });

  it("lock perdido aborta a volta antes de fechar (LockLostError)", async () => {
    const s = setup();
    s.lock.assertHeld.mockRejectedValue(new LockLostError(INVOICE_LOCK_KEY));
    await expect(s.job.runOnce()).rejects.toThrow(LockLostError);
    expect(s.invoices.close).not.toHaveBeenCalled();
    expect(s.lock.release).toHaveBeenCalled();
  });
});

describe("InvoiceJob ciclo de vida", () => {
  it("WORKERS_ENABLED=false não liga o timer; start/stop idempotentes", async () => {
    const s = setup();
    s.job.onApplicationBootstrap();
    expect(s.job.running).toBe(false);
    s.job.start();
    s.job.start();
    expect(s.job.running).toBe(true);
    await s.job.stop();
    await s.job.stop();
    expect(s.job.running).toBe(false);
  });
});
