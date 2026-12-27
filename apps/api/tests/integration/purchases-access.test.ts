import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { day, prisma, toNumber } from '../helpers/fixtures';

/**
 * Purchases and products through the real HTTP app: which shop's records a request reaches, who
 * may see or record what, and that a bill's figures agree with its units. Every test builds its
 * own tenant; all names and numbers are made up.
 */
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await prisma.permission.createMany({
    data: ALL_PERMISSION_KEYS.map((key) => ({ key, module: key.split('.')[0] })),
    skipDuplicates: true,
  });
});

afterAll(async () => {
  await app.close();
});

const BASE = ['distributors.list', 'products.list', 'products.detail', 'purchases.list', 'purchases.detail'];
const ROLES: Record<string, string[]> = {
  everything: ALL_PERMISSION_KEYS.filter((k) => k !== 'sales.view_sanitized'),
  // Sees a unit, but not what happened to it.
  noHistory: BASE,
  billedOnly: [...BASE, 'purchases.create'],
  unbilledOnly: [...BASE, 'purchases.create_unbilled'],
};

async function world() {
  const tag = randomUUID().slice(0, 8);
  const plan = await prisma.plan.upsert({ where: { code: 'purchases-test' }, update: {}, create: { code: 'purchases-test', name: 'All features' } });
  await prisma.planFeature.createMany({
    data: ALL_FEATURE_KEYS.map((featureKey) => ({ planId: plan.id, featureKey, enabled: true })),
    skipDuplicates: true,
  });
  const slug = `pur-${tag}`;
  const { id: tenantId } = await prisma.tenant.create({ data: { slug, name: `Purchases ${tag}`, planId: plan.id } });
  const shop = async (code: string) =>
    (await prisma.shop.create({
      data: {
        tenantId, name: `${code} Shop`, code, gstNumber: `09${code}${tag.slice(0, 6).toUpperCase()}1Z5`, panNumber: 'AAAAA0000A',
        addressLine1: '1 Test Road', city: 'Testpur', state: 'Uttar Pradesh', pincode: '201001', phone: '9999999999',
      },
    })).id;
  const [shopA, shopB, shopC] = [await shop('SA'), await shop('SB'), await shop('SC')];

  const permissionId = new Map((await prisma.permission.findMany({ select: { id: true, key: true } })).map((p) => [p.key, p.id]));
  /** Everyone works in shops A and B; shop C is out of reach. */
  const user = async (role: keyof typeof ROLES, legacyRole: 'admin' | 'others' = 'others') => {
    const { id: roleId } = await prisma.role.create({ data: { tenantId, code: role, name: role } });
    await prisma.rolePermission.createMany({ data: ROLES[role].map((k) => ({ tenantId, roleId, permissionId: permissionId.get(k)! })) });
    const row = await prisma.user.create({
      data: { tenantId, username: `${role}-${tag}`, passwordHash: 'x', fullName: role, phone: '9999999999', role: legacyRole, roleId },
    });
    await prisma.userShop.createMany({ data: [shopA, shopB].map((shopId, i) => ({ tenantId, userId: row.id, shopId, isPrimary: i === 0 })) });
    return {
      id: row.id,
      token: app.jwt.sign({ userId: row.id, username: row.username, role: row.role, tenantId, shopId: shopA, isMobileOnly: false }),
    };
  };
  const boss = await user('everything', 'admin');

  const category = (await prisma.productCategory.create({ data: { tenantId, name: 'Fans', slug: `fans-${tag}`, path: `fans-${tag}`, isLeaf: true } })).id;
  const supplier = async (shopId: string, companyName: string) =>
    (await prisma.distributor.create({
      data: {
        tenantId, shopId, companyName, contactPerson: 'Contact', phone: '9000000001',
        addressLine1: 'Market Road', city: 'Testpur', state: 'Uttar Pradesh', pincode: '201001',
      },
    })).id;
  /** A bill of one ₹800 unit, with the unit's history. */
  const bill = async (shopId: string, invoiceNumber: string, extra: Record<string, unknown> = {}) => {
    const distributorId = await supplier(shopId, `Supplier of ${invoiceNumber}`);
    const purchase = await prisma.purchase.create({
      data: { tenantId, shopId, distributorId, invoiceNumber, invoiceDate: day('2026-09-01'), totalAmount: 800, netAmount: 800, ...extra },
    });
    const product = await prisma.product.create({
      data: {
        tenantId, shopId, categoryId: category, distributorId, purchaseId: purchase.id, brand: 'Testbrand', modelNumber: 'TB-1',
        mrp: 1000, sellingPrice: 900, purchasePrice: 800, status: 'in_stock',
      },
    });
    await prisma.productAuditTrail.create({ data: { tenantId, productId: product.id, eventType: 'purchased', toShopId: shopId, notes: 'arrived' } });
    return { id: purchase.id, productId: product.id, distributorId };
  };

  const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, shopHeader: string, payload?: object, as: { token: string } = boss) =>
    app.inject({
      method, url: `/api/v1${url}`, payload,
      headers: { 'x-tenant-slug': slug, authorization: `Bearer ${as.token}`, 'x-shop-id': shopHeader },
    });

  return { tenantId, shopA, shopB, shopC, boss, user, category, supplier, bill, call };
}

