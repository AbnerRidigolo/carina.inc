import type { Invoice } from "@carina/shared";
import { describe, expect, it, vi } from "vitest";
import { TenantContext } from "../../core/context/tenant-context.js";
import { NotFoundError, ValidationError } from "../../core/errors/domain-errors.js";
import { Prisma } from "../../generated/prisma/client.js";
import { monthRange } from "../limits/month.js";
import type { MonthLine, NewClosedInvoice } from "./invoice.repository.js";
import { InvoiceService } from "./invoice.service.js";

const TENANT = "6f1c1d1e-8a3b-4c2d-9e0f-0123456789ab";
// 15/03/2026 12:00 em São Paulo: mês corrente 2026-03.
const NOW = Date.parse("2026-03-15T15:00:00Z");

interface TenantRow {
  plan: string;
  contractFeeBrl: Prisma.Decimal | null;
  contractCredits: number | null;
  contractOverageBrl: Prisma.Decimal | null;
}

const CLOSED: Invoice = {
  month: "2026-01",
  status: "closed",
  plan: "essencial",
  creditsUsed: 0,
  includedCredits: 500,
  overageCredits: 0,
  overageBrl: "0.00",
  executionFeesBrl: "0.00",
  monthlyFeeBrl: "990.00",
  totalBrl: "990.00",
  lines: [],
  closedAt: "2026-02-01T05:00:00.000Z",
};

function setup(
  opts: { tenant?: TenantRow; lines?: MonthLine[]; start?: string; inserted?: boolean } = {},
) {
  const tenant: TenantRow = opts.tenant ?? {
    plan: "essencial",
    contractFeeBrl: null,
    contractCredits: null,
    contractOverageBrl: null,
  };
  const fakeTx = {
    tenant: {
      findUnique: vi.fn((args: { where: { id: string } }) => {
        expect(args.where.id).toBe(TENANT);
        return Promise.resolve(tenant);
      }),
    },
  };
  const db = { tx: vi.fn(<T>(fn: (tx: unknown) => Promise<T>) => fn(fakeTx)) };
  const repo = {
    getClosed: vi.fn((_tx: unknown, month: string) =>
      Promise.resolve(month === CLOSED.month ? CLOSED : null),
    ),
    listClosed: vi.fn(() => Promise.resolve({ items: [CLOSED], nextCursor: null })),
    monthLines: vi.fn(() => Promise.resolve(opts.lines ?? [])),
    insertClosed: vi.fn((tx: unknown, inv: NewClosedInvoice) => {
      expect(tx).toBe(fakeTx);
      expect(inv.month).toMatch(/^\d{4}-\d{2}$/);
      return Promise.resolve(opts.inserted ?? true);
    }),
    closedMonths: vi.fn(() => Promise.resolve(["2026-01"])),
    billingStartMonth: vi.fn(() => Promise.resolve(opts.start ?? "2026-01")),
  };
  const service = new InvoiceService(db as never, repo as never, () => NOW);
  const run = <T>(fn: () => Promise<T>) => TenantContext.run({ tenantId: TENANT }, fn);
  return { service, repo, db, run };
}

