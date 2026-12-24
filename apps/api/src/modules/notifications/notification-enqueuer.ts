/**
 * Enfileirador das notificações (spec §4.1, §4.2): handler do grupo `notify` do stream
 * `notifications` (consumido pelo NotificationJob, com `startId: "$"`: um grupo novo não reprocessa o
 * histórico). Para cada evento `notification`, numa transação sob o tenant do evento (RLS):
 *
 *   1. tenant inexistente ou suspenso → descartado (log só com ids);
 *   2. `clientExternalId` resolvido do uuid interno (`null` só em `aop.finished`); cliente sumido →
 *      descartado (log só com ids);
 *   3. uma entrega `pending` por destino ligado que assina o `kind`, com o payload entregue
 *      (`{ eventId, type, occurredAt, clientExternalId, data }`, sem `tenantId`). A reentrega do
 *      mesmo evento não duplica: `ON CONFLICT (destination_id, event_id) DO NOTHING`.
 *
 * Outros tipos de evento são confirmados sem efeito; o formato antigo (`kind` + `text`) nem chega
 * aqui: não passa na validação do StreamsService e vai para `notifications.dlq`, sem efeito nenhum. Erro inesperado (banco fora) sobe:
 * a entrada fica pendente e o XAUTOCLAIM a reentrega.
 */
import type { NotificationPayload, StreamEvent } from "@carina/shared";
import { Inject, Injectable } from "@nestjs/common";
import { TenantContext } from "../../core/context/tenant-context.js";
import { TenantPrismaService } from "../../core/database/tenant-prisma.service.js";
import { NotificationsRepository } from "./notifications.repository.js";
import { NOTIFY_LOGGER, type NotifyLogger } from "./notifications.tokens.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Id vindo do evento, só para log: cortado. */
const logId = (value: string) => value.slice(0, 64);

type Outcome = { enqueued: number } | { dropped: "tenant_suspended" | "client_not_found" };

@Injectable()
export class NotificationEnqueuer {
  constructor(
    @Inject(TenantPrismaService) private readonly db: Pick<TenantPrismaService, "tx">,
    @Inject(NotificationsRepository)
    private readonly repo: Pick<NotificationsRepository, "subscribedDestinations" | "enqueue">,
    @Inject(NOTIFY_LOGGER) private readonly logger: NotifyLogger,
  ) {}

  async handle(event: StreamEvent): Promise<void> {
    if (event.type !== "notification") return;
    const ids = {
      eventId: event.eventId,
      eventType: event.kind,
      tenantId: logId(event.tenantId),
      ...(event.clientId === "" ? {} : { clientId: logId(event.clientId) }),
    };
    if (!UUID_RE.test(event.tenantId) || (event.clientId !== "" && !UUID_RE.test(event.clientId))) {
      this.logger.warn({ msg: "Notificação com id inválido descartada", ...ids });
      return;
    }
    const { tenantId, clientId } = event;

    const outcome = await TenantContext.run({ tenantId }, () =>
      this.db.tx(async (tx): Promise<Outcome> => {
        // Sob RLS o tenant só enxerga a própria linha; inexistente conta como suspenso.
        const tenant = await tx.tenant.findUnique({
          where: { id: tenantId },
          select: { suspendedAt: true },
        });
        if (tenant === null || tenant.suspendedAt !== null) return { dropped: "tenant_suspended" };

        let clientExternalId: string | null = null;
        if (clientId !== "") {
          // O lock faz a exclusão do cliente (`erase_client`) esperar esta gravação, ou esta esperar por
          // ela e não achar o cliente: nenhuma entrega cita um cliente já apagado.
          const [client] = await tx.$queryRaw<{ externalId: string }[]>`
            SELECT external_id AS "externalId" FROM client WHERE id = ${clientId}::uuid FOR KEY SHARE`;
          if (client === undefined) return { dropped: "client_not_found" };
          clientExternalId = client.externalId;
        }

        const destinations = await this.repo.subscribedDestinations(tx, event.kind);
        if (destinations.length === 0) return { enqueued: 0 };
        // O `data` já foi validado por `kind` no StreamEventSchema; o par (type, data) é o mesmo.
        const payload = {
          eventId: event.eventId,
          type: event.kind,
          occurredAt: event.occurredAt,
          clientExternalId,
          data: event.data,
        } as NotificationPayload;
        const enqueued = await this.repo.enqueue(
          tx,
          destinations.map((d) => ({
            destinationId: d.id,
            eventId: event.eventId,
            eventType: event.kind,
            payload,
          })),
        );
        return { enqueued };
      }),
    );

    if ("dropped" in outcome) {
      this.logger.warn({ msg: "Notificação descartada", reason: outcome.dropped, ...ids });
    } else if (outcome.enqueued > 0) {
      this.logger.info({ msg: "Notificação enfileirada", deliveries: outcome.enqueued, ...ids });
    }
  }
}
