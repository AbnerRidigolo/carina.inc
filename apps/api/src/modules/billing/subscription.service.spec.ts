import { describe, expect, it, vi } from "vitest";
import { TenantContext } from "../../core/context/tenant-context.js";
import { NotFoundError, ValidationError } from "../../core/errors/domain-errors.js";
import { Prisma } from "../../generated/prisma/client.js";
import { SubscriptionService, UNCAPPED_AUDIT_LABEL } from "./subscription.service.js";

const TENANT = "6f1c1d1e-8a3b-4c2d-9e0f-0123456789ab";
const KEY = "0a1b2c3d-0000-4000-8000-000000000001";

interface TenantRow {
  plan: string;
  contractFeeBrl: Prisma.Decimal | null;
  contractCredits: number | null;
  contractOverageBrl: Prisma.Decimal | null;
  overageCapBrl: Prisma.Decimal | null;
  overageUncapped: boolean;
}

const PROFISSIONAL: TenantRow = {
  plan: "profissional",
  contractFeeBrl: null,
  contractCredits: null,
  contractOverageBrl: null,
  overageCapBrl: new Prisma.Decimal("2990.00"),
  overageUncapped: false,
};

function setup(
  tenant: TenantRow | null,
  previous: { previous_cap: string | null; previous_uncapped: boolean }[] = [],
) {
  const state = { tenant };
  const audit = vi.fn((args: unknown) => Promise.resolve(args));
  const queryRaw = vi.fn((_sql: unknown, ...values: unknown[]) => {
    if (state.tenant !== null) {
      state.tenant = {
        ...state.tenant,
        overageCapBrl: new Prisma.Decimal(String(values[0])),
        overageUncapped: false,
      };
    }
    return Promise.resolve(previous);
  });
  const fakeTx = {
    tenant: {
      findUnique: vi.fn((args: { where: { id: string } }) => {
        expect(args.where.id).toBe(TENANT);
        return Promise.resolve(state.tenant);
      }),
    },
    auditEvent: { create: audit },
    $queryRaw: queryRaw,
  };
  const db = { tx: vi.fn(<T>(fn: (tx: unknown) => Promise<T>) => fn(fakeTx)) };
  const service = new SubscriptionService(db as never);
  const inTenant = <T>(fn: () => Promise<T>) => TenantContext.run({ tenantId: TENANT }, fn);
  return { service, audit, queryRaw, inTenant };
}

describe("SubscriptionService", () => {
  it("plan: profissional com os valores do catálogo e o teto gravado", async () => {
    const { service, inTenant } = setup(PROFISSIONAL);
    await expect(inTenant(() => service.plan())).resolves.toEqual({
      plan: "profissional",
      monthlyFeeBrl: "2990.00",
      includedCredits: 2000,
      overagePriceBrl: "2.00",
      overageCapBrl: "2990.00",
    });
  });

  it("plan: enterprise do contrato, normalizado em 2 casas; uncapped → teto null", async () => {
    const { service, inTenant } = setup({
      plan: "enterprise",
      contractFeeBrl: new Prisma.Decimal("15000"),
      contractCredits: 12000,
      contractOverageBrl: new Prisma.Decimal("1.5"),
      overageCapBrl: new Prisma.Decimal("500"),
      overageUncapped: true,
    });
    await expect(inTenant(() => service.plan())).resolves.toEqual({
      plan: "enterprise",
      monthlyFeeBrl: "15000.00",
      includedCredits: 12000,
      overagePriceBrl: "1.50",
      overageCapBrl: null,
    });
  });

  it("plan: teto NULL sem uncapped é erro (fail-closed), nunca 'sem teto'", async () => {
    const { service, inTenant } = setup({ ...PROFISSIONAL, overageCapBrl: null });
    await expect(inTenant(() => service.plan())).rejects.toBeInstanceOf(ValidationError);
  });

  it("plan: tenant inexistente → NotFoundError; sem tenant no contexto → rejeita", async () => {
    const { service, inTenant } = setup(null);
    await expect(inTenant(() => service.plan())).rejects.toBeInstanceOf(NotFoundError);
    await expect(service.plan()).rejects.toThrow();
  });

  it("setOverageCap: grava normalizado em 2 casas e audita só id da chave e valores", async () => {
    const { service, audit, queryRaw, inTenant } = setup(PROFISSIONAL, [
      { previous_cap: "2990.00", previous_uncapped: false },
    ]);
    const plan = await inTenant(() => service.setOverageCap("100.5", KEY));
    expect(plan.overageCapBrl).toBe("100.50");
    expect(queryRaw.mock.calls[0]?.[1]).toBe("100.50");
    expect(audit).toHaveBeenCalledOnce();
    expect(audit.mock.calls[0]?.[0]).toEqual({
      data: {
        tenantId: TENANT,
        clientId: null,
        channel: "billing",
        query: `overage_cap key=${KEY} de=2990.00 para=100.50`,
        agents: [],
        responseDigest: null,
        flags: [],
        durationMs: 0,
      },
    });
  });

  it("setOverageCap: tenant que era sem teto aparece como sem_teto na auditoria", async () => {
    const { service, audit, inTenant } = setup(
      { ...PROFISSIONAL, overageCapBrl: null, overageUncapped: true },
      [{ previous_cap: null, previous_uncapped: true }],
    );
    await inTenant(() => service.setOverageCap("0", KEY));
    expect(audit.mock.calls[0]?.[0]).toMatchObject({
      data: { query: `overage_cap key=${KEY} de=${UNCAPPED_AUDIT_LABEL} para=0.00` },
    });
  });

  it("setOverageCap: a função não devolveu linha → NotFoundError e nada auditado", async () => {
    const { service, audit, inTenant } = setup(PROFISSIONAL, []);
    await expect(inTenant(() => service.setOverageCap("1", KEY))).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(audit).not.toHaveBeenCalled();
  });
});
