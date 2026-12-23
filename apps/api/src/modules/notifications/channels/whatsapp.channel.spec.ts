import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { alertPayload, pingPayload } from "../../../../test/fixtures/notifications/payloads.js";
import { WhatsAppChannel, classifyWhatsApp } from "./whatsapp.channel.js";

const target = { kind: "whatsapp" as const, phone: "+5511988887777", destinationName: "Plantão" };

interface Received {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingMessage["headers"];
  body: string;
}

describe("WhatsAppChannel (receptor local no lugar da Graph API)", () => {
  let server: Server;
  let baseUrl: string;
  let received: Received[];
  let respond: (res: ServerResponse) => void;

  beforeEach(async () => {
    received = [];
    respond = (res) => json(res, 200, { messages: [{ id: "wamid.1" }] });
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push({
          method: req.method,
          url: req.url,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        respond(res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/v25.0`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const json = (res: ServerResponse, status: number, body: unknown) =>
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  const channel = (over: Partial<ConstructorParameters<typeof WhatsAppChannel>[0]> = {}) =>
    new WhatsAppChannel({
      token: "wa-token",
      phoneNumberId: "5511999",
      baseUrl,
      templatePrefix: "carina_",
      ...over,
    });

  it("envia o template com token, número e variáveis nomeadas", async () => {
    expect(await channel().send(target, alertPayload)).toEqual({
      outcome: "sent",
      statusCode: 200,
    });
    expect(received).toHaveLength(1);
    const [req] = received;
    expect(req?.method).toBe("POST");
    expect(req?.url).toBe("/v25.0/5511999/messages");
    expect(req?.headers.authorization).toBe("Bearer wa-token");
    expect(req?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(req?.body ?? "")).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "+5511988887777",
      type: "template",
      template: {
        name: "carina_alerta_carteira",
        language: { code: "pt_BR" },
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", parameter_name: "direcao", text: "queda" },
              { type: "text", parameter_name: "cliente", text: "cli-42" },
              { type: "text", parameter_name: "ativo", text: "PETR4" },
              { type: "text", parameter_name: "variacao", text: "-5,31" },
              { type: "text", parameter_name: "pregao", text: "27/11/2026" },
              { type: "text", parameter_name: "preco", text: "31,20" },
            ],
          },
        ],
      },
    });
  });

  it("aceita URL base com barra no fim", async () => {
    await channel({ baseUrl: `${baseUrl}/` }).send(target, pingPayload);
    expect(received[0]?.url).toBe("/v25.0/5511999/messages");
  });

  it("sem token ou id do número → fail/config_missing, sem requisição", async () => {
    for (const over of [{ token: undefined }, { phoneNumberId: undefined }]) {
      expect(await channel(over).send(target, pingPayload)).toEqual({
        outcome: "fail",
        error: "config_missing",
      });
    }
    expect(received).toHaveLength(0);
  });

  it("erro da Meta → resultado pelo error.code, com o código para o log", async () => {
    respond = (res) => json(res, 400, { error: { code: 132001, message: "segredo no texto" } });
    expect(await channel().send(target, pingPayload)).toEqual({
      outcome: "fail",
      error: "template_rejected",
      statusCode: 400,
      providerCode: 132001,
    });
  });

  it("2xx sem JSON válido → enviada (não reenvia mensagem possivelmente paga)", async () => {
    respond = (res) => res.writeHead(200).end("<html>");
    expect(await channel().send(target, pingPayload)).toEqual({ outcome: "sent", statusCode: 200 });
  });

  it("corpo de erro ilegível ou código em texto → decide pelo status HTTP", async () => {
    respond = (res) => res.writeHead(400).end("<html>erro</html>");
    expect(await channel().send(target, pingPayload)).toEqual({
      outcome: "fail",
      error: "http_4xx",
      statusCode: 400,
    });
    respond = (res) => json(res, 503, { error: { code: "190" } });
    expect(await channel().send(target, pingPayload)).toEqual({
      outcome: "retry",
      error: "http_5xx",
      statusCode: 503,
    });
  });

  it("resposta de erro enorme é cortada em 64 KB, sem travar", async () => {
    respond = (res) => res.writeHead(500).end("x".repeat(1024 * 1024));
    expect(await channel().send(target, pingPayload)).toMatchObject({
      outcome: "retry",
      error: "http_5xx",
    });
  });

  it("não segue redirecionamento", async () => {
    respond = (res) => res.writeHead(302, { Location: `${baseUrl}/outro` }).end();
    expect(await channel().send(target, pingPayload)).toEqual({
      outcome: "fail",
      error: "http_4xx",
      statusCode: 302,
    });
    expect(received).toHaveLength(1);
  });

  it("sem resposta no prazo → retry/timeout; conexão recusada → retry/network", async () => {
    respond = () => undefined;
    expect(await channel({ timeoutMs: 100 }).send(target, pingPayload)).toEqual({
      outcome: "retry",
      error: "timeout",
    });
    const fechado = channel({ baseUrl: "http://127.0.0.1:1/v25.0" });
    expect(await fechado.send(target, pingPayload)).toEqual({ outcome: "retry", error: "network" });
  });

  it("2xx com o corpo preso → enviada assim que o prazo acaba", async () => {
    respond = (res) => void res.writeHead(200).write("{");
    expect(await channel({ timeoutMs: 150 }).send(target, pingPayload)).toEqual({
      outcome: "sent",
      statusCode: 200,
    });
  });
});

describe("classifyWhatsApp", () => {
  it.each([
    [429, undefined, "retry", "http_4xx"],
    [400, 4, "retry", "http_4xx"],
    [400, 80007, "retry", "http_4xx"],
    [400, 130429, "retry", "http_4xx"],
    [400, 131048, "retry", "http_4xx"],
    [400, 131056, "retry", "http_4xx"],
    [401, 190, "retry", "provider_auth"],
    [400, 10, "retry", "provider_auth"],
    [500, 0, "retry", "provider_auth"],
    [403, undefined, "retry", "provider_auth"],
    [400, 131064, "fail", "template_rejected"],
    [400, 132000, "fail", "template_rejected"],
    [404, 132001, "fail", "template_rejected"],
    [400, 132999, "fail", "template_rejected"],
    [400, 131021, "fail", "recipient_rejected"],
    [400, 131026, "fail", "recipient_rejected"],
    [400, 131049, "fail", "recipient_rejected"],
    [400, 131050, "fail", "recipient_rejected"],
    [500, 131000, "retry", "http_5xx"],
    [400, 100, "fail", "http_4xx"],
  ] as const)("HTTP %s com código %s → %s/%s", (status, code, outcome, error) => {
    expect(classifyWhatsApp(status, code)).toEqual({ outcome, error });
  });
});
