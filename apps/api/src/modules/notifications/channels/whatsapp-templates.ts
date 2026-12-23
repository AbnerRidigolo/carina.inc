import type { NotificationDeliveryType, NotificationPayload } from "@carina/shared";

/** Idioma dos templates na Meta. */
export const WHATSAPP_LANGUAGE = "pt_BR";
const MAX_VALUE_CHARS = 128;

export type WhatsAppParam = { name: string; value: string };

/**
 * Templates (categoria Utility, `pt_BR`, variáveis nomeadas) que precisam estar aprovados na Meta com
 * EXATAMENTE este texto; o nome é `WHATSAPP_TEMPLATE_PREFIX` + `suffix`. O README traz a mesma tabela
 * para copiar. Mudar um corpo aqui exige submeter o template de novo.
 */
export const WHATSAPP_TEMPLATES: Record<
  NotificationDeliveryType,
  { suffix: string; body: string }
> = {
  "monitor.alert": {
    suffix: "alerta_carteira",
    body: "Alerta de {{direcao}} na carteira do cliente {{cliente}}: {{ativo}} variou {{variacao}}% no pregão de {{pregao}}, a R$ {{preco}}. Consulte os detalhes na CARINA.",
  },
  "aop.finished": {
    suffix: "rotina_concluida",
    body: "A rotina {{rotina}} terminou: {{concluidos}} concluídos, {{falhas}} com falha e {{ignorados}} ignorados. Consulte os detalhes na CARINA.",
  },
  "action.executed": {
    suffix: "acao_executada",
    body: "A ação {{acao}} foi executada para o cliente {{cliente}}. Consulte os detalhes na CARINA.",
  },
  ping: {
    suffix: "teste",
    body: "Teste de notificação da CARINA para o destino {{destino}}. Nenhuma ação é necessária.",
  },
};

/** Sufixo do template e as variáveis de um evento. Só lê campos conhecidos do payload. */
export function renderWhatsApp(
  payload: NotificationPayload,
  destinationName: string,
): { suffix: string; params: WhatsAppParam[] } {
  const params = Object.entries(values(payload, destinationName)).map(([name, value]) => ({
    name,
    value: clean(value),
  }));
  return { suffix: WHATSAPP_TEMPLATES[payload.type].suffix, params };
}

function values(payload: NotificationPayload, destinationName: string): Record<string, string> {
  const cliente = payload.clientExternalId ?? "";
  switch (payload.type) {
    case "monitor.alert": {
      const a = payload.data.alert;
      return {
        direcao: a.direction === "up" ? "alta" : "queda",
        cliente,
        ativo: a.assetCode,
        variacao: decimal(a.changePct),
        pregao: a.tradingDay.split("-").reverse().join("/"),
        preco: decimal(a.price),
      };
    }
    case "aop.finished": {
      const d = payload.data;
      return {
        rotina: d.aopId,
        concluidos: String(d.ok),
        falhas: String(d.failed),
        ignorados: String(d.skipped),
      };
    }
    case "action.executed":
      return { acao: payload.data.action, cliente };
    case "ping":
      return { destino: destinationName };
  }
}

/** Decimal do contrato (ponto) → vírgula, sem passar por `number`. */
const decimal = (value: string) => value.replace(".", ",");

/**
 * A Meta recusa valor com quebra de linha, tab, mais de 4 espaços seguidos ou vazio: espaços em
 * sequência viram um, corta em 128 caracteres (pontos de código) e vazio vira `—`.
 */
function clean(value: string): string {
  const text = [...value.replace(/\s+/gu, " ").trim()].slice(0, MAX_VALUE_CHARS).join("");
  return text === "" ? "—" : text;
}
