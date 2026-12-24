/**
 * Comandos administrativos: cadastro de tenants e de chaves de API de clientes reais.
 * `node dist/admin/admin.js <comando>`; em produção, o serviço `admin` do docker-compose.prod.yml
 * (docs/IMPLANTACAO.md).
 *
 * Conecta como carina_migrator (MIGRATION_DATABASE_URL): `tenant` e `api_key` só são graváveis por
 * ele, e o carina_app nem lê `api_key`. É um comando, e não uma rota HTTP, para não expor na internet
 * uma credencial que atravessa tenants.
 *
 * O resultado sai em JSON no stdout e os erros, no stderr. A chave em texto aparece uma única vez, no
 * resultado de `key:create`: o banco guarda só o sha256.
 */
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { MoneySchema, PlanIdSchema } from "@carina/shared";
import pg from "pg";
import { z } from "zod";
import { formatBootError } from "../core/errors/boot-error.js";
import { generateApiKey } from "../modules/tenancy/api-key.js";
import { SCOPES } from "../modules/tenancy/scopes.decorator.js";

const USAGE = `Uso: admin <comando> [opções]

  tenant:create --name <nome> --plan <essencial|profissional|enterprise> [--rpm <n>]
                enterprise exige também: --fee <reais> --credits <n> --overage <reais>
  tenant:list
  tenant:suspend <id do tenant>
  tenant:resume  <id do tenant>
  key:create    --tenant <id> --label <rótulo> --scopes <escopo,escopo>
  key:list      --tenant <id>
  key:revoke    <id da chave>

Escopos: ${SCOPES.join(", ")}`;

/** Erro de uso ou de dado, com mensagem pronta para o operador (sai sem stack). */
export class AdminError extends Error {
  override readonly name = "AdminError";
}

/** Serializa as criações de tenant, para a checagem de nome repetido valer (`name` não é único). */
const TENANT_CREATE_LOCK = "carina_admin_tenant_create";

const TENANT_COLUMNS = `id, name, plan, rpm, overage_cap_brl AS "overageCapBrl",
  suspended_at AS "suspendedAt", created_at AS "createdAt"`;
const KEY_COLUMNS = `id, tenant_id AS "tenantId", label, prefix, scopes,
  revoked_at AS "revokedAt", created_at AS "createdAt"`;

const uuid = z.uuid("precisa ser um id (uuid)");
const nonNegativeMoney = MoneySchema.refine((v) => !v.startsWith("-"));
const text = z.string().trim().min(1).max(200);
const integer = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d{1,9}$/)
    .transform(Number)
    .refine((n) => n >= min && n <= max);

/** Valida uma opção; o erro cita o nome dela e o que se espera. */
function option<T>(name: string, raw: unknown, schema: z.ZodType<T>, expected: string): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new AdminError(
      `--${name} ${raw === undefined ? "é obrigatória" : "inválida"}: ${expected}`,
    );
  }
  return parsed.data;
}

type Values = Record<string, string | undefined>;
interface Args {
  values: Values;
  /** Posicional dos comandos que recebem um id. */
  id: string;
}
interface Command {
  options: readonly string[];
  takesId: boolean;
  run: (db: pg.Client, args: Args) => Promise<unknown>;
}

const CONTRACT_OPTIONS = ["fee", "credits", "overage"] as const;

async function createTenant(db: pg.Client, { values }: Args): Promise<unknown> {
  const name = option("name", values["name"], text, "nome da empresa, de 1 a 200 caracteres");
  const plan = option("plan", values["plan"], PlanIdSchema, PlanIdSchema.options.join(", "));
  const rpm = option("rpm", values["rpm"] ?? "60", integer(1, 100_000), "inteiro de 1 a 100000");
  let contract: { fee: string; credits: number; overage: string } | undefined;
  if (plan === "enterprise") {
    const money = "valor em reais, como 8000.00";
    contract = {
      fee: option("fee", values["fee"], nonNegativeMoney, money),
      credits: option("credits", values["credits"], integer(0, 999_999_999), "inteiro >= 0"),
      overage: option("overage", values["overage"], nonNegativeMoney, money),
    };
  } else if (CONTRACT_OPTIONS.some((o) => values[o] !== undefined)) {
    throw new AdminError("--fee, --credits e --overage só valem no plano enterprise");
  }

  await db.query("BEGIN");
  try {
    await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [TENANT_CREATE_LOCK]);
    const same = await db.query<{ id: string }>(
      "SELECT id FROM tenant WHERE lower(btrim(name)) = lower($1) LIMIT 1",
      [name],
    );
    const existing = same.rows[0];
    if (existing) throw new AdminError(`já existe um tenant com esse nome: ${existing.id}`);
    // O teto de excedente do plano vem do trigger da migração 0014.
    const { rows } = await db.query(
      `INSERT INTO tenant (name, plan, rpm, contract_fee_brl, contract_credits, contract_overage_brl)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${TENANT_COLUMNS}`,
      [name, plan, rpm, contract?.fee, contract?.credits, contract?.overage],
    );
    await db.query("COMMIT");
    return rows[0];
  } catch (err) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw err;
  }
}

/** Suspende (preservando a data da primeira suspensão) ou reativa. */
async function setSuspended(db: pg.Client, id: string, suspended: boolean): Promise<unknown> {
  const { rows } = await db.query(
    `UPDATE tenant SET suspended_at = CASE WHEN $2 THEN COALESCE(suspended_at, now()) END
     WHERE id = $1 RETURNING ${TENANT_COLUMNS}`,
    [id, suspended],
  );
  if (rows.length === 0) throw new AdminError(`tenant não encontrado: ${id}`);
  return rows[0];
}

