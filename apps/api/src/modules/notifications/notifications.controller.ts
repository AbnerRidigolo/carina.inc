import {
  DestinationCreateSchema,
  DestinationSchema,
  type DeliveryPage,
  type Destination,
  type DestinationCreate,
  type DestinationCreated,
  type DestinationPatch,
  type NotificationPayload,
  type SecretRotated,
} from "@carina/shared";
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Logger,
  Optional,
  Param,
  Patch,
  Post,
  Query,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { ZodValidationPipe } from "nestjs-zod";
import { z } from "zod";
import { ENV } from "../../core/config/config.module.js";
import type { Env } from "../../core/config/env.js";
import { TenantPrismaService } from "../../core/database/tenant-prisma.service.js";
import {
  NotFoundError,
  TestTooSoonError,
  ValidationError,
} from "../../core/errors/domain-errors.js";
import { CLOCK, type Clock } from "../limits/clock.js";
import type { AuthTenant } from "../tenancy/api-key.guard.js";
import { CurrentTenant } from "../tenancy/current-tenant.decorator.js";
import { RequireScopes } from "../tenancy/scopes.decorator.js";
import { type LookupAll, checkWebhookUrl, resolvePublic } from "./address-guard.js";
import { NotificationsRepository } from "./notifications.repository.js";
import { NOTIFICATION_SECRET_BOX, NOTIFY_DNS_LOOKUP } from "./notifications.tokens.js";
import { type SecretBox, generateWebhookSecret } from "./secret-box.js";

export const DEFAULT_DELIVERIES_LIMIT = 20;
export const MAX_DELIVERIES_LIMIT = 50;
/** Um disparo de teste por destino por minuto. */
export const TEST_WINDOW_MS = 60_000;
/** Resposta fixa para endereço bloqueado ou erro de DNS: nunca ecoa o IP resolvido. */
export const BLOCKED_HOST_MESSAGE = "O host do webhook não resolve para um endereço público";
/** Tamanho máximo da URL gravada (o CHECK de 0012 e o schema compartilhado). */
const WEBHOOK_URL_MAX = 2048;
/** Prazo da resolução DNS ao criar um webhook; estourou → o mesmo 422 de mensagem fixa. */
export const CREATE_DNS_TIMEOUT_MS = 5_000;

/**
 * PATCH estrito: só `enabled`, `events` e `name`. URL, e-mails, `kind` ou qualquer outra chave →
 * 422 (o schema compartilhado descartaria a chave em silêncio e o cliente acharia que mudou).
 */
const PatchBodySchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    events: DestinationSchema.shape.events.optional(),
    name: DestinationSchema.shape.name.optional(),
  })
  .refine((p) => Object.values(p).some((v) => v !== undefined), "informe ao menos um campo");

/** `?destinationId=&status=&cursor=&limit=` (1 a 50, padrão 20). */
const DeliveriesQuerySchema = z.object({
  destinationId: z.string().min(1).max(64).optional(),
  status: z.enum(["pending", "sent", "failed"]).optional(),
  limit: z
    .string()
    .regex(/^\d{1,3}$/, "precisa ser um inteiro")
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_DELIVERIES_LIMIT))
    .default(DEFAULT_DELIVERIES_LIMIT),
  cursor: z.string().min(1).max(256).optional(),
});
type DeliveriesQuery = z.output<typeof DeliveriesQuerySchema>;

type ControllerEnv = Pick<Env, "NODE_ENV" | "NOTIFY_ALLOW_PRIVATE_NETWORKS">;

/**
 * Destinos de notificação do tenant e o histórico de entregas (escopo `notifications:manage`,
 * spec §4.8). Destino de outro tenant é indistinguível de inexistente (404, RLS). Nada aqui é
 * cobrado: é entrega do que já foi cobrado.
 *
 * - Criar webhook: URL `https:` (`http:` só fora de produção) sem credenciais, e o host precisa
 *   resolver só para endereços públicos (salvo `NOTIFY_ALLOW_PRIVATE_NETWORKS`, recusado em
 *   produção). Endereço bloqueado ou erro de DNS → 422 com mensagem fixa. O segredo é gerado aqui,
 *   guardado selado e devolvido só nesta resposta e no `rotate-secret`.
 * - Limite de 10 destinos por tenant (conferido sob lock no repositório) → 422.
 * - PATCH só de `enabled`, `events` e `name`; URL, e-mails e número não mudam (cria-se outro destino).
 * - `POST :id/test` grava direto uma entrega `ping` (sem passar pelo stream) só para esse destino,
 *   mesmo que ele não assine nada além; 1 por destino por minuto, conferido com a linha do destino
 *   travada → 409 `test_too_soon` com `Retry-After`. O worker envia na próxima volta.
 *
 * Logs só com ids, tipo e host do webhook: nunca URL completa, e-mails, número, segredo ou payload.
 */
