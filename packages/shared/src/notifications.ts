import { z } from "zod";
import { PortfolioAlertSchema } from "./monitor.js";

/**
 * Contratos das notificações do tenant (webhook, e-mail e WhatsApp). Este módulo importa só `monitor.ts`;
 * `ingestion.ts` importa daqui, então nada aqui pode importar `ingestion.ts` (evita ciclo).
 */

/** Tipos de evento que viajam pelo stream `notifications`. `ping` nunca é um deles. */
export const NotificationKindSchema = z.enum(["monitor.alert", "aop.finished", "action.executed"]);
export type NotificationKind = z.infer<typeof NotificationKindSchema>;

/** Tipos entregáveis: os três do stream mais `ping` (só no teste de destino). */
export const NotificationDeliveryTypeSchema = z.enum([...NotificationKindSchema.options, "ping"]);
export type NotificationDeliveryType = z.infer<typeof NotificationDeliveryTypeSchema>;

const count = z.number().int().nonnegative();

export const MonitorAlertDataSchema = z.object({ alert: PortfolioAlertSchema });
export const AopFinishedDataSchema = z.object({
  aopId: z.uuid(),
  fireAt: z.iso.datetime(),
  trigger: z.enum(["schedule", "manual"]),
  ok: count,
  failed: count,
  skipped: count,
});
/** Só o NOME da ação; nada do `payload`, `valueBrl` ou `rationale` da proposta. */
export const ActionExecutedDataSchema = z.object({ action: z.string().min(1) });

/** `kind` + `data` validado por `kind` (união discriminada). */
export const NotificationEventDataSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("monitor.alert"), data: MonitorAlertDataSchema }),
  z.object({ kind: z.literal("aop.finished"), data: AopFinishedDataSchema }),
  z.object({ kind: z.literal("action.executed"), data: ActionExecutedDataSchema }),
]);
export type NotificationEventData = z.infer<typeof NotificationEventDataSchema>;

/** Payload do evento, o mesmo em todos os canais. Sem `tenantId`; `clientExternalId` no lugar do uuid. */
const payloadBase = {
  eventId: z.uuid(),
  occurredAt: z.iso.datetime(),
  clientExternalId: z.string().nullable(),
};
export const NotificationPayloadSchema = z.discriminatedUnion("type", [
  z.object({ ...payloadBase, type: z.literal("monitor.alert"), data: MonitorAlertDataSchema }),
  z.object({ ...payloadBase, type: z.literal("aop.finished"), data: AopFinishedDataSchema }),
  z.object({ ...payloadBase, type: z.literal("action.executed"), data: ActionExecutedDataSchema }),
  z.object({ ...payloadBase, type: z.literal("ping"), data: z.strictObject({}) }),
]);
export type NotificationPayload = z.infer<typeof NotificationPayloadSchema>;

const nameField = z.string().min(1).max(120);
const eventsField = z
  .array(NotificationKindSchema)
  .min(1)
  .max(3)
  .refine((list) => new Set(list).size === list.length, "eventos repetidos");

// Sem `URL` global (o pacote não tem libs de DOM/node): o protocolo vem do `z.url` e o usuário:senha
// é o `@` antes da primeira `/`, `?` ou `#` do trecho de autoridade.
const webhookUrl = z
  .url({ protocol: /^https?$/ })
  .max(2048)
  .refine((raw) => !/^https?:\/\/[^/?#]*@/i.test(raw), "a URL não pode ter usuário:senha");

/** E.164: `+`, código do país e número, só dígitos (8 a 15 no total). */
const phoneField = z
  .string()
  .regex(/^\+[1-9]\d{7,14}$/, "o número precisa estar no formato +5511988887777");

export const DestinationCreateSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("webhook"),
    name: nameField,
    url: webhookUrl,
    events: eventsField,
  }),
  z.object({
    kind: z.literal("email"),
    name: nameField,
    emails: z.array(z.email()).min(1).max(5),
    events: eventsField,
  }),
  z.object({
    kind: z.literal("whatsapp"),
    name: nameField,
    // Um número por destino: o WhatsApp envia por número, e numa lista a falha de um reenviaria a
    // mensagem para quem já recebeu.
    phone: phoneField,
    // A Meta exige o opt-in de quem recebe: o tenant declara que o tem.
    optIn: z.literal(true),
    events: eventsField,
  }),
]);
export type DestinationCreate = z.infer<typeof DestinationCreateSchema>;

/** Destino como o tenant o vê: nunca carrega o segredo. */
export const DestinationSchema = z.object({
  id: z.uuid(),
  kind: z.enum(["webhook", "email", "whatsapp"]),
  name: nameField,
  url: z.string().nullable(),
  emails: z.array(z.string()).nullable(),
  phone: z.string().nullable(),
  events: eventsField,
  enabled: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type Destination = z.infer<typeof DestinationSchema>;

/** Resposta do POST: o `secret` aparece só aqui (webhook) e no rotate-secret. */
export const DestinationCreatedSchema = DestinationSchema.extend({ secret: z.string().optional() });
export type DestinationCreated = z.infer<typeof DestinationCreatedSchema>;

export const DestinationPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    events: eventsField.optional(),
    name: nameField.optional(),
  })
  .refine((p) => Object.values(p).some((v) => v !== undefined), "informe ao menos um campo");
export type DestinationPatch = z.infer<typeof DestinationPatchSchema>;

export const SecretRotatedSchema = z.object({ secret: z.string() });
export type SecretRotated = z.infer<typeof SecretRotatedSchema>;

export const DeliveryErrorCodeSchema = z.enum([
  "timeout",
  "network",
  "http_4xx",
  "http_5xx",
  "blocked_address",
  "smtp_error",
  "config_missing",
  "destination_disabled",
  "expired",
  "provider_auth",
  "template_rejected",
  "recipient_rejected",
  "daily_limit",
]);
export type DeliveryErrorCode = z.infer<typeof DeliveryErrorCodeSchema>;

/** Entrega listada ao tenant (sem o payload). */
export const DeliverySchema = z.object({
  id: z.uuid(),
  destinationId: z.uuid(),
  eventId: z.uuid(),
  eventType: NotificationDeliveryTypeSchema,
  status: z.enum(["pending", "sent", "failed"]),
  attempts: z.number().int().nonnegative(),
  lastError: DeliveryErrorCodeSchema.nullable(),
  lastStatusCode: z.number().int().nullable(),
  createdAt: z.iso.datetime(),
  sentAt: z.iso.datetime().nullable(),
});
export type Delivery = z.infer<typeof DeliverySchema>;

export const DeliveryPageSchema = z.object({
  items: z.array(DeliverySchema),
  nextCursor: z.string().nullable(),
});
export type DeliveryPage = z.infer<typeof DeliveryPageSchema>;
