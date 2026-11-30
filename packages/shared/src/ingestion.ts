import { z } from "zod";
import { ImportFinishedStatusSchema, ImportProgressStageSchema } from "./imports.js";
import { MoneySchema, QuantitySchema } from "./money.js";
import { PortfolioAlertSchema } from "./monitor.js";
import {
  ActionExecutedDataSchema,
  AopFinishedDataSchema,
  MonitorAlertDataSchema,
} from "./notifications.js";

/**
 * Identificador do item no sistema do tenant (e do cliente final): 1 a 128 caracteres (pontos de
 * código), sem nenhum caractere da categoria `\p{C}` do Unicode (NUL e demais controles como TAB e
 * quebra de linha, formatação como ZWJ, hífen suave, BOM e marcas bidi, uso privado, não atribuído
 * e surrogate solto). Texto bem formado e sem invisíveis: é a mesma chave que volta no cursor de
 * paginação e que o banco guarda, então precisa sobreviver a ida e volta sem alteração.
 */
export const ExternalIdSchema = z
  .string()
  .regex(
    /^[^\p{C}]{1,128}$/u,
    "precisa ter de 1 a 128 caracteres, sem caracteres de controle, de formatação ou inválidos",
  );
export type ExternalId = z.infer<typeof ExternalIdSchema>;

export const NormalizedPositionSchema = z.object({
  externalId: ExternalIdSchema,
  institution: z.string(),
  kind: z.enum(["investment", "cash"]),
  assetClass: z.enum(["acao", "fii", "tesouro", "renda_fixa", "fundo", "caixa"]),
  assetCode: z.string().optional(),
  name: z.string(),
  quantity: QuantitySchema.optional(),
  valueBrl: MoneySchema,
  asOf: z.iso.date(),
});
export type NormalizedPosition = z.infer<typeof NormalizedPositionSchema>;

export const NormalizedTransactionSchema = z.object({
  externalId: ExternalIdSchema,
  institution: z.string(),
  account: z.string(),
  date: z.iso.date(),
  description: z.string(),
  amountBrl: MoneySchema,
  kind: z.enum(["debit", "credit", "buy", "sell", "dividend", "jcp", "fee", "tax"]),
  category: z.string().optional(),
  assetCode: z.string().optional(),
  quantity: QuantitySchema.optional(),
});
export type NormalizedTransaction = z.infer<typeof NormalizedTransactionSchema>;

export const PositionBatchSchema = z.object({
  items: z.array(NormalizedPositionSchema).min(1).max(1000),
});
export type PositionBatch = z.infer<typeof PositionBatchSchema>;

export const TransactionBatchSchema = z.object({
  items: z.array(NormalizedTransactionSchema).min(1).max(1000),
});
export type TransactionBatch = z.infer<typeof TransactionBatchSchema>;

const streamBase = {
  eventId: z.uuid(),
  tenantId: z.string(),
  clientId: z.string(),
};

const notificationBase = {
  ...streamBase,
  type: z.literal("notification"),
  occurredAt: z.iso.datetime(),
};

export const StreamEventSchema = z.discriminatedUnion("type", [
  z.object({ ...streamBase, type: z.literal("approval.created"), approvalId: z.string() }),
  z.object({
    ...streamBase,
    type: z.literal("approval.executed"),
    approvalId: z.string(),
    status: z.enum(["succeeded", "failed"]),
  }),
  z.object({
    ...streamBase,
    type: z.literal("resume"),
    approvalId: z.string(),
    threadId: z.string(),
    approved: z.boolean(),
  }),
  z.object({ ...streamBase, type: z.literal("data.ingested"), source: z.string() }),
  /**
   * Notificação estruturada para o tenant (spec notificações §4.1). Uma `discriminatedUnion` aninhada
   * por `kind`: cada variante carrega `type: "notification"`, então o discriminador externo (`type`)
   * continua achando o ramo. `kind` e `data` ficam no nível do evento. `clientId` é o uuid interno,
   * vazio só em `aop.finished` (o AOP é do tenant, como em `aop.run_requested`).
   */
  z.discriminatedUnion("kind", [
    z.object({
      ...notificationBase,
      clientId: z.string().min(1),
      kind: z.literal("monitor.alert"),
      data: MonitorAlertDataSchema,
    }),
    z.object({
      ...notificationBase,
      clientId: z.literal(""),
      kind: z.literal("aop.finished"),
      data: AopFinishedDataSchema,
    }),
    z.object({
      ...notificationBase,
      clientId: z.string().min(1),
      kind: z.literal("action.executed"),
      data: ActionExecutedDataSchema,
    }),
  ]),
  z.object({ ...streamBase, type: z.literal("import.requested"), importJobId: z.string() }),
  z.object({
    ...streamBase,
    type: z.literal("import.progress"),
    importJobId: z.string(),
    stage: ImportProgressStageSchema,
    processed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  z.object({
    ...streamBase,
    type: z.literal("import.finished"),
    importJobId: z.string(),
    status: ImportFinishedStatusSchema,
  }),
  z.object({ ...streamBase, type: z.literal("monitor.alert"), alert: PortfolioAlertSchema }),
  /**
   * Disparo manual de um AOP (spec §4.4), no stream `jobs` (grupo `aops`). O AOP é do tenant, não
   * de um cliente: `clientId` vai vazio. `fireAt` é o instante do disparo manual, gravado como
   * `aop_run.fire_at` (a idempotência da reentrega vem do único de aop_run).
   */
  z.object({
    ...streamBase,
    type: z.literal("aop.run_requested"),
    clientId: z.literal(""),
    aopId: z.uuid(),
    fireAt: z.iso.datetime(),
  }),
]);
export type StreamEvent = z.infer<typeof StreamEventSchema>;