@Controller("notifications")
export class NotificationsController {
  private readonly logger = new Logger(NotificationsController.name);

  constructor(
    @Inject(ENV) private readonly env: ControllerEnv,
    @Inject(TenantPrismaService) private readonly db: TenantPrismaService,
    @Inject(NotificationsRepository) private readonly repo: NotificationsRepository,
    @Inject(NOTIFICATION_SECRET_BOX) private readonly box: Pick<SecretBox, "seal">,
    @Inject(CLOCK) private readonly clock: Clock,
    /** Resolução DNS (só os testes trocam; sem ela, a padrão de `resolvePublic`). */
    @Optional() @Inject(NOTIFY_DNS_LOOKUP) private readonly lookup?: LookupAll,
  ) {}

  @Post("destinations")
  @RequireScopes("notifications:manage")
  async create(
    @CurrentTenant() tenant: AuthTenant,
    @Body(new ZodValidationPipe(DestinationCreateSchema)) body: DestinationCreate,
  ): Promise<DestinationCreated> {
    if (body.kind === "email") {
      const created = await this.db.tx((tx) =>
        this.repo.createDestination(tx, {
          kind: "email",
          name: body.name,
          emails: body.emails,
          events: body.events,
        }),
      );
      this.logCreated(tenant, created);
      return created;
    }

    if (body.kind === "whatsapp") {
      const created = await this.db.tx((tx) =>
        this.repo.createDestination(tx, {
          kind: "whatsapp",
          name: body.name,
          phone: body.phone,
          events: body.events,
        }),
      );
      this.logCreated(tenant, created);
      return created;
    }

    // Grava-se a forma normalizada (`URL.href`: sem espaços nas pontas, host em minúsculas, path
    // codificado), a mesma que o envio usa; o texto cru nunca chega ao banco.
    const url = checkWebhookUrl(body.url.trim(), {
      allowHttp: this.env.NODE_ENV !== "production",
    });
    if (url.href.length > WEBHOOK_URL_MAX) {
      throw new ValidationError(
        `A URL do webhook passa de ${String(WEBHOOK_URL_MAX)} caracteres depois de normalizada`,
      );
    }
    try {
      await resolvePublic(url.hostname, {
        allowPrivate: this.env.NOTIFY_ALLOW_PRIVATE_NETWORKS,
        timeoutMs: CREATE_DNS_TIMEOUT_MS,
        ...(this.lookup === undefined ? {} : { lookup: this.lookup }),
      });
    } catch {
      // Endereço não público (BlockedAddressError), erro de DNS (ENOTFOUND, EAI_AGAIN…) ou DNS sem
      // resposta em 5 s (DnsTimeoutError): todos são problema do host informado. Mensagem fixa, sem
      // o endereço resolvido.
      throw new ValidationError(BLOCKED_HOST_MESSAGE);
    }
    const secret = generateWebhookSecret();
    const created = await this.db.tx((tx) =>
      this.repo.createDestination(tx, {
        kind: "webhook",
        name: body.name,
        url: url.href,
        secretSealed: this.box.seal(secret),
        events: body.events,
      }),
    );
    this.logCreated(tenant, created);
    return { ...created, secret };
  }

  @Get("destinations")
  @RequireScopes("notifications:manage")
  list(): Promise<Destination[]> {
    return this.db.tx((tx) => this.repo.listDestinations(tx));
  }

  @Get("destinations/:id")
  @RequireScopes("notifications:manage")
  get(@Param("id") id: string): Promise<Destination> {
    return this.load(id);
  }

