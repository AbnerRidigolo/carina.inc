import { describe, expect, it, vi } from "vitest";
import type { CreditsService } from "../billing/credits.service.js";
import {
  OverageCapReachedError,
  QuotaExceededError,
  ValidationError,
} from "../../core/errors/domain-errors.js";
import type { BillingService } from "../billing/billing.service.js";
import type { QuotaService } from "../limits/quota.service.js";
import type { AuthTenant } from "../tenancy/api-key.guard.js";
import { EvaluationController } from "./evaluation.controller.js";

const tenant: AuthTenant = {
  keyId: "k1",
  tenantId: "t1",
  tenantName: "Tenant",
  scopes: ["eval:run"],
  rpm: 100,
  monthlyQuota: 10,
};

const body = { answers: { "acoes-isencao-20k": "isento até R$ 20.000 por mês" } };

function setup(opts: { record?: () => Promise<unknown>; refund?: () => Promise<void> } = {}) {
  const billing = {
    record: vi.fn(
      opts.record ??
        (() => Promise.resolve({ credits: 2, createdAt: new Date("2026-11-27T12:00:00Z") })),
    ),
  };
  const credits = {
    reserve: vi.fn((tenantId: string, n: number) =>
      Promise.resolve({ tenantId, month: "2026-11", credits: n }),
    ),
    settle: vi.fn(() => Promise.resolve()),
    release: vi.fn(() => Promise.resolve()),
  };
  const quota = {
    reserve: vi.fn(() => Promise.resolve()),
    refund: vi.fn(opts.refund ?? (() => Promise.resolve())),
  };
  const controller = new EvaluationController(
    billing as unknown as BillingService,
    () => 0,
    quota as unknown as QuotaService,
    credits as unknown as CreditsService,
  );
  return { controller, billing, quota, credits };
}

describe("EvaluationController.submit: cota mensal", () => {
  it("reserva a cota depois de corrigir e antes de cobrar; sucesso não devolve", async () => {
    const { controller, billing, quota } = setup();
    const report = await controller.submit(tenant, body);
    expect(report.answered).toBe(1);
    expect(quota.reserve).toHaveBeenCalledWith(tenant);
    expect(billing.record).toHaveBeenCalledTimes(1);
    expect(quota.reserve.mock.invocationCallOrder[0]).toBeLessThan(
      billing.record.mock.invocationCallOrder[0] ?? 0,
    );
    expect(quota.refund).not.toHaveBeenCalled();
  });

  it("quando o record falha, devolve a cota e repassa o erro", async () => {
    const boom = new Error("db fora");
    const { controller, quota } = setup({ record: () => Promise.reject(boom) });
    await expect(controller.submit(tenant, body)).rejects.toBe(boom);
    expect(quota.refund).toHaveBeenCalledWith(tenant);
  });

  it("se o refund também falha, o erro original do record é que sobe", async () => {
    const boom = new Error("db fora");
    const { controller, quota } = setup({
      record: () => Promise.reject(boom),
      refund: () => Promise.reject(new Error("redis fora")),
    });
    await expect(controller.submit(tenant, body)).rejects.toBe(boom);
    expect(quota.refund).toHaveBeenCalledTimes(1);
  });

  it("caso inexistente (422) não reserva cota nem cobra", async () => {
    const { controller, billing, quota } = setup();
    await expect(controller.submit(tenant, { answers: { "nao-existe": "x" } })).rejects.toThrow(
      ValidationError,
    );
    expect(quota.reserve).not.toHaveBeenCalled();
    expect(billing.record).not.toHaveBeenCalled();
  });

  it("cota esgotada (429) não cobra nem devolve", async () => {
    const { controller, billing, quota } = setup();
    quota.reserve.mockRejectedValueOnce(new QuotaExceededError("Cota mensal esgotada", 60));
    await expect(controller.submit(tenant, body)).rejects.toThrow(QuotaExceededError);
    expect(billing.record).not.toHaveBeenCalled();
    expect(quota.refund).not.toHaveBeenCalled();
  });
});

describe("EvaluationController.submit: créditos e teto de excedente", () => {
  it("reserva 2 créditos depois da cota e antes de cobrar; acerta para o registro", async () => {
    const { controller, billing, quota, credits } = setup();
    await controller.submit(tenant, body);
    expect(credits.reserve).toHaveBeenCalledWith("t1", 2);
    expect(quota.reserve.mock.invocationCallOrder[0]).toBeLessThan(
      credits.reserve.mock.invocationCallOrder[0] ?? 0,
    );
    expect(credits.reserve.mock.invocationCallOrder[0]).toBeLessThan(
      billing.record.mock.invocationCallOrder[0] ?? 0,
    );
    expect(credits.settle).toHaveBeenCalledWith(
      { tenantId: "t1", month: "2026-11", credits: 2 },
      { credits: 2, month: "2026-11" },
    );
    expect(credits.release).not.toHaveBeenCalled();
  });

  it("teto atingido (429 overage_cap_reached) devolve a cota e não cobra", async () => {
    const { controller, billing, quota, credits } = setup();
    credits.reserve.mockRejectedValueOnce(
      new OverageCapReachedError("Teto de excedente do mês atingido", 60),
    );
    await expect(controller.submit(tenant, body)).rejects.toThrow(OverageCapReachedError);
    expect(quota.refund).toHaveBeenCalledWith(tenant);
    expect(billing.record).not.toHaveBeenCalled();
    expect(credits.settle).not.toHaveBeenCalled();
  });

  it("falha na cobrança estorna os créditos e repassa o erro", async () => {
    const boom = new Error("db fora");
    const { controller, credits } = setup({ record: () => Promise.reject(boom) });
    await expect(controller.submit(tenant, body)).rejects.toBe(boom);
    expect(credits.release).toHaveBeenCalledWith({ tenantId: "t1", month: "2026-11", credits: 2 });
    expect(credits.settle).not.toHaveBeenCalled();
  });
});