type World = Awaited<ReturnType<typeof world>>;

const billed = (w: World, distributorId: string, totals: Record<string, number>, costs = [100, 250.5]) => ({
  distributorId, invoiceNumber: `INV-${randomUUID().slice(0, 6)}`, invoiceDate: '2026-09-10', ...totals,
  items: costs.map((purchasePrice) => ({ categoryId: w.category, brand: 'Testbrand', modelNumber: 'TB-2', mrp: 500, purchasePrice })),
});

const sheet = (w: World, billedSheet: boolean) => ({
  billed: billedSheet,
  fileName: 'sheet.xlsx',
  sourceFormat: billedSheet ? 'purchase_sheet' : 'unbilled_sheet',
  rows: [{
    rowNumber: 2, invoiceNumber: billedSheet ? 'B-1' : 'FURN1', invoiceDate: '2026-09-02', distributorName: 'Sheet Supplier',
    categoryId: w.category, brand: 'Testbrand', modelNumber: 'TB-3', quantity: 1, rate: 700,
  }],
});

describe('S. Records reached by their id belong to the shop in view', () => {
  it('S1 a purchase of another shop cannot be opened, edited or paid', async () => {
    const w = await world();
    const b = await w.bill(w.shopB, 'B-100');
    const payment = { amount: 100, paymentMode: 'cash', paymentDate: '2026-10-01' };

    const refused = [
      await w.call('GET', `/purchases/${b.id}`, w.shopA),
      await w.call('PUT', `/purchases/${b.id}`, w.shopA, { notes: 'changed' }),
      await w.call('POST', `/purchases/${b.id}/payments`, w.shopA, payment),
    ];
    expect(refused.map((r) => r.statusCode)).toEqual([404, 404, 404]);
    const after = await prisma.purchase.findUniqueOrThrow({ where: { id: b.id } });
    expect([after.notes, toNumber(after.amountPaid)]).toEqual([null, 0]);

    // In its own shop, and in All Shops, it works as before.
    expect((await w.call('GET', `/purchases/${b.id}`, w.shopB)).statusCode).toBe(200);
    expect((await w.call('GET', `/purchases/${b.id}`, 'all')).statusCode).toBe(200);
    expect((await w.call('POST', `/purchases/${b.id}/payments`, 'all', payment)).statusCode).toBe(201);
    // All Shops is the person's shops, not the whole tenant.
    const c = await w.bill(w.shopC, 'C-100');
    expect((await w.call('GET', `/purchases/${c.id}`, 'all')).statusCode).toBe(404);
  });

  it('S2 a unit of another shop cannot be opened, edited, looked up or checked', async () => {
    const w = await world();
    const { productId } = await w.bill(w.shopB, 'B-200');
    const every = async (shop: string) => [
      await w.call('GET', `/products/${productId}`, shop),
      await w.call('GET', `/products/${productId}/history`, shop),
      await w.call('GET', `/products/${productId}/can-sell`, shop),
      await w.call('PUT', `/products/${productId}`, shop, { color: 'Red' }),
    ].map((r) => r.statusCode);

    expect(await every(w.shopA)).toEqual([404, 404, 404, 404]);
    expect((await w.call('POST', `/products/${productId}/enrich`, w.shopA)).statusCode).toBe(404);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: productId } })).color).toBeNull();
    expect(await every(w.shopB)).toEqual([200, 200, 200, 200]);
    expect(await every('all')).toEqual([200, 200, 200, 200]);
  });

  it('S3 import history in All Shops leaves out shops the person does not work in', async () => {
    const w = await world();
    for (const shopId of [w.shopA, w.shopB, w.shopC]) {
      await prisma.purchaseImportBatch.create({
        data: { tenantId: w.tenantId, shopId, fileName: `${shopId}.xlsx`, sourceFormat: 'mapped_columns', createdBy: w.boss.id },
      });
    }
    const shops = async (header: string) =>
      (await w.call('GET', '/purchases/import/batches', header)).json().data.map((b: { shop: { code: string } }) => b.shop.code).sort();
    expect(await shops('all')).toEqual(['SA', 'SB']);
    expect(await shops(w.shopB)).toEqual(['SB']);
  });

  it('S4 the purchase list and the invoice-number check follow the shop in view, whatever the role', async () => {
    const w = await world();
    const b = await w.bill(w.shopB, 'B-400');
    const listed = async (header: string) =>
      (await w.call('GET', `/purchases?allShops=true&distributorId=${b.distributorId}`, header)).json().data.length;
    expect([await listed(w.shopA), await listed(w.shopB), await listed('all')]).toEqual([0, 1, 1]);

    const known = async (header: string) =>
      (await w.call('GET', '/purchases/check-invoice?invoiceNumber=b-400', header)).json().data.exists;
    expect([await known(w.shopA), await known(w.shopB)]).toEqual([false, true]);
  });

  it('S5 a purchase or unit is only ever added to one chosen shop', async () => {
    const w = await world();
    const s = await w.supplier(w.shopA, 'Alpha Traders');
    const body = billed(w, s, { totalAmount: 350.5 });
    const refused = await w.call('POST', '/purchases', 'all', body);
    expect([refused.statusCode, refused.json().error]).toEqual([400, 'Switch to a single shop to record a purchase']);
    const unit = { categoryId: w.category, brand: 'Testbrand', modelNumber: 'TB-9', mrp: 500, purchasePrice: 400 };
    expect((await w.call('POST', '/products', 'all', unit)).statusCode).toBe(400);
    expect(await prisma.product.count({ where: { tenantId: w.tenantId } })).toBe(0);
    expect((await w.call('POST', '/purchases', w.shopA, body)).statusCode).toBe(201);
  });
});

