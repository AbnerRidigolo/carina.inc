/**
 * Envio das notificações (spec §4.7), no worker, a cada `NOTIFY_TICK_MS`:
 *   1. lock global no Redis (`notify:tick`, com heartbeat): outra réplica com o lock → volta pulada;
 *   2. `purgeOld` (entregas de mais de 30 dias, de todos os tenants), uma vez por volta, fora de
 *      contexto de tenant;
 *   3. tenants por `dueTenantIds()` (SECURITY DEFINER; ignora os suspensos), em ordem SORTEADA a
 *      cada volta, cada um sob `TenantContext.run` (RLS): `expireStale` (`pending` de mais de 24 h →
 *      `failed/expired`, sem envio) e `claimDue` da parte justa do teto (ceil(100 / N tenants), no
 *      máximo 20), CONFIRMADO antes de enviar (a posse de 5 min protege a entrega se o worker morrer
 *      no meio);
 *   4. todas as entregas reivindicadas, de todos os tenants e intercaladas, passam por UM pool de 5
 *      envios simultâneos (no máximo 100 por volta): um destino lento ou fora do ar ocupa só os
 *      envios das entregas dele, e os outros tenants seguem pelos demais. Destino desligado →
 *      `failed/destination_disabled` sem envio; senão o alvo é montado (o segredo do webhook só é
 *      aberto aqui, na hora do envio) e o canal manda. `sent` → `sent`; `retry` → `pending` na
 *      próxima espera da escada (1 min, 5 min, 30 min, 2 h) ou `failed` na 5ª tentativa; `fail` →
 *      `failed`. O `complete` leva o `attempts` da reivindicação (fencing).
 * WhatsApp custa por mensagem: antes de cada envio contam-se as enviadas do destino nas últimas 24 h;
 * no limite (`WHATSAPP_DAILY_LIMIT`) → `failed/daily_limit`, sem nova tentativa. A contagem não é
 * serializada com os envios simultâneos: pode passar do limite em até 4 mensagens.
 * Uma exceção do canal conta como `retry/network` (logada só com ids e o tipo do erro); um destino
 * ou tenant que falha é logado e não impede os demais; lock perdido (conferido antes de cada
 * reivindicação e de cada envio) aborta a volta.
 *
 * Também consome o stream `notifications` (grupo `notify`, `startId: "$"`) com o
 * NotificationEnqueuer, que grava as entregas.
 *
 * Ciclo de vida como o AopJob: timer `unref` e consumidor só com WORKERS_ENABLED !== "false"; `stop`
 * (no `onModuleDestroy`/`beforeApplicationShutdown`) para os dois e espera o que está em andamento.
 * Logs só com ids, tipos, códigos e o host do webhook: nunca URL completa, e-mails, número,
 * segredo ou payload. `provider_auth` e `template_rejected` saem como erro (quem opera precisa agir).
 */
import { hostname } from "node:os";
import type { DeliveryErrorCode } from "@carina/shared";
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from "@nestjs/common";
import { ENV } from "../../core/config/config.module.js";
import type { Env } from "../../core/config/env.js";
import { TenantContext } from "../../core/context/tenant-context.js";
import { TenantPrismaService } from "../../core/database/tenant-prisma.service.js";
import { type LockHandle, LockLostError, LockService } from "../../core/redis/lock.service.js";
import { StreamsService } from "../../core/redis/streams.service.js";
import { errorFields } from "../imports/import.worker.js";
import { CLOCK, type Clock } from "../limits/clock.js";
import type { ChannelTarget, SendResult } from "./channels/channel.js";
import { NotificationEnqueuer } from "./notification-enqueuer.js";
import {
  type ClaimedDelivery,
  type DeliveryResult,
  NotificationsRepository,
} from "./notifications.repository.js";
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_SECRET_BOX,
  NOTIFY_LOGGER,
  type NotificationChannels,
  type NotifyLogger,
} from "./notifications.tokens.js";
import { nextAttemptDelayMs } from "./retry-policy.js";
import type { SecretBox } from "./secret-box.js";

