/**
 * SQL das notificações (spec §4.3, §4.7, tabelas `notification_destination` e
 * `notification_delivery` das migrações 0012 e 0017). Tudo sob RLS por tenant: cada método (menos
 * `dueTenantIds`) recebe a `tx` aberta por `TenantPrismaService.tx` com o tenant fixado (o
 * repositório não guarda estado nem abre transação).
 *
 * - `createDestination`: serializa as criações do tenant com `pg_advisory_xact_lock` e conta na
 *   mesma transação (limite de `DESTINATION_MAX_PER_TENANT`, ligados ou não), como o builder;
 * - id malformado → `null`/`false`/página vazia sem consultar (nunca 500 por cast de uuid);
 * - o segredo do webhook entra e sai SÓ selado (a cifra é do `createSecretBox`, fora daqui), e só
 *   por `getDestinationSecret`/`claimDue`: o `Destination` devolvido nunca o carrega;
 * - `enqueue`: `ON CONFLICT (destination_id, event_id) DO NOTHING` (reentrega do stream não duplica);
 * - `claimDue`: `FOR UPDATE SKIP LOCKED` nas pendentes vencidas, `attempts + 1` e posse até
 *   `now + leaseMs` (se o worker morrer, outra volta reivindica depois da posse);
 * - `complete`: só muda entrega ainda `pending` E com o `attempts` da reivindicação de quem chama
 *   (fencing: um worker cuja posse venceu e foi reivindicada por outro não sobrescreve nada);
 * - `dueTenantIds` e `purgeOld`: únicos pontos sem tenant fixado, via funções SECURITY DEFINER
 *   (`notification_due_tenant_ids()` devolve só ids; `notification_purge_old()` só a contagem e,
 *   desde a migração 0013, nunca apaga entrega de 30 dias ou menos, qualquer que seja o corte).
 */
import type {
  DeliveryErrorCode,
  DeliveryPage,
  Delivery,
  Destination,
  DestinationPatch,
  NotificationDeliveryType,
  NotificationKind,
  NotificationPayload,
} from "@carina/shared";
import { Inject, Injectable } from "@nestjs/common";
import { TenantContext } from "../../core/context/tenant-context.js";
import { TenantPrismaService } from "../../core/database/tenant-prisma.service.js";
import { ValidationError } from "../../core/errors/domain-errors.js";
import { Prisma } from "../../generated/prisma/client.js";
import { decodeCursor, encodeCursor } from "../monitor/monitor.repository.js";

type Tx = Prisma.TransactionClient;

/** Destinos por tenant (ligados ou não). Decisão nossa (spec §4.3). */
export const DESTINATION_MAX_PER_TENANT = 10;
/** `pending` mais velha que isto (desde a criação) vira `failed/expired` sem envio. */
export const DELIVERY_EXPIRY_MS = 24 * 60 * 60 * 1000;
/** Entregas mais velhas que isto são apagadas. */
export const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Destino a gravar; a entrada já vem validada pelo `DestinationCreateSchema`. */
export interface NewDestination {
  kind: Destination["kind"];
  name: string;
  /** só webhook */
  url?: string;
  /** só webhook: o segredo já selado por `createSecretBox` */
  secretSealed?: string;
  /** só email */
  emails?: string[];
  /** só whatsapp: E.164, com o opt-in declarado pelo tenant (o banco grava quando) */
  phone?: string;
  events: NotificationKind[];
}

/** Entrega a enfileirar (uma por destino assinante). */
export interface NewDelivery {
  destinationId: string;
  eventId: string;
  eventType: NotificationDeliveryType;
  payload: NotificationPayload;
}

/** Entrega reivindicada pelo job, com o necessário do destino para enviar. */
export interface ClaimedDelivery {
  id: string;
  destinationId: string;
  destinationName: string;
  eventId: string;
  eventType: NotificationDeliveryType;
  payload: NotificationPayload;
  /** já com a tentativa atual contada */
  attempts: number;
  createdAt: Date;
  kind: Destination["kind"];
  url: string | null;
  secretSealed: string | null;
  emails: string[] | null;
  phone: string | null;
  enabled: boolean;
}

