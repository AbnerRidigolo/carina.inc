import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { NotificationPayload } from "@carina/shared";
import {
  BlockedAddressError,
  DnsTimeoutError,
  resolvePublic,
  type LookupAll,
} from "../address-guard.js";
import { classifyHttp } from "../retry-policy.js";
import { signPayload } from "../signature.js";
import type { ChannelTarget, NotificationChannel, SendResult } from "./channel.js";

const DEFAULT_TIMEOUT_MS = 10_000;
/** Até quanto do corpo da resposta lemos antes de largar a conexão. */
const MAX_RESPONSE_BYTES = 64 * 1024;
const USER_AGENT = "CARINA-Webhooks/1";

export type WebhookChannelOptions = {
  /** `NOTIFY_ALLOW_PRIVATE_NETWORKS`: libera endereços internos (só fora de produção). */
  allowPrivate: boolean;
  /** Prazo total do envio (resolução DNS + conexão + resposta). Padrão 10 s; menor nos testes. */
  timeoutMs?: number;
  /** Resolução DNS usada por `resolvePublic` (injetável nos testes). */
  lookup?: LookupAll;
};

/**
 * Webhook assinado. A cada envio o host é resolvido e TODO endereço precisa ser público; a conexão
 * vai ao endereço já validado (o `lookup` da requisição devolve esse IP, sem nova resolução: sem
 * DNS rebinding), com SNI/Host do nome original. Não segue redirecionamento (3xx → `fail/http_4xx`),
 * prazo de 10 s para TUDO (resolução + conexão + resposta; estourou → `retry/timeout`), e lê no
 * máximo 64 KB da resposta antes de descartá-la.
 */
export class WebhookChannel implements NotificationChannel {
  private readonly timeoutMs: number;

  constructor(private readonly opts: WebhookChannelOptions) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async send(target: ChannelTarget, payload: NotificationPayload): Promise<SendResult> {
    if (target.kind !== "webhook") throw new TypeError("WebhookChannel só envia para webhook");
    let url: URL;
    try {
      url = new URL(target.url);
    } catch {
      return { outcome: "fail", error: "config_missing" };
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return { outcome: "fail", error: "config_missing" };
    }
    const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
    const deadline = Date.now() + this.timeoutMs;

    let pinned: { address: string; family: 4 | 6 };
    try {
      pinned = await resolvePublic(host, {
        allowPrivate: this.opts.allowPrivate,
        timeoutMs: this.timeoutMs,
        ...(this.opts.lookup !== undefined ? { lookup: this.opts.lookup } : {}),
      });
    } catch (err) {
      if (err instanceof BlockedAddressError) return { outcome: "fail", error: "blocked_address" };
      if (err instanceof DnsTimeoutError) return { outcome: "retry", error: "timeout" };
      // ENOTFOUND, EAI_AGAIN etc.: o DNS pode voltar, então tenta de novo.
      return { outcome: "retry", error: "network" };
    }

    const body = JSON.stringify(payload);
    const timestamp = Math.floor(Date.now() / 1000);
    // Sempre devolve o IP validado: o `net` nunca resolve o nome por conta própria.
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all === true) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        callback(null, pinned.address, pinned.family);
      }
    };
    const https = url.protocol === "https:";
    const options: RequestOptions & { servername?: string } = {
      method: "POST",
      host,
      port: url.port === "" ? (https ? 443 : 80) : Number(url.port),
      path: `${url.pathname}${url.search}`,
      family: pinned.family,
      lookup,
      // Sem pool: cada envio abre a sua conexão para o IP que acabou de ser validado.
      agent: false,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(body),
        "User-Agent": USER_AGENT,
        "X-Carina-Timestamp": String(timestamp),
        "X-Carina-Signature": signPayload(target.secret, timestamp, body),
        "X-Carina-Event-Id": payload.eventId,
      },
    };
    // SNI e validação do certificado pelo nome original (não pelo IP); IP literal não leva SNI.
    if (https && isIP(host) === 0) options.servername = host;

    // O que sobrou do prazo depois da resolução.
    return this.post(https, options, body, Math.max(1, deadline - Date.now()));
  }

  private post(
    https: boolean,
    options: RequestOptions,
    body: string,
    timeoutMs: number,
  ): Promise<SendResult> {
    return new Promise<SendResult>((resolve) => {
      let settled = false;
      let fromResponse: SendResult | undefined;
      const finish = (result: SendResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.destroy();
        resolve(result);
      };

      const onResponse = (res: IncomingMessage) => {
        const status = res.statusCode ?? 0;
        fromResponse = toResult(status);
        let read = 0;
        res.on("data", (chunk: Buffer) => {
          read += chunk.length;
          if (read > MAX_RESPONSE_BYTES && fromResponse !== undefined) finish(fromResponse);
        });
        res.on("end", () => fromResponse !== undefined && finish(fromResponse));
        res.on("error", () => fromResponse !== undefined && finish(fromResponse));
      };

      const req = (https ? httpsRequest : httpRequest)(options, onResponse);
      const timer = setTimeout(() => {
        // Com o status já recebido, o resultado é o dele; o corpo lento só é abandonado.
        finish(fromResponse ?? { outcome: "retry", error: "timeout" });
      }, timeoutMs);
      req.on("error", () => finish(fromResponse ?? { outcome: "retry", error: "network" }));
      req.end(body);
    });
  }
}

function toResult(status: number): SendResult {
  const outcome = classifyHttp(status);
  if (outcome === "sent") return { outcome, statusCode: status };
  return { outcome, error: status >= 500 ? "http_5xx" : "http_4xx", statusCode: status };
}
