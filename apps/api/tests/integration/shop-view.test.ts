import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { createInstallmentSale, day, prisma } from '../helpers/fixtures';

/**
 * SV — Expenses and transfers from another shop. Staff reach a record from its
 * own shop or from All Shops, whichever address they use.
 */
describe('SV. Expenses and transfers stay within their shops', () => {
  let app: FastifyInstance;
  let slug: string;
  let tenantId: string;
  let userId: string;
  let categoryId: string;
  /** Shops the user has, and one they have not. */
  let here: string;
  let there: string;
  let closed: string;
  const tokens = new Map<string, string>();

  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, shop: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { 'x-tenant-slug': slug, 'x-shop-id': shop, authorization: `Bearer ${tokens.get('staff')}` },
      ...(payload ? { payload } : {}),
    });

  const addExpense = async (shopId: string) =>
    (await prisma.expense.create({ data: { tenantId, shopId, expenseDate: day('2026-09-10'), category: 'rent', amount: 500, createdBy: userId } })).id;

  async function addTransfer(fromShopId: string, toShopId: string) {
    const product = await prisma.product.create({
      data: { tenantId, shopId: fromShopId, categoryId, brand: 'LG', modelNumber: `T-${randomUUID().slice(0, 6)}`, mrp: 20000, sellingPrice: 19000, purchasePrice: 15000, status: 'in_stock' },
    });
    return (await prisma.interShopTransfer.create({
      data: { tenantId, productId: product.id, fromShopId, toShopId, transferDate: day('2026-09-10'), transferPrice: 15000, gstAmount: 2288, initiatedBy: userId },
    })).id;
  }

  beforeAll(async () => {
    app = await buildApp();
    await prisma.permission.createMany({ data: ALL_PERMISSION_KEYS.map((key) => ({ key, module: key.split('.')[0] })), skipDuplicates: true });
    const sale = await createInstallmentSale({ emis: [{ due: '2026-12-04', amount: 3000 }] });
    tenantId = sale.tenantId;
    here = sale.shopId;
    slug = `sv-${randomUUID().slice(0, 8)}`;
    const plan = await prisma.plan.create({ data: { code: slug, name: 'All features' } });
    await prisma.planFeature.createMany({ data: ALL_FEATURE_KEYS.map((featureKey) => ({ planId: plan.id, featureKey, enabled: true })) });
    await prisma.tenant.update({ where: { id: tenantId }, data: { slug, planId: plan.id } });
    ({ categoryId } = await prisma.product.findFirstOrThrow({ where: { tenantId } }));

    const { id: _id, code: _code, name: _name, gstNumber: _gst, createdAt: _c, updatedAt: _u, ...shop } = await prisma.shop.findUniqueOrThrow({ where: { id: here } });
    const addShop = async (code: string) =>
      (await prisma.shop.create({ data: { ...shop, code: `${code}${slug.slice(3, 7)}`, name: code, gstNumber: `07${randomUUID().replace(/-/g, '').slice(0, 13).toUpperCase()}` } as never })).id;
    there = await addShop('TH');
    closed = await addShop('CL');

    const role = await prisma.role.create({ data: { tenantId, code: 'sv', name: 'sv' } });
    const permissions = await prisma.permission.findMany({ select: { id: true } });
    await prisma.rolePermission.createMany({ data: permissions.map((p) => ({ tenantId, roleId: role.id, permissionId: p.id })) });
    const user = await prisma.user.create({
      data: { tenantId, username: slug, passwordHash: 'x', fullName: 'Staff', phone: '9999999999', role: 'others', roleId: role.id },
    });
    userId = user.id;
    await prisma.userShop.createMany({ data: [here, there].map((shopId) => ({ tenantId, userId, shopId, isPrimary: shopId === here })) });
    tokens.set('staff', app.jwt.sign({ userId, username: slug, role: 'others', tenantId, shopId: here, isMobileOnly: false }));
  });

  afterAll(async () => {
    await app.close();
  });

  it('SV1 an expense opens, changes and goes only from its own shop or All Shops', async () => {
    const id = await addExpense(there);
    expect((await call('GET', `/expenses/${id}`, here)).statusCode).toBe(404);
    expect((await call('PUT', `/expenses/${id}`, here, { amount: 1 })).statusCode).toBe(404);
    expect((await call('DELETE', `/expenses/${id}`, here)).statusCode).toBe(404);
    expect(Number((await prisma.expense.findUniqueOrThrow({ where: { id } })).amount)).toBe(500);

    expect((await call('GET', `/expenses/${id}`, 'all')).statusCode).toBe(200);
    expect((await call('PUT', `/expenses/${id}`, there, { amount: 600 })).statusCode).toBe(200);
    expect((await call('DELETE', `/expenses/${id}`, there)).statusCode).toBe(200);

    const outside = await addExpense(closed);
    expect((await call('GET', `/expenses/${outside}`, 'all')).statusCode).toBe(404);
  });

  it('SV2 adding an expense in All Shops is refused, not filed under the login shop', async () => {
    const body = { expenseDate: '2026-09-11', category: 'rent', amount: 700 };
    const before = await prisma.expense.count({ where: { tenantId } });
    const refused = await call('POST', '/expenses', 'all', body);
    expect(refused.statusCode, refused.body).toBe(400);
    expect(await prisma.expense.count({ where: { tenantId } })).toBe(before);
    expect((await call('POST', '/expenses', there, body)).json().data.shopId).toBe(there);
  });

  it('SV3 a transfer opens from either of its shops, and not from a third', async () => {
    const id = await addTransfer(here, there);
    for (const shop of [here, there, 'all']) expect((await call('GET', `/transfers/${id}`, shop)).statusCode).toBe(200);
    const other = await addTransfer(there, closed);
    expect((await call('GET', `/transfers/${other}`, here)).statusCode).toBe(404);
    expect((await call('PUT', `/transfers/${other}/cancel`, here)).statusCode).toBe(404);
  });

  it('SV4 only the shop the goods are going to can receive them', async () => {
    const id = await addTransfer(here, there);
    expect((await call('PUT', `/transfers/${id}/receive`, here)).statusCode).toBe(404);
    expect((await prisma.interShopTransfer.findUniqueOrThrow({ where: { id } })).status).toBe('initiated');
    const received = await call('PUT', `/transfers/${id}/receive`, there);
    expect(received.statusCode, received.body).toBe(200);

    const outgoing = await addTransfer(here, closed);
    expect((await call('PUT', `/transfers/${outgoing}/receive`, 'all')).statusCode).toBe(404);
    expect((await call('PUT', `/transfers/${outgoing}/cancel`, here)).statusCode).toBe(200);
  });

  it('SV5 All Shops lists every shop\'s transfers; starting one needs a single shop', async () => {
    const incoming = await addTransfer(closed, there);
    const ids = (body: { data: Array<{ id: string }> }) => body.data.map((t) => t.id);
    expect(ids((await call('GET', '/transfers?pageSize=100', here)).json())).not.toContain(incoming);
    expect(ids((await call('GET', '/transfers?pageSize=100', 'all')).json())).toContain(incoming);
    expect(ids((await call('GET', '/transfers/incoming', 'all')).json())).toContain(incoming);

    const { productId } = await prisma.interShopTransfer.findUniqueOrThrow({ where: { id: await addTransfer(here, there) } });
    const refused = await call('POST', '/transfers', 'all', { productId, toShopId: there });
    expect(refused.statusCode, refused.body).toBe(400);
  });

  it('SV6 receiving, cancelling or starting a transfer twice at the same moment happens once', async () => {
    const ok = (all: Array<{ statusCode: number }>) => all.filter((r) => r.statusCode < 300).length;
    const received = await addTransfer(here, there);
    expect(ok(await Promise.all([1, 2, 3].map(() => call('PUT', `/transfers/${received}/receive`, there))))).toBe(1);
    const { productId } = await prisma.interShopTransfer.findUniqueOrThrow({ where: { id: received } });
    expect(await prisma.saleRecord.count({ where: { productId } })).toBe(1);
    expect(await prisma.productAuditTrail.count({ where: { referenceId: received, eventType: 'transferred_in' } })).toBe(1);

    const both = await addTransfer(here, there);
    expect(ok(await Promise.all([call('PUT', `/transfers/${both}/receive`, there), call('PUT', `/transfers/${both}/cancel`, here)]))).toBe(1);

    const unit = await prisma.product.create({
      data: { tenantId, shopId: here, categoryId, brand: 'LG', modelNumber: 'T-ONCE', mrp: 20000, sellingPrice: 19000, purchasePrice: 15000, status: 'in_stock' },
    });
    expect(ok(await Promise.all([1, 2, 3].map(() => call('POST', '/transfers', here, { productId: unit.id, toShopId: there }))))).toBe(1);
    expect(await prisma.interShopTransfer.count({ where: { productId: unit.id } })).toBe(1);
  });

  it('SV7 shops that list several phone numbers can still trade stock', async () => {
    const phones = { [here]: '98765432, 09876543210, 9876543211', [there]: '9812345678 / 9812345679' };
    for (const [id, phone] of Object.entries(phones)) await prisma.shop.update({ where: { id }, data: { phone } });
    // Only a shop met for the first time is copied, so forget the earlier tests' copies.
    await prisma.customer.updateMany({ where: { tenantId, customerCode: { startsWith: 'SHOP-' } }, data: { customerCode: `OLD-${slug}` } });
    await prisma.distributor.updateMany({ where: { tenantId, shopId: there }, data: { gstNumber: null } });

    const id = await addTransfer(here, there);
    const received = await call('PUT', `/transfers/${id}/receive`, there);
    expect(received.statusCode, received.body).toBe(200);
    const { gstNumber } = await prisma.shop.findUniqueOrThrow({ where: { id: here } });
    expect(await prisma.distributor.findFirstOrThrow({ where: { tenantId, shopId: there, gstNumber } })).toMatchObject({ phone: '9876543210', altPhone: '9876543211' });
    expect(await prisma.customer.findFirstOrThrow({ where: { tenantId, customerCode: { startsWith: 'SHOP-' } } })).toMatchObject({ phone: '9812345678', altPhone: '9812345679' });
  });
});
