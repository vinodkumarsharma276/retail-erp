import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS } from '@retailerp/shared-types';
import { prisma } from './fixtures';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Calls the real HTTP app as users of one tenant, so guards, shop scope and
 * hidden fields all apply. The tenant gets every feature; each user gets
 * exactly the permissions and shops given.
 */
export async function apiFor(app: FastifyInstance, tenantId: string, homeShopId: string) {
  await prisma.permission.createMany({ data: ALL_PERMISSION_KEYS.map((key) => ({ key, module: key.split('.')[0] })), skipDuplicates: true });
  const slug = `api-${randomUUID().slice(0, 8)}`;
  const plan = await prisma.plan.create({ data: { code: slug, name: 'All features' } });
  await prisma.planFeature.createMany({ data: ALL_FEATURE_KEYS.map((featureKey) => ({ planId: plan.id, featureKey, enabled: true })) });
  await prisma.tenant.update({ where: { id: tenantId }, data: { slug, planId: plan.id } });
  const tokens = new Map<string, string>();

  return {
    async addUser(name: string, permissions: string[], shopIds = [homeShopId]) {
      const role = await prisma.role.create({ data: { tenantId, code: name, name } });
      const rows = await prisma.permission.findMany({ where: { key: { in: permissions } }, select: { id: true } });
      await prisma.rolePermission.createMany({ data: rows.map((p) => ({ tenantId, roleId: role.id, permissionId: p.id })) });
      const user = await prisma.user.create({
        data: { tenantId, username: `${name}-${slug}`, passwordHash: 'x', fullName: name, phone: '9999999999', role: 'others', roleId: role.id },
      });
      await prisma.userShop.createMany({ data: shopIds.map((shopId, i) => ({ tenantId, userId: user.id, shopId, isPrimary: i === 0 })) });
      tokens.set(name, app.jwt.sign({ userId: user.id, username: user.username, role: 'others', tenantId, shopId: shopIds[0], isMobileOnly: false }));
      return user.id;
    },
    call: (who: string, method: Method, url: string, payload?: object, headers: Record<string, string> = {}) =>
      app.inject({ method, url, payload, headers: { 'x-tenant-slug': slug, authorization: `Bearer ${tokens.get(who)}`, ...headers } }),
  };
}