/** Resultado de uma tentativa; `failed` exige o código (o banco também: CHECK de 0012). */
export type DeliveryResult =
  | { status: "sent"; lastStatusCode?: number }
  | {
      status: "pending";
      /** quando tentar de novo (sem ele, fica o fim da posse) */
      nextAttemptAt?: Date;
      lastError?: DeliveryErrorCode;
      lastStatusCode?: number;
    }
  | { status: "failed"; lastError: DeliveryErrorCode; lastStatusCode?: number };

export interface DeliveryQuery {
  destinationId?: string;
  status?: Delivery["status"];
  cursor?: string;
  limit: number;
}

interface DestinationRow {
  id: string;
  kind: Destination["kind"];
  name: string;
  url: string | null;
  emails: string[] | null;
  phone: string | null;
  events: NotificationKind[];
  enabled: boolean;
  created_at: Date;
}

interface DeliveryRow {
  id: string;
  destination_id: string;
  event_id: string;
  event_type: NotificationDeliveryType;
  status: Delivery["status"];
  attempts: number;
  last_error: DeliveryErrorCode | null;
  last_status_code: number | null;
  created_at: Date;
  sent_at: Date | null;
  /** `created_at` em UTC com microssegundos, para o cursor (Date só guarda milissegundos) */
  created_at_us: string;
}

interface ClaimedRow {
  id: string;
  destination_id: string;
  destination_name: string;
  event_id: string;
  event_type: NotificationDeliveryType;
  payload: NotificationPayload;
  attempts: number;
  created_at: Date;
  kind: Destination["kind"];
  url: string | null;
  secret_ciphertext: string | null;
  emails: string[] | null;
  phone: string | null;
  enabled: boolean;
}

const DESTINATION_COLUMNS = Prisma.sql`
  id::text, kind, name, url, emails, phone, events, enabled, created_at`;

const DELIVERY_COLUMNS = Prisma.sql`
  id::text, destination_id::text, event_id::text, event_type, status, attempts, last_error,
  last_status_code, created_at, sent_at,
  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_us`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toDestination(row: DestinationRow): Destination {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    url: row.url,
    emails: row.emails,
    phone: row.phone,
    events: row.events,
    enabled: row.enabled,
    createdAt: row.created_at.toISOString(),
  };
}

function toDelivery(row: DeliveryRow): Delivery {
  return {
    id: row.id,
    destinationId: row.destination_id,
    eventId: row.event_id,
    eventType: row.event_type,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    lastStatusCode: row.last_status_code,
    createdAt: row.created_at.toISOString(),
    sentAt: row.sent_at === null ? null : row.sent_at.toISOString(),
  };
}

function toClaimed(row: ClaimedRow): ClaimedDelivery {
  return {
    id: row.id,
    destinationId: row.destination_id,
    destinationName: row.destination_name,
    eventId: row.event_id,
    eventType: row.event_type,
    payload: row.payload,
    attempts: row.attempts,
    createdAt: row.created_at,
    kind: row.kind,
    url: row.url,
    secretSealed: row.secret_ciphertext,
    emails: row.emails,
    phone: row.phone,
    enabled: row.enabled,
  };
}

@Injectable()
export class NotificationsRepository {
  constructor(@Inject(TenantPrismaService) private readonly db: TenantPrismaService) {}

  /** Tenants não suspensos com entrega `pending` vencida (só ids). */
  dueTenantIds(): Promise<string[]> {
    return this.db.notificationDueTenantIds();
  }

