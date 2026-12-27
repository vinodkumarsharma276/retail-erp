import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import bcrypt from 'bcryptjs';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS, SYSTEM_ROLES } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { applyTenantAccounts, accountsPlanSchema, type AccountsPlan } from '../../prisma/seed/tenant-accounts';
import { MAX_FAILURES } from '../../src/modules/auth/login-throttle.js';
import { prisma } from '../helpers/fixtures';

/**
 * A — Tenant accounts file, shop switching by permission, login lockout and
 * password change, through the real HTTP app.
 */
describe('A. Accounts and sign-in', () => {
  let app: FastifyInstance;
  let slug: string;
  let tenantId: string;
  let plan: AccountsPlan;
  let passwords: Map<string, string>;

  const login = (username: string, password: string) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { 'x-tenant-slug': slug }, payload: { username, password } });

  beforeAll(async () => {
    app = await buildApp();
    const tag = randomUUID().slice(0, 8);
    slug = `acc-${tag}`;

    const keys = ALL_PERMISSION_KEYS;
    await prisma.permission.createMany({ data: keys.map((key) => ({ key, module: key.split('.')[0] })), skipDuplicates: true });
    const permissionId = new Map((await prisma.permission.findMany({ select: { id: true, key: true } })).map((p) => [p.key, p.id]));

    const planRow = await prisma.plan.upsert({ where: { code: 'accounts-test' }, update: {}, create: { code: 'accounts-test', name: 'All features' } });
    await prisma.planFeature.createMany({
      data: ALL_FEATURE_KEYS.map((featureKey) => ({ planId: planRow.id, featureKey, enabled: true })),
      skipDuplicates: true,
    });
    const tenant = await prisma.tenant.create({ data: { slug, name: `Accounts ${tag}`, planId: planRow.id } });
    tenantId = tenant.id;
    for (const code of ['VE', 'NE']) {
      await prisma.shop.create({
        data: {
          tenantId, name: `${code} shop`, code, gstNumber: `09ACC${code}${tag.slice(0, 4).toUpperCase()}1Z`.slice(0, 15),
          panNumber: 'AAAAA0000A', addressLine1: '1 Road', city: 'Haldwani', state: 'Uttarakhand', pincode: '263139', phone: '9999999999',
        },
      });
    }
    for (const r of SYSTEM_ROLES) {
      const role = await prisma.role.create({ data: { tenantId, code: r.code, name: r.name, isSystem: true } });
      const perms = r.code === 'accountant' ? [...r.permissions, 'distributors.clear_payments'] : r.permissions;
      await prisma.rolePermission.createMany({ data: perms.map((k) => ({ tenantId, roleId: role.id, permissionId: permissionId.get(k)! })) });
    }
    await prisma.user.create({
      data: { tenantId, username: 'placeholder', passwordHash: await bcrypt.hash('1234', 4), fullName: 'Placeholder', phone: '1', role: 'admin' },
    });

    plan = accountsPlanSchema.parse({
      tenant: slug,
      roles: {
        accountant: { revoke: ['distributors.clear_payments'] },
        collector: {
          name: 'Collector',
          legacyRole: 'others',
          copyFrom: 'employee',
          grant: ['nav.customer_search', 'customer_search.list', 'customer_search.detail', 'customers.list', 'nav.customers', 'shop.switch'],
        },
      },
      users: [
        { username: 'owner1', fullName: 'Owner One', role: 'owner', shops: ['VE', 'NE'] },
        { username: 'acct1', fullName: 'Accountant One', role: 'accountant', shops: ['VE', 'NE'] },
        { username: 'collector1', fullName: 'Collector One', role: 'collector', shops: ['NE', 'VE'] },
        { username: 'staff1', fullName: 'Staff One', role: 'others', shops: ['VE'] },
      ],
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('A1 a dry run changes nothing', async () => {
    const report = await applyTenantAccounts(prisma, plan, { dryRun: true, deactivateUnlisted: true });
    expect(report.created).toHaveLength(4);
    expect(await prisma.user.count({ where: { tenantId } })).toBe(1);
    expect(await prisma.role.count({ where: { tenantId, code: 'collector' } })).toBe(0);
  });

  it('A2 applying creates users, roles, shops and one-time passwords; re-applying keeps passwords', async () => {
    const report = await applyTenantAccounts(prisma, plan, {});
    expect(report.created.sort()).toEqual(['acct1', 'collector1', 'owner1', 'staff1']);
    expect(report.passwords).toHaveLength(4);
    for (const p of report.passwords) expect(p.password).toMatch(/^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
    passwords = new Map(report.passwords.map((p) => [p.username, p.password]));

    const collector = await prisma.user.findFirstOrThrow({
      where: { tenantId, username: 'collector1' },
      include: { userShops: { include: { shop: true } }, customRole: true },
    });
    expect(collector.role).toBe('others');
    expect(collector.isMobileOnly).toBe(false);
    expect(collector.customRole?.code).toBe('collector');
    expect(collector.userShops.find((s) => s.isPrimary)?.shop.code).toBe('NE');

    const again = await applyTenantAccounts(prisma, plan, {});
    expect(again.created).toEqual([]);
    expect(again.passwords).toEqual([]);
    expect(again.roleChanges.every((r) => r.added.length === 0 && r.removed.length === 0)).toBe(true);
  });

  it('A3 the collector collects EMIs and searches customers but has no sales access; accountants lose clear_payments', async () => {
    const res = await login('collector1', passwords.get('collector1')!);
    expect(res.statusCode).toBe(200);
    const perms: string[] = res.json().data.permissions;
    expect(perms).toEqual(expect.arrayContaining(['installments.record_payment', 'customer_search.list', 'customers.list', 'shop.switch']));
    expect(perms.some((p) => p.startsWith('sales.'))).toBe(false);

    const acct = await login('acct1', passwords.get('acct1')!);
    expect(acct.json().data.permissions).not.toContain('distributors.clear_payments');
  });

  it('A4 switching shops follows the shop.switch permission, not the role name', async () => {
    const shops = await prisma.shop.findMany({ where: { tenantId } });
    const ve = shops.find((s) => s.code === 'VE')!;
    const collector = (await login('collector1', passwords.get('collector1')!)).json().data;
    const switched = await app.inject({
      method: 'POST', url: '/api/v1/auth/switch-shop',
      headers: { 'x-tenant-slug': slug, authorization: `Bearer ${collector.accessToken}` },
      payload: { shopId: ve.id },
    });
    expect(switched.statusCode).toBe(200);
    expect(switched.json().data.shop.code).toBe('VE');

    const staff = (await login('staff1', passwords.get('staff1')!)).json().data;
    const refused = await app.inject({
      method: 'POST', url: '/api/v1/auth/switch-shop',
      headers: { 'x-tenant-slug': slug, authorization: `Bearer ${staff.accessToken}` },
      payload: { shopId: ve.id },
    });
    expect(refused.statusCode).toBe(403);
  });

  it('A5 unlisted users are switched off', async () => {
    const report = await applyTenantAccounts(prisma, plan, { deactivateUnlisted: true });
    expect(report.deactivated).toEqual(['placeholder']);
    expect((await login('placeholder', '1234')).statusCode).toBe(401);
  });

  it('A6 repeated wrong passwords lock the username for a while, even with the right password', async () => {
    for (let i = 0; i < MAX_FAILURES; i++) expect((await login('staff1', 'wrong-password')).statusCode).toBe(401);
    const locked = await login('staff1', passwords.get('staff1')!);
    expect(locked.statusCode).toBe(429);
    expect(locked.headers['retry-after']).toBeDefined();
    expect((await login('owner1', passwords.get('owner1')!)).statusCode).toBe(200);
  });

  it('A7 changing password: short or unchanged passwords are refused; the new one works', async () => {
    const owner = (await login('owner1', passwords.get('owner1')!)).json().data;
    const change = (currentPassword: string, newPassword: string) =>
      app.inject({
        method: 'PUT', url: '/api/v1/auth/change-password',
        headers: { 'x-tenant-slug': slug, authorization: `Bearer ${owner.accessToken}` },
        payload: { currentPassword, newPassword },
      });
    expect((await change(passwords.get('owner1')!, 'short')).statusCode).toBe(400);
    expect((await change(passwords.get('owner1')!, passwords.get('owner1')!)).statusCode).toBe(400);
    expect((await change('not-my-password', 'a-new-password-1')).statusCode).toBe(400);
    expect((await change(passwords.get('owner1')!, 'a-new-password-1')).statusCode).toBe(200);
    expect((await login('owner1', 'a-new-password-1')).statusCode).toBe(200);
    expect((await login('owner1', passwords.get('owner1')!)).statusCode).toBe(401);
  });

  const call = (method: 'GET' | 'PUT' | 'POST', url: string, token: string, payload?: object) =>
    app.inject({ method, url, headers: { 'x-tenant-slug': slug, authorization: `Bearer ${token}` }, payload });
  const refresh = (refreshToken: string) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/refresh', headers: { 'x-tenant-slug': slug }, payload: { refreshToken } });
  const ownerToken = async () => (await login('owner1', 'a-new-password-1')).json().data.accessToken as string;

  it('A8 tenant routes refuse platform-admin tokens and tokens without a user, tenant or shop', async () => {
    const platform = app.jwt.sign({ platformUserId: randomUUID(), username: 'admin', scope: 'platform' });
    expect((await call('GET', '/api/v1/auth/me', platform)).statusCode).toBe(403);
    expect((await call('GET', '/api/v1/customers', platform)).statusCode).toBe(403);

    const owner = await prisma.user.findFirstOrThrow({ where: { tenantId, username: 'owner1' } });
    const shop = await prisma.shop.findFirstOrThrow({ where: { tenantId } });
    const claims = { userId: owner.id, username: owner.username, role: owner.role, tenantId, shopId: shop.id, isMobileOnly: false };
    expect((await call('GET', '/api/v1/auth/me', app.jwt.sign(claims))).statusCode).toBe(200);
    for (const missing of ['userId', 'tenantId', 'shopId'] as const) {
      const partial: Partial<typeof claims> = { ...claims };
      delete partial[missing];
      expect((await call('GET', '/api/v1/auth/me', app.jwt.sign(partial))).statusCode).toBe(401);
    }
    const tenantOnPlatform = await app.inject({
      method: 'GET', url: '/api/v1/platform/tenants', headers: { authorization: `Bearer ${app.jwt.sign(claims)}` },
    });
    expect(tenantOnPlatform.statusCode).toBe(403);
  });

  it('A9 switching a user off ends their access at once and their sessions cannot refresh', async () => {
    const acct = (await login('acct1', passwords.get('acct1')!)).json().data;
    const owner = await ownerToken();
    expect((await call('PUT', `/api/v1/users/${acct.user.id}`, owner, { isActive: false })).statusCode).toBe(200);
    expect((await call('GET', '/api/v1/auth/me', acct.accessToken)).statusCode).toBe(401);
    expect((await refresh(acct.refreshToken)).statusCode).toBe(401);

    expect((await call('PUT', `/api/v1/users/${acct.user.id}`, owner, { isActive: true })).statusCode).toBe(200);
    expect((await refresh(acct.refreshToken)).statusCode).toBe(401);
    const again = (await login('acct1', passwords.get('acct1')!)).json().data;
    expect((await call('GET', '/api/v1/auth/me', again.accessToken)).statusCode).toBe(200);

    // Switched off outside the app (a script) without revoking anything.
    await prisma.user.update({ where: { id: acct.user.id }, data: { isActive: false } });
    expect((await refresh(again.refreshToken)).statusCode).toBe(401);
    await prisma.user.update({ where: { id: acct.user.id }, data: { isActive: true } });
    expect((await refresh(again.refreshToken)).statusCode).toBe(200);
  });

  it('A10 roles: the user edit cannot change a role; a switched-off role grants nothing; system roles stay on', async () => {
    const owner = await ownerToken();
    const collector = await prisma.user.findFirstOrThrow({ where: { tenantId, username: 'collector1' } });
    expect((await call('PUT', `/api/v1/users/${collector.id}`, owner, { role: 'admin' })).statusCode).toBe(400);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: collector.id } })).role).toBe('others');

    const role = await prisma.role.findFirstOrThrow({ where: { tenantId, code: 'collector' } });
    const token = (await login('collector1', passwords.get('collector1')!)).json().data.accessToken as string;
    expect((await call('GET', '/api/v1/customer-search', token)).statusCode).toBe(200);
    expect((await call('PUT', `/api/v1/roles/${role.id}`, owner, { isActive: false })).statusCode).toBe(200);
    expect((await call('GET', '/api/v1/customer-search', token)).statusCode).toBe(403);
    expect((await call('GET', '/api/v1/auth/me', token)).json().data.permissions).toEqual([]);
    expect((await call('PUT', `/api/v1/roles/${role.id}`, owner, { isActive: true })).statusCode).toBe(200);
    expect((await call('GET', '/api/v1/customer-search', token)).statusCode).toBe(200);

    const ownerRole = await prisma.role.findFirstOrThrow({ where: { tenantId, code: 'owner' } });
    expect((await call('PUT', `/api/v1/roles/${ownerRole.id}`, owner, { isActive: false })).statusCode).toBe(400);

    await call('PUT', `/api/v1/roles/${role.id}`, owner, { code: 'renamed', isSystem: true, tenantId: randomUUID() });
    const after = await prisma.role.findUniqueOrThrow({ where: { id: role.id } });
    expect([after.code, after.isSystem, after.tenantId]).toEqual(['collector', false, tenantId]);
  });

  it('A11 password reset needs 8+ characters; a user created through the API gets its role grants', async () => {
    const owner = await ownerToken();
    const staff = await prisma.user.findFirstOrThrow({ where: { tenantId, username: 'staff1' } });
    const reset = (password: string) => call('POST', `/api/v1/roles/users/${staff.id}/reset-password`, owner, { password });
    expect((await reset('seven77')).statusCode).toBe(400);
    expect((await reset('eight888')).statusCode).toBe(200);

    const shop = await prisma.shop.findFirstOrThrow({ where: { tenantId, code: 'VE' } });
    const created = await call('POST', '/api/v1/users', owner, {
      username: 'newacct', password: 'a-good-password', fullName: 'New Accountant', phone: '9999999999', role: 'accountant', shopIds: [shop.id],
    });
    expect(created.statusCode).toBe(201);
    expect((await login('newacct', 'a-good-password')).json().data.permissions).toContain('customers.list');
  });

  it('A12 signing out ends that session at once; a password change or reset ends them all', async () => {
    const signIn = async (password: string) => (await login('newacct', password)).json().data;
    const status = async (token: string) => (await call('GET', '/api/v1/auth/me', token)).statusCode;

    const [one, two] = [await signIn('a-good-password'), await signIn('a-good-password')];
    const rotated = (await refresh(one.refreshToken)).json().data;
    // Requests already on their way with the previous token still work.
    expect([await status(one.accessToken), await status(rotated.accessToken)]).toEqual([200, 200]);
    expect((await refresh(one.refreshToken)).statusCode).toBe(401);

    // The web used to sign out without sending its refresh token.
    expect((await call('POST', '/api/v1/auth/logout', rotated.accessToken)).statusCode).toBe(200);
    expect([await status(one.accessToken), await status(rotated.accessToken), await status(two.accessToken)]).toEqual([401, 401, 200]);
    expect((await refresh(rotated.refreshToken)).statusCode).toBe(401);

    const three = await signIn('a-good-password');
    const change = await call('PUT', '/api/v1/auth/change-password', two.accessToken, { currentPassword: 'a-good-password', newPassword: 'another-password' });
    expect(change.statusCode).toBe(200);
    expect([await status(two.accessToken), await status(three.accessToken)]).toEqual([401, 401]);

    const four = await signIn('another-password');
    const reset = await call('POST', `/api/v1/roles/users/${four.user.id}/reset-password`, await ownerToken(), { password: 'a-good-password' });
    expect(reset.statusCode).toBe(200);
    expect(await status(four.accessToken)).toBe(401);
  });

  it('A13 a session signed in before sessions were tracked keeps working and is tracked from its next refresh', async () => {
    const old = (await login('newacct', 'a-good-password')).json().data;
    await prisma.refreshToken.updateMany({ where: { userId: old.user.id, revokedAt: null }, data: { sessionId: null } });
    const next = (await refresh(old.refreshToken)).json().data;
    expect((await call('GET', '/api/v1/auth/me', next.accessToken)).statusCode).toBe(200);
    expect((await call('POST', '/api/v1/auth/logout', next.accessToken, {})).statusCode).toBe(200);
    expect((await call('GET', '/api/v1/auth/me', next.accessToken)).statusCode).toBe(401);
  });

  it('A14 an inactive shop is neither offered nor given a token; a switched token ends with its session', async () => {
    const owner = (await login('owner1', 'a-new-password-1')).json().data;
    const ne = await prisma.shop.findFirstOrThrow({ where: { tenantId, code: 'NE' } });
    const switchTo = () => call('POST', '/api/v1/auth/switch-shop', owner.accessToken, { shopId: ne.id });
    const switched = (await switchTo()).json().data.accessToken as string;

    await prisma.shop.update({ where: { id: ne.id }, data: { isActive: false } });
    try {
      expect((await switchTo()).statusCode).toBe(403);
      const me = (await call('GET', '/api/v1/auth/me', owner.accessToken)).json().data;
      expect(me.shops.map((s: any) => s.code)).toEqual(['VE']);
    } finally {
      await prisma.shop.update({ where: { id: ne.id }, data: { isActive: true } });
    }

    expect((await call('GET', '/api/v1/auth/me', switched)).statusCode).toBe(200);
    expect((await call('POST', '/api/v1/auth/logout', switched)).statusCode).toBe(200);
    expect((await call('GET', '/api/v1/auth/me', switched)).statusCode).toBe(401);
  });
});