describe('H. A unit\'s history', () => {
  it('H1 is only sent to those who may see it', async () => {
    const w = await world();
    const { productId } = await w.bill(w.shopA, 'A-1');
    const viewer = await w.user('noHistory');
    const opened = await w.call('GET', `/products/${productId}`, w.shopA, undefined, viewer);
    expect(opened.statusCode).toBe(200);
    expect(opened.body).not.toContain('arrived');
    expect((await w.call('GET', `/products/${productId}/history`, w.shopA, undefined, viewer)).statusCode).toBe(403);
    expect((await w.call('GET', `/products/${productId}/history`, w.shopA)).json().data).toHaveLength(1);
  });
});

describe('T. A bill\'s goods value agrees with its units', () => {
  it('T1 refuses a total its units do not add up to, and allows rounding and a discount', async () => {
    const w = await world();
    const s = await w.supplier(w.shopA, 'Alpha Traders');
    const save = (totals: Record<string, number>, costs?: number[]) => w.call('POST', '/purchases', w.shopA, billed(w, s, totals, costs));

    const wrong = await save({ totalAmount: 3505 });
    expect([wrong.statusCode, wrong.json().error]).toEqual([
      400, 'The goods value ₹3,505.00 does not match the 2 units on this bill, which add up to ₹350.50. Correct the total or the unit prices.',
    ]);
    expect(await prisma.purchase.count({ where: { tenantId: w.tenantId } })).toBe(0);

    expect((await save({ totalAmount: 350.5, gstAmount: 63.09 })).statusCode).toBe(201);
    // Rounded to the rupee on paper.
    expect((await save({ totalAmount: 351 })).statusCode).toBe(201);
    expect((await save({ totalAmount: 352 })).statusCode).toBe(400);
    // Unit costs may already have the discount taken off, as an imported bill's do.
    expect((await save({ totalAmount: 400, discountAmount: 49.5 })).statusCode).toBe(201);
    // ₹1,000 over 300 units is ₹3.33 each: a paisa a unit is rounding too.
    expect((await save({ totalAmount: 1000 }, Array(300).fill(3.33))).statusCode).toBe(201);
  });

  it('T2 editing checks a changed total, and leaves what is owed alone when no figure changed', async () => {
    const w = await world();
    // As imported: the printed total, 40 paise off its parts.
    const b = await w.bill(w.shopA, 'A-2', { gstAmount: 144.4, netAmount: 944 });
    const edit = (body: object) => w.call('PUT', `/purchases/${b.id}`, w.shopA, body);
    const net = async () => toNumber((await prisma.purchase.findUniqueOrThrow({ where: { id: b.id } })).netAmount);

    expect((await edit({ totalAmount: 800, gstAmount: 144.4, discountAmount: 0, notes: 'checked' })).statusCode).toBe(200);
    expect(await net()).toBe(944);
    const wrong = await edit({ totalAmount: 8000 });
    expect([wrong.statusCode, wrong.json().error]).toEqual([400, expect.stringContaining('the 1 unit on this bill, which adds up to ₹800.00')]);
    expect((await edit({ gstAmount: 150 })).statusCode).toBe(200);
    expect(await net()).toBe(950);
  });
});

