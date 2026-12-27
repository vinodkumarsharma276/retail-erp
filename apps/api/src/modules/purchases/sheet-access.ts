import type { FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../../config/database.js';
import { requirePermission } from '../../middleware/permissions.js';

/** Goods bought without a bill are kept to those answerable for them, typed in or on a sheet. */
const permissionFor = (billed: boolean) => requirePermission(billed ? 'purchases.create' : 'purchases.create_unbilled');

/** Saving, checking or importing a sheet: the permission for the kind of sheet sent. */
export async function requireSheetPermission(request: FastifyRequest, reply: FastifyReply) {
  return permissionFor((request.body as { billed?: boolean } | null)?.billed !== false)(request, reply);
}

/** A saved sheet, named by its id: the permission for the kind it was saved as. */
export async function requireDraftPermission(request: FastifyRequest, reply: FastifyReply) {
  const draft = await prisma.purchaseImportDraft.findFirst({
    where: { id: (request.params as { id: string }).id },
    select: { billed: true },
  });
  return permissionFor(draft?.billed !== false)(request, reply);
}
