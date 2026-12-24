import { Module } from "@nestjs/common";
import { DatabaseModule } from "../../core/database/database.module.js";
import { LimitsCoreModule } from "../limits/limits-core.module.js";
import { TenancyCoreModule } from "../tenancy/tenancy-core.module.js";
import { ErasureSweepJob } from "./erasure-sweep.job.js";
import { ErasureService } from "./erasure.service.js";

/** Exclusão de clientes finais sem rotas: o serviço e a varredura (usado também pelo WorkerModule). */
@Module({
  imports: [DatabaseModule, TenancyCoreModule, LimitsCoreModule],
  providers: [ErasureService, ErasureSweepJob],
  exports: [ErasureService, ErasureSweepJob],
})
export class ErasureCoreModule {}
