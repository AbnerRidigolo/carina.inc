import { Module } from "@nestjs/common";
import { LimitsCoreModule } from "../limits/limits-core.module.js";
import { StreamCleanupJob } from "./stream-cleanup.job.js";

/** Manutenção dos Redis Streams. StreamsService e LockService vêm do RedisModule global. */
@Module({
  imports: [LimitsCoreModule],
  providers: [StreamCleanupJob],
  exports: [StreamCleanupJob],
})
export class StreamsCoreModule {}