describe("InvoiceService.get", () => {
  it("mês malformado → 422", async () => {
    const s = setup();
    for (const bad of ["2026-13", "2026-3", "abc", ""]) {
      await expect(s.run(() => s.service.get(bad))).rejects.toThrow(ValidationError);
    }
  });

  it("mês futuro → 422", async () => {
    const s = setup();
    await expect(s.run(() => s.service.get("2026-04"))).rejects.toThrow(ValidationError);
    await expect(s.run(() => s.service.get("2027-01"))).rejects.toThrow(ValidationError);
  });

  it("mês passado fechado → a fatura gravada; sem fatura → 404", async () => {
    const s = setup();
    expect(await s.run(() => s.service.get("2026-01"))).toEqual(CLOSED);
    await expect(s.run(() => s.service.get("2026-02"))).rejects.toThrow(NotFoundError);
    expect(s.repo.monthLines).not.toHaveBeenCalled();
  });

  it("mês corrente → aberta, calculada com o plano atual e as linhas do mês", async () => {
    const s = setup({
      tenant: {
        plan: "profissional",
        contractFeeBrl: null,
        contractCredits: null,
        contractOverageBrl: null,
      },
      lines: [
        { workType: "execution", count: 1, credits: 20, feeBrl: "12.34" },
        { workType: "query", count: 2, credits: 2, feeBrl: "0.00" },
      ],
    });
    const inv = await s.run(() => s.service.get("2026-03"));
    expect(inv).toEqual({
      month: "2026-03",
      status: "open",
      plan: "profissional",
      creditsUsed: 22,
      includedCredits: 2000,
      overageCredits: 0,
      overageBrl: "0.00",
      executionFeesBrl: "12.34",
      monthlyFeeBrl: "2990.00",
      totalBrl: "3002.34",
      lines: [
        { workType: "execution", count: 1, credits: 20, feeBrl: "12.34" },
        { workType: "query", count: 2, credits: 2, feeBrl: "0.00" },
      ],
      closedAt: null,
    });
    expect(s.repo.monthLines).toHaveBeenCalledWith(expect.anything(), monthRange("2026-03"));
  });

  it("mês corrente antes de BILLING_START_MONTH → 404 (nenhuma fatura será emitida)", async () => {
    const s = setup({ start: "2026-04" });
    await expect(s.run(() => s.service.get("2026-03"))).rejects.toThrow(NotFoundError);
  });

  it("enterprise com contrato → termos do contrato", async () => {
    const s = setup({
      tenant: {
        plan: "enterprise",
        contractFeeBrl: new Prisma.Decimal("5000"),
        contractCredits: 10,
        contractOverageBrl: new Prisma.Decimal("1.5"),
      },
      lines: [{ workType: "analysis", count: 4, credits: 12, feeBrl: "0.00" }],
    });
    const inv = await s.run(() => s.service.get("2026-03"));
    expect(inv).toMatchObject({
      plan: "enterprise",
      monthlyFeeBrl: "5000.00",
      includedCredits: 10,
      overageCredits: 2,
      overageBrl: "3.00",
      totalBrl: "5003.00",
    });
  });
});

describe("InvoiceService.list", () => {
  it("delega ao repositório (fechadas, mais novas primeiro)", async () => {
    const s = setup();
    expect(await s.run(() => s.service.list({ limit: 10 }))).toEqual({
      items: [CLOSED],
      nextCursor: null,
    });
    expect(s.repo.listClosed).toHaveBeenCalledWith(expect.anything(), { limit: 10 });
  });
});

describe("InvoiceService.close", () => {
  it("congela plano, preço do excedente e totais do mês com o plano do tenant", async () => {
    const s = setup({
      lines: [{ workType: "execution", count: 26, credits: 520, feeBrl: "1.00" }],
    });
    expect(await s.run(() => s.service.close("2026-02"))).toBe(true);
    expect(s.repo.monthLines).toHaveBeenCalledWith(expect.anything(), monthRange("2026-02"));
    expect(s.repo.insertClosed).toHaveBeenCalledWith(expect.anything(), {
      month: "2026-02",
      plan: "essencial",
      overagePriceBrl: "2.50",
      creditsUsed: 520,
      includedCredits: 500,
      overageCredits: 20,
      overageBrl: "50.00",
      executionFeesBrl: "1.00",
      monthlyFeeBrl: "990.00",
      totalBrl: "1041.00",
      lines: [{ workType: "execution", count: 26, credits: 520, feeBrl: "1.00" }],
    });
  });

  it("mês já fechado → false (a fatura existente fica)", async () => {
    const s = setup({ inserted: false });
    expect(await s.run(() => s.service.close("2026-02"))).toBe(false);
  });

  it("recusa fechar o mês corrente, um futuro ou um malformado", async () => {
    const s = setup();
    for (const month of ["2026-03", "2026-04", "2026-13"]) {
      await expect(s.run(() => s.service.close(month))).rejects.toThrow();
    }
    expect(s.repo.insertClosed).not.toHaveBeenCalled();
  });

  it("closedMonths delega ao repositório", async () => {
    const s = setup();
    expect(await s.run(() => s.service.closedMonths("2026-01"))).toEqual(new Set(["2026-01"]));
    expect(s.repo.closedMonths).toHaveBeenCalledWith(expect.anything(), "2026-01");
  });
});
