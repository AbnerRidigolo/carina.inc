/**
 * Varredura das conversas gravadas depois da exclusão, a cada 10 minutos. Um turno de chat que já
 * rodava quando o cliente foi apagado ainda pode gravar checkpoint: as tabelas `langgraph` são da
 * biblioteca e não têm FK para `client`. (As demais tabelas têm, e recusam a gravação.)
 *
 * `sweep_erased_threads` (SECURITY DEFINER, migrations/0018) apaga, de todos os tenants, as conversas
 * dos clientes excluídos nos últimos 7 dias: folga larga sobre a vida de um turno, para cobrir um
 * worker parado. Como a ImportCleanupJob: lock global no Redis por volta, relógio pelo CLOCK,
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
import { TenantPrismaService } from "../../core/database/tenant-prisma.service.js";
import { LockService } from "../../core/redis/lock.service.js";
import { CLOCK, type Clock } from "../limits/clock.js";

export const ERASURE_SWEEP_INTERVAL_MS = 10 * 60_000;
export const ERASURE_SWEEP_LOCK_KEY = "erasure:sweep";
export const ERASURE_SWEEP_WINDOW_MS = 7 * 24 * 60 * 60_000;
const LOCK_TTL_MS = 5 * 60_000;

export interface ErasureSweepRun {
  /** Outra réplica estava com o lock. */
  skipped: boolean;
  /** Linhas de checkpoint apagadas. */
  rows: number;
}

@Injectable()
export class ErasureSweepJob
  implements OnApplicationBootstrap, OnModuleDestroy, BeforeApplicationShutdown
{
  private readonly logger = new Logger(ErasureSweepJob.name);
  private timer: NodeJS.Timeout | undefined;
  private inflight: Promise<unknown> | undefined;

  constructor(
    @Inject(ENV) private readonly env: Pick<Env, "WORKERS_ENABLED">,
    @Inject(TenantPrismaService) private readonly db: TenantPrismaService,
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
            msg: "Varredura das conversas de clientes excluídos falhou",
            errName: err instanceof Error ? err.name : typeof err,
          });
        })
        .finally(() => {
          if (this.inflight === tick) this.inflight = undefined;
        });
      this.inflight = tick;
    }, ERASURE_SWEEP_INTERVAL_MS);
    this.timer.unref();
  }

  /** Para o timer e espera a volta em andamento (idempotente). */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.inflight;
  }

  /** Uma volta completa (também chamada direto pelos testes). */
  async runOnce(): Promise<ErasureSweepRun> {
    const lock = await this.locks.acquire(ERASURE_SWEEP_LOCK_KEY, LOCK_TTL_MS);
    if (!lock) return { skipped: true, rows: 0 };
    try {
      const rows = await this.db.sweepErasedThreads(
        new Date(this.clock() - ERASURE_SWEEP_WINDOW_MS),
      );
      if (rows > 0) {
        this.logger.log({ msg: "Conversas gravadas depois da exclusão apagadas", rows });
      }
      return { skipped: false, rows };
    } finally {
      await lock.release().catch(() => undefined);
    }
  }
}
