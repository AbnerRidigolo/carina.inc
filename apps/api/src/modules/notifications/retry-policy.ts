/** Resultado de uma resposta HTTP: entregue, tentar de novo ou falha definitiva. */
export function classifyHttp(status: number): "sent" | "retry" | "fail" {
  if (status >= 200 && status < 300) return "sent";
  if (status >= 500 || status === 408 || status === 429) return "retry";
  return "fail";
}

const DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000] as const;

/** Espera até a próxima tentativa, dado o nº de tentativas já feitas; `null` = esgotadas (5ª falhou). */
export function nextAttemptDelayMs(attempts: number): number | null {
  return DELAYS_MS[attempts - 1] ?? null;
}
