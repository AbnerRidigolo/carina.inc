import { Logger } from "@nestjs/common";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TenantPrismaService } from "../../core/database/tenant-prisma.service.js";
import { InvoiceRepository } from "./invoice.repository.js";

const repoWith = (env: string | undefined, dbMonth: string | Error) => {
  const billingConfigStartMonth = vi.fn(() =>
    dbMonth instanceof Error ? Promise.reject(dbMonth) : Promise.resolve(dbMonth),
  );
  const repo = new InvoiceRepository(
    { billingConfigStartMonth } as unknown as TenantPrismaService,
    { BILLING_START_MONTH: env },
  );
  return { repo, billingConfigStartMonth };
};

describe("InvoiceRepository.billingStartMonth", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sem BILLING_START_MONTH: billing_config.start_month, sem aviso", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { repo } = repoWith(undefined, "2027-01");
    expect(await repo.billingStartMonth()).toBe("2027-01");
    expect(warn).not.toHaveBeenCalled();
  });

  it("BILLING_START_MONTH anterior a billing_config: vale a env, com aviso uma vez só (na primeira leitura)", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { repo, billingConfigStartMonth } = repoWith("2026-11", "2027-01");
    expect(await repo.billingStartMonth()).toBe("2026-11");
    expect(await repo.billingStartMonth()).toBe("2026-11");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ envStartMonth: "2026-11", configStartMonth: "2027-01" }),
    );
    expect(billingConfigStartMonth).toHaveBeenCalledTimes(1);
  });

  it("BILLING_START_MONTH igual ou posterior a billing_config: sem aviso", async () => {
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    for (const env of ["2027-01", "2027-05"]) {
      const { repo } = repoWith(env, "2027-01");
      expect(await repo.billingStartMonth()).toBe(env);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it("falha ao ler billing_config para o aviso não derruba a leitura (vale a env)", async () => {
    vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const { repo } = repoWith("2026-11", new Error("banco fora"));
    expect(await repo.billingStartMonth()).toBe("2026-11");
  });
});