  /**
   * Grava o destino (ligado) no tenant fixado. Os CHECKs do banco são a última barreira do formato
   * (webhook com url e segredo, email com endereços, whatsapp com número e opt-in).
   *
   * @throws ValidationError (422) se o tenant já tem `DESTINATION_MAX_PER_TENANT` destinos.
   */
  async createDestination(tx: Tx, input: NewDestination): Promise<Destination> {
    const { tenantId } = TenantContext.current();
    // Serializa as criações do mesmo tenant até o fim da transação; em READ COMMITTED (o padrão de
    // `TenantPrismaService.tx`) a contagem abaixo enxerga o que a criação anterior confirmou. Ver
    // StrategyRepository.create: não abra esta `tx` com outro isolamento.
    await tx.$queryRaw`
      SELECT pg_advisory_xact_lock(hashtextextended(jsonb_build_array(
        'notification_destination_create', ${tenantId}::text
      )::text, 0)) IS NULL AS locked`;
    const counted = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM notification_destination WHERE tenant_id = ${tenantId}::uuid`;
    if ((counted[0]?.n ?? 0) >= DESTINATION_MAX_PER_TENANT) {
      throw new ValidationError(
        `Limite de ${String(DESTINATION_MAX_PER_TENANT)} destinos de notificação por tenant atingido`,
      );
    }
    const emails = input.emails === undefined ? null : [...input.emails];
    const rows = await tx.$queryRaw<DestinationRow[]>`
      INSERT INTO notification_destination
        (tenant_id, kind, name, url, secret_ciphertext, emails, phone, opt_in_at, events)
      VALUES (${tenantId}::uuid, ${input.kind}, ${input.name}, ${input.url ?? null},
              ${input.secretSealed ?? null}, ${emails}::text[], ${input.phone ?? null},
              CASE WHEN ${input.kind}::text = 'whatsapp' THEN now() END,
              ${[...input.events]}::text[])
      RETURNING ${DESTINATION_COLUMNS}`;
    const inserted = rows[0];
    if (inserted === undefined)
      throw new Error("INSERT em notification_destination não devolveu a linha");
    return toDestination(inserted);
  }

  /** Destinos do tenant fixado, mais novos primeiro. */
  async listDestinations(tx: Tx): Promise<Destination[]> {
    const rows = await tx.$queryRaw<DestinationRow[]>`
      SELECT ${DESTINATION_COLUMNS} FROM notification_destination
       ORDER BY created_at DESC, id DESC`;
    return rows.map(toDestination);
  }

  /** Destino do tenant fixado; `null` se o id é malformado, não existe ou é de outro tenant. */
  async getDestination(tx: Tx, id: string): Promise<Destination | null> {
    if (!UUID_RE.test(id)) return null;
    const rows = await tx.$queryRaw<DestinationRow[]>`
      SELECT ${DESTINATION_COLUMNS} FROM notification_destination WHERE id = ${id}::uuid`;
    const row = rows[0];
    return row === undefined ? null : toDestination(row);
  }

  /**
   * Como `getDestination`, mas trava a linha (`FOR UPDATE`) até o fim da `tx`: serializa os
   * disparos de teste do mesmo destino (a checagem de `lastTestAt` e o `enqueue` do segundo só
   * rodam depois do COMMIT do primeiro).
   */
  async lockDestination(tx: Tx, id: string): Promise<Destination | null> {
    if (!UUID_RE.test(id)) return null;
    const rows = await tx.$queryRaw<DestinationRow[]>`
      SELECT ${DESTINATION_COLUMNS} FROM notification_destination WHERE id = ${id}::uuid
         FOR UPDATE`;
    const row = rows[0];
    return row === undefined ? null : toDestination(row);
  }

  /** Segredo SELADO do webhook; `null` como em `getDestination`, ou se o destino não é webhook. */
  async getDestinationSecret(tx: Tx, id: string): Promise<string | null> {
    if (!UUID_RE.test(id)) return null;
    const rows = await tx.$queryRaw<{ secret_ciphertext: string | null }[]>`
      SELECT secret_ciphertext FROM notification_destination WHERE id = ${id}::uuid`;
    return rows[0]?.secret_ciphertext ?? null;
  }

  /**
   * Muda `enabled`, `events` e/ou `name` (os campos ausentes ficam); URL, e-mails e número não mudam.
   * Devolve o destino atualizado, ou `null` como em `getDestination`.
   */
  async patchDestination(tx: Tx, id: string, patch: DestinationPatch): Promise<Destination | null> {
    if (!UUID_RE.test(id)) return null;
    const events = patch.events === undefined ? null : [...patch.events];
    const rows = await tx.$queryRaw<DestinationRow[]>`
      UPDATE notification_destination
         SET name = COALESCE(${patch.name ?? null}::text, name),
             events = COALESCE(${events}::text[], events),
             enabled = COALESCE(${patch.enabled ?? null}::boolean, enabled)
       WHERE id = ${id}::uuid
      RETURNING ${DESTINATION_COLUMNS}`;
    const row = rows[0];
    return row === undefined ? null : toDestination(row);
  }

  /** Remove o destino (as entregas dele vão junto, cascade); `false` se não havia. */
  async deleteDestination(tx: Tx, id: string): Promise<boolean> {
    if (!UUID_RE.test(id)) return false;
    const n = await tx.$executeRaw`DELETE FROM notification_destination WHERE id = ${id}::uuid`;
    return n > 0;
  }

  /** Troca o segredo SELADO; só webhook. `false` se não há webhook com esse id no tenant. */
  async setSecret(tx: Tx, id: string, sealed: string): Promise<boolean> {
    if (!UUID_RE.test(id)) return false;
    const n = await tx.$executeRaw`
      UPDATE notification_destination SET secret_ciphertext = ${sealed}
       WHERE id = ${id}::uuid AND kind = 'webhook'`;
    return n > 0;
  }

  /** Destinos ligados do tenant fixado que assinam `kind`. */
  async subscribedDestinations(tx: Tx, kind: NotificationKind): Promise<{ id: string }[]> {
    return tx.$queryRaw<{ id: string }[]>`
      SELECT id::text FROM notification_destination
       WHERE enabled AND ${kind} = ANY(events)
       ORDER BY created_at, id`;
  }

  /**
   * Grava uma entrega `pending` por linha, vencida já (`next_attempt_at = now()`), ignorando as que
   * já existem para o mesmo destino e evento. Devolve quantas foram gravadas. Destino de outro
   * tenant é recusado pela FK composta.
   */
  async enqueue(tx: Tx, rows: readonly NewDelivery[]): Promise<number> {
    if (rows.length === 0) return 0;
    const { tenantId } = TenantContext.current();
    const destinationIds = rows.map((r) => r.destinationId);
    const eventIds = rows.map((r) => r.eventId);
    const eventTypes = rows.map((r) => r.eventType);
    const payloads = rows.map((r) => JSON.stringify(r.payload));
    return tx.$executeRaw`
      INSERT INTO notification_delivery (tenant_id, destination_id, event_id, event_type, payload)
      SELECT ${tenantId}::uuid, u.destination_id, u.event_id, u.event_type, u.payload::jsonb
        FROM unnest(${destinationIds}::uuid[], ${eventIds}::uuid[], ${eventTypes}::text[],
                    ${payloads}::text[]) AS u(destination_id, event_id, event_type, payload)
      ON CONFLICT (destination_id, event_id) DO NOTHING`;
  }

  /** Quando foi gravado o último `ping` do destino; `null` se nunca (ou id malformado). */
  async lastTestAt(tx: Tx, destinationId: string): Promise<Date | null> {
    if (!UUID_RE.test(destinationId)) return null;
    const rows = await tx.$queryRaw<{ at: Date | null }[]>`
      SELECT max(created_at) AS at FROM notification_delivery
       WHERE destination_id = ${destinationId}::uuid AND event_type = 'ping'`;
    return rows[0]?.at ?? null;
  }

  /**
   * Reivindica até `limit` entregas `pending` vencidas em `now` (mais antigas primeiro), pulando as
   * travadas por outra transação: conta a tentativa e grava a posse até `now + leaseMs`. Quem chama
   * faz COMMIT antes de enviar (spec §4.7). Devolve, com cada entrega, o destino necessário para o
   * envio (inclusive `enabled`: o chamador decide sobre destino desligado).
   */
  async claimDue(tx: Tx, now: Date, limit: number, leaseMs: number): Promise<ClaimedDelivery[]> {
    const at = now.toISOString();
    const rows = await tx.$queryRaw<ClaimedRow[]>`
      WITH due AS (
        SELECT id FROM notification_delivery
         WHERE status = 'pending' AND next_attempt_at <= ${at}::timestamptz
         ORDER BY next_attempt_at, id
         LIMIT ${limit}
         FOR UPDATE SKIP LOCKED
      )
      UPDATE notification_delivery d
         SET attempts = d.attempts + 1,
             next_attempt_at = ${at}::timestamptz + make_interval(secs => ${leaseMs / 1000})
        FROM due, notification_destination n
       WHERE d.id = due.id AND n.tenant_id = d.tenant_id AND n.id = d.destination_id
      RETURNING d.id::text, d.destination_id::text, n.name AS destination_name, d.event_id::text, d.event_type, d.payload, d.attempts, d.created_at,
                n.kind, n.url, n.secret_ciphertext, n.emails, n.phone, n.enabled`;
    return rows.map(toClaimed);
  }

  /**
   * Grava o resultado de uma tentativa. `sent` marca `sent_at`; `pending` reagenda para
   * `nextAttemptAt`; `failed` exige `lastError`. `attempts` é o valor devolvido por `claimDue` para
   * esta posse: só muda entrega ainda `pending` com esse mesmo `attempts`, então quem perdeu a posse
   * (venceu e outro reivindicou, incrementando `attempts`) não sobrescreve nada. Devolve `false` se
   * nada mudou (posse perdida, já concluída, de outro tenant ou id malformado).
   */
  async complete(tx: Tx, id: string, attempts: number, result: DeliveryResult): Promise<boolean> {
    if (!UUID_RE.test(id)) return false;
    const next = result.status === "pending" ? (result.nextAttemptAt?.toISOString() ?? null) : null;
    const lastError = result.status === "sent" ? null : (result.lastError ?? null);
    const n = await tx.$executeRaw`
      UPDATE notification_delivery
         SET status = ${result.status},
             next_attempt_at = COALESCE(${next}::timestamptz, next_attempt_at),
             last_error = ${lastError},
             last_status_code = ${result.lastStatusCode ?? null}::int,
             sent_at = CASE WHEN ${result.status}::text = 'sent' THEN now() END
       WHERE id = ${id}::uuid AND status = 'pending' AND attempts = ${attempts}::int`;
    return n > 0;
  }

  /** Entregas `sent` do destino depois de `since` (limite diário do WhatsApp). */
  async sentSince(tx: Tx, destinationId: string, since: Date): Promise<number> {
    const rows = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM notification_delivery
       WHERE destination_id = ${destinationId}::uuid AND status = 'sent'
         AND sent_at > ${since.toISOString()}::timestamptz`;
    return rows[0]?.n ?? 0;
  }

