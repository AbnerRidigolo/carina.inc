/**
 * Garantias do docker-compose.prod.yml que não dependem do Docker: nada de segredo padrão, só o Caddy
 * publica portas, a credencial do migrator não chega à API, e toda variável do EnvSchema é repassada.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { EnvSchema } from "./env.js";

const read = (path: string) =>
  readFileSync(new URL(`../../../../../${path}`, import.meta.url), "utf8");

interface Service {
  environment?: Record<string, string | null>;
  ports?: string[];
  networks?: string[];
}
const raw = read("docker-compose.prod.yml");
const compose = parse(raw, { merge: true }) as {
  services: Record<string, Service>;
  networks: Record<string, { internal?: boolean } | null>;
};
const service = (name: string): Service => {
  const found = compose.services[name];
  if (found === undefined) throw new Error(`serviço ausente: ${name}`);
  return found;
};
const envOf = (name: string) => service(name).environment ?? {};

/** Fora do repasse de propósito. */
const NOT_PASSED = new Set([
  "MIGRATION_DATABASE_URL", // só migrate e admin
  "NOTIFY_ALLOW_PRIVATE_NETWORKS", // recusada em produção
  "PORT", // padrão 3000, que o nginx e o healthcheck esperam
]);

describe("docker-compose.prod.yml", () => {
  it.each(["api", "worker"])("%s recebe toda variável do EnvSchema", (name) => {
    const expected = Object.keys(EnvSchema.in.shape).filter((k) => !NOT_PASSED.has(k));
    expect(expected.length).toBeGreaterThan(40);
    const passed = Object.keys(envOf(name));
    expect(expected.filter((k) => !passed.includes(k))).toEqual([]);
    expect(passed.filter((k) => !expected.includes(k))).toEqual([]);
  });

  it("a credencial do migrator só vai para migrate e admin", () => {
    const withMigrator = Object.keys(compose.services).filter((name) =>
      JSON.stringify(envOf(name)).includes("MIGRATION_DATABASE_URL"),
    );
    expect(withMigrator.sort()).toEqual(["admin", "migrate"]);
  });

  it("só o Caddy publica portas, e banco e Redis ficam só na rede interna", () => {
    const published = Object.keys(compose.services).filter((n) => service(n).ports !== undefined);
    expect(published).toEqual(["caddy"]);
    expect(compose.networks["dados"]?.internal).toBe(true);
    for (const name of ["postgres", "redis"]) expect(service(name).networks).toEqual(["dados"]);
  });

  it("segredos e modos são obrigatórios: sem valor padrão e sem os da demo", () => {
    for (const name of [
      "CARINA_DOMAIN",
      "POSTGRES_PASSWORD",
      "CARINA_MIGRATOR_PASSWORD",
      "CARINA_APP_PASSWORD",
      "NOTIFICATIONS_ENCRYPTION_KEY",
      "LLM_MODE",
      "MARKET_MODE",
      "NOTIFY_MODE",
    ]) {
      const uses = raw.match(new RegExp(`\\$\\{${name}\\b[^}]*\\}`, "g")) ?? [];
      expect(uses.length, name).toBeGreaterThan(0);
      for (const use of uses) expect(use).toContain(`\${${name}:?`);
    }
    expect(raw).not.toMatch(/:-/);
    expect(raw).not.toMatch(/DEMO|seed\.js/);
  });

  it("producao.env.example só cita variáveis que o compose usa", () => {
    const names = [...read("producao.env.example").matchAll(/^#? ?([A-Z][A-Z0-9_]+)=/gm)].map(
      (m) => m[1] ?? "",
    );
    expect(names.length).toBeGreaterThan(8);
    expect(names.filter((n) => !new RegExp(`\\b${n}\\b`).test(raw))).toEqual([]);
  });
});
