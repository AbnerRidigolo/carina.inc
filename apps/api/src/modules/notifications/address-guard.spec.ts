import { describe, expect, it } from "vitest";
import { ValidationError } from "../../core/errors/domain-errors.js";
import {
  BlockedAddressError,
  DnsTimeoutError,
  checkWebhookUrl,
  isPublicAddress,
  resolvePublic,
} from "./address-guard.js";

describe("isPublicAddress", () => {
  it.each(["8.8.8.8", "2606:4700::1", "172.32.0.1"])("%s é público", (ip) => {
    expect(isPublicAddress(ip)).toBe(true);
  });

  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.0.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "192.0.2.1",
    "198.51.100.1",
    "203.0.113.1",
    "255.255.255.255",
    "::1",
    "::",
    "fc00::1",
    "fd12::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "::ffff:7f00:1",
    "0:0:0:0:0:ffff:7f00:1",
    "::127.0.0.1",
    "::7f00:1",
    "::ffff:0:7f00:1",
    "2002:7f00:1::",
    "fec0::1",
    "2001::1",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "64:ff9b:1::1",
    "64:ff9b::7f00:1",
    "2001:db8::1",
    "não é ip",
  ])("%s não é público", (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });
});

describe("checkWebhookUrl", () => {
  it("aceita https público", () => {
    expect(checkWebhookUrl("https://example.com/hook", { allowHttp: false }).hostname).toBe(
      "example.com",
    );
  });

  it("recusa credenciais na URL, esquema ftp e URL inválida", () => {
    expect(() => checkWebhookUrl("https://u:p@x.com", { allowHttp: false })).toThrow(
      ValidationError,
    );
    expect(() => checkWebhookUrl("ftp://x.com", { allowHttp: true })).toThrow(ValidationError);
    expect(() => checkWebhookUrl("isso não é url", { allowHttp: true })).toThrow(ValidationError);
  });

  it("http: só com allowHttp", () => {
    expect(() => checkWebhookUrl("http://x.com", { allowHttp: false })).toThrow(ValidationError);
    expect(checkWebhookUrl("http://x.com", { allowHttp: true }).protocol).toBe("http:");
  });
});

describe("resolvePublic", () => {
  it("devolve o primeiro endereço quando todos são públicos", async () => {
    const lookup = async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "2606:4700::1", family: 6 },
    ];
    await expect(resolvePublic("x.com", { allowPrivate: false, lookup })).resolves.toEqual({
      address: "8.8.8.8",
      family: 4,
    });
  });

  it("host com um A público e um privado → BlockedAddressError", async () => {
    const lookup = async () => [
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ];
    await expect(resolvePublic("x.com", { allowPrivate: false, lookup })).rejects.toBeInstanceOf(
      BlockedAddressError,
    );
  });

  it("allowPrivate libera 127.0.0.1", async () => {
    const lookup = async () => [{ address: "127.0.0.1", family: 4 }];
    await expect(resolvePublic("localhost", { allowPrivate: true, lookup })).resolves.toEqual({
      address: "127.0.0.1",
      family: 4,
    });
  });

  it("IP literal é checado direto, sem consultar o DNS", async () => {
    const lookup = async (): Promise<never> => {
      throw new Error("não deveria consultar");
    };
    await expect(
      resolvePublic("169.254.169.254", { allowPrivate: false, lookup }),
    ).rejects.toBeInstanceOf(BlockedAddressError);
    await expect(resolvePublic("8.8.8.8", { allowPrivate: false, lookup })).resolves.toEqual({
      address: "8.8.8.8",
      family: 4,
    });
    await expect(resolvePublic("[2606:4700::1]", { allowPrivate: false, lookup })).resolves.toEqual(
      { address: "2606:4700::1", family: 6 },
    );
  });

  it("sem endereços → BlockedAddressError", async () => {
    await expect(
      resolvePublic("x.com", { allowPrivate: false, lookup: async () => [] }),
    ).rejects.toBeInstanceOf(BlockedAddressError);
  });

  it("DNS que não responde no prazo → DnsTimeoutError (o lookup recebe o sinal abortado)", async () => {
    let signal: AbortSignal | undefined;
    const lookup = (_host: string, s?: AbortSignal) => {
      signal = s;
      return new Promise<never>(() => undefined);
    };
    const started = Date.now();
    await expect(
      resolvePublic("preso.example", { allowPrivate: false, lookup, timeoutMs: 50 }),
    ).rejects.toBeInstanceOf(DnsTimeoutError);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(signal?.aborted).toBe(true);
  });

  it("localhost resolve para loopback sem DNS (RFC 6761) e é recusado sem allowPrivate", async () => {
    await expect(resolvePublic("localhost", { allowPrivate: false })).rejects.toBeInstanceOf(
      BlockedAddressError,
    );
    await expect(resolvePublic("api.localhost", { allowPrivate: true })).resolves.toEqual({
      address: "127.0.0.1",
      family: 4,
    });
  });
});