  /** `pending` criada há mais de 24 h (em `now`) → `failed/expired`. Devolve quantas. */
  async expireStale(tx: Tx, now: Date): Promise<number> {
    const before = new Date(now.getTime() - DELIVERY_EXPIRY_MS).toISOString();
    return tx.$executeRaw`
      UPDATE notification_delivery SET status = 'failed', last_error = 'expired'
       WHERE status = 'pending' AND created_at < ${before}::timestamptz`;
  }

  /**
   * Apaga as entregas criadas há mais de 30 dias (em `now`) de TODOS os tenants, inclusive
   * suspensos e os sem pendente (que `dueTenantIds` não lista). Chamado fora de contexto de tenant,
   * via `notification_purge_old()`. Devolve quantas.
   */
  purgeOld(now: Date): Promise<number> {
    return this.db.notificationPurgeOld(new Date(now.getTime() - DELIVERY_RETENTION_MS));
  }

  /**
   * Entregas do tenant fixado, mais novas primeiro, keyset por `(created_at, id)`, com filtro
   * opcional por destino e status. `cursor` é o `nextCursor` da página anterior (inválido →
   * ValidationError); pede `limit + 1` para saber se há próxima. Destino malformado → página vazia.
   */
  async listDeliveries(tx: Tx, query: DeliveryQuery): Promise<DeliveryPage> {
    const after = query.cursor === undefined ? null : decodeCursor(query.cursor);
    const { destinationId, status, limit } = query;
    if (destinationId !== undefined && !UUID_RE.test(destinationId)) {
      return { items: [], nextCursor: null };
    }
    const conditions = [
      destinationId === undefined ? null : Prisma.sql`destination_id = ${destinationId}::uuid`,
      status === undefined ? null : Prisma.sql`status = ${status}`,
      after === null
        ? null
        : Prisma.sql`(created_at, id) < (${after.createdAtUs}::timestamptz, ${after.id}::uuid)`,
    ].filter((c): c is Prisma.Sql => c !== null);
    const where =
      conditions.length === 0
        ? Prisma.empty
        : Prisma.sql`WHERE ${Prisma.join(conditions, " AND ")}`;
    const rows = await tx.$queryRaw<DeliveryRow[]>`
      SELECT ${DELIVERY_COLUMNS} FROM notification_delivery ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT ${limit + 1}`;
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(toDelivery),
      nextCursor:
        rows.length > limit && last !== undefined
          ? encodeCursor(last.created_at_us, last.id)
          : null,
    };
  }
}
