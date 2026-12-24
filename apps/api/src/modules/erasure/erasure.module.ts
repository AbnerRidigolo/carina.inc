import { Module } from "@nestjs/common";
import { LimitsModule } from "../limits/limits.module.js";
import { TenancyModule } from "../tenancy/tenancy.module.js";
import { ErasureCoreModule } from "./erasure-core.module.js";
import { ErasureController } from "./erasure.controller.js";

/** `DELETE /clients/:clientId`. TenancyModule antes do LimitsModule (ordem dos guards globais). */
@Module({
  imports: [TenancyModule, LimitsModule, ErasureCoreModule],
  controllers: [ErasureController],
  exports: [ErasureCoreModule],
})
export class ErasureModule {}