describe('R. What a product type insists on', () => {
  it('R1 takes the brand from its own field, and still asks for the other required details', async () => {
    const w = await world();
    const s = await w.supplier(w.shopA, 'Alpha Traders');
    await prisma.categoryAttribute.createMany({
      data: ['brand', 'screen_size'].map((attributeName) => ({
        tenantId: w.tenantId, categoryId: w.category, attributeName, attributeLabel: attributeName, attributeType: 'text' as const, isRequired: true,
      })),
    });
    await w.call('PUT', '/purchases/unbilled-series', w.shopA, { categoryId: w.category, prefix: 'FAN', startNumber: 1 });
    const saves = async (dynamicAttributes: object) => {
      const item = { categoryId: w.category, brand: 'Testbrand', modelNumber: 'TB-7', mrp: 500, purchasePrice: 400, dynamicAttributes };
      const header = { distributorId: s, invoiceDate: '2026-09-10', items: [item] };
      return [
        await w.call('POST', '/purchases', w.shopA, { ...header, invoiceNumber: 'R-1', totalAmount: 400 }),
        await w.call('POST', '/purchases/unbilled', w.shopA, { ...header, seriesCategoryId: w.category }),
        await w.call('POST', '/products', w.shopA, item),
      ].map((r) => r.statusCode);
    };
    expect(await saves({})).toEqual([400, 400, 400]);
    expect(await saves({ screen_size: '43' })).toEqual([201, 201, 201]);
  });
});

describe('U. Goods bought without a bill follow their own permission', () => {
  it('U1 each kind of sheet needs the permission for that kind', async () => {
    const w = await world();
    const people = { billed: await w.user('billedOnly'), unbilled: await w.user('unbilledOnly') };
    const attempt = async (who: keyof typeof people, billedSheet: boolean) => {
      const as = people[who];
      const saved = await w.call('POST', '/purchases/import/drafts', w.shopA, sheet(w, billedSheet), as);
      return [
        saved.statusCode,
        (await w.call('POST', '/purchases/import/preview', w.shopA, sheet(w, billedSheet), as)).statusCode,
        (await w.call('POST', '/purchases/import', w.shopA, sheet(w, billedSheet), as)).statusCode,
      ];
    };
    expect(await attempt('billed', true)).toEqual([201, 200, 201]);
    expect(await attempt('unbilled', false)).toEqual([201, 200, 201]);
    expect(await attempt('billed', false)).toEqual([403, 403, 403]);
    expect(await attempt('unbilled', true)).toEqual([403, 403, 403]);
    // Naming the items on either kind of sheet is the same work.
    const forget = { nameKeys: ['nothing'] };
    for (const as of Object.values(people)) {
      expect((await w.call('DELETE', '/purchases/import/classifications', w.shopA, forget, as)).statusCode).toBe(200);
    }
  });

  it('U2 a saved sheet can only be seen, continued or dropped as the kind it is', async () => {
    const w = await world();
    const billedOnly = await w.user('billedOnly');
    const unbilledOnly = await w.user('unbilledOnly');
    const keep = async (billedSheet: boolean) => (await w.call('POST', '/purchases/import/drafts', w.shopA, sheet(w, billedSheet))).json().data.id as string;
    const withBill = await keep(true);
    const without = await keep(false);

    const waiting = async (as: { token: string }) =>
      (await w.call('GET', '/purchases/import/drafts/pending', w.shopA, undefined, as)).json().data.drafts.map((d: { id: string }) => d.id);
    expect(await waiting(billedOnly)).toEqual([withBill]);
    expect(await waiting(unbilledOnly)).toEqual([without]);
    expect((await waiting(w.boss)).sort()).toEqual([withBill, without].sort());

    const open = async (id: string, as: { token: string }) => (await w.call('GET', `/purchases/import/drafts/${id}`, w.shopA, undefined, as)).statusCode;
    expect([await open(without, billedOnly), await open(withBill, billedOnly)]).toEqual([403, 200]);
    expect([await open(without, unbilledOnly), await open(withBill, unbilledOnly)]).toEqual([200, 403]);
    expect((await w.call('DELETE', `/purchases/import/drafts/${without}`, w.shopA, undefined, billedOnly)).statusCode).toBe(403);
    expect((await w.call('POST', `/purchases/import/drafts/${without}/discard-invoices`, w.shopA, { keys: ['x'] }, billedOnly)).statusCode).toBe(403);

    // Calling an unbilled sheet billed does not get round it.
    const disguised = { ...sheet(w, true), draftId: without };
    expect((await w.call('POST', '/purchases/import', w.shopA, disguised, billedOnly)).statusCode).toBe(409);
    expect(await prisma.purchase.count({ where: { tenantId: w.tenantId } })).toBe(0);
  });
});
