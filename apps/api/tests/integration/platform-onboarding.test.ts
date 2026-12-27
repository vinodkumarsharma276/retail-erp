import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import bcrypt from 'bcryptjs';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS, effectivePermissions, FeatureKey, SYSTEM_ROLES } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { tenantsService } from '../../src/modules/platform/platform.service.js';
import { prisma } from '../helpers/fixtures';

/**
 * PO — A business added from the platform console is ready to use: it has the
 * standard roles, and its owner holds the Owner role and can work.
 */
describe('PO. Onboarding a business', () => {
  const PASSWORD = 'first-password';
  const OFF = FeatureKey.EXPENSES;
  const flags = Object.fromEntries(ALL_FEATURE_KEYS.map((key) => [key, key !== OFF]));

  let app: FastifyInstance;
  let planCode: string;
  let platformUserId: string;
  let platformToken: string;

  const platform = (method: 'POST' | 'GET', url: string, payload?: object) =>
    app.inject({ method, url: `/api/v1/platform${url}`, payload, headers: { authorization: `Bearer ${platformToken}` } });
  const login = (slug: string, password = PASSWORD) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { 'x-tenant-slug': slug }, payload: { username: 'boss', password } });
  const as = (slug: string, token: string) => (method: 'GET' | 'PUT', url: string, payload?: object) =>
    app.inject({ method, url: `/api/v1${url}`, payload, headers: { 'x-tenant-slug': slug, authorization: `Bearer ${token}` } });

  const shop = (code: string, gstNumber = '09ABCDE1234F1Z5') => ({
    code, name: `${code} shop`, gstNumber, panNumber: 'ABCDE1234F', addressLine1: '1 Road',
    city: 'Haldwani', state: 'Uttarakhand', pincode: '263139', phone: '9999999999',
  });
  const onboard = async (initialShop?: object) => {
    const slug = `new-${randomUUID().slice(0, 8)}`;
    const res = await platform('POST', '/tenants', {
      slug, name: 'New business', planCode, initialShop,
      owner: { username: 'boss', password: PASSWORD, fullName: 'The Boss', phone: '9999999999' },
    });
    expect(res.statusCode).toBe(201);
    return { slug, tenantId: res.json().data.tenant.id as string, ownerId: res.json().data.owner.id as string };
  };

  beforeAll(async () => {
    app = await buildApp();
    planCode = `po-${randomUUID().slice(0, 8)}`;
    const plan = await prisma.plan.create({ data: { code: planCode, name: 'All but expenses' } });
    await prisma.planFeature.createMany({
      data: ALL_FEATURE_KEYS.map((featureKey) => ({ planId: plan.id, featureKey, enabled: flags[featureKey] })),
    });
    const username = `ops-${randomUUID().slice(0, 8)}`;
    const ops = await prisma.platformUser.create({
      data: { username, email: `${username}@example.test`, passwordHash: await bcrypt.hash(PASSWORD, 4), fullName: 'Ops' },
    });
    platformUserId = ops.id;
    const signedIn = await app.inject({ method: 'POST', url: '/api/v1/platform/auth/login', payload: { username, password: PASSWORD } });
    platformToken = signedIn.json().data.accessToken;
  });

  afterAll(async () => {
    await app.close();
  });

  it('PO1 the owner signs in and can use everything the plan includes, and nothing it does not', async () => {
    const { slug, tenantId } = await onboard(shop('HQ'));
    const roles = await prisma.role.findMany({ where: { tenantId }, include: { rolePermissions: { include: { permission: true } } } });
    expect(new Map(roles.map((r) => [r.code, r.rolePermissions.map((p) => p.permission.key).sort()]))).toEqual(
      new Map(SYSTEM_ROLES.map((r) => [r.code, [...r.permissions].sort()])),
    );
    expect(roles.every((r) => r.isSystem && r.isActive)).toBe(true);

    const session = (await login(slug)).json().data;
    expect(new Set(session.permissions)).toEqual(effectivePermissions(ALL_PERMISSION_KEYS, flags));
    const call = as(slug, session.accessToken);
    for (const url of ['/roles', '/roles/users', '/shops', '/customers', '/products', '/purchases', '/distributors', '/sales', '/dashboard/summary']) {
      expect([url, (await call('GET', url)).statusCode]).toEqual([url, 200]);
    }
    expect((await call('GET', '/expenses')).statusCode).toBe(403);
  });

  it('PO2 without a first shop the owner is ready, and signs in once the console adds one', async () => {
    const { slug, tenantId, ownerId } = await onboard();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: ownerId }, include: { customRole: true } })).customRole?.code).toBe('owner');
    expect((await login(slug)).statusCode).toBe(403);

    const added = await platform('POST', `/tenants/${tenantId}/shops`, shop('HQ'));
    expect(added.statusCode).toBe(201);
    const call = as(slug, (await login(slug)).json().data.accessToken);
    expect((await call('GET', '/customers')).statusCode).toBe(200);

    // From then on the Owner decides who works where, themselves included.
    const second = (await platform('POST', `/tenants/${tenantId}/shops`, shop('TWO', '05ABCDE1234F1Z5'))).json().data;
    expect(await prisma.userShop.count({ where: { userId: ownerId } })).toBe(1);
    const both = [added.json().data.id, second.id];
    expect((await call('PUT', `/users/${ownerId}/assign-shops`, { shopIds: both })).statusCode).toBe(200);

    expect((await platform('POST', `/tenants/${tenantId}/shops`, shop('hq', '07ABCDE1234F1Z5'))).statusCode).toBe(409);
    expect((await platform('POST', `/tenants/${tenantId}/shops`, shop('THREE'))).statusCode).toBe(409);
    expect((await platform('POST', `/tenants/${randomUUID()}/shops`, shop('HQ'))).statusCode).toBe(404);
    expect((await platform('POST', `/tenants/${tenantId}/shops`, { ...shop('X'), gstNumber: '1' })).statusCode).toBe(400);
  });

  it('PO3 a failure part-way leaves nothing behind', async () => {
    const slug = `half-${randomUUID().slice(0, 8)}`;
    const before = await prisma.role.count();
    // An unknown operator makes the last step, the audit entry, fail.
    await expect(
      tenantsService.create({ slug, name: 'Half', planCode, initialShop: shop('HQ'), owner: { username: 'boss', password: PASSWORD, fullName: 'Boss', phone: '9' } }, randomUUID()),
    ).rejects.toThrow();
    expect(await prisma.tenant.count({ where: { slug } })).toBe(0);
    expect(await prisma.role.count()).toBe(before);
  });

  it('PO4 resetting the owner of a business added before this gives them the Owner role', async () => {
    const { slug, tenantId, ownerId } = await onboard(shop('HQ'));
    // As onboarding used to leave it, but with one role already set up by hand.
    await prisma.user.update({ where: { id: ownerId }, data: { roleId: null } });
    await prisma.role.deleteMany({ where: { tenantId, code: { not: 'accountant' } } });
    const accountant = await prisma.role.findFirstOrThrow({ where: { tenantId, code: 'accountant' } });
    await prisma.rolePermission.deleteMany({ where: { roleId: accountant.id } });

    const reset = (await platform('POST', `/tenants/${tenantId}/reset-owner-password`)).json().data;
    const session = (await login(slug, reset.temporaryPassword)).json().data;
    expect((await as(slug, session.accessToken)('GET', '/customers')).statusCode).toBe(200);
    expect(await prisma.role.count({ where: { tenantId } })).toBe(SYSTEM_ROLES.length);
    expect(await prisma.rolePermission.count({ where: { roleId: accountant.id } })).toBe(0);
  });
});
