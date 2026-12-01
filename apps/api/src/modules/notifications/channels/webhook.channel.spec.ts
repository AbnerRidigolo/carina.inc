import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { signPayload } from "../signature.js";
import { alertPayload } from "../../../../test/fixtures/notifications/payloads.js";
import { WebhookChannel } from "./webhook.channel.js";

type Received = { headers: IncomingMessage["headers"]; body: string; url: string | undefined };

const servers: Server[] = [];

/** Sobe um receptor local em 127.0.0.1 e devolve a porta e o que ele recebeu. */
async function receiver(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ port: number; received: Received[] }> {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
        url: req.url,
      });
      handler(req, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, received };
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }
});

const SECRET = "whsec_teste";
const local = new WebhookChannel({ allowPrivate: true });

function target(port: number, path = "/hook") {
  return { kind: "webhook" as const, url: `http://127.0.0.1:${port}${path}`, secret: SECRET };
}

describe("WebhookChannel", () => {
  it("POST com corpo JSON igual ao payload e cabeçalhos de assinatura que verificam", async () => {
    const { port, received } = await receiver((_req, res) => res.writeHead(204).end());
    const before = Math.floor(Date.now() / 1000);
    await local.send(target(port, "/hook?x=1"), alertPayload);
    const [req] = received;
    expect(req).toBeDefined();
    if (req === undefined) return;
    expect(req.url).toBe("/hook?x=1");
    expect(req.body).toBe(JSON.stringify(alertPayload));
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.headers["user-agent"]).toBe("CARINA-Webhooks/1");
    expect(req.headers["x-carina-event-id"]).toBe(alertPayload.eventId);
    const ts = Number(req.headers["x-carina-timestamp"]);
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(req.headers["x-carina-signature"]).toBe(signPayload(SECRET, ts, req.body));
  });

  it("200 → sent", async () => {
    const { port } = await receiver((_req, res) => res.writeHead(200).end("ok"));
    expect(await local.send(target(port), alertPayload)).toEqual({
      outcome: "sent",
      statusCode: 200,
    });
  });

  it("500 → retry/http_5xx", async () => {
    const { port } = await receiver((_req, res) => res.writeHead(500).end());
    expect(await local.send(target(port), alertPayload)).toEqual({
      outcome: "retry",
      error: "http_5xx",
      statusCode: 500,
    });
  });

  it("429 → retry/http_4xx", async () => {
    const { port } = await receiver((_req, res) => res.writeHead(429).end());
    expect(await local.send(target(port), alertPayload)).toEqual({
      outcome: "retry",
      error: "http_4xx",
      statusCode: 429,
    });
  });

  it("410 → fail/http_4xx", async () => {
    const { port } = await receiver((_req, res) => res.writeHead(410).end());
    expect(await local.send(target(port), alertPayload)).toEqual({
      outcome: "fail",
      error: "http_4xx",
      statusCode: 410,
    });
  });

  it("302 para 169.254.169.254 → fail/http_4xx e nenhuma requisição ao destino do Location", async () => {
    const other = await receiver((_req, res) => res.writeHead(200).end());
    const { port } = await receiver((_req, res) =>
      res.writeHead(302, { Location: `http://127.0.0.1:${other.port}/` }).end(),
    );
    const meta = await receiver((_req, res) =>
      res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" }).end(),
    );
    expect(await local.send(target(port), alertPayload)).toEqual({
      outcome: "fail",
      error: "http_4xx",
      statusCode: 302,
    });
    expect(await local.send(target(meta.port), alertPayload)).toEqual({
      outcome: "fail",
      error: "http_4xx",
      statusCode: 302,
    });
    expect(other.received).toHaveLength(0);
  });

  it("servidor que não responde no prazo → retry/timeout", async () => {
    const { port } = await receiver(() => undefined);
    const quick = new WebhookChannel({ allowPrivate: true, timeoutMs: 200 });
    expect(await quick.send(target(port), alertPayload)).toEqual({
      outcome: "retry",
      error: "timeout",
    });
  });

  it("conexão recusada → retry/network", async () => {
    const { port } = await receiver(() => undefined);
    for (const s of servers.splice(0)) await new Promise((resolve) => s.close(resolve));
    expect(await local.send(target(port), alertPayload)).toEqual({
      outcome: "retry",
      error: "network",
    });
  });

  it("resposta de 1 MB não estoura memória (lê até 64 KB e descarta)", async () => {
    // O receptor manda 1 MB e nunca termina a resposta: só quem para de ler em 64 KB volta logo.
    const { port } = await receiver((_req, res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(1024 * 1024, 97));
    });
    const channel = new WebhookChannel({ allowPrivate: true, timeoutMs: 5_000 });
    const started = Date.now();
    expect(await channel.send(target(port), alertPayload)).toEqual({
      outcome: "sent",
      statusCode: 200,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("lookup que devolve 10.0.0.1 no envio → fail/blocked_address sem conexão", async () => {
    const { port, received } = await receiver((_req, res) => res.writeHead(200).end());
    const channel = new WebhookChannel({
      allowPrivate: false,
      lookup: () => Promise.resolve([{ address: "10.0.0.1", family: 4 }]),
    });
    const t = { kind: "webhook" as const, url: `http://localhost:${port}/hook`, secret: SECRET };
    expect(await channel.send(t, alertPayload)).toEqual({
      outcome: "fail",
      error: "blocked_address",
    });
    expect(received).toHaveLength(0);
  });

  it("conecta no endereço validado sem nova resolução e mantém o Host original", async () => {
    const { port, received } = await receiver((_req, res) => res.writeHead(200).end());
    let lookups = 0;
    const channel = new WebhookChannel({
      allowPrivate: true,
      lookup: () => {
        lookups += 1;
        return Promise.resolve([{ address: "127.0.0.1", family: 4 }]);
      },
    });
    // `.invalid` nunca resolve no DNS: só chega ao receptor se a conexão usar o IP fixado.
    const t = { kind: "webhook" as const, url: `http://hook.invalid:${port}/x`, secret: SECRET };
    expect(await channel.send(t, alertPayload)).toEqual({ outcome: "sent", statusCode: 200 });
    expect(lookups).toBe(1);
    expect(received[0]?.headers.host).toBe(`hook.invalid:${port}`);
  });

  it("host que não resolve → retry/network", async () => {
    const channel = new WebhookChannel({
      allowPrivate: false,
      lookup: () => Promise.reject(Object.assign(new Error("nada"), { code: "ENOTFOUND" })),
    });
    const t = { kind: "webhook" as const, url: "https://nao-existe.example/x", secret: SECRET };
    expect(await channel.send(t, alertPayload)).toEqual({ outcome: "retry", error: "network" });
  });

  it("DNS que nunca responde → retry/timeout dentro do prazo do envio", async () => {
    const channel = new WebhookChannel({
      allowPrivate: false,
      timeoutMs: 200,
      lookup: () => new Promise(() => undefined),
    });
    const t = { kind: "webhook" as const, url: "https://preso.example/x", secret: SECRET };
    const started = Date.now();
    expect(await channel.send(t, alertPayload)).toEqual({ outcome: "retry", error: "timeout" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("o prazo cobre resolução + requisição: DNS lento consome o tempo da resposta", async () => {
    const { port } = await receiver((_req, res) => {
      setTimeout(() => res.writeHead(200).end(), 150);
    });
    const channel = new WebhookChannel({
      allowPrivate: true,
      timeoutMs: 250,
      lookup: () =>
        new Promise((resolve) =>
          setTimeout(() => resolve([{ address: "127.0.0.1", family: 4 }]), 150),
        ),
    });
    const t = { kind: "webhook" as const, url: `http://lento.invalid:${port}/x`, secret: SECRET };
    // 150 ms de DNS + 150 ms de resposta passam dos 250 ms do prazo total.
    expect(await channel.send(t, alertPayload)).toEqual({ outcome: "retry", error: "timeout" });
  });
});
