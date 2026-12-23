import type { DeliveryErrorCode, NotificationPayload } from "@carina/shared";
import { classifyHttp } from "../retry-policy.js";
import type { ChannelTarget, NotificationChannel, SendResult } from "./channel.js";
import { WHATSAPP_LANGUAGE, renderWhatsApp } from "./whatsapp-templates.js";

const DEFAULT_TIMEOUT_MS = 10_000;
/** Até quanto do corpo da resposta lemos antes de largar a conexão. */
const MAX_RESPONSE_BYTES = 64 * 1024;

export type WhatsAppChannelOptions = {
  token: string | undefined;
  phoneNumberId: string | undefined;
  /** Graph API com a versão (`https://graph.facebook.com/v25.0`). */
  baseUrl: string;
  templatePrefix: string;
  /** Prazo total do envio. Padrão 10 s; menor nos testes. */
  timeoutMs?: number;
};

/**
 * WhatsApp pela Cloud API da Meta: uma mensagem de TEMPLATE por envio (texto livre só é aceito nas
 * 24 h depois de a pessoa escrever). 2xx significa que a Meta aceitou, não que a pessoa recebeu. O
 * erro é classificado pelo `error.code` da resposta (`classifyWhatsApp`); 2xx com corpo ilegível
 * conta como enviada, para não repetir uma mensagem possivelmente já paga. Não segue
 * redirecionamento (o token iria junto). Sem token ou id do número → `fail/config_missing`.
 */
export class WhatsAppChannel implements NotificationChannel {
  constructor(private readonly opts: WhatsAppChannelOptions) {}

  async send(target: ChannelTarget, payload: NotificationPayload): Promise<SendResult> {
    if (target.kind !== "whatsapp") throw new TypeError("WhatsAppChannel só envia para whatsapp");
    const { token, phoneNumberId, baseUrl, templatePrefix } = this.opts;
    if (token === undefined || phoneNumberId === undefined) {
      return { outcome: "fail", error: "config_missing" };
    }
    const { suffix, params } = renderWhatsApp(payload, target.destinationName);
    const signal = AbortSignal.timeout(this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let res: Response;
    try {
      res = await fetch(`${baseUrl.replace(/\/+$/, "")}/${phoneNumberId}/messages`, {
        method: "POST",
        redirect: "manual",
        signal,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: target.phone,
          type: "template",
          template: {
            name: `${templatePrefix}${suffix}`,
            language: { code: WHATSAPP_LANGUAGE },
            components: [
              {
                type: "body",
                parameters: params.map((p) => ({
                  type: "text",
                  parameter_name: p.name,
                  text: p.value,
                })),
              },
            ],
          },
        }),
      });
    } catch {
      return { outcome: "retry", error: signal.aborted ? "timeout" : "network" };
    }

    const statusCode = res.status;
    const body = await readBody(res);
    if (res.ok) return { outcome: "sent", statusCode };
    const providerCode = errorCodeOf(body);
    return {
      ...classifyWhatsApp(statusCode, providerCode),
      statusCode,
      ...(providerCode === undefined ? {} : { providerCode }),
    };
  }
}

/** Limites de envio da Meta: passam sozinhos. */
const THROTTLED = new Set([4, 80007, 130429, 131048, 131056]);
/** Token inválido ou sem permissão: problema da CARINA, não do tenant. */
const AUTH = new Set([0, 10, 190]);
/** O número não pode ou não quer receber. */
const RECIPIENT = new Set([131021, 131026, 131049, 131050]);

/**
 * Resposta de erro → tentar de novo ou falha definitiva (spec §5.3). O código da Meta vale mais que o
 * status HTTP. Falha de token tenta de novo: a escada dá até 2 h 36 min para trocá-lo sem perder avisos.
 */
export function classifyWhatsApp(
  status: number,
  code: number | undefined,
): { outcome: "retry" | "fail"; error: DeliveryErrorCode } {
  if (code !== undefined) {
    if (THROTTLED.has(code)) return { outcome: "retry", error: "http_4xx" };
    if (AUTH.has(code)) return { outcome: "retry", error: "provider_auth" };
    if (code === 131064 || (code >= 132000 && code <= 132999)) {
      return { outcome: "fail", error: "template_rejected" };
    }
    if (RECIPIENT.has(code)) return { outcome: "fail", error: "recipient_rejected" };
  }
  if (status === 401 || status === 403) return { outcome: "retry", error: "provider_auth" };
  return {
    outcome: classifyHttp(status) === "retry" ? "retry" : "fail",
    error: status >= 500 ? "http_5xx" : "http_4xx",
  };
}

/** Lê até 64 KB do corpo; erro ou prazo no meio devolve o que já chegou (o status já decide). */
async function readBody(res: Response): Promise<string> {
  if (res.body === null) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let read = 0;
  try {
    while (read <= MAX_RESPONSE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      read += value.length;
    }
  } catch {
    // o status já foi recebido: o corpo só refina a classificação
  }
  await reader.cancel().catch(() => undefined);
  return Buffer.concat(chunks).toString("utf8");
}

function errorCodeOf(body: string): number | undefined {
  try {
    const code = (JSON.parse(body) as { error?: { code?: unknown } } | null)?.error?.code;
    return Number.isInteger(code) ? (code as number) : undefined;
  } catch {
    return undefined;
  }
}
