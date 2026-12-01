import { BlockList, isIP } from "node:net";
import { DomainError, ValidationError } from "../../core/errors/domain-errors.js";

/** Endereço de destino não público (SSRF): recusa definitiva, sem conexão. */
export class BlockedAddressError extends DomainError {
  readonly code = "blocked_address";
  readonly status = 422;
}

/** Prazo do DNS que estourou (resolução sem resposta a tempo). */
export class DnsTimeoutError extends Error {
  readonly code = "ETIMEOUT";
  constructor() {
    super("A resolução DNS passou do prazo");
    this.name = "DnsTimeoutError";
  }
}

/**
 * Resolve o host em todos os endereços. O `signal` é abortado quando o prazo de `resolvePublic`
 * estoura (a resolução deve ser cancelada).
 */
export type LookupAll = (
  host: string,
  signal?: AbortSignal,
) => Promise<{ address: string; family: number }[]>;

/** Prazo padrão de `resolvePublic` quando quem chama não dá um. */
export const DEFAULT_DNS_TIMEOUT_MS = 5_000;

/** Faixas que nunca são destino válido de webhook (privadas, loopback, link-local, reservadas, etc.). */
const blocked = new BlockList();
const blocked6 = new BlockList();
const V4: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];
for (const [net, prefix] of V4) blocked.addSubnet(net, prefix, "ipv4");
// IPv6: só 2000::/3 é candidato a público; bloqueamos o complemento (::/3, 4000::/2, 8000::/1,
// o que cobre ::/96, ::ffff:0:0/96, 64:ff9b::/96, 100::/64, fc00::/7, fe80::/10, fec0::/10, ff00::/8)
// e, dentro de 2000::/3, os blocos especiais: 2001::/23 (Teredo etc.), 2001:db8::/32 e 2002::/16 (6to4).
const V6: [string, number][] = [
  ["::", 3],
  ["4000::", 2],
  ["8000::", 1],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
];
for (const [net, prefix] of V6) blocked6.addSubnet(net, prefix, "ipv6");

/** `::ffff:a.b.c.d` (ou a forma hexadecimal `::ffff:7f00:1`) → o IPv4 embutido; senão `null`. */
function embeddedV4(ip: string): string | null {
  const m = /^::ffff:(.+)$/i.exec(ip);
  if (m === null) return null;
  const rest = m[1] ?? "";
  if (isIP(rest) === 4) return rest;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(rest);
  if (hex === null) return null;
  const hi = parseInt(hex[1] ?? "0", 16);
  const lo = parseInt(hex[2] ?? "0", 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** `true` só para IP (v4 ou v6) público e roteável; qualquer outra coisa → `false`. */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return false;
  if (family === 4) return !blocked.check(ip, "ipv4");
  const v4 = embeddedV4(ip);
  if (v4 !== null) return !blocked.check(v4, "ipv4");
  return !blocked6.check(ip, "ipv6");
}

/** Valida a URL do webhook: `https:` (ou `http:` com `allowHttp`), sem usuário:senha. */
export function checkWebhookUrl(url: string, opts: { allowHttp: boolean }): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ValidationError("URL do webhook inválida");
  }
  const okProtocol =
    parsed.protocol === "https:" || (opts.allowHttp && parsed.protocol === "http:");
  if (!okProtocol) {
    throw new ValidationError(
      opts.allowHttp
        ? "A URL do webhook precisa ser http ou https"
        : "A URL do webhook precisa ser https",
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ValidationError("A URL do webhook não pode conter usuário e senha");
  }
  return parsed;
}

/** Prazo de cada consulta do c-ares e quantas tentativas por servidor. */
const RESOLVER_TIMEOUT_MS = 2_000;
const RESOLVER_TRIES = 2;

/**
 * Resolução padrão: A e AAAA pelo c-ares (`dns.promises.Resolver`, com prazo e tentativas próprios
 * e FORA do threadpool do libuv: um DNS preso não ocupa as threads de fs/crypto como o
 * `getaddrinfo` do `dns.lookup`). Não lê o /etc/hosts; `localhost` e `*.localhost` resolvem para o
 * loopback sem consulta (RFC 6761). Abortado o `signal`, as consultas são canceladas.
 */
const defaultLookup: LookupAll = async (host, signal) => {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name === "localhost" || name.endsWith(".localhost")) {
    return [
      { address: "127.0.0.1", family: 4 },
      { address: "::1", family: 6 },
    ];
  }
  const { Resolver } = await import("node:dns/promises");
  const resolver = new Resolver({ timeout: RESOLVER_TIMEOUT_MS, tries: RESOLVER_TRIES });
  const cancel = () => resolver.cancel();
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const [v4, v6] = await Promise.allSettled([resolver.resolve4(name), resolver.resolve6(name)]);
    const addrs = [
      ...(v4.status === "fulfilled" ? v4.value.map((address) => ({ address, family: 4 })) : []),
      ...(v6.status === "fulfilled" ? v6.value.map((address) => ({ address, family: 6 })) : []),
    ];
    if (addrs.length === 0 && v4.status === "rejected") throw v4.reason;
    return addrs;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
};

/** `lookup(host)` com prazo: estourou → aborta o `signal` dado ao lookup e lança DnsTimeoutError. */
async function lookupWithin(
  lookup: LookupAll,
  host: string,
  timeoutMs: number,
): Promise<{ address: string; family: number }[]> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => {
        abort.abort();
        reject(new DnsTimeoutError());
      },
      Math.max(0, timeoutMs),
    );
  });
  try {
    return await Promise.race([lookup(host, abort.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve o host e exige que TODO endereço seja público (um só privado recusa). IP literal é
 * checado direto, sem DNS. Devolve o endereço a fixar na conexão (anti-rebinding). A resolução tem
 * prazo (`timeoutMs`, padrão 5 s): estourou → DnsTimeoutError.
 */
export async function resolvePublic(
  host: string,
  opts: { allowPrivate: boolean; lookup?: LookupAll; timeoutMs?: number },
): Promise<{ address: string; family: 4 | 6 }> {
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const literal = isIP(bare);
  const addrs: { address: string; family: number }[] =
    literal !== 0
      ? [{ address: bare, family: literal }]
      : await lookupWithin(
          opts.lookup ?? defaultLookup,
          bare,
          opts.timeoutMs ?? DEFAULT_DNS_TIMEOUT_MS,
        );
  const first = addrs[0];
  if (first === undefined) throw new BlockedAddressError("O host não resolve para nenhum endereço");
  if (!opts.allowPrivate && !addrs.every((a) => isPublicAddress(a.address))) {
    throw new BlockedAddressError("O host resolve para um endereço não público");
  }
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
}
