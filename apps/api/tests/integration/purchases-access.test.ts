import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { prisma, toNumber } from '../helpers/fixtures';
import { billed, purchasesWorld, seedPermissions, type World } from '../helpers/purchases-world';

/**
 * Purchases and products through the real HTTP app: which shop's records a request reaches, who
 * may see or record what, and that a bill's figures agree with its units. Every test builds its
 * own tenant; all names and numbers are made up.
 */
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await seedPermissions();
});

afterAll(async () => {
  await app.close();
});

const world = () => purchasesWorld(app);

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
      (await w.call('GET', `/purchases/check-invoice?invoiceNumber=b-400&distributorId=${b.distributorId}`, header)).json().data.duplicate !== null;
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

describe('L. The stock list\'s search', () => {
  it('L1 finds units by the invoice they came on, in every category and only in the shop in view', async () => {
    const w = await world();
    const other = await w.bill(w.shopA, 'ZZ/26-27/0053');
    const { productId } = await w.bill(w.shopA, 'ZZ/26-27/0052');
    await w.bill(w.shopB, 'ZZ/26-27/0052');
    const { id: battery } = await prisma.productCategory.create({
      data: { tenantId: w.tenantId, name: 'Battery', slug: `bat-${productId}`, path: `bat-${productId}`, isLeaf: true },
    });
    await prisma.product.update({ where: { id: productId }, data: { categoryId: battery, modelNumber: 'BC-1' } });

    const units = async (search: string) =>
      (await w.call('GET', `/products?search=${encodeURIComponent(search)}`, w.shopA)).json().data.map((p: { id: string }) => p.id);
    expect(await units('zz/26-27/0052')).toEqual([productId]);
    expect((await units('ZZ/26-27')).sort()).toEqual([productId, other.productId].sort());
    const grouped = async (query: string) => (await w.call('GET', `/products/grouped?${query}`, w.shopA)).json().data;
    expect(await grouped('search=ZZ/26-27/0052')).toMatchObject([{ modelNumber: 'BC-1', quantity: 1 }]);
    // Asked for one category, it stays in it.
    expect(await grouped(`search=ZZ/26-27/0052&categoryId=${w.category}`)).toEqual([]);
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
