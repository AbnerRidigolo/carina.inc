import type { ClientErasure } from "@carina/shared";
import { Controller, Delete, Inject, Param } from "@nestjs/common";
import { RequireScopes } from "../tenancy/scopes.decorator.js";
import { ErasureService } from "./erasure.service.js";

@Controller("clients")
export class ErasureController {
  constructor(@Inject(ErasureService) private readonly erasure: ErasureService) {}

  /** Apaga, sem volta, os dados do cliente final (`clientId` = externalId do tenant). */
  @Delete(":clientId")
  @RequireScopes("admin")
  erase(@Param("clientId") clientId: string): Promise<ClientErasure> {
    return this.erasure.erase(clientId);
  }
}
