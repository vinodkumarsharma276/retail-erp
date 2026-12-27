import type { PrismaClient } from '@prisma/client';
import { PERMISSION_GROUPS } from '@retailerp/shared-types';
import { ensureDefaultRoles } from '../../src/modules/roles/default-roles.js';

/**
 * Seeds the permission catalog and the 5 system roles (owner / admin /
 * accountant / others / employee). Idempotent — safe to re-run.
 */
export async function seedRolesAndPermissions(prisma: PrismaClient, tenantId: string) {
  // 1. Upsert all permissions from the catalog.
  const allPerms = PERMISSION_GROUPS.flatMap((g) => g.permissions);
  for (const p of allPerms) {
    await prisma.permission.upsert({
      where: { key: p.key },
      update: { module: p.module, description: p.description },
      create: { key: p.key, module: p.module, description: p.description },
    });
  }

  // 2. Put each system role back to its template.
  await ensureDefaultRoles(prisma, tenantId, { reset: true });

  const totalPerms = await prisma.permission.count();
  const totalRoles = await prisma.role.count();
  return { permissions: totalPerms, roles: totalRoles };
}
