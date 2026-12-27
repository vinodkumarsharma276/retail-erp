import type { Prisma } from '@prisma/client';
import { ALL_PERMISSIONS, SYSTEM_ROLES } from '@retailerp/shared-types';

/**
 * Gives a business the standard roles (Owner, Admin, Accountant, Others,
 * Employee) with their default permissions, and returns their IDs by code.
 * Used when a business is onboarded and by the seeds.
 *
 * A role that is already there is left as it is, since its owner may have
 * changed it; `reset` puts it back to the defaults instead.
 */
export async function ensureDefaultRoles(
  db: Prisma.TransactionClient,
  tenantId: string,
  { reset = false }: { reset?: boolean } = {},
): Promise<Record<string, string>> {
  await db.permission.createMany({ data: ALL_PERMISSIONS, skipDuplicates: true });
  const permissionId = new Map(
    (await db.permission.findMany({ select: { id: true, key: true } })).map((p) => [p.key, p.id]),
  );

  const roleIds: Record<string, string> = {};
  for (const { code, name, description, permissions } of SYSTEM_ROLES) {
    const where = { tenantId_code: { tenantId, code } };
    const existing = await db.role.findUnique({ where, select: { id: true } });
    if (existing && !reset) {
      roleIds[code] = existing.id;
      continue;
    }
    const standard = { name, description, isSystem: true, isActive: true };
    const role = await db.role.upsert({ where, update: standard, create: { tenantId, code, ...standard } });
    await db.rolePermission.deleteMany({ where: { roleId: role.id, tenantId } });
    await db.rolePermission.createMany({
      data: permissions.map((key) => ({ tenantId, roleId: role.id, permissionId: permissionId.get(key)! })),
      skipDuplicates: true,
    });
    roleIds[code] = role.id;
  }
  return roleIds;
}
