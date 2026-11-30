import type { NotificationPayload } from "@carina/shared";

/**
 * Texto puro em português, um modelo por tipo. Só lê campos conhecidos do payload (nunca itera o
 * objeto), então nada fora do contrato, como um `tenantId`, chega ao e-mail.
 */
export function renderEmail(payload: NotificationPayload): { subject: string; text: string } {
  const { subject, lines } = body(payload);
  const footer = [
    "",
    `Evento: ${payload.eventId}`,
    `Tipo: ${payload.type}`,
    `Ocorrido em: ${payload.occurredAt}`,
    `Cliente: ${payload.clientExternalId ?? "—"}`,
    "",
    "Mensagem automática da CARINA. Para deixar de recebê-la, desative este destino.",
  ];
  return { subject: `CARINA — ${subject}`, text: [...lines, ...footer].join("\n") };
}

function body(payload: NotificationPayload): { subject: string; lines: string[] } {
  switch (payload.type) {
    case "monitor.alert": {
      const a = payload.data.alert;
      const direction = a.direction === "up" ? "alta" : "queda";
      return {
        subject: `Alerta de ${direction}: ${a.assetCode} ${a.changePct}%`,
        lines: [
          `Variação forte em um ativo da carteira.`,
          "",
          `Ativo: ${a.assetCode}`,
          `Direção: ${direction}`,
          `Variação: ${a.changePct}%`,
          `Preço: ${a.price}`,
          `Pregão: ${a.tradingDay}`,
          `Alerta: ${a.id}`,
        ],
      };
    }
    case "aop.finished": {
      const d = payload.data;
      return {
        subject: `Rotina concluída: ${d.ok} ok, ${d.failed} com falha, ${d.skipped} ignorados`,
        lines: [
          `Uma rotina (AOP) terminou.`,
          "",
          `Rotina: ${d.aopId}`,
          `Disparo: ${d.trigger === "schedule" ? "agendada" : "manual"} em ${d.fireAt}`,
          `Concluídos: ${d.ok}`,
          `Com falha: ${d.failed}`,
          `Ignorados: ${d.skipped}`,
        ],
      };
    }
    case "action.executed":
      return {
        subject: `Ação executada: ${payload.data.action}`,
        lines: [`Uma ação foi executada.`, "", `Ação: ${payload.data.action}`],
      };
    case "ping":
      return {
        subject: "Teste de destino",
        lines: ["Este é um envio de teste: o destino está configurado corretamente."],
      };
  }
}
