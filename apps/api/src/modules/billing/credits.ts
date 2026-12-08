/** Peso de cada tipo de trabalho em créditos (spec 2026-12-01-mensalidade, §4.2). */
import type { WorkType } from "@carina/shared";

export const CREDITS: Record<WorkType, number> = {
  query: 1,
  analysis: 3,
  multi_agent_analysis: 6,
  optimization: 6,
  evaluation: 2,
  backtest: 3,
  execution: 20,
  data_query: 0,
  data_ingestion: 0,
};

/** Reserva do pior caso por ponto de entrada, antes de saber o peso real (§4.3). */
export const RESERVE_CREDITS = {
  chat: 6,
  aop: 6,
  evaluation: 2,
  backtest: 3,
  execution: 20,
} as const;
