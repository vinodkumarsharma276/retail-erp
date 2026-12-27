import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import bcrypt from 'bcryptjs';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS, SYSTEM_ROLES } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { invalidatePermissionCache } from '../../src/middleware/permissions.js';
import { prisma } from '../helpers/fixtures';

/**
 * OP — Only an Owner can manage Owner accounts or hand out Owner-level
 * permissions, and a business always keeps one active Owner.
 *
 * `manager` is an Admin the Owner has also trusted with roles and per-user
 * exceptions, so those routes are reachable without being an Owner.
 */
describe('OP. Owner accounts are protected', () => {
  type Name = 'owner' | 'owner2' | 'admin' | 'manager' | 'staff';
  const SEED_PASSWORD = 'RetailERP@2026';
  const MANAGER_EXTRAS = ['roles.create', 'roles.edit_permissions', 'users.edit_permissions'];

  let app: FastifyInstance;
  let slug: string;
  let tenantId: string;
  let shopIds: string[];
  let seedHash: string;
  let permissionId: Map<string, string>;
  const roleIds: Record<string, string> = {};
  const users = {} as Record<Name, string>;

  const call = (as: Name, method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: {
        'x-tenant-slug': slug,
        authorization: `Bearer ${app.jwt.sign({ userId: users[as], username: as, role: 'admin', tenantId, shopId: shopIds[0], isMobileOnly: false })}`,
      },
      payload,
    });
  const setRole = (as: Name, target: Name, role: string | null) =>
    call(as, 'PUT', `/roles/users/${users[target]}/role`, { roleId: role && roleIds[role] });
  const roleOf = async (name: Name) =>
    (await prisma.user.findUniqueOrThrow({ where: { id: users[name] }, include: { customRole: true } })).customRole?.code;
  const keysOf = async (role: string) =>
    (await prisma.rolePermission.findMany({ where: { roleId: roleIds[role] }, include: { permission: true } })).map((r) => r.permission.key);
  const grantTo = (name: Name, keys: string[], effect: 'grant' | 'deny' = 'grant') =>
    prisma.userPermission.createMany({
      data: keys.map((k) => ({ tenantId, userId: users[name], permissionId: permissionId.get(k)!, effect })),
    });

  beforeAll(async () => {
    app = await buildApp();
    const tag = randomUUID().slice(0, 8);
    slug = `own-${tag}`;
    seedHash = await bcrypt.hash(SEED_PASSWORD, 4);

    await prisma.permission.createMany({ data: ALL_PERMISSION_KEYS.map((key) => ({ key, module: key.split('.')[0] })), skipDuplicates: true });
    permissionId = new Map((await prisma.permission.findMany({ select: { id: true, key: true } })).map((p) => [p.key, p.id]));
    const plan = await prisma.plan.create({ data: { code: `own-${tag}`, name: 'All features' } });
    await prisma.planFeature.createMany({ data: ALL_FEATURE_KEYS.map((featureKey) => ({ planId: plan.id, featureKey, enabled: true })) });
    tenantId = (await prisma.tenant.create({ data: { slug, name: `Owners ${tag}`, planId: plan.id } })).id;
    shopIds = [];
    for (const code of ['VE', 'NE']) {
      const shop = await prisma.shop.create({
        data: {
          tenantId, name: `${code} shop`, code, gstNumber: `09OWN${code}${tag.slice(0, 4).toUpperCase()}1Z`,
          panNumber: 'AAAAA0000A', addressLine1: '1 Road', city: 'Haldwani', state: 'Uttarakhand', pincode: '263139', phone: '9999999999',
        },
      });
      shopIds.push(shop.id);
    }
  });

  beforeEach(async () => {
    await prisma.userPermission.deleteMany({ where: { tenantId } });
    await prisma.userShop.deleteMany({ where: { tenantId } });
    await prisma.refreshToken.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.role.deleteMany({ where: { tenantId } });

    const makeRole = async (code: string, keys: readonly string[], isSystem: boolean) => {
      const role = await prisma.role.create({ data: { tenantId, code, name: code, isSystem } });
      roleIds[code] = role.id;
      await prisma.rolePermission.createMany({ data: keys.map((k) => ({ tenantId, roleId: role.id, permissionId: permissionId.get(k)! })) });
    };
    for (const r of SYSTEM_ROLES) await makeRole(r.code, r.permissions, true);
    // What cloning Owner gives: a differently named role with every power.
    await makeRole('partner', ALL_PERMISSION_KEYS, false);

    const roles: Record<Name, string> = { owner: 'owner', owner2: 'owner', admin: 'admin', manager: 'admin', staff: 'others' };
    for (const [username, code] of Object.entries(roles) as [Name, string][]) {
      const user = await prisma.user.create({
        data: { tenantId, username, passwordHash: seedHash, fullName: username, phone: '9999999999', role: code as 'owner', roleId: roleIds[code] },
      });
      users[username] = user.id;
      await prisma.userShop.create({ data: { tenantId, userId: user.id, shopId: shopIds[0], isPrimary: true } });
    }
    await grantTo('manager', MANAGER_EXTRAS);
    invalidatePermissionCache();
  });

  afterAll(async () => {
    await app.close();
  });

  it('OP1 an Admin cannot make anyone an Owner; an Owner can', async () => {
    for (const target of ['admin', 'staff'] as const) {
      expect((await setRole('admin', target, 'owner')).statusCode).toBe(403);
    }
    expect(await roleOf('admin')).toBe('admin');
    expect(await roleOf('staff')).toBe('others');

    expect((await setRole('owner', 'staff', 'owner')).statusCode).toBe(200);
    expect(await roleOf('staff')).toBe('owner');
  });

  it('OP2 an Admin cannot change an Owner account by any route, and is not told its password', async () => {
    const id = users.owner;
    const before = await prisma.user.findUniqueOrThrow({ where: { id }, include: { userShops: true } });
    const attempts = [
      await call('admin', 'POST', `/roles/users/${id}/reset-password`, { password: 'taken-over-1' }),
      await call('admin', 'POST', `/roles/users/${id}/reset-password`, {}),
      await setRole('admin', 'owner', 'others'),
      await setRole('admin', 'owner', null),
      await call('admin', 'PUT', `/users/${id}`, { email: 'someone@else.example' }),
      await call('admin', 'PUT', `/users/${id}`, { isActive: false }),
      await call('admin', 'DELETE', `/users/${id}`),
      await call('admin', 'PUT', `/users/${id}/assign-shops`, { shopIds: [shopIds[1]] }),
      await call('manager', 'PUT', `/roles/users/${id}/permissions`, { grants: [], denies: ['users.list'] }),
    ];
    expect(attempts.map((r) => r.statusCode)).toEqual(attempts.map(() => 403));
    const after = await prisma.user.findUniqueOrThrow({ where: { id }, include: { userShops: true } });
    expect(after).toEqual(before);
    expect(await prisma.userPermission.count({ where: { userId: id } })).toBe(0);

    const seen = (as: Name) => call(as, 'GET', '/roles/users').then((r) => new Map<string, any>(r.json().data.map((u: any) => [u.username, u])));
    const byAdmin = await seen('admin');
    expect(byAdmin.get('owner')).toMatchObject({ knownPassword: null, access: { manage: false, changeRole: false, resetPassword: false } });
    expect(byAdmin.get('staff')).toMatchObject({ knownPassword: SEED_PASSWORD, access: { manage: true, changeRole: true, resetPassword: true } });
    expect((await seen('owner')).get('owner2')).toMatchObject({ knownPassword: SEED_PASSWORD, access: { manage: true, changeRole: true, resetPassword: true } });
  });

  it('OP3 an Admin still manages everyone else, and an Owner manages another Owner', async () => {
    const id = users.staff;
    expect((await setRole('admin', 'staff', 'accountant')).statusCode).toBe(200);
    expect((await setRole('admin', 'staff', 'admin')).statusCode).toBe(200);
    expect((await setRole('admin', 'staff', 'others')).statusCode).toBe(200);
    expect((await call('admin', 'POST', `/roles/users/${id}/reset-password`, { password: 'a-new-password' })).statusCode).toBe(200);
    expect((await call('admin', 'PUT', `/users/${id}/assign-shops`, { shopIds })).statusCode).toBe(200);
    expect((await call('admin', 'PUT', `/users/${id}`, { fullName: 'Renamed' })).statusCode).toBe(200);
    expect((await call('admin', 'DELETE', `/users/${id}`)).statusCode).toBe(200);

    expect((await call('owner', 'POST', `/roles/users/${users.owner2}/reset-password`, { password: 'a-new-password' })).statusCode).toBe(200);
    expect((await setRole('owner', 'owner2', 'admin')).statusCode).toBe(200);
  });

  it('OP4 the last active Owner cannot be demoted or switched off, even by two requests at once', async () => {
    const id = users.owner;
    // A switched-off Owner cannot sign in, so does not count.
    expect((await call('owner', 'PUT', `/users/${users.owner2}`, { isActive: false })).statusCode).toBe(200);
    const attempts = [
      await setRole('owner', 'owner', 'admin'),
      await setRole('owner', 'owner', null),
      await call('owner', 'PUT', `/users/${id}`, { isActive: false }),
      await call('owner', 'DELETE', `/users/${id}`),
    ];
    expect(attempts.map((r) => r.statusCode)).toEqual([409, 409, 409, 409]);
    expect((await call('owner', 'PUT', `/users/${id}`, { fullName: 'Still here' })).statusCode).toBe(200);
    expect(await prisma.user.findUniqueOrThrow({ where: { id } })).toMatchObject({ isActive: true, roleId: roleIds.owner });
    const listed = (await call('owner', 'GET', '/roles/users')).json().data.find((u: any) => u.id === id);
    expect(listed.access).toEqual({ manage: true, changeRole: false, resetPassword: true });

    expect((await call('owner', 'PUT', `/users/${users.owner2}`, { isActive: true })).statusCode).toBe(200);
    const race = await Promise.all([setRole('owner', 'owner2', 'admin'), setRole('owner2', 'owner', 'admin')]);
    expect(race.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(await prisma.user.count({ where: { tenantId, isActive: true, roleId: roleIds.owner } })).toBe(1);
  });

  it('OP5 a role with Owner-level powers under another name is no way round', async () => {
    expect((await setRole('admin', 'admin', 'partner')).statusCode).toBe(403);

    await prisma.user.update({ where: { id: users.staff }, data: { roleId: roleIds.partner } });
    expect((await call('admin', 'POST', `/roles/users/${users.staff}/reset-password`, { password: 'taken-over-1' })).statusCode).toBe(403);

    // Once the Owner shares a power, its holder may pass that one on.
    await prisma.rolePermission.create({ data: { tenantId, roleId: roleIds.accountant, permissionId: permissionId.get('sales.approve')! } });
    expect((await setRole('admin', 'staff', 'accountant')).statusCode).toBe(403);
    await grantTo('admin', ['sales.approve']);
    invalidatePermissionCache();
    expect((await setRole('admin', 'staff', 'accountant')).statusCode).toBe(200);
  });

  it('OP6 someone trusted with roles cannot edit or clone their way to Owner-level powers', async () => {
    const adminKeys = await keysOf('admin');
    const save = (role: string, permissions?: string[]) => call('manager', 'PUT', `/roles/${roleIds[role]}/permissions`, { permissions });
    expect((await save('admin', [...adminKeys, 'sales.delete'])).statusCode).toBe(403);
    expect((await save('admin', undefined)).statusCode).toBe(400);
    expect((await save('owner', ['users.list'])).statusCode).toBe(403);
    expect((await call('manager', 'PUT', `/roles/${roleIds.owner}`, { name: 'Boss' })).statusCode).toBe(403);
    expect((await keysOf('admin')).sort()).toEqual([...adminKeys].sort());
    expect(await keysOf('owner')).toHaveLength(ALL_PERMISSION_KEYS.length);

    for (const role of ['owner', 'partner']) {
      expect((await call('manager', 'POST', `/roles/${roleIds[role]}/clone`, { code: `copy_${role}`, name: 'Copy' })).statusCode).toBe(403);
    }
    expect((await call('manager', 'POST', `/roles/${roleIds.accountant}/clone`, { code: 'copy_acct', name: 'Copy' })).statusCode).toBe(201);

    // Ordinary edits, and keeping what the Owner already put in a role, still work.
    expect((await save('others', [...(await keysOf('others')), 'products.export'])).statusCode).toBe(200);
    expect((await save('partner', ALL_PERMISSION_KEYS.filter((k) => k !== 'products.export'))).statusCode).toBe(200);

    // Switching a role back on hands its powers to everyone holding it.
    await prisma.role.update({ where: { id: roleIds.partner }, data: { isActive: false } });
    expect((await call('manager', 'PUT', `/roles/${roleIds.partner}`, { isActive: true })).statusCode).toBe(403);
  });

  it('OP7 per-user exceptions cannot add Owner-level powers, whether by allowing one or lifting a block', async () => {
    const save = (as: Name, target: Name, grants: string[], denies: string[] = []) =>
      call(as, 'PUT', `/roles/users/${users[target]}/permissions`, { grants, denies });
    expect((await save('manager', 'manager', [...MANAGER_EXTRAS, 'sales.delete'])).statusCode).toBe(403);
    expect(await prisma.userPermission.count({ where: { userId: users.manager } })).toBe(MANAGER_EXTRAS.length);
    expect((await save('manager', 'staff', ['products.export', 'roles.create'])).statusCode).toBe(200);

    await prisma.user.update({ where: { id: users.staff }, data: { roleId: roleIds.partner } });
    await prisma.userPermission.deleteMany({ where: { userId: users.staff } });
    await grantTo('staff', ['sales.delete'], 'deny');
    expect((await save('manager', 'staff', [])).statusCode).toBe(403);
    expect((await save('manager', 'staff', ['products.export'], ['sales.delete'])).statusCode).toBe(200);
    expect((await save('owner', 'staff', ['sales.delete'])).statusCode).toBe(200);
  });

  it('OP8 the roles and permission lists say what this person may hand out', async () => {
    const roles = async (as: Name) => new Map<string, any>((await call(as, 'GET', '/roles')).json().data.map((r: any) => [r.code, r.access]));
    const byManager = await roles('manager');
    expect(byManager.get('owner')).toEqual({ edit: false, handOut: false });
    expect(byManager.get('partner')).toEqual({ edit: true, handOut: false });
    expect(byManager.get('others')).toEqual({ edit: true, handOut: true });
    expect((await roles('owner')).get('owner')).toEqual({ edit: true, handOut: true });

    const canGrant = async (as: Name) =>
      new Map<string, boolean>((await call(as, 'GET', '/roles/permissions/catalog')).json().data.flatMap((g: any) => g.permissions.map((p: any) => [p.key, p.canGrant])));
    const manager = await canGrant('manager');
    expect([manager.get('sales.delete'), manager.get('roles.create'), manager.get('sales.view_sanitized')]).toEqual([false, true, true]);
    expect([...(await canGrant('owner')).values()].every(Boolean)).toBe(true);
  });
});
