import { z } from "zod";

/**
 * Resposta do `DELETE /api/clients/:clientId`: comprovante da exclusão. `id` é o uuid interno que o
 * cliente tinha; o código dele no tenant (externalId) deixa de existir no CARINA.
 */
export const ClientErasureSchema = z.object({ id: z.uuid(), erasedAt: z.iso.datetime() });
export type ClientErasure = z.infer<typeof ClientErasureSchema>;