  @Patch("destinations/:id")
  @RequireScopes("notifications:manage")
  async update(
    @CurrentTenant() tenant: AuthTenant,
    @Param("id") id: string,
    @Body(new ZodValidationPipe(PatchBodySchema)) body: DestinationPatch,
  ): Promise<Destination> {
    const updated = await this.db.tx((tx) => this.repo.patchDestination(tx, id, body));
    if (updated === null) throw notFound();
    this.logger.log({
      msg: "Destino de notificação atualizado",
      tenantId: tenant.tenantId,
      destinationId: updated.id,
      enabled: updated.enabled,
      events: updated.events,
    });
    return updated;
  }

  @Delete("destinations/:id")
  @HttpCode(204)
  @RequireScopes("notifications:manage")
  async remove(@CurrentTenant() tenant: AuthTenant, @Param("id") id: string): Promise<void> {
    const removed = await this.db.tx((tx) => this.repo.deleteDestination(tx, id));
    if (!removed) throw notFound();
    this.logger.log({
      msg: "Destino de notificação removido",
      tenantId: tenant.tenantId,
      destinationId: id,
    });
  }

  @Post("destinations/:id/rotate-secret")
  @HttpCode(200)
  @RequireScopes("notifications:manage")
  async rotateSecret(
    @CurrentTenant() tenant: AuthTenant,
    @Param("id") id: string,
  ): Promise<SecretRotated> {
    const secret = generateWebhookSecret();
    await this.db.tx(async (tx) => {
      const found = await this.repo.getDestination(tx, id);
      if (found === null) throw notFound();
      if (found.kind !== "webhook") {
        throw new ValidationError("Só destinos de webhook têm segredo");
      }
      if (!(await this.repo.setSecret(tx, found.id, this.box.seal(secret)))) throw notFound();
    });
    this.logger.log({
      msg: "Segredo do webhook trocado",
      tenantId: tenant.tenantId,
      destinationId: id,
    });
    return { secret };
  }

  @Post("destinations/:id/test")
  @HttpCode(202)
  @RequireScopes("notifications:manage")
  async test(
    @CurrentTenant() tenant: AuthTenant,
    @Param("id") id: string,
  ): Promise<{ eventId: string }> {
    const eventId = randomUUID();
    const destination = await this.db.tx(async (tx) => {
      const found = await this.repo.lockDestination(tx, id);
      if (found === null) throw notFound();
      const now = this.clock();
      const last = await this.repo.lastTestAt(tx, found.id);
      if (last !== null && now - last.getTime() < TEST_WINDOW_MS) {
        const retryAfter = Math.max(
          1,
          Math.min(60, Math.ceil((last.getTime() + TEST_WINDOW_MS - now) / 1000)),
        );
        throw new TestTooSoonError(
          "Já houve um disparo de teste deste destino no último minuto",
          retryAfter,
        );
      }
      const payload: NotificationPayload = {
        eventId,
        type: "ping",
        occurredAt: new Date(now).toISOString(),
        clientExternalId: null,
        data: {},
      };
      await this.repo.enqueue(tx, [
        { destinationId: found.id, eventId, eventType: "ping", payload },
      ]);
      return found;
    });
    this.logger.log({
      msg: "Disparo de teste enfileirado",
      tenantId: tenant.tenantId,
      destinationId: destination.id,
      kind: destination.kind,
      eventId,
      ...(destination.url === null ? {} : { host: hostOf(destination.url) }),
    });
    return { eventId };
  }

  @Get("deliveries")
  @RequireScopes("notifications:manage")
  deliveries(
    @Query(new ZodValidationPipe(DeliveriesQuerySchema)) query: DeliveriesQuery,
  ): Promise<DeliveryPage> {
    return this.db.tx((tx) =>
      this.repo.listDeliveries(tx, {
        limit: query.limit,
        ...(query.destinationId === undefined ? {} : { destinationId: query.destinationId }),
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      }),
    );
  }

  private async load(id: string): Promise<Destination> {
    const found = await this.db.tx((tx) => this.repo.getDestination(tx, id));
    if (found === null) throw notFound();
    return found;
  }

  private logCreated(tenant: AuthTenant, created: Destination): void {
    this.logger.log({
      msg: "Destino de notificação criado",
      tenantId: tenant.tenantId,
      destinationId: created.id,
      kind: created.kind,
      events: created.events,
      ...(created.url === null ? {} : { host: hostOf(created.url) }),
    });
  }
}

function notFound(): NotFoundError {
  return new NotFoundError("Destino de notificação não encontrado");
}

/** Só o host do webhook vai para log (nunca caminho, query ou credencial). */
function hostOf(url: string): string | undefined {
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}
