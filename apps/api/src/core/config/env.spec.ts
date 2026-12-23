import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { urlAllowsToken, DEMO_NOTIFICATIONS_KEY, DEV_NOTIFICATIONS_KEY, loadEnv } from "./env.js";

const min = {
  NODE_ENV: "test",
  DATABASE_URL: "postgres://carina_app:x@localhost:5432/carina",
  MIGRATION_DATABASE_URL: "postgres://carina_migrator:x@localhost:5432/carina",
  REDIS_URL: "redis://localhost:6379",
};

const KEY = Buffer.alloc(32, 7).toString("base64");
const PROD_NOTIFY = { NOTIFY_MODE: "mock", NOTIFICATIONS_ENCRYPTION_KEY: KEY };
const PROD = {
  ...min,
  ...PROD_NOTIFY,
  NODE_ENV: "production",
  LLM_MODE: "mock",
  MARKET_MODE: "mock",
};

describe("loadEnv", () => {
  it("usa LLM_MODE mock por padrão e aplica defaults", () => {
    const env = loadEnv(min);
    expect(env.LLM_MODE).toBe("mock");
    expect(env.PORT).toBe(3000);
    expect(env.EXECUTION_FEE_PCT).toBe(0.5);
    expect(env.APPROVAL_TTL_HOURS).toBe(24);
    expect(env.WEB_ORIGIN).toBe("http://localhost:5173");
    expect(env.OPENROUTER_BASE_URL).toBe("https://openrouter.ai/api/v1");
    expect(env.WORKERS_ENABLED).toBe("true");
    expect(env.WS_MAX_CONNECTION_MS).toBe(1_800_000);
    expect(env.API_KEY_REVALIDATE_TTL_MS).toBe(60_000);
  });

  it("MARKET_MODE: mock por padrão fora de produção e defaults de mercado", () => {
    const env = loadEnv(min);
    expect(env.MARKET_MODE).toBe("mock");
    expect(env.BRAPI_TOKEN).toBeUndefined();
    expect(env.BRAPI_BASE_URL).toBe("https://brapi.dev/api");
    expect(env.BCB_SGS_BASE_URL).toBe("https://api.bcb.gov.br/dados/serie");
    expect(env.MARKET_FETCH_TIMEOUT_MS).toBe(8000);
    expect(env.MARKET_MAX_RESPONSE_BYTES).toBe(1_048_576);
    expect(env.MARKET_QUOTE_MAX_AGE_MS).toBe(300_000);
    expect(env.MARKET_CLOSED_MAX_AGE_DAYS).toBe(5);
  });

  it("IMPORT_PARSE_MAX_HEAP_MB: padrão 512, configurável, limites 64..16384", () => {
    expect(loadEnv(min).IMPORT_PARSE_MAX_HEAP_MB).toBe(512);
    expect(loadEnv({ ...min, IMPORT_PARSE_MAX_HEAP_MB: "2048" }).IMPORT_PARSE_MAX_HEAP_MB).toBe(
      2048,
    );
    expect(() => loadEnv({ ...min, IMPORT_PARSE_MAX_HEAP_MB: "32" })).toThrow(
      /IMPORT_PARSE_MAX_HEAP_MB/,
    );
    expect(() => loadEnv({ ...min, IMPORT_PARSE_MAX_HEAP_MB: "abc" })).toThrow(
      /IMPORT_PARSE_MAX_HEAP_MB/,
    );
  });

  it("MARKET_MODE é obrigatória com NODE_ENV=production", () => {
    expect(() => loadEnv({ ...min, NODE_ENV: "production", LLM_MODE: "mock" })).toThrow(
      /MARKET_MODE/,
    );
    expect(
      loadEnv({
        ...min,
        ...PROD_NOTIFY,
        NODE_ENV: "production",
        LLM_MODE: "mock",
        MARKET_MODE: "live",
      }).MARKET_MODE,
    ).toBe("live");
  });

  it("MARKET_MODE só aceita live|mock; MARKET_FETCH_TIMEOUT_MS=0 falha", () => {
    expect(() => loadEnv({ ...min, MARKET_MODE: "fake" })).toThrow(/MARKET_MODE/);
    expect(() => loadEnv({ ...min, MARKET_FETCH_TIMEOUT_MS: "0" })).toThrow(
      /MARKET_FETCH_TIMEOUT_MS/,
    );
  });

  it("lotes e concorrência da brapi: padrão 1 e 1; limites 1..20 e 1..10", () => {
    const env = loadEnv(min);
    expect(env.MARKET_BRAPI_MAX_SYMBOLS_PER_CALL).toBe(1);
    expect(env.MARKET_PROVIDER_CONCURRENCY).toBe(1);
    const ok = loadEnv({
      ...min,
      MARKET_BRAPI_MAX_SYMBOLS_PER_CALL: "20",
      MARKET_PROVIDER_CONCURRENCY: "10",
    });
    expect(ok.MARKET_BRAPI_MAX_SYMBOLS_PER_CALL).toBe(20);
    expect(ok.MARKET_PROVIDER_CONCURRENCY).toBe(10);
    for (const bad of ["0", "21", "1.5", "x"]) {
      expect(() => loadEnv({ ...min, MARKET_BRAPI_MAX_SYMBOLS_PER_CALL: bad })).toThrow(
        /MARKET_BRAPI_MAX_SYMBOLS_PER_CALL/,
      );
    }
    for (const bad of ["0", "11"]) {
      expect(() => loadEnv({ ...min, MARKET_PROVIDER_CONCURRENCY: bad })).toThrow(
        /MARKET_PROVIDER_CONCURRENCY/,
      );
    }
  });

  it("orçamentos de chamadas ao provedor (rotas e preço): padrão 30/min, de 1 a 10000", () => {
    const env = loadEnv(min);
    expect(env.MARKET_PROVIDER_MAX_CALLS_PER_MIN).toBe(30);
    expect(env.MARKET_PRICE_MAX_CALLS_PER_MIN).toBe(30);
    for (const name of ["MARKET_PROVIDER_MAX_CALLS_PER_MIN", "MARKET_PRICE_MAX_CALLS_PER_MIN"]) {
      expect((loadEnv({ ...min, [name]: "10000" }) as Record<string, unknown>)[name]).toBe(10000);
      for (const bad of ["0", "10001", "2.5", "x"]) {
        expect(() => loadEnv({ ...min, [name]: bad })).toThrow(new RegExp(name));
      }
    }
  });

  it("MONITOR_*: padrões e limites", () => {
    const env = loadEnv(min);
    expect(env.MARKET_MONITOR_MAX_CALLS_PER_MIN).toBe(10);
    expect(env.MONITOR_INTERVAL_MS).toBe(600_000);
    expect(env.MONITOR_MAX_SYMBOLS_PER_TICK).toBe(10);
    expect(env.MONITOR_MOVE_THRESHOLD_PCT).toBe(5);
    const limits: [string, string[], string[]][] = [
      ["MARKET_MONITOR_MAX_CALLS_PER_MIN", ["1", "10000"], ["0", "10001", "2.5", "x"]],
      ["MONITOR_INTERVAL_MS", ["60000"], ["59999", "0", "1.5", "x"]],
      ["MONITOR_MAX_SYMBOLS_PER_TICK", ["1", "200"], ["0", "201", "2.5", "x"]],
      ["MONITOR_MOVE_THRESHOLD_PCT", ["1", "50"], ["0", "51", "2.5", "x"]],
    ];
    for (const [name, good, bad] of limits) {
      for (const v of good) {
        expect((loadEnv({ ...min, [name]: v }) as Record<string, unknown>)[name]).toBe(Number(v));
      }
      for (const v of bad) {
        expect(() => loadEnv({ ...min, [name]: v })).toThrow(new RegExp(name));
      }
    }
  });

  it("AOP_TICK_MS: padrão 5 min, mínimo 1 min", () => {
    expect(loadEnv(min).AOP_TICK_MS).toBe(300_000);
    expect(loadEnv({ ...min, AOP_TICK_MS: "60000" }).AOP_TICK_MS).toBe(60_000);
    for (const bad of ["59999", "0", "1.5", "x"]) {
      expect(() => loadEnv({ ...min, AOP_TICK_MS: bad })).toThrow(/AOP_TICK_MS/);
    }
  });

  it("INVOICE_TICK_MS: padrão 10 min, mínimo 1 min", () => {
    expect(loadEnv(min).INVOICE_TICK_MS).toBe(600_000);
    expect(loadEnv({ ...min, INVOICE_TICK_MS: "60000" }).INVOICE_TICK_MS).toBe(60_000);
    expect(loadEnv({ ...min, INVOICE_TICK_MS: "" }).INVOICE_TICK_MS).toBe(600_000);
    for (const bad of ["59999", "0", "1.5", "x"]) {
      expect(() => loadEnv({ ...min, INVOICE_TICK_MS: bad })).toThrow(/INVOICE_TICK_MS/);
    }
  });

  it("BRAPI_TOKEN definido exige BRAPI_BASE_URL https (o token não vai em claro)", () => {
    for (const url of ["http://brapi.dev/api", "http://localhost:8080/api"]) {
      expect(() => loadEnv({ ...min, BRAPI_TOKEN: "tok", BRAPI_BASE_URL: url })).toThrow(
        /BRAPI_BASE_URL: .*https/,
      );
      // Sem token, http segue aceito (ex.: um provedor falso local em teste).
      expect(loadEnv({ ...min, BRAPI_BASE_URL: url }).BRAPI_BASE_URL).toBe(url);
    }
    expect(
      loadEnv({ ...min, BRAPI_TOKEN: "tok", BRAPI_BASE_URL: "https://brapi.dev/api" }).BRAPI_TOKEN,
    ).toBe("tok");
    expect(urlAllowsToken("não é url", "tok")).toBe(false);
    expect(urlAllowsToken("não é url", undefined)).toBe(true);
    // Token vazio conta como ausente.
    expect(
      loadEnv({ ...min, BRAPI_TOKEN: "", BRAPI_BASE_URL: "http://x.test/api" }).BRAPI_TOKEN,
    ).toBeUndefined();
  });

  it("LOG_LEVEL: info por padrão; só níveis do pino (silent desliga)", () => {
    expect(loadEnv(min).LOG_LEVEL).toBe("info");
    expect(loadEnv({ ...min, LOG_LEVEL: "silent" }).LOG_LEVEL).toBe("silent");
    expect(() => loadEnv({ ...min, LOG_LEVEL: "verbose" })).toThrow(/LOG_LEVEL/);
  });

  it("MIGRATION_DATABASE_URL é opcional: a API e o worker não recebem a credencial do migrator", () => {
    const { MIGRATION_DATABASE_URL: _omit, ...withoutMigrator } = min;
    expect(_omit).toBeDefined();
    expect(loadEnv(withoutMigrator).MIGRATION_DATABASE_URL).toBeUndefined();
    expect(loadEnv({ ...withoutMigrator, MIGRATION_DATABASE_URL: "" }).MIGRATION_DATABASE_URL).toBe(
      undefined,
    );
  });

  it("WS_MAX_CONNECTION_MS: inteiro entre 1 s e 24 h", () => {
    expect(loadEnv({ ...min, WS_MAX_CONNECTION_MS: "1000" }).WS_MAX_CONNECTION_MS).toBe(1000);
    for (const bad of ["999", "86400001", "1.5", "abc", "-1"]) {
      expect(() => loadEnv({ ...min, WS_MAX_CONNECTION_MS: bad }), bad).toThrow(
        /WS_MAX_CONNECTION_MS/,
      );
    }
  });

  it("API_KEY_REVALIDATE_TTL_MS: de 0 a 60 s (a janela máxima entre a revogação e o efeito)", () => {
    expect(loadEnv({ ...min, API_KEY_REVALIDATE_TTL_MS: "0" }).API_KEY_REVALIDATE_TTL_MS).toBe(0);
    for (const bad of ["60001", "-1", "x"]) {
      expect(() => loadEnv({ ...min, API_KEY_REVALIDATE_TTL_MS: bad }), bad).toThrow(
        /API_KEY_REVALIDATE_TTL_MS/,
      );
    }
  });

  it('WORKERS_ENABLED aceita só "true" ou "false"', () => {
    expect(loadEnv({ ...min, WORKERS_ENABLED: "false" }).WORKERS_ENABLED).toBe("false");
    expect(loadEnv({ ...min, WORKERS_ENABLED: "true" }).WORKERS_ENABLED).toBe("true");
    for (const bad of ["0", "no", "TRUE", "yes"]) {
      expect(() => loadEnv({ ...min, WORKERS_ENABLED: bad }), bad).toThrow(/WORKERS_ENABLED/);
    }
  });

  it("exige OPENROUTER_API_KEY com LLM_MODE=live", () => {
    expect(() => loadEnv({ ...min, LLM_MODE: "live" })).toThrow(/OPENROUTER_API_KEY/);
    expect(loadEnv({ ...min, LLM_MODE: "live", OPENROUTER_API_KEY: "k" }).LLM_MODE).toBe("live");
  });

  it("produção exige LLM_MODE explícito (sem default silencioso para mock)", () => {
    const prod = { ...min, ...PROD_NOTIFY, NODE_ENV: "production", MARKET_MODE: "mock" };
    expect(() => loadEnv(prod)).toThrow(/LLM_MODE/);
    expect(() => loadEnv({ ...prod, LLM_MODE: "" })).toThrow(/LLM_MODE/);
    expect(loadEnv({ ...prod, LLM_MODE: "mock" }).LLM_MODE).toBe("mock");
    expect(loadEnv({ ...prod, LLM_MODE: "live", OPENROUTER_API_KEY: "k" }).LLM_MODE).toBe("live");
    // Fora de produção o padrão continua mock (desenvolvimento e testes sem chave).
    expect(loadEnv({ ...min, NODE_ENV: "development" }).LLM_MODE).toBe("mock");
    expect(loadEnv({ ...min, LLM_MODE: "" }).LLM_MODE).toBe("mock");
  });

  it("falha sem DATABASE_URL", () => {
    expect(() => loadEnv({ ...min, DATABASE_URL: undefined })).toThrow(/DATABASE_URL/);
  });

  describe("notificações", () => {
    it("padrões fora de produção: mock, tick 10 s, redes privadas bloqueadas, chave de dev, SMTP 587", () => {
      const env = loadEnv(min);
      expect(env.NOTIFY_MODE).toBe("mock");
      expect(env.NOTIFY_TICK_MS).toBe(10_000);
      expect(env.NOTIFY_ALLOW_PRIVATE_NETWORKS).toBe(false);
      expect(env.NOTIFICATIONS_ENCRYPTION_KEY).toBe(DEV_NOTIFICATIONS_KEY);
      expect(Buffer.from(DEV_NOTIFICATIONS_KEY, "base64")).toHaveLength(32);
      expect(env.SMTP_HOST).toBeUndefined();
      expect(env.SMTP_PORT).toBe(587);
      expect(env.SMTP_SECURE).toBe(false);
      expect(env.SMTP_USER).toBeUndefined();
      expect(env.SMTP_PASSWORD).toBeUndefined();
      expect(env.SMTP_FROM).toBeUndefined();
    });

    it("produção sem NOTIFY_MODE → erro; com NOTIFY_MODE e chave → ok", () => {
      expect(() => loadEnv({ ...PROD, NOTIFY_MODE: undefined })).toThrow(/NOTIFY_MODE/);
      expect(() => loadEnv({ ...PROD, NOTIFY_MODE: "" })).toThrow(/NOTIFY_MODE/);
      expect(loadEnv({ ...PROD, NOTIFY_MODE: "live" }).NOTIFY_MODE).toBe("live");
      expect(loadEnv(PROD).NOTIFICATIONS_ENCRYPTION_KEY).toBe(KEY);
    });

    it("NOTIFY_MODE=live recusa chave pública (a da demo do compose ou a de dev) e chave ausente", () => {
      const live = { ...min, NOTIFY_MODE: "live" };
      expect(() =>
        loadEnv({ ...live, NOTIFICATIONS_ENCRYPTION_KEY: DEMO_NOTIFICATIONS_KEY }),
      ).toThrow(/NOTIFICATIONS_ENCRYPTION_KEY/);
      expect(() =>
        loadEnv({ ...live, NOTIFICATIONS_ENCRYPTION_KEY: DEV_NOTIFICATIONS_KEY }),
      ).toThrow(/NOTIFICATIONS_ENCRYPTION_KEY/);
      // Sem chave, fora de produção, cairia na de dev: em live também é recusado.
      expect(() => loadEnv(live)).toThrow(/NOTIFICATIONS_ENCRYPTION_KEY/);
      expect(() =>
        loadEnv({
          ...PROD,
          NOTIFY_MODE: "live",
          NOTIFICATIONS_ENCRYPTION_KEY: DEMO_NOTIFICATIONS_KEY,
        }),
      ).toThrow(/NOTIFICATIONS_ENCRYPTION_KEY/);
      expect(loadEnv({ ...live, NOTIFICATIONS_ENCRYPTION_KEY: KEY }).NOTIFY_MODE).toBe("live");
      // Em mock as chaves públicas seguem aceitas (demo local e testes).
      expect(
        loadEnv({ ...PROD, NOTIFICATIONS_ENCRYPTION_KEY: DEMO_NOTIFICATIONS_KEY }).NOTIFY_MODE,
      ).toBe("mock");
    });

    it("a chave pública da demo é a mesma do docker-compose.yml", () => {
      const compose = readFileSync(
        fileURLToPath(new URL("../../../../../docker-compose.yml", import.meta.url)),
        "utf8",
      );
      expect(compose).toContain(`NOTIFICATIONS_ENCRYPTION_KEY:-${DEMO_NOTIFICATIONS_KEY}}`);
    });

    it("produção sem chave → erro", () => {
      expect(() => loadEnv({ ...PROD, NOTIFICATIONS_ENCRYPTION_KEY: undefined })).toThrow(
        /NOTIFICATIONS_ENCRYPTION_KEY/,
      );
      expect(() => loadEnv({ ...PROD, NOTIFICATIONS_ENCRYPTION_KEY: "" })).toThrow(
        /NOTIFICATIONS_ENCRYPTION_KEY/,
      );
    });

    it("chave que não decodifica para 32 bytes → erro (em qualquer ambiente)", () => {
      const curta = Buffer.alloc(16, 1).toString("base64");
      expect(() => loadEnv({ ...min, NOTIFICATIONS_ENCRYPTION_KEY: curta })).toThrow(
        /NOTIFICATIONS_ENCRYPTION_KEY/,
      );
      expect(() => loadEnv({ ...min, NOTIFICATIONS_ENCRYPTION_KEY: "%%%" })).toThrow(
        /NOTIFICATIONS_ENCRYPTION_KEY/,
      );
      expect(
        loadEnv({ ...min, NOTIFICATIONS_ENCRYPTION_KEY: KEY }).NOTIFICATIONS_ENCRYPTION_KEY,
      ).toBe(KEY);
    });

    it("NOTIFY_ALLOW_PRIVATE_NETWORKS: true fora de produção; em produção → erro", () => {
      expect(
        loadEnv({ ...min, NOTIFY_ALLOW_PRIVATE_NETWORKS: "true" }).NOTIFY_ALLOW_PRIVATE_NETWORKS,
      ).toBe(true);
      expect(() => loadEnv({ ...PROD, NOTIFY_ALLOW_PRIVATE_NETWORKS: "true" })).toThrow(
        /NOTIFY_ALLOW_PRIVATE_NETWORKS/,
      );
      expect(loadEnv({ ...PROD, NOTIFY_ALLOW_PRIVATE_NETWORKS: "false" })).toMatchObject({
        NOTIFY_ALLOW_PRIVATE_NETWORKS: false,
      });
      expect(() => loadEnv({ ...min, NOTIFY_ALLOW_PRIVATE_NETWORKS: "sim" })).toThrow(
        /NOTIFY_ALLOW_PRIVATE_NETWORKS/,
      );
    });

    it("NOTIFY_TICK_MS: mínimo 1000", () => {
      expect(() => loadEnv({ ...min, NOTIFY_TICK_MS: "999" })).toThrow(/NOTIFY_TICK_MS/);
      expect(loadEnv({ ...min, NOTIFY_TICK_MS: "1000" }).NOTIFY_TICK_MS).toBe(1000);
      expect(loadEnv({ ...min, NOTIFY_TICK_MS: "" }).NOTIFY_TICK_MS).toBe(10_000);
    });

    it("SMTP_HOST sem SMTP_FROM → erro; com SMTP_FROM → ok", () => {
      expect(() => loadEnv({ ...min, SMTP_HOST: "smtp.x.com" })).toThrow(/SMTP_FROM/);
      const env = loadEnv({
        ...min,
        SMTP_HOST: "smtp.x.com",
        SMTP_FROM: "CARINA <no-reply@x.com>",
        SMTP_PORT: "465",
        SMTP_SECURE: "true",
        SMTP_USER: "u",
        SMTP_PASSWORD: "p",
      });
      expect(env).toMatchObject({ SMTP_PORT: 465, SMTP_SECURE: true, SMTP_USER: "u" });
    });
  });

  describe("WhatsApp", () => {
    const wa = { WHATSAPP_TOKEN: "tok", WHATSAPP_PHONE_NUMBER_ID: "123456" };

    it("padrões: sem credencial, Graph API v25.0, prefixo carina_, 50 por dia; vazio conta como ausente", () => {
      const vazias = Object.fromEntries(
        [
          "WHATSAPP_TOKEN",
          "WHATSAPP_PHONE_NUMBER_ID",
          "WHATSAPP_BASE_URL",
          "WHATSAPP_TEMPLATE_PREFIX",
          "WHATSAPP_DAILY_LIMIT",
        ].map((k) => [k, ""]),
      );
      for (const env of [loadEnv(min), loadEnv({ ...min, ...vazias })]) {
        expect(env.WHATSAPP_TOKEN).toBeUndefined();
        expect(env.WHATSAPP_PHONE_NUMBER_ID).toBeUndefined();
        expect(env.WHATSAPP_BASE_URL).toBe("https://graph.facebook.com/v25.0");
        expect(env.WHATSAPP_TEMPLATE_PREFIX).toBe("carina_");
        expect(env.WHATSAPP_DAILY_LIMIT).toBe(50);
      }
    });

    it("token e id do número só valem juntos", () => {
      expect(() => loadEnv({ ...min, WHATSAPP_TOKEN: "tok" })).toThrow(/WHATSAPP_PHONE_NUMBER_ID/);
      expect(() => loadEnv({ ...min, WHATSAPP_PHONE_NUMBER_ID: "1" })).toThrow(/WHATSAPP_TOKEN/);
      expect(loadEnv({ ...min, ...wa })).toMatchObject(wa);
    });

    it("em produção, com token, a URL precisa ser https", () => {
      const prod = { ...min, ...PROD_NOTIFY, NODE_ENV: "production", MARKET_MODE: "mock" };
      const http = { ...wa, WHATSAPP_BASE_URL: "http://proxy.local/v25.0" };
      expect(() => loadEnv({ ...prod, ...http })).toThrow(/WHATSAPP_BASE_URL/);
      expect(loadEnv({ ...min, ...http }).WHATSAPP_BASE_URL).toBe("http://proxy.local/v25.0");
    });

    it("URL inválida em produção → erro de configuração com o nome da variável", () => {
      const prod = { ...min, ...PROD_NOTIFY, NODE_ENV: "production", MARKET_MODE: "mock", ...wa };
      for (const bad of ["graph.facebook.com", "ftp://x.com"]) {
        expect(() => loadEnv({ ...prod, WHATSAPP_BASE_URL: bad })).toThrow(
          /Configuração de ambiente inválida.*WHATSAPP_BASE_URL/,
        );
      }
    });

    it("recusa id não numérico, prefixo e limite fora do formato", () => {
      expect(() => loadEnv({ ...min, ...wa, WHATSAPP_PHONE_NUMBER_ID: "../x" })).toThrow();
      expect(() => loadEnv({ ...min, WHATSAPP_TEMPLATE_PREFIX: "Carina-" })).toThrow();
      for (const bad of ["0", "1001", "1.5", "x"]) {
        expect(() => loadEnv({ ...min, WHATSAPP_DAILY_LIMIT: bad })).toThrow(
          /WHATSAPP_DAILY_LIMIT/,
        );
      }
    });
  });

  describe("BILLING_START_MONTH", () => {
    it("é opcional", () => {
      expect(loadEnv(min).BILLING_START_MONTH).toBeUndefined();
      expect(loadEnv({ ...min, BILLING_START_MONTH: "" }).BILLING_START_MONTH).toBeUndefined();
    });

    it("aceita YYYY-MM", () => {
      expect(loadEnv({ ...min, BILLING_START_MONTH: "2026-12" }).BILLING_START_MONTH).toBe(
        "2026-12",
      );
    });

    it("recusa mês inválido ou formato errado", () => {
      for (const v of ["2026-13", "2026-00", "2026-1", "2026/12", "12-2026", "2026-12-01"]) {
        expect(() => loadEnv({ ...min, BILLING_START_MONTH: v }), v).toThrow(/BILLING_START_MONTH/);
      }
    });
  });
});
