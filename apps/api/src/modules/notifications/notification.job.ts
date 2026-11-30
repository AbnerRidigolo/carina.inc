/**
 * Envio das notificações (spec §4.7), no worker, a cada `NOTIFY_TICK_MS`:
 *   1. lock global no Redis (`notify:tick`, com heartbeat): outra réplica com o lock → volta pulada;
 *   2. `purgeOld` (entregas de mais de 30 dias, de todos os tenants), uma vez por volta, fora de
 *      contexto de tenant;
 *   3. tenants por `dueTenantIds()` (SECURITY DEFINER; ignora os suspensos), cada um sob
 *      `TenantContext.run` (RLS): `expireStale` (`pending` de mais de 24 h → `failed/expired`, sem
 *      envio) e `claimDue(…, 20, 120 000)`, CONFIRMADO antes de enviar (a posse de 2 min protege a
 *      entrega se o worker morrer no meio);
 *   4. cada entrega reivindicada, até 5 envios simultâneos e no máximo 100 por volta: destino
 *      desligado → `failed/destination_disabled` sem envio; senão o alvo é montado (o segredo do
 *      webhook só é aberto aqui, na hora do envio) e o canal manda. `sent` → `sent`; `retry` →
 *      `pending` na próxima espera da escada (1 min, 5 min, 30 min, 2 h) ou `failed` na 5ª
 *      tentativa; `fail` → `failed`. O `complete` leva o `attempts` da reivindicação (fencing).
 * Uma exceção do canal conta como `retry/network`; um destino ou tenant que falha é logado e não
 * impede os demais; lock perdido aborta a volta.
 *
 * Também consome o stream `notifications` (grupo `notify`, `startId: "$"`) com o
 * NotificationEnqueuer, que grava as entregas.
 *
 * Ciclo de vida como o AopJob: timer `unref` e consumidor só com WORKERS_ENABLED !== "false"; `stop`
 * (no `onModuleDestroy`/`beforeApplicationShutdown`) para os dois e espera o que está em andamento.
 * Logs só com ids, tipos, códigos e o host do webhook: nunca URL completa, e-mails, segredo ou
 * payload.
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
/** Entregas reivindicadas por tenant em cada volta. */
export const NOTIFY_CLAIM_PER_TENANT = 20;
/** Posse de uma entrega reivindicada. */
export const NOTIFY_LEASE_MS = 120_000;
/** Envios simultâneos. */
export const NOTIFY_CONCURRENCY = 5;
/** Teto de entregas por volta (somando os tenants). */
export const NOTIFY_MAX_PER_TICK = 100;
/** TTL do lock; o heartbeat do LockService o renova enquanto a volta roda. */
const LOCK_TTL_MS = 2 * 60_000;
const RESTART_DELAY_MS = 1000;

export type NotificationJobEnv = Pick<Env, "WORKERS_ENABLED" | "NOTIFY_TICK_MS">;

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
      "dueTenantIds" | "expireStale" | "claimDue" | "complete" | "purgeOld"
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
      const tenantIds = only ? found.filter((id) => only.includes(id.toLowerCase())) : found;
      let budget = NOTIFY_MAX_PER_TICK;
      for (const tenantId of tenantIds) {
        if (budget <= 0) break;
        await lock.assertHeld(); // perdeu o lock: aborta a volta (LockLostError)
        try {
          const claimed = await TenantContext.run({ tenantId }, async () => {
            tick.expired += await this.db.tx((tx) => this.repo.expireStale(tx, now));
            return this.db.tx((tx) =>
              this.repo.claimDue(
                tx,
                now,
                Math.min(NOTIFY_CLAIM_PER_TENANT, budget),
                NOTIFY_LEASE_MS,
              ),
            );
          });
          budget -= claimed.length;
          await this.deliverAll(tenantId, claimed, lock, tick);
        } catch (err) {
          if (err instanceof LockLostError) throw err;
          this.logger.error({
            msg: "Envio das notificações falhou para o tenant",
            ...errorFields(err),
            tenantId,
          });
        }
      }
      if (tick.sent + tick.retried + tick.failed + tick.expired > 0) {
        this.logger.info({ msg: "Volta de envio das notificações", ...tick });
      }
      return tick;
    } finally {
      await lock.release().catch(() => undefined);
    }
  }

  /** Envia as entregas reivindicadas do tenant, até `NOTIFY_CONCURRENCY` ao mesmo tempo. */
  private async deliverAll(
    tenantId: string,
    claimed: readonly ClaimedDelivery[],
    lock: Pick<LockHandle, "assertHeld">,
    tick: NotificationTick,
  ): Promise<void> {
    if (claimed.length === 0) return;
    await lock.assertHeld();
    let next = 0;
    const worker = async () => {
      while (next < claimed.length) {
        const delivery = claimed[next++];
        if (delivery === undefined) break;
        const outcome = await TenantContext.run({ tenantId }, () =>
          this.deliverOne(tenantId, delivery),
        );
        if (outcome !== "lost") tick[outcome]++;
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(NOTIFY_CONCURRENCY, claimed.length) }, () => worker()),
    );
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
    if (!d.enabled) {
      result = { status: "failed", lastError: "destination_disabled" };
    } else {
      const target = this.targetOf(d);
      const sent: SendResult =
        target === null ? { outcome: "fail", error: "config_missing" } : await this.send(target, d);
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
      };
      if (result.status === "failed") this.logger.warn({ msg: "Entrega falhou", ...fields });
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
    if (d.emails === null || d.emails.length === 0) return null;
    return { kind: "email", emails: d.emails };
  }

  /** Envia pelo canal; qualquer exceção (inclusive síncrona) vira `retry/network`. */
  private async send(target: ChannelTarget, d: ClaimedDelivery): Promise<SendResult> {
    const channel = target.kind === "webhook" ? this.channels.webhook : this.channels.email;
    try {
      return await channel.send(target, d.payload);
    } catch {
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
