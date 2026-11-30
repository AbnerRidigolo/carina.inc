import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSecretBox, generateWebhookSecret } from "./secret-box.js";

const key = randomBytes(32).toString("base64");

describe("createSecretBox", () => {
  it("ida e volta", () => {
    const box = createSecretBox(key);
    const sealed = box.seal("whsec_abc");
    expect(sealed).toMatch(/^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(sealed).not.toContain("whsec_abc");
    expect(box.open(sealed)).toBe("whsec_abc");
  });

  it("cada seal usa um IV novo", () => {
    const box = createSecretBox(key);
    expect(box.seal("x")).not.toBe(box.seal("x"));
  });

  it("um byte trocado no texto cifrado → lança", () => {
    const box = createSecretBox(key);
    const [v, iv, tag, ct] = box.seal("whsec_abc").split(".");
    const bytes = Buffer.from(ct ?? "", "base64url");
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    expect(() => box.open([v, iv, tag, bytes.toString("base64url")].join("."))).toThrow();
  });

  it("tag truncada ou IV de tamanho errado → lança", () => {
    const box = createSecretBox(key);
    const [v, iv, tag, ct] = box.seal("whsec_abc").split(".");
    const cut = (b64: string | undefined, n: number) =>
      Buffer.from(b64 ?? "", "base64url")
        .subarray(0, n)
        .toString("base64url");
    for (const n of [12, 8, 4]) {
      expect(() => box.open([v, iv, cut(tag, n), ct].join("."))).toThrow();
    }
    expect(() => box.open([v, cut(iv, 8), tag, ct].join("."))).toThrow();
  });

  it("chave que não é base64 estrito → lança", () => {
    expect(() => createSecretBox("%".repeat(44))).toThrow();
    expect(() => createSecretBox(`${key}!`)).toThrow();
  });

  it("chave de outra instância não abre", () => {
    const sealed = createSecretBox(key).seal("x");
    expect(() => createSecretBox(randomBytes(32).toString("base64")).open(sealed)).toThrow();
  });

  it("formato inválido → lança", () => {
    const box = createSecretBox(key);
    expect(() => box.open("lixo")).toThrow();
    expect(() => box.open("v2.a.b.c")).toThrow();
  });

  it("chave de outro tamanho → lança", () => {
    expect(() => createSecretBox(randomBytes(16).toString("base64"))).toThrow();
    expect(() => createSecretBox("")).toThrow();
  });
});

describe("generateWebhookSecret", () => {
  it("começa com whsec_ e tem 43 caracteres base64url depois", () => {
    const s = generateWebhookSecret();
    expect(s.startsWith("whsec_")).toBe(true);
    expect(s.slice(6)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateWebhookSecret()).not.toBe(s);
  });
});
