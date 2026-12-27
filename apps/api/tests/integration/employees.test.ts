import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS, FeatureKey, ROLE_ADMIN_PERMISSIONS } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { prisma } from '../helpers/fixtures';

/** EP — Employee profiles: shop scope, private fields, search, clearing, deactivating. */
describe('EP. Employee profiles', () => {
  let app: FastifyInstance;
  let tenantId: string;
  let slug: string;
  const shops: Record<'A' | 'B' | 'C', string> = { A: '', B: '', C: '' };
  const tokens = new Map<string, string>();
  let phoneCounter = 0;

  const call = (who: string, method: 'GET' | 'POST' | 'PUT', path: string, payload?: object, shop = shops.A) =>
    app.inject({
      method,
      url: `/api/v1/employees${path}`,
      headers: { 'x-tenant-slug': slug, 'x-shop-id': shop, authorization: `Bearer ${tokens.get(who)}` },
      ...(payload ? { payload } : {}),
    });
  const ok = async (...args: Parameters<typeof call>) => {
    const res = await call(...args);
    expect(res.statusCode, res.body).toBeLessThan(300);
    return res.json();
  };
  const names = (body: { data: Array<{ user: { fullName: string } }> }) => body.data.map((e) => e.user.fullName).sort();

  async function addUser(fullName: string, shopIds: string[], extra: { roleId?: string; phone?: string; isActive?: boolean } = {}) {
    phoneCounter += 1;
    const user = await prisma.user.create({
      data: {
        tenantId, username: `${fullName.toLowerCase().replace(/\W+/g, '.')}-${slug}`, passwordHash: 'x', fullName,
        phone: extra.phone ?? `90000${String(phoneCounter).padStart(5, '0')}`, role: 'others', roleId: extra.roleId, isActive: extra.isActive ?? true,
      },
    });
    await prisma.userShop.createMany({ data: shopIds.map((shopId, i) => ({ tenantId, userId: user.id, shopId, isPrimary: i === 0 })) });
    return user;
  }

  async function addLogin(name: string, permissions: string[], shopIds: string[]) {
    const role = await prisma.role.create({ data: { tenantId, code: name, name } });
    const rows = await prisma.permission.findMany({ where: { key: { in: permissions } }, select: { id: true } });
    await prisma.rolePermission.createMany({ data: rows.map((p) => ({ tenantId, roleId: role.id, permissionId: p.id })) });
    const user = await addUser(name, shopIds, { roleId: role.id });
    tokens.set(name, app.jwt.sign({ userId: user.id, username: user.username, role: 'others', tenantId, shopId: shopIds[0], isMobileOnly: false }));
  }

  async function addProfile(fullName: string, shopId: string, data: object = {}, user: { phone?: string } = {}) {
    const { id: userId } = await addUser(fullName, [shopId], user);
    return prisma.employee.create({ data: { tenantId, userId, shopId, ...data } });
  }

  beforeAll(async () => {
    app = await buildApp();
    await prisma.permission.createMany({ data: ALL_PERMISSION_KEYS.map((key) => ({ key, module: key.split('.')[0] })), skipDuplicates: true });
    slug = `ep-${randomUUID().slice(0, 8)}`;
    // Employees is used on the web, so a plan without the mobile app still has it.
    const plan = await prisma.plan.create({ data: { code: slug, name: 'No mobile app' } });
    await prisma.planFeature.createMany({
      data: ALL_FEATURE_KEYS.map((featureKey) => ({ planId: plan.id, featureKey, enabled: featureKey !== FeatureKey.MOBILE_APP })),
    });
    tenantId = (await prisma.tenant.create({ data: { slug, name: 'Employees test', planId: plan.id } })).id;
    for (const code of ['A', 'B', 'C'] as const) {
      const shop = await prisma.shop.create({
        data: {
          tenantId, name: `Shop ${code}`, code: `${code}${slug.slice(3, 7)}`, gstNumber: `09${code}${slug.slice(3).toUpperCase()}1Z5`,
          panNumber: 'AAAAA0000A', addressLine1: '1 Test Road', city: 'Ghaziabad', state: 'Uttar Pradesh', pincode: '201001', phone: '9999999999',
        },
      });
      shops[code] = shop.id;
    }
    await addLogin('admin', ROLE_ADMIN_PERMISSIONS, [shops.A, shops.B]);
    await addLogin('manager', ['employees.list', 'employees.create', 'employees.edit'], [shops.A]);
    await addLogin('switcher', ['employees.list', 'employees.deactivate'], [shops.A]);
  });

  afterAll(async () => {
    await app.close();
  });

  it('EP1 a plan without the mobile app keeps the employee list', async () => {
    expect((await call('admin', 'GET', '/')).statusCode).toBe(200);
  });

  it('EP2 the list names each shop, and All Shops covers every shop the user can reach but no other', async () => {
    await addProfile('Anil Kumar', shops.A);
    await addProfile('Bina Rani', shops.B);
    await addProfile('Chetan Das', shops.C);
    const one = await ok('admin', 'GET', '/');
    expect(names(one)).toEqual(['Anil Kumar']);
    expect(one.data[0].shop).toMatchObject({ id: shops.A, name: 'Shop A' });
    const all = await ok('admin', 'GET', '/', undefined, 'all');
    expect(names(all)).toEqual(['Anil Kumar', 'Bina Rani']);
    expect(all.pagination.totalItems).toBe(2);
  });

  it('EP3 a profile of a shop outside the view cannot be opened or changed by ID', async () => {
    const other = await addProfile('Deepak Outside', shops.B, { designation: 'Driver' });
    const unreachable = await addProfile('Esha Outside', shops.C, { designation: 'Driver' });
    for (const [who, id, shop] of [
      ['admin', other.id, shops.A],
      ['manager', other.id, shops.A],
      ['admin', unreachable.id, 'all'],
    ] as const) {
      expect((await call(who, 'GET', `/${id}`, undefined, shop)).statusCode).toBe(404);
      expect((await call(who, 'PUT', `/${id}`, { designation: 'Changed' }, shop)).statusCode).toBe(404);
    }
    expect(await prisma.employee.count({ where: { id: { in: [other.id, unreachable.id] }, designation: 'Driver' } })).toBe(2);
    expect((await call('admin', 'GET', `/${other.id}`, undefined, 'all')).statusCode).toBe(200);
    expect((await call('admin', 'GET', `/${other.id}`, undefined, shops.B)).statusCode).toBe(200);
  });

  it('EP4 salary and Aadhaar leave the API only with their permission', async () => {
    const { id } = await addProfile('Farid Khan', shops.A, { salary: 21500, aadhaarNumber: '111122223333', address: '5 Test Lane' });
    const listed = (await ok('admin', 'GET', '/?search=Farid')).data[0];
    expect(listed).toMatchObject({ salary: '21500', aadhaarNumber: '111122223333' });
    expect((await ok('admin', 'GET', `/${id}`)).data).toMatchObject({ salary: '21500', aadhaarNumber: '111122223333' });

    for (const body of [
      await ok('manager', 'GET', '/?search=Farid'),
      await ok('manager', 'GET', `/${id}`),
      await ok('manager', 'PUT', `/${id}`, { designation: 'Sales' }),
    ]) {
      expect(JSON.stringify(body)).toContain('5 Test Lane');
      expect(JSON.stringify(body)).not.toMatch(/salary|aadhaar|21500|111122223333/i);
    }
  });

  it('EP5 someone who cannot see salary and Aadhaar can save the rest but not overwrite, clear or set them', async () => {
    const { id } = await addProfile('Gita Devi', shops.A, { salary: 18000, aadhaarNumber: '444455556666' });
    await ok('manager', 'PUT', `/${id}`, { designation: 'Cashier', address: null });
    for (const payload of [{ salary: null }, { salary: 1 }, { aadhaarNumber: null }, { designation: 'X', aadhaarNumber: '999988887777' }]) {
      expect((await call('manager', 'PUT', `/${id}`, payload)).statusCode, JSON.stringify(payload)).toBe(403);
    }
    const row = await prisma.employee.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ designation: 'Cashier', aadhaarNumber: '444455556666' });
    expect(Number(row.salary)).toBe(18000);

    const { id: userId } = await addUser('Hari Om', [shops.A]);
    expect((await call('manager', 'POST', '/', { userId, salary: 5000 })).statusCode).toBe(403);
    expect((await call('manager', 'POST', '/', { userId, designation: 'Helper' })).statusCode).toBe(201);
  });

  it('EP6 search finds a phone number, typed with or without spaces and country code', async () => {
    await addProfile('Indu Bala', shops.A, {}, { phone: '9812345678' });
    for (const search of ['9812345678', '98123 45678', '+91 98123-45678', '45678']) {
      expect(names(await ok('admin', 'GET', `/?search=${encodeURIComponent(search)}`)), search).toEqual(['Indu Bala']);
    }
    // A name with a digit in it is not treated as a phone number.
    expect(names(await ok('admin', 'GET', `/?search=${encodeURIComponent('indu 8')}`))).toEqual([]);
  });

  it('EP7 a deactivated profile leaves the normal list, can be found again and brought back', async () => {
    const { id } = await addProfile('Jatin Rao', shops.A);
    await ok('admin', 'PUT', `/${id}`, { isActive: false });
    expect(names(await ok('admin', 'GET', '/?search=Jatin'))).toEqual([]);
    expect(names(await ok('admin', 'GET', '/?search=Jatin&status=inactive'))).toEqual(['Jatin Rao']);
    expect(names(await ok('admin', 'GET', '/?search=Jatin&status=all'))).toEqual(['Jatin Rao']);
    expect((await prisma.user.findFirstOrThrow({ where: { employee: { id } } })).isActive).toBe(true);
    await ok('admin', 'PUT', `/${id}`, { isActive: true });
    expect(names(await ok('admin', 'GET', '/?search=Jatin'))).toEqual(['Jatin Rao']);
  });

  it('EP8 deactivating needs its own permission, and that permission alone does not allow editing', async () => {
    const { id } = await addProfile('Kiran Bedi', shops.A, { designation: 'Clerk' });
    expect((await call('manager', 'PUT', `/${id}`, { isActive: false })).statusCode).toBe(403);
    expect((await call('switcher', 'PUT', `/${id}`, { designation: 'Boss' })).statusCode).toBe(403);
    expect((await call('switcher', 'PUT', `/${id}`, { isActive: false, designation: 'Boss' })).statusCode).toBe(403);
    expect(await prisma.employee.findUniqueOrThrow({ where: { id } })).toMatchObject({ isActive: true, designation: 'Clerk' });
    await ok('switcher', 'PUT', `/${id}`, { isActive: false });
    expect(await prisma.employee.findUniqueOrThrow({ where: { id } })).toMatchObject({ isActive: false, designation: 'Clerk' });
  });

  it('EP9 the account picker offers every active account without a profile, however many there are', async () => {
    const added: string[] = [];
    for (let i = 1; i <= 25; i += 1) added.push((await addUser(`Picker ${String(i).padStart(2, '0')}`, [shops.A])).id);
    const linked = await prisma.employee.create({ data: { tenantId, userId: added[0], shopId: shops.A, isActive: false } });
    const off = await addUser('Picker Off', [shops.A], { isActive: false });

    const offered = (await ok('admin', 'GET', '/available-users')).data as Array<Record<string, unknown>>;
    const ids = offered.map((u) => u.id);
    expect(ids).toEqual(expect.arrayContaining(added.slice(1)));
    expect(ids).not.toContain(linked.userId);
    expect(ids).not.toContain(off.id);
    expect(Object.keys(offered[0]).sort()).toEqual(['fullName', 'id', 'role', 'username']);
    // Seeing accounts is still its own permission.
    expect((await call('manager', 'GET', '/available-users')).statusCode).toBe(403);
  });

  it('EP10 a profile is added to one shop, never to a guessed one in All Shops', async () => {
    const { id: userId } = await addUser('Lata Sen', [shops.B]);
    const refused = await call('admin', 'POST', '/', { userId }, 'all');
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toMatch(/single shop/i);
    expect(await prisma.employee.count({ where: { userId } })).toBe(0);
    expect((await ok('admin', 'POST', '/', { userId, salary: 0 }, shops.B)).data).toMatchObject({ shopId: shops.B, salary: '0' });
  });

  it('EP11 a salary too large to store is refused as a mistake in the form', async () => {
    const { id } = await addProfile('Mohan Lal', shops.A);
    expect((await call('admin', 'PUT', `/${id}`, { salary: 100_000_000 })).statusCode).toBe(400);
  });
});
