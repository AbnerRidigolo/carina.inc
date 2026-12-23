import { describe, expect, it, vi } from "vitest";
import { ValidationError } from "../../core/errors/domain-errors.js";
import type { TenantPrismaService } from "../../core/database/tenant-prisma.service.js";
import type { AuthTenant } from "../tenancy/api-key.guard.js";
import {
  BLOCKED_HOST_MESSAGE,
  CREATE_DNS_TIMEOUT_MS,
  NotificationsController,
} from "./notifications.controller.js";
import type { NotificationsRepository } from "./notifications.repository.js";

const tenant = { tenantId: "00000000-0000-4000-8000-000000000001" } as AuthTenant;

function controller(env: { NODE_ENV: "production" | "test"; allowPrivate: boolean }) {
  const tx = vi.fn();
  const repo = { createDestination: vi.fn() };
  const c = new NotificationsController(
    { NODE_ENV: env.NODE_ENV, NOTIFY_ALLOW_PRIVATE_NETWORKS: env.allowPrivate },
    { tx } as unknown as TenantPrismaService,
    repo as unknown as NotificationsRepository,
    { seal: (s: string) => `selado:${s}` },
    () => Date.now(),
  );
  return { c, tx, repo };
}

const webhook = (url: string) => ({
  kind: "webhook" as const,
  name: "x",
  url,
  events: ["monitor.alert" as const],
});

describe("NotificationsController.create (webhook)", () => {
  it("em produção, http: é recusado (422) antes de qualquer resolução ou gravação", async () => {
    const { c, tx } = controller({ NODE_ENV: "production", allowPrivate: false });
    await expect(c.create(tenant, webhook("http://8.8.8.8/hook"))).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(tx).not.toHaveBeenCalled();
  });

  it("IP literal interno → 422 com a mensagem fixa, sem gravar", async () => {
    const { c, tx } = controller({ NODE_ENV: "test", allowPrivate: false });
    const err = await c.create(tenant, webhook("http://[::ffff:127.0.0.1]/hook")).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe(BLOCKED_HOST_MESSAGE);
    expect(tx).not.toHaveBeenCalled();
  });

  it("com NOTIFY_ALLOW_PRIVATE_NETWORKS, loopback passa e o segredo sai em claro só na resposta", async () => {
    const { c, tx } = controller({ NODE_ENV: "test", allowPrivate: true });
    const stored = {
      id: "11111111-1111-4111-8111-111111111111",
      kind: "webhook",
      name: "x",
      url: "http://127.0.0.1:9/hook",
      emails: null,
      phone: null,
      events: ["monitor.alert"],
      enabled: true,
      createdAt: new Date(0).toISOString(),
    };
    tx.mockResolvedValue(stored);
    const created = await c.create(tenant, webhook("http://127.0.0.1:9/hook"));
    expect(created.secret).toMatch(/^whsec_/);
    expect(created).toMatchObject(stored);
  });
});

describe("NotificationsController.create (prazo do DNS)", () => {
  it("DNS que nunca responde → 422 com a mensagem fixa dentro do prazo, sem gravar", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const tx = vi.fn();
      const lookup = vi.fn(() => new Promise<never>(() => undefined));
      const c = new NotificationsController(
        { NODE_ENV: "test", NOTIFY_ALLOW_PRIVATE_NETWORKS: false },
        { tx } as unknown as TenantPrismaService,
        { createDestination: vi.fn() } as unknown as NotificationsRepository,
        { seal: (s: string) => `selado:${s}` },
        () => Date.now(),
        lookup,
      );
      const pending = c.create(tenant, webhook("https://preso.example/hook")).catch((e) => e);
      await vi.advanceTimersByTimeAsync(CREATE_DNS_TIMEOUT_MS);
      const err = await pending;
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as Error).message).toBe(BLOCKED_HOST_MESSAGE);
      expect(lookup).toHaveBeenCalledWith("preso.example", expect.any(AbortSignal));
      expect(tx).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("NotificationsController.create (URL normalizada)", () => {
  it("grava a URL normalizada (URL.href), nunca o texto cru com espaço ou maiúsculas no host", async () => {
    const tx = vi.fn((fn: (t: unknown) => unknown) => fn({}));
    const createDestination = vi.fn((_tx: unknown, input: { url?: string }) =>
      Promise.resolve({
        id: "11111111-1111-4111-8111-111111111111",
        kind: "webhook",
        name: "x",
        url: input.url ?? null,
        emails: null,
        phone: null,
        events: ["monitor.alert"],
        enabled: true,
        createdAt: new Date(0).toISOString(),
      }),
    );
    const c = new NotificationsController(
      { NODE_ENV: "test", NOTIFY_ALLOW_PRIVATE_NETWORKS: false },
      { tx } as unknown as TenantPrismaService,
      { createDestination } as unknown as NotificationsRepository,
      { seal: (s: string) => `selado:${s}` },
      () => Date.now(),
      () => Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
    );
    const created = await c.create(tenant, webhook(" https://EXAMPLE.com/hook?a=1 "));
    expect(createDestination).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ url: "https://example.com/hook?a=1" }),
    );
    expect(created.url).toBe("https://example.com/hook?a=1");
  });

  it("URL que passa de 2048 depois de normalizada → 422, sem gravar", async () => {
    const tx = vi.fn();
    const c = new NotificationsController(
      { NODE_ENV: "test", NOTIFY_ALLOW_PRIVATE_NETWORKS: false },
      { tx } as unknown as TenantPrismaService,
      { createDestination: vi.fn() } as unknown as NotificationsRepository,
      { seal: (s: string) => `selado:${s}` },
      () => Date.now(),
      () => Promise.resolve([{ address: "93.184.216.34", family: 4 }]),
    );
    // "é" vira "%C3%A9" no href: 1000 caracteres crus viram 6000.
    const err = await c
      .create(tenant, webhook(`https://example.com/${"é".repeat(1000)}`))
      .catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(tx).not.toHaveBeenCalled();
  });
});
