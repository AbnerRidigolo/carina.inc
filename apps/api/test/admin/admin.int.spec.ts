/**
 * Comandos administrativos (`node dist/admin/admin.js`): tenants e chaves de clientes reais, com o
 * papel carina_migrator. Não usa Redis. Só mexe em tenants criados aqui (nomes com uuid).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AdminError, runAdmin } from "../../src/admin/admin.js";
import { hashApiKey } from "../../src/modules/tenancy/api-key.js";
import { appUrl, migratorSql, migratorUrl, must, withPgClient } from "../setup/db.js";

const run = (...argv: string[]) => runAdmin(argv, { MIGRATION_DATABASE_URL: migratorUrl() });

interface Tenant {
  id: string;
  name: string;
  plan: string;
  rpm: number;
  overageCapBrl: string | null;
  suspendedAt: string | null;
}
interface Key {
  id: string;
  key: string;
  prefix: string;
  scopes: string[];
}

const nome = () => `Assessoria ${randomUUID()}`;
const criar = async (...extra: string[]) =>
  (await run("tenant:create", "--name", nome(), "--plan", "essencial", ...extra)) as Tenant;
const criarChave = async (tenant: string, scopes = "chat") =>
  (await run("key:create", "--tenant", tenant, "--label", "app", "--scopes", scopes)) as Key;

/** Linhas de resolve_api_key como o ApiKeyGuard a chama (papel carina_app). */
const resolve = (key: string) =>
  withPgClient(
    appUrl(),
    async (c) => (await c.query("SELECT * FROM resolve_api_key($1)", [hashApiKey(key)])).rows,
  );

describe("comandos administrativos", () => {
  it("tenant:create aplica os padrões e o teto do plano", async () => {
    expect(await criar()).toMatchObject({
      plan: "essencial",
      rpm: 60,
      overageCapBrl: "990.00",
      suspendedAt: null,
    });
  });

  it("tenant:create recusa nome repetido, mesmo com outra caixa e espaços", async () => {
    const name = nome();
    await run("tenant:create", "--name", name, "--plan", "essencial");
    await expect(
      run("tenant:create", "--name", ` ${name.toUpperCase()} `, "--plan", "profissional"),
    ).rejects.toThrow(/já existe/);
    const rows = await migratorSql(`SELECT id FROM tenant WHERE lower(name) = lower($1)`, [name]);
    expect(rows).toHaveLength(1);
  });

  it("duas criações simultâneas com o mesmo nome gravam uma só", async () => {
    const name = nome();
    const results = await Promise.allSettled(
      [1, 2].map(() => run("tenant:create", "--name", name, "--plan", "essencial")),
    );
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  });

  it("enterprise exige o contrato inteiro; os outros planos o recusam", async () => {
    const name = nome();
    const contrato = ["--fee", "8000.00", "--credits", "9000", "--overage", "1.10"];
    await expect(
      run("tenant:create", "--name", name, "--plan", "enterprise", "--fee", "8000.00"),
    ).rejects.toThrow(/--credits/);
    await expect(
      run("tenant:create", "--name", name, "--plan", "essencial", ...contrato),
    ).rejects.toThrow(/só valem no plano enterprise/);
    expect(await migratorSql(`SELECT 1 FROM tenant WHERE name = $1`, [name])).toHaveLength(0);

    const t = (await run(
      "tenant:create",
      "--name",
      name,
      "--plan",
      "enterprise",
      ...contrato,
    )) as Tenant;
    const [row] = await migratorSql(
      `SELECT contract_fee_brl, contract_credits, contract_overage_brl FROM tenant WHERE id = $1`,
      [t.id],
    );
    expect(row).toEqual({
      contract_fee_brl: "8000.00",
      contract_credits: 9000,
      contract_overage_brl: "1.10",
    });
  });

  it("key:create devolve uma chave que autentica e grava só o hash", async () => {
    const t = await criar();
    const k = await criarChave(t.id, "chat, data:write");
    expect(k.key).toMatch(/^sk-live-[0-9A-Za-z]{32}$/);
    expect(k.scopes).toEqual(["chat", "data:write"]);
    expect(await resolve(k.key)).toHaveLength(1);
    const [row] = await migratorSql(`SELECT * FROM api_key WHERE id = $1`, [k.id]);
    expect(JSON.stringify(row)).not.toContain(k.key);
  });

  it("key:create recusa escopo desconhecido, lista vazia e tenant inexistente", async () => {
    const t = await criar();
    await expect(criarChave(t.id, "chat,root")).rejects.toThrow(/root/);
    await expect(criarChave(t.id, ",")).rejects.toThrow(/--scopes/);
    await expect(criarChave(randomUUID())).rejects.toThrow(/não encontrado/);
  });

  it("key:list mostra as chaves do tenant sem o texto nem o hash", async () => {
    const t = await criar();
    const k = await criarChave(t.id);
    const list = (await run("key:list", "--tenant", t.id)) as Key[];
    expect(list).toHaveLength(1);
    expect(must(list[0])).toMatchObject({ id: k.id, prefix: k.key.slice(0, 12), label: "app" });
    expect(JSON.stringify(list)).not.toContain(k.key);
    expect(JSON.stringify(list)).not.toContain(hashApiKey(k.key));
  });

  it("key:revoke derruba só aquela chave e preserva a data da primeira revogação", async () => {
    const t = await criar();
    const a = await criarChave(t.id);
    const b = await criarChave(t.id);
    const first = await run("key:revoke", a.id);
    expect(await run("key:revoke", a.id)).toEqual(first);
    expect(await resolve(a.key)).toHaveLength(0);
    expect(await resolve(b.key)).toHaveLength(1);
  });

  it("tenant:suspend derruba as chaves e tenant:resume as devolve", async () => {
    const t = await criar();
    const k = await criarChave(t.id);
    const first = await run("tenant:suspend", t.id);
    expect(await run("tenant:suspend", t.id)).toEqual(first);
    expect(await resolve(k.key)).toHaveLength(0);
    expect(await run("tenant:resume", t.id)).toMatchObject({ suspendedAt: null });
    expect(await resolve(k.key)).toHaveLength(1);
  });

  it("tenant:list inclui o tenant criado", async () => {
    const t = await criar();
    const list = (await run("tenant:list")) as Tenant[];
    expect(list.map((x) => x.id)).toContain(t.id);
  });

  it.each([
    [[], /Uso:/],
    [["tenant:apagar"], /Uso:/],
    [["tenant:suspend"], /id/],
    [["tenant:suspend", "abc"], /id/],
    [["tenant:suspend", randomUUID()], /não encontrado/],
    [["tenant:resume", randomUUID()], /não encontrado/],
    [["key:revoke", randomUUID()], /não encontrada/],
    [["tenant:create", "--name", "  ", "--plan", "essencial"], /--name/],
    [["tenant:create", "--name", "x", "--plan", "ouro"], /--plan/],
    [["tenant:create", "--name", "x", "--plan", "essencial", "--rpm", "0"], /--rpm/],
    [["tenant:create", "--name", "x", "--plan", "essencial", "--teto", "1"], /--teto/],
    [["tenant:list", "sobra"], /sobra/],
  ] as [string[], RegExp][])("%j falha com AdminError", async (argv, msg) => {
    const err: unknown = await run(...argv).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdminError);
    expect((err as Error).message).toMatch(msg);
  });

  it("sem MIGRATION_DATABASE_URL falha antes de conectar", async () => {
    await expect(runAdmin(["tenant:list"], {})).rejects.toThrow(/MIGRATION_DATABASE_URL/);
  });
});
