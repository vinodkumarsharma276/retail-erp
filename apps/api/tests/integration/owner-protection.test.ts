import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import bcrypt from 'bcryptjs';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS, SYSTEM_ROLES } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { invalidatePermissionCache } from '../../src/middleware/permissions.js';
import { tenantsService } from '../../src/modules/platform/platform.service.js';
import { prisma } from '../helpers/fixtures';

/**
 * OP — Who may manage people, shops and what they can reach. Only an Owner can
 * manage Owner accounts or hand out Owner-level permissions, a business always
 * keeps one active Owner, and everyone else hands out only shops they have.
 *
 * `manager` is an Admin the Owner has also trusted with roles and per-user
 * exceptions, so those routes are reachable without being an Owner.
 */
describe('OP. Managing people and shops', () => {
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
    expect((await call('admin', 'PUT', `/users/${id}/assign-shops`, { shopIds: [shopIds[0]] })).statusCode).toBe(200);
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

  const shopsOf = async (name: Name) =>
    (await prisma.userShop.findMany({ where: { userId: users[name] }, orderBy: { isPrimary: 'desc' } })).map((s) => s.shopId);
  const assign = async (as: Name, target: Name, ids: string[]) =>
    (await call(as, 'PUT', `/users/${users[target]}/assign-shops`, { shopIds: ids })).statusCode;

  it('OP9 someone who is not an Owner can give or take away only shops they have themselves', async () => {
    const [mine, other] = shopIds;
    expect(await assign('admin', 'admin', [mine, other])).toBe(403);
    expect(await assign('admin', 'staff', [mine, other])).toBe(403);
    expect(await shopsOf('admin')).toEqual([mine]);
    expect(await shopsOf('staff')).toEqual([mine]);

    expect(await assign('owner', 'staff', [mine, other])).toBe(200);
    expect(await assign('admin', 'staff', [mine])).toBe(403);
    // Keeping a shop they cannot give is fine, and so is choosing the login shop.
    expect(await assign('admin', 'staff', [other, mine])).toBe(200);
    expect(await shopsOf('staff')).toEqual([other, mine]);
    // Signing in as someone is another way into their shops.
    const reset = await call('admin', 'POST', `/roles/users/${users.staff}/reset-password`, { password: 'a-new-password' });
    expect(reset.statusCode).toBe(403);

    const create = (as: Name, username: string, ids: string[]) =>
      call(as, 'POST', '/users', { username, password: 'a-good-password', fullName: 'New', phone: '9999999999', role: 'others', shopIds: ids });
    expect((await create('admin', 'new1', [other])).statusCode).toBe(403);
    expect((await create('admin', 'new1', [mine])).statusCode).toBe(201);
    expect((await create('owner', 'new2', [mine, other])).statusCode).toBe(201);

    const offered = (await call('admin', 'GET', '/users/assignable-shops')).json().data;
    expect(offered.map((s: any) => [s.id, s.canAssign]).sort()).toEqual([[mine, true], [other, false]].sort());
  });

  it('OP10 a refused shop change leaves the shops as they were', async () => {
    const [mine, other] = shopIds;
    const elsewhere = await prisma.shop.create({
      data: {
        tenantId: (await prisma.tenant.create({ data: { slug: `els-${randomUUID().slice(0, 8)}`, name: 'Elsewhere', planId: (await prisma.plan.findFirstOrThrow()).id } })).id,
        name: 'Elsewhere', code: 'EL', gstNumber: `09ELS${randomUUID().slice(0, 8)}`, panNumber: 'AAAAA0000A',
        addressLine1: '1 Road', city: 'Haldwani', state: 'Uttarakhand', pincode: '263139', phone: '9999999999',
      },
    });
    for (const bad of [randomUUID(), elsewhere.id]) {
      expect(await assign('owner', 'staff', [mine, bad])).toBe(400);
      expect(await shopsOf('staff')).toEqual([mine]);
    }
    await prisma.shop.update({ where: { id: other }, data: { isActive: false } });
    try {
      expect(await assign('owner', 'staff', [mine, other])).toBe(400);
      expect(await shopsOf('staff')).toEqual([mine]);
      expect(await assign('owner', 'staff', [mine, mine])).toBe(200);
    } finally {
      await prisma.shop.update({ where: { id: other }, data: { isActive: true } });
    }
  });

  it('OP11 a user can be created with any role the creator may hand out, custom roles included', async () => {
    const create = (as: Name, username: string, role: object) =>
      call(as, 'POST', '/users', { username, password: 'a-good-password', fullName: 'New', phone: '9999999999', shopIds: [shopIds[0]], ...role });
    const custom = await prisma.role.create({ data: { tenantId, code: 'helper', name: 'Helper' } });
    expect((await create('admin', 'helper1', { roleId: custom.id })).statusCode).toBe(201);
    expect(await prisma.user.findFirstOrThrow({ where: { tenantId, username: 'helper1' } })).toMatchObject({ roleId: custom.id, role: 'others' });
    expect((await create('admin', 'boss1', { roleId: roleIds.owner })).statusCode).toBe(403);
    expect((await create('owner', 'boss1', { roleId: roleIds.owner })).statusCode).toBe(201);
    expect((await create('owner', 'none1', {})).statusCode).toBe(400);
    expect((await create('owner', 'has space', { role: 'others' })).statusCode).toBe(400);
  });

  it('OP12 switching someone on or off needs that permission, whichever route is used', async () => {
    const id = users.staff;
    await grantTo('admin', ['users.deactivate'], 'deny');
    invalidatePermissionCache();
    expect((await call('admin', 'PUT', `/users/${id}`, { isActive: false })).statusCode).toBe(403);
    expect((await call('admin', 'PUT', `/users/${id}`, { fullName: 'Renamed' })).statusCode).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id } })).isActive).toBe(true);
  });

  it('OP13 someone moved to a custom role keeps nothing from the old role name', async () => {
    const custom = await prisma.role.create({ data: { tenantId, code: 'viewer', name: 'Viewer' } });
    expect((await call('owner', 'PUT', `/roles/users/${users.owner2}/role`, { roleId: custom.id })).statusCode).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: users.owner2 } })).role).toBe('others');

    // A row left over from before, and a token still saying "admin" (see `call`).
    await prisma.user.update({ where: { id: users.owner2 }, data: { role: 'admin' } });
    await prisma.shop.update({ where: { id: shopIds[0] }, data: { bankName: 'Test Bank' } });
    await grantTo('owner2', ['bank.view']);
    invalidatePermissionCache();
    const seen = async (as: Name) => (await call(as, 'GET', `/shops/${shopIds[0]}`)).json().data;
    expect(await seen('owner2')).not.toHaveProperty('createdAt');
    expect((await call('owner2', 'POST', '/bank-statements/feeds', {})).statusCode).toBe(403);
    expect((await call('owner2', 'DELETE', `/bank-statements/feeds/${randomUUID()}`)).statusCode).toBe(403);

    // The current Admin role keeps both; Accountant never had feeds.
    expect(await seen('admin')).toMatchObject({ bankName: 'Test Bank' });
    expect((await call('admin', 'POST', '/bank-statements/feeds', {})).statusCode).not.toBe(403);
    await prisma.user.update({ where: { id: users.staff }, data: { roleId: roleIds.accountant } });
    invalidatePermissionCache();
    expect((await call('staff', 'POST', '/bank-statements/feeds', {})).statusCode).toBe(403);
  });

  it('OP14 shop details are checked, and changed only by an Owner or someone in that shop', async () => {
    const [mine, other] = shopIds;
    const save = (as: Name, id: string, body: object) => call(as, 'PUT', `/shops/${id}`, body);
    expect((await save('admin', other, { city: 'Delhi' })).statusCode).toBe(403);
    expect((await prisma.shop.findUniqueOrThrow({ where: { id: other } })).city).toBe('Haldwani');
    expect((await save('owner', other, { city: 'Haldwani' })).statusCode).toBe(200);
    expect((await save('staff', mine, { city: 'Delhi' })).statusCode).toBe(403);

    const saved = await save('admin', mine, { gstNumber: ' 05abcde1234f1z5 ', panNumber: 'abcde1234f', pincode: '263139', bankIfsc: 'hdfc0001234', addressLine2: null });
    expect(saved.json().data).toMatchObject({ gstNumber: '05ABCDE1234F1Z5', panNumber: 'ABCDE1234F', bankIfsc: 'HDFC0001234' });
    for (const bad of [{ gstNumber: '123' }, { panNumber: 'ABC' }, { pincode: '12' }, { bankIfsc: 'HDFC' }, { name: '' }, { phone: '' }]) {
      expect((await save('owner', mine, bad)).statusCode).toBe(400);
    }

    const list = (await call('admin', 'GET', '/shops')).json().data;
    expect(new Map(list.map((s: any) => [s.id, s.access.edit]))).toEqual(new Map([[mine, true], [other, false]]));
  });

  it('OP15 a switched-off platform admin is refused at once, and a signed-out session ends', async () => {
    const username = `ops-${randomUUID().slice(0, 8)}`;
    const admin = await prisma.platformUser.create({
      data: { username, email: `${username}@example.test`, passwordHash: await bcrypt.hash('a-good-password', 4), fullName: 'Ops' },
    });
    const post = (url: string, payload: object, token?: string) =>
      app.inject({ method: 'POST', url: `/api/v1/platform/auth/${url}`, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
    const signIn = async () => (await post('login', { username, password: 'a-good-password' })).json().data;
    const status = async (token: string) =>
      (await app.inject({ method: 'GET', url: '/api/v1/platform/tenants', headers: { authorization: `Bearer ${token}` } })).statusCode;

    const [one, two] = [await signIn(), await signIn()];
    expect(await status(one.accessToken)).toBe(200);
    expect((await post('logout', { refreshToken: one.refreshToken }, one.accessToken)).statusCode).toBe(200);
    expect(await status(one.accessToken)).toBe(401);
    expect(await status(two.accessToken)).toBe(200);

    await prisma.platformUser.update({ where: { id: admin.id }, data: { isActive: false } });
    expect(await status(two.accessToken)).toBe(401);
    expect((await post('refresh', { refreshToken: two.refreshToken })).statusCode).toBe(401);
  });

  it('OP16 the platform reset picks a real Owner, not someone who used to be one', async () => {
    const ops = await prisma.platformUser.create({
      data: { username: `ops-${randomUUID()}`, email: `${randomUUID()}@example.test`, passwordHash: 'x', fullName: 'Ops' },
    });
    await prisma.userShop.deleteMany({ where: { userId: users.owner2 } });
    await prisma.user.deleteMany({ where: { id: users.owner2 } });
    // The oldest account still labelled owner now holds another role.
    await prisma.user.update({ where: { id: users.staff }, data: { role: 'owner', createdAt: new Date('2020-01-01') } });
    expect((await tenantsService.resetOwnerPassword(tenantId, ops.id)).username).toBe('owner');

    // A new business whose owner was never given a role row falls back to the label.
    await prisma.user.update({ where: { id: users.owner }, data: { roleId: null } });
    expect((await tenantsService.resetOwnerPassword(tenantId, ops.id)).username).toBe('owner');
    await prisma.user.update({ where: { id: users.owner }, data: { role: 'others', roleId: null } });
    await expect(tenantsService.resetOwnerPassword(tenantId, ops.id)).rejects.toThrow(/no active owner/);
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