export const NOTIFY_LOCK_KEY = "notify:tick";
export const NOTIFY_STREAM = "notifications";
export const NOTIFY_GROUP = "notify";
/** Máximo de entregas reivindicadas por tenant em cada volta (a parte justa pode ser menor). */
export const NOTIFY_CLAIM_PER_TENANT = 20;
/**
 * Posse de uma entrega reivindicada. Cobre a volta inteira no pior caso do webhook: 100 entregas
 * em 5 envios simultâneos de até 10 s cada = 200 s.
 */
export const NOTIFY_LEASE_MS = 300_000;
/** Envios simultâneos. */
export const NOTIFY_CONCURRENCY = 5;
/** Janela do limite de mensagens de WhatsApp por destino. */
const WHATSAPP_LIMIT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Falhas da configuração da CARINA na Meta (token, template), não do tenant. */
const OPERATOR_ERRORS: ReadonlySet<DeliveryErrorCode> = new Set([
  "provider_auth",
  "template_rejected",
]);
/** Teto de entregas por volta (somando os tenants). */
export const NOTIFY_MAX_PER_TICK = 100;
/** TTL do lock; o heartbeat do LockService o renova enquanto a volta roda. */
const LOCK_TTL_MS = 2 * 60_000;
const RESTART_DELAY_MS = 1000;

export type NotificationJobEnv = Pick<
  Env,
  "WORKERS_ENABLED" | "NOTIFY_TICK_MS" | "WHATSAPP_DAILY_LIMIT"
>;

export interface NotificationTick {
  sent: number;
  /** voltaram para `pending` (nova tentativa agendada) */
  retried: number;
  /** viraram `failed` (inclusive destino desligado e tentativas esgotadas) */
  failed: number;
  /** `pending` de mais de 24 h → `failed/expired` */
  expired: number;
}

type Outcome = "sent" | "retried" | "failed" | "lost";

/** Cópia embaralhada (Fisher–Yates): a ordem dos tenants muda a cada volta. */
function shuffled<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const a = out[i] as T;
    out[i] = out[j] as T;
    out[j] = a;
  }
  return out;
}

/** Fila única intercalando os tenants: 1º de cada um, depois o 2º de cada um, e assim por diante. */
function interleaved(
  groups: readonly { tenantId: string; claimed: readonly ClaimedDelivery[] }[],
): { tenantId: string; delivery: ClaimedDelivery }[] {
  const out: { tenantId: string; delivery: ClaimedDelivery }[] = [];
  const longest = Math.max(0, ...groups.map((g) => g.claimed.length));
  for (let i = 0; i < longest; i++) {
    for (const g of groups) {
      const delivery = g.claimed[i];
      if (delivery !== undefined) out.push({ tenantId: g.tenantId, delivery });
    }
  }
  return out;
}