async function createKey(db: pg.Client, { values }: Args): Promise<unknown> {
  const tenantId = option("tenant", values["tenant"], uuid, "id do tenant (tenant:list)");
  const label = option("label", values["label"], text, "rótulo de 1 a 200 caracteres");
  const known = `lista separada por vírgula de: ${SCOPES.join(", ")}`;
  const names = option("scopes", values["scopes"], z.string(), known)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s !== "");
  const unknown = names.filter((s) => !(SCOPES as readonly string[]).includes(s));
  if (unknown.length > 0) {
    throw new AdminError(`--scopes tem escopo desconhecido (${unknown.join(", ")}): ${known}`);
  }
  if (names.length === 0) throw new AdminError(`--scopes vazia: ${known}`);

  const generated = generateApiKey();
  const { rows } = await db.query<Record<string, unknown>>(
    `INSERT INTO api_key (tenant_id, hash, prefix, scopes, label)
     SELECT id, $2, $3, $4::text[], $5 FROM tenant WHERE id = $1 RETURNING ${KEY_COLUMNS}`,
    [tenantId, generated.hash, generated.prefix, [...new Set(names)], label],
  );
  const row = rows[0];
  if (row === undefined) throw new AdminError(`tenant não encontrado: ${tenantId}`);
  return { ...row, key: generated.key };
}

async function listKeys(db: pg.Client, { values }: Args): Promise<unknown> {
  const tenantId = option("tenant", values["tenant"], uuid, "id do tenant (tenant:list)");
  const { rows } = await db.query(
    `SELECT ${KEY_COLUMNS} FROM api_key WHERE tenant_id = $1 ORDER BY created_at, id`,
    [tenantId],
  );
  return rows;
}

async function revokeKey(db: pg.Client, { id }: Args): Promise<unknown> {
  const { rows } = await db.query(
    `UPDATE api_key SET revoked_at = COALESCE(revoked_at, now())
     WHERE id = $1 RETURNING ${KEY_COLUMNS}`,
    [id],
  );
  if (rows.length === 0) throw new AdminError(`chave não encontrada: ${id}`);
  return rows[0];
}

const COMMANDS = new Map<string, Command>([
  [
    "tenant:create",
    { options: ["name", "plan", "rpm", ...CONTRACT_OPTIONS], takesId: false, run: createTenant },
  ],
  [
    "tenant:list",
    {
      options: [],
      takesId: false,
      run: async (db) =>
        (await db.query(`SELECT ${TENANT_COLUMNS} FROM tenant ORDER BY created_at, id`)).rows,
    },
  ],
  [
    "tenant:suspend",
    { options: [], takesId: true, run: (db, { id }) => setSuspended(db, id, true) },
  ],
  [
    "tenant:resume",
    { options: [], takesId: true, run: (db, { id }) => setSuspended(db, id, false) },
  ],
  ["key:create", { options: ["tenant", "label", "scopes"], takesId: false, run: createKey }],
  ["key:list", { options: ["tenant"], takesId: false, run: listKeys }],
  ["key:revoke", { options: [], takesId: true, run: revokeKey }],
]);

function parse(argv: readonly string[]): { command: Command; args: Args } {
  const [name, ...rest] = argv;
  const command = COMMANDS.get(name ?? "");
  if (command === undefined) throw new AdminError(USAGE);
  const { tokens } = parseArgs({
    args: rest,
    options: Object.fromEntries(command.options.map((o) => [o, { type: "string" as const }])),
    allowPositionals: true,
    strict: false,
    tokens: true,
  });
  const values: Values = {};
  const positionals: string[] = [];
  for (const token of tokens) {
    if (token.kind === "positional") positionals.push(token.value);
    if (token.kind !== "option") continue;
    if (!command.options.includes(token.name)) {
      throw new AdminError(`opção desconhecida: ${token.rawName}\n\n${USAGE}`);
    }
    if (token.value === undefined) throw new AdminError(`${token.rawName} precisa de um valor`);
    if (values[token.name] !== undefined) throw new AdminError(`${token.rawName} repetida`);
    values[token.name] = token.value;
  }
  const id = command.takesId ? positionals.shift() : "";
  if (positionals.length > 0) {
    throw new AdminError(
      `argumento a mais: ${positionals.join(" ")} (use aspas em textos com espaço)`,
    );
  }
  if (command.takesId && !uuid.safeParse(id).success) {
    throw new AdminError(`${name ?? ""} precisa de um id (uuid)`);
  }
  return { command, args: { values, id: id ?? "" } };
}

/** Roda um comando e devolve o resultado (o que o processo imprime em JSON). */
export async function runAdmin(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<unknown> {
  const { command, args } = parse(argv);
  const url = env["MIGRATION_DATABASE_URL"];
  if (url === undefined || url === "") {
    throw new AdminError("defina MIGRATION_DATABASE_URL (papel carina_migrator)");
  }
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    return await command.run(db, args);
  } finally {
    await db.end();
  }
}

// Execução direta (`node dist/admin/admin.js`); importar o módulo (testes) não roda nada.
const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  try {
    console.log(JSON.stringify(await runAdmin(process.argv.slice(2), process.env), null, 2));
  } catch (err) {
    console.error(err instanceof AdminError ? err.message : `Falhou: ${formatBootError(err)}`);
    process.exitCode = 1;
  }
}
