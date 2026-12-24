/**
 * Limpeza dos Redis Streams, de hora em hora: sem ela, cada evento já processado ficaria para sempre
 * na memória do Redis, que em produção nunca descarta chave (`noeviction`).
 *
 * Apaga por idade, sem passar do que algum grupo ainda não confirmou (`StreamsService.trim`), e
 * remove os consumidores de processos que já morreram. Um grupo parado além do prazo segura o stream
 * dele e gera um aviso por volta. Como as outras limpezas: lock global no Redis, relógio pelo CLOCK,
 * `setInterval` unref só com WORKERS_ENABLED !== "false", parada esperando a volta em andamento.
 */
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from "@nestjs/common";
import { ENV } from "../../core/config/config.module.js";
import type { Env } from "../../core/config/env.js";
import { LockService } from "../../core/redis/lock.service.js";
import { STREAMS, StreamsService } from "../../core/redis/streams.service.js";
import { CLOCK, type Clock } from "../limits/clock.js";

export const STREAM_CLEANUP_INTERVAL_MS = 60 * 60_000;
export const STREAM_CLEANUP_LOCK_KEY = "streams:cleanup";

const DAY_MS = 24 * 60 * 60_000;
/** `inbox.events` só serve a quem está conectado agora; os outros dão folga a um worker parado. */
export const STREAM_RETENTION_MS = {
  "inbox.events": DAY_MS,
  notifications: 7 * DAY_MS,
  jobs: 7 * DAY_MS,
} as const satisfies Record<(typeof STREAMS)[number], number>;
/** Tempo para o operador investigar uma falha. */
export const DLQ_RETENTION_MS = 30 * DAY_MS;
export const CONSUMER_IDLE_MS = DAY_MS;
const LOCK_TTL_MS = 5 * 60_000;

export interface StreamCleanupRun {
  /** Outra réplica estava com o lock. */
  skipped: boolean;
  /** Entradas apagadas, somando os streams e as DLQs. */
  removed: number;
  /** Consumidores mortos removidos dos grupos. */
  consumers: number;
}

@Injectable()
export class StreamCleanupJob
  implements OnApplicationBootstrap, OnModuleDestroy, BeforeApplicationShutdown
{
  private readonly logger = new Logger(StreamCleanupJob.name);
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<unknown> | undefined;

  constructor(
    @Inject(ENV) private readonly env: Pick<Env, "WORKERS_ENABLED">,
    @Inject(StreamsService) private readonly streams: StreamsService,
    @Inject(LockService) private readonly locks: LockService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** O timer está ligado. */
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

  /** Liga o timer (idempotente). */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.inflight) return; // volta anterior ainda rodando
      const tick = this.runOnce()
        .catch((err: unknown) => {
          this.logger.error({
            msg: "Limpeza dos streams falhou",
            errName: err instanceof Error ? err.name : typeof err,
          });
        })
        .finally(() => {
          if (this.inflight === tick) this.inflight = undefined;
        });
      this.inflight = tick;
    }, STREAM_CLEANUP_INTERVAL_MS);
    this.timer.unref();
  }

  /** Para o timer e espera a volta em andamento (idempotente). */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.inflight;
  }

  /** Uma volta completa (também chamada direto pelos testes). */
  async runOnce(): Promise<StreamCleanupRun> {
    const lock = await this.locks.acquire(STREAM_CLEANUP_LOCK_KEY, LOCK_TTL_MS);
    if (!lock) return { skipped: true, removed: 0, consumers: 0 };
    try {
      const now = this.clock();
      let removed = 0;
      let consumers = 0;
      for (const stream of STREAMS) {
        const result = await this.streams.trim(stream, now - STREAM_RETENTION_MS[stream]);
        if (result.heldBy.length > 0) {
          this.logger.warn({
            msg: "Grupo atrasado além do prazo do stream; o que ele não processou foi mantido",
            stream,
            groups: result.heldBy,
          });
        }
        removed += result.removed;
        removed += (await this.streams.trim(`${stream}.dlq`, now - DLQ_RETENTION_MS)).removed;
        consumers += await this.streams.removeIdleConsumers(stream, CONSUMER_IDLE_MS);
      }
      if (removed > 0 || consumers > 0) {
        this.logger.log({ msg: "Streams limpos", removed, consumers });
      }
      return { skipped: false, removed, consumers };
    } finally {
      await lock.release().catch(() => undefined);
    }
  }
}