/** Só o host do webhook vai para log (nunca caminho, query ou credencial). */
function hostOf(url: string | null): string | undefined {
  if (url === null) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

@Injectable()
export class NotificationJob
  implements OnApplicationBootstrap, OnModuleDestroy, BeforeApplicationShutdown
{
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<unknown> | undefined;
  private abort: AbortController | undefined;
  private loop: Promise<void> | undefined;

  constructor(
    @Inject(ENV) private readonly env: NotificationJobEnv,
    @Inject(TenantPrismaService) private readonly db: Pick<TenantPrismaService, "tx">,
    @Inject(NotificationsRepository)
    private readonly repo: Pick<
      NotificationsRepository,
      "dueTenantIds" | "expireStale" | "claimDue" | "complete" | "purgeOld" | "sentSince"
    >,
    @Inject(NotificationEnqueuer) private readonly enqueuer: Pick<NotificationEnqueuer, "handle">,
    @Inject(NOTIFICATION_CHANNELS) private readonly channels: NotificationChannels,
    @Inject(NOTIFICATION_SECRET_BOX) private readonly box: Pick<SecretBox, "open">,
    @Inject(StreamsService) private readonly streams: Pick<StreamsService, "consume">,
    @Inject(LockService) private readonly locks: Pick<LockService, "acquire">,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(NOTIFY_LOGGER) private readonly logger: NotifyLogger,
  ) {}

  /** O timer e o consumidor estão ligados. */
  get running(): boolean {
    return this.timer !== undefined;
  }

  onApplicationBootstrap(): void {
    if (this.env.WORKERS_ENABLED === "false") return;
    this.start();
  }

  async onModuleDestroy(): Promise<void> {
    await this.stop();
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  /** Liga o timer dos envios e o consumidor do stream (idempotente). */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.inflight) return; // volta anterior ainda rodando
      const tick = this.runOnce()
        .catch((err: unknown) => {
          this.logger.error({ msg: "Volta de envio das notificações falhou", ...errorFields(err) });
        })
        .finally(() => {
          if (this.inflight === tick) this.inflight = undefined;
        });
      this.inflight = tick;
    }, this.env.NOTIFY_TICK_MS);
    this.timer.unref();
    const abort = new AbortController();
    this.abort = abort;
    this.loop = this.consumeUntilAborted(abort.signal);
  }

  /** Para o timer e o consumidor e espera o que está em andamento (idempotente). */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.abort?.abort();
    await Promise.all([this.inflight, this.loop]);
    this.abort = undefined;
    this.loop = undefined;
  }

  /**
   * Uma volta de envio (também chamada direto pelos testes).
   *
   * @internal `onlyTenants` existe só para os testes (o banco é compartilhado).
   */
  async runOnce(opts: { onlyTenants?: readonly string[] } = {}): Promise<NotificationTick> {
    const tick: NotificationTick = { sent: 0, retried: 0, failed: 0, expired: 0 };
    const lock = await this.locks.acquire(NOTIFY_LOCK_KEY, LOCK_TTL_MS);
    if (!lock) return tick;
    try {
      const now = new Date(this.clock());
      try {
        const purged = await this.repo.purgeOld(now);
        if (purged > 0) this.logger.info({ msg: "Entregas antigas apagadas", purged });
      } catch (err) {
        this.logger.error({ msg: "Falha ao apagar entregas antigas", ...errorFields(err) });
      }

      const only = opts.onlyTenants?.map((id) => id.toLowerCase());
      const found = await this.repo.dueTenantIds();
      const tenantIds = shuffled(
        only ? found.filter((id) => only.includes(id.toLowerCase())) : found,
      );
      // Parte justa do teto: com N tenants vencidos, cada um reivindica até ceil(100 / N) (no
      // máximo 20). A ordem é sorteada a cada volta, então, com mais de 100 tenants, quem fica de
      // fora numa volta não fica sempre.
      const share = Math.min(
        NOTIFY_CLAIM_PER_TENANT,
        Math.ceil(NOTIFY_MAX_PER_TICK / Math.max(1, tenantIds.length)),
      );
      const claimedByTenant: { tenantId: string; claimed: ClaimedDelivery[] }[] = [];
      let budget = NOTIFY_MAX_PER_TICK;
      for (const tenantId of tenantIds) {
        if (budget <= 0) break;
        await lock.assertHeld(); // perdeu o lock: aborta a volta (LockLostError)
        try {
          const claimed = await TenantContext.run({ tenantId }, async () => {
            tick.expired += await this.db.tx((tx) => this.repo.expireStale(tx, now));
            return this.db.tx((tx) =>
              this.repo.claimDue(tx, now, Math.min(share, budget), NOTIFY_LEASE_MS),
            );
          });
          budget -= claimed.length;
          if (claimed.length > 0) claimedByTenant.push({ tenantId, claimed });
        } catch (err) {
          if (err instanceof LockLostError) throw err;
          this.logger.error({
            msg: "Reivindicação das notificações falhou para o tenant",
            ...errorFields(err),
            tenantId,
          });
        }
      }
      await this.deliverAll(interleaved(claimedByTenant), lock, tick);
      if (tick.sent + tick.retried + tick.failed + tick.expired > 0) {
        this.logger.info({ msg: "Volta de envio das notificações", ...tick });
      }
      return tick;
    } finally {
      await lock.release().catch(() => undefined);
    }
  }

  /**
   * Envia TODAS as entregas reivindicadas na volta por um único pool de `NOTIFY_CONCURRENCY`
   * envios, com os tenants intercalados: um destino lento ocupa no máximo um envio por vez de cada
   * entrega dele, e os outros tenants seguem pelos demais. Cada envio roda sob o próprio
   * `TenantContext.run`. O lock é conferido antes de cada envio: perdido, nenhum envio novo começa,
   * os que já estão em andamento terminam e a volta lança `LockLostError`.
   */
  private async deliverAll(
    queue: readonly { tenantId: string; delivery: ClaimedDelivery }[],
    lock: Pick<LockHandle, "assertHeld">,
    tick: NotificationTick,
  ): Promise<void> {
    if (queue.length === 0) return;
    let next = 0;
    let lost: unknown;
    const worker = async () => {
      while (lost === undefined && next < queue.length) {
        const item = queue[next++];
        if (item === undefined) break;
        try {
          await lock.assertHeld();
        } catch (err) {
          lost ??= err;
          break;
        }
        const outcome = await TenantContext.run({ tenantId: item.tenantId }, () =>
          this.deliverOne(item.tenantId, item.delivery),
        );
        if (outcome !== "lost") tick[outcome]++;
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(NOTIFY_CONCURRENCY, queue.length) }, () => worker()),
    );
    if (lost !== undefined) throw lost;
  }

  /** Uma entrega: decide, envia e grava. Nunca lança (falha é logada e vira `lost`). */
  private async deliverOne(tenantId: string, d: ClaimedDelivery): Promise<Outcome> {
    const ids = {
      tenantId,
      deliveryId: d.id,
      eventId: d.eventId,
      eventType: d.eventType,
      kind: d.kind,
      ...(d.kind === "webhook" ? { host: hostOf(d.url) } : {}),
    };
    let result: DeliveryResult;
    let providerCode: number | undefined;
    if (!d.enabled) {
      result = { status: "failed", lastError: "destination_disabled" };
    } else {
      const target = this.targetOf(d);
      let sent: SendResult;
      try {
        if (target === null) sent = { outcome: "fail", error: "config_missing" };
        else if (await this.overDailyLimit(d)) sent = { outcome: "fail", error: "daily_limit" };
        else sent = await this.send(target, d, ids);
      } catch (err) {
        // A contagem falhou (banco): nada foi enviado; a entrega volta quando a posse vencer.
        this.logger.error({
          msg: "Falha ao conferir o limite diário",
          ...errorFields(err),
          ...ids,
        });
        return "lost";
      }
      providerCode = sent.providerCode;
      result = this.resultOf(d.attempts, sent);
    }

    try {
      const done = await this.db.tx((tx) => this.repo.complete(tx, d.id, d.attempts, result));
      if (!done) {
        this.logger.warn({ msg: "Entrega com a posse perdida; resultado descartado", ...ids });
        return "lost";
      }
    } catch (err) {
      this.logger.error({
        msg: "Falha ao gravar o resultado da entrega",
        ...errorFields(err),
        ...ids,
      });
      return "lost";
    }

    if (result.status !== "sent") {
      const fields = {
        ...ids,
        status: result.status,
        attempts: d.attempts,
        code: result.lastError,
        ...(result.lastStatusCode === undefined ? {} : { statusCode: result.lastStatusCode }),
        ...(providerCode === undefined ? {} : { providerCode }),
      };
      if (result.lastError !== undefined && OPERATOR_ERRORS.has(result.lastError)) {
        this.logger.error({ msg: "WhatsApp recusou o token ou o template da CARINA", ...fields });
      } else if (result.status === "failed") this.logger.warn({ msg: "Entrega falhou", ...fields });
      else this.logger.info({ msg: "Entrega será tentada de novo", ...fields });
    }
    return result.status === "sent" ? "sent" : result.status === "pending" ? "retried" : "failed";
  }

  /** Alvo do envio; `null` se falta configuração (ou o segredo não abre). */
  private targetOf(d: ClaimedDelivery): ChannelTarget | null {
    if (d.kind === "webhook") {
      if (d.url === null || d.secretSealed === null) return null;
      try {
        return { kind: "webhook", url: d.url, secret: this.box.open(d.secretSealed) };
      } catch {
        return null;
      }
    }
    if (d.kind === "whatsapp") {
      if (d.phone === null) return null;
      return { kind: "whatsapp", phone: d.phone, destinationName: d.destinationName };
    }
    if (d.emails === null || d.emails.length === 0) return null;
    return { kind: "email", emails: d.emails };
  }

  /** WhatsApp já no limite de mensagens do destino em 24 h corridas; `false` nos outros canais. */
  private async overDailyLimit(d: ClaimedDelivery): Promise<boolean> {
    if (d.kind !== "whatsapp") return false;
    const since = new Date(this.clock() - WHATSAPP_LIMIT_WINDOW_MS);
    const sent = await this.db.tx((tx) => this.repo.sentSince(tx, d.destinationId, since));
    return sent >= this.env.WHATSAPP_DAILY_LIMIT;
  }

  /**
   * Envia pelo canal; qualquer exceção (inclusive síncrona) vira `retry/network` e é logada só com
   * os ids da entrega e o nome/código do erro (a mensagem pode trazer URL, e-mail ou segredo).
   */
  private async send(
    target: ChannelTarget,
    d: ClaimedDelivery,
    ids: Record<string, unknown>,
  ): Promise<SendResult> {
    try {
      return await this.channels[target.kind].send(target, d.payload);
    } catch (err) {
      this.logger.error({ msg: "Canal lançou exceção no envio", ...errorFields(err), ...ids });
      return { outcome: "retry", error: "network" };
    }
  }

  /** `SendResult` → resultado gravado, com a escada de esperas de `nextAttemptDelayMs`. */
  private resultOf(attempts: number, sent: SendResult): DeliveryResult {
    const status = sent.statusCode === undefined ? {} : { lastStatusCode: sent.statusCode };
    if (sent.outcome === "sent") return { status: "sent", ...status };
    // Canal que não deu o código: sem informação melhor, conta como falha de rede.
    const lastError: DeliveryErrorCode = sent.error ?? "network";
    if (sent.outcome === "fail") return { status: "failed", lastError, ...status };
    const delay = nextAttemptDelayMs(attempts);
    if (delay === null) return { status: "failed", lastError, ...status };
    return {
      status: "pending",
      nextAttemptAt: new Date(this.clock() + delay),
      lastError,
      ...status,
    };
  }

  /** `consume` só termina sozinho quando abortado; se falhar (ex.: Redis fora), tenta de novo. */
  private async consumeUntilAborted(signal: AbortSignal): Promise<void> {
    const consumer = `${hostname()}-${process.pid.toString()}`;
    while (!signal.aborted) {
      try {
        await this.streams.consume({
          stream: NOTIFY_STREAM,
          group: NOTIFY_GROUP,
          consumer,
          startId: "$",
          handler: (e) => this.enqueuer.handle(e),
          signal,
        });
      } catch (err) {
        if (signal.aborted) break;
        this.logger.error({
          msg: "Consumo do stream notifications falhou; reiniciando",
          ...errorFields(err),
        });
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, RESTART_DELAY_MS);
          signal.addEventListener("abort", done, { once: true });
        });
      }
    }
  }
}
