import { WorkTypeSchema } from "@carina/shared";
import { describe, expect, it } from "vitest";
import { CREDITS, RESERVE_CREDITS } from "./credits.js";

describe("CREDITS", () => {
  it("tem os 9 pesos exatos", () => {
    expect(CREDITS).toEqual({
      query: 1,
      analysis: 3,
      multi_agent_analysis: 6,
      optimization: 6,
      evaluation: 2,
      backtest: 3,
      execution: 20,
      data_query: 0,
      data_ingestion: 0,
    });
    expect(Object.keys(CREDITS).sort()).toEqual([...WorkTypeSchema.options].sort());
  });

  it("reserva do pior caso por ponto de entrada", () => {
    expect(RESERVE_CREDITS).toEqual({ chat: 6, aop: 6, evaluation: 2, backtest: 3, execution: 20 });
  });
});
