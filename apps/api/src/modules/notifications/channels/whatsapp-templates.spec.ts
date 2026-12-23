import { readFileSync } from "node:fs";
import type { NotificationPayload } from "@carina/shared";
import { describe, expect, it } from "vitest";
import {
  actionPayload,
  allPayloads,
  alertPayload,
  aopPayload,
  pingPayload,
} from "../../../../test/fixtures/notifications/payloads.js";
import { WHATSAPP_TEMPLATES, renderWhatsApp } from "./whatsapp-templates.js";

const variablesOf = (body: string) =>
  [...body.matchAll(/\{\{([a-z_]+)\}\}/g)].map((m) => String(m[1]));

/** O texto que a pessoa vê: o corpo aprovado com as variáveis trocadas. */
function preview(payload: NotificationPayload, name = "Plantão"): string {
  const { params } = renderWhatsApp(payload, name);
  return WHATSAPP_TEMPLATES[payload.type].body.replace(
    /\{\{([a-z_]+)\}\}/g,
    (_m, key: string) => params.find((p) => p.name === key)?.value ?? `<falta ${key}>`,
  );
}

describe("templates do WhatsApp", () => {
  it.each(allPayloads.map((p) => [p.type, p] as const))(
    "%s: as variáveis enviadas são exatamente as do corpo aprovado",
    (_type, payload) => {
      const { params } = renderWhatsApp(payload, "Plantão");
      const wanted = variablesOf(WHATSAPP_TEMPLATES[payload.type].body);
      expect(params.map((p) => p.name).sort()).toEqual([...new Set(wanted)].sort());
    },
  );

  it("os corpos seguem as regras da Meta (sem variável nas pontas, até 1024, nomes únicos)", () => {
    const all = Object.values(WHATSAPP_TEMPLATES);
    for (const t of all) {
      expect(t.body).not.toMatch(/^\{\{|\}\}$/);
      expect(t.body.length).toBeLessThanOrEqual(1024);
      expect(t.suffix).toMatch(/^[a-z_]+$/);
    }
    expect(new Set(all.map((t) => t.suffix)).size).toBe(all.length);
    expect(new Set(all.map((t) => t.body)).size).toBe(all.length);
  });

  it("o README traz os mesmos textos, para cadastrar na Meta", () => {
    const readme = readFileSync(new URL("../../../../../../README.md", import.meta.url), "utf8");
    for (const t of Object.values(WHATSAPP_TEMPLATES)) {
      const row = readme.split("\n").find((l) => l.includes(`\`carina_${t.suffix}\``));
      expect(row).toContain(`| ${t.body} `);
    }
  });

  it("texto final de cada tipo", () => {
    expect(preview(alertPayload)).toBe(
      "Alerta de queda na carteira do cliente cli-42: PETR4 variou -5,31% no pregão de 27/11/2026, a R$ 31,20. Consulte os detalhes na CARINA.",
    );
    expect(preview(aopPayload)).toBe(
      "A rotina 44444444-4444-4444-8444-444444444444 terminou: 7 concluídos, 2 com falha e 1 ignorados. Consulte os detalhes na CARINA.",
    );
    expect(preview(actionPayload)).toBe(
      "A ação rebalancear foi executada para o cliente cli-7. Consulte os detalhes na CARINA.",
    );
    expect(preview(pingPayload)).toBe(
      "Teste de notificação da CARINA para o destino Plantão. Nenhuma ação é necessária.",
    );
  });

  it("limpa os valores: quebra de linha, tab e espaços viram um espaço; corta em 128; vazio vira —", () => {
    const value = (name: string) => renderWhatsApp(pingPayload, name).params[0]?.value;
    expect(value("Mesa\n\tde      operações\r\n")).toBe("Mesa de operações");
    expect(value("x".repeat(200))).toBe("x".repeat(128));
    expect(value(" \u00a0\n ")).toBe("—");
    // corta por ponto de código: nunca deixa meio emoji
    expect(value("😀".repeat(200))).toBe("😀".repeat(128));
    const semCliente = { ...actionPayload, clientExternalId: null } as NotificationPayload;
    expect(renderWhatsApp(semCliente, "x").params).toContainEqual({ name: "cliente", value: "—" });
  });
});
