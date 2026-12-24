/**
 * Exclusão dos dados de um cliente final (LGPD). Tudo acontece em `erase_client` (SECURITY DEFINER,
 * migrations/0018), numa transação: a trilha de auditoria é append-only para o carina_app, e só essa
 * função apaga o texto dela, sempre junto do cliente. O tenant vem do `app.tenant_id` fixado pelo
 * `tx`; o cliente de outro tenant é NotFoundError (404), igual a um inexistente.
 */
import type { ClientErasure } from "@carina/shared";
import { Inject, Injectable, Logger } from "@nestjs/common";
import { TenantContext } from "../../core/context/tenant-context.js";
import { TenantPrismaService } from "../../core/database/tenant-prisma.service.js";
import { ClientBusyError, NotFoundError } from "../../core/errors/domain-errors.js";
import { ClientsService } from "../tenancy/clients.service.js";

@Injectable()
export class ErasureService {
  private readonly logger = new Logger(ErasureService.name);

  constructor(
    @Inject(ClientsService) private readonly clients: ClientsService,
    @Inject(TenantPrismaService) private readonly db: TenantPrismaService,
  ) {}

  async erase(externalId: string): Promise<ClientErasure> {
    const { tenantId, keyId } = TenantContext.current();
    const { id } = await this.clients.resolve(externalId);
    const erasedAt = await this.db.tx(async (tx) => {
      const [row] = await tx.$queryRaw<{ outcome: string }[]>`
        SELECT erase_client(${id}::uuid, ${keyId ?? null}::uuid) AS outcome`;
      if (row?.outcome === "executing") {
        throw new ClientBusyError(
          "Há uma ação deste cliente em execução; tente de novo em instantes",
        );
      }
      if (row?.outcome !== "erased") throw new NotFoundError("Cliente não encontrado");
      const record = await tx.clientErasure.findUniqueOrThrow({
        where: { tenantId_clientId: { tenantId, clientId: id } },
        select: { erasedAt: true },
      });
      return record.erasedAt;
    });
    this.logger.log({ msg: "Dados do cliente apagados", tenantId, clientId: id, keyId });
    return { id, erasedAt: erasedAt.toISOString() };
  }
}
