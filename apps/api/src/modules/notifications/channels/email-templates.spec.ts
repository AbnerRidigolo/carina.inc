import { describe, expect, it } from "vitest";
import { renderEmail } from "./email-templates.js";
import {
  actionPayload,
  alertPayload,
  allPayloads,
  aopPayload,
  pingPayload,
} from "../../../../test/fixtures/notifications/payloads.js";

describe("renderEmail", () => {
  it.each(allPayloads.map((p) => [p.type, p] as const))(
    "%s: assunto `CARINA — …`, eventId e nada de tenantId nem campos fora do payload",
    (_type, payload) => {
      // Um campo extra (como um tenantId vazado) nunca aparece: o modelo só lê campos conhecidos.
      const leaky = { ...payload, tenantId: "99999999-9999-4999-8999-999999999999" };
      const { subject, text } = renderEmail(leaky);
      expect(subject.startsWith("CARINA — ")).toBe(true);
      expect(text).toContain(payload.eventId);
      for (const s of [subject, text]) {
        expect(s.toLowerCase()).not.toContain("tenant");
        expect(s).not.toContain("99999999-9999");
      }
    },
  );

  it("monitor.alert traz ativo, direção, variação, preço e pregão", () => {
    const { subject, text } = renderEmail(alertPayload);
    expect(subject).toBe("CARINA — Alerta de queda: PETR4 -5.31%");
    for (const part of ["PETR4", "queda", "-5.31%", "31.20", "2026-11-27", "cli-42"]) {
      expect(text).toContain(part);
    }
  });

  it("aop.finished traz as contagens", () => {
    const { subject, text } = renderEmail(aopPayload);
    expect(subject).toBe("CARINA — Rotina concluída: 7 ok, 2 com falha, 1 ignorados");
    expect(text).toContain("44444444-4444-4444-8444-444444444444");
    expect(text).toContain("agendada");
  });

  it("action.executed traz só o nome da ação", () => {
    const { subject, text } = renderEmail(actionPayload);
    expect(subject).toBe("CARINA — Ação executada: rebalancear");
    expect(text).toContain("cli-7");
  });

  it("ping é a mensagem de teste", () => {
    expect(renderEmail(pingPayload).subject).toBe("CARINA — Teste de destino");
  });
});
