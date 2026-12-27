import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PrismaClient, type Prisma } from '@prisma/client';
import type { PurchaseImportRow } from '@retailerp/shared-types';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS, SYSTEM_ROLES } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { tenantContext } from '../../src/config/tenant-context.js';
import { deleteTransactions, recordSupplierPayment } from '../../src/modules/bank-statements/bank-statements.service.js';
import { distributorsService } from '../../src/modules/distributors/distributors.service.js';
import { purchaseImportService } from '../../src/modules/purchases/purchases.import.js';
import { day, prisma, toNumber } from '../helpers/fixtures';

// The duplicate check asks a model about unsure names when a key is configured; tests never call out.
vi.mock('../../src/modules/distributors/name-adjudicator.js', () => ({
  adjudicatorEnabled: () => false,
  adjudicateNames: async () => [],
  uncertainPairs: () => [],
}));

/**
 * Distributors through the real HTTP app: money (split payments, advances, header shop), the
 * destructive actions (clear, delete, merge) and supplier identity (CRUD, duplicates, import).
 * Every test builds its own tenant; all names and numbers are made up.
 */
let app: FastifyInstance;
/** Its own connections, apart from the app's: holds rows while requests pile up behind them. */
const holder = new PrismaClient();

beforeAll(async () => {
  app = await buildApp();
  await prisma.permission.createMany({
    data: ALL_PERMISSION_KEYS.map((key) => ({ key, module: key.split('.')[0] })),
    skipDuplicates: true,
  });
});

afterAll(async () => {
  await app.close();
  await holder.$disconnect();
});

const CLERK_PERMISSIONS = ['nav.distributors', 'distributors.list', 'distributors.detail'];

async function world(options: { features?: Record<string, boolean> } = {}) {
  const tag = randomUUID().slice(0, 8);
  const plan = await prisma.plan.upsert({ where: { code: 'distributors-test' }, update: {}, create: { code: 'distributors-test', name: 'All features' } });
  await prisma.planFeature.createMany({
    data: ALL_FEATURE_KEYS.map((featureKey) => ({ planId: plan.id, featureKey, enabled: true })),
    skipDuplicates: true,
  });
  const slug = `dist-${tag}`;
  const tenant = await prisma.tenant.create({ data: { slug, name: `Distributors ${tag}`, planId: plan.id } });
  const tenantId = tenant.id;
  for (const [featureKey, enabled] of Object.entries(options.features ?? {})) {
    await prisma.tenantFeature.create({ data: { tenantId, featureKey, enabled } });
  }

  const shop = (code: string) =>
    prisma.shop.create({
      data: {
        tenantId, name: `${code} Shop`, code, gstNumber: `09${code}${tag.slice(0, 6).toUpperCase()}1Z5`.slice(0, 15),
        panNumber: 'AAAAA0000A', addressLine1: '1 Test Road', city: 'Testpur', state: 'Uttar Pradesh', pincode: '201001', phone: '9999999999',
      },
    });
  const shopA = await shop('SA');
  const shopB = await shop('SB');

  const permissionId = new Map((await prisma.permission.findMany({ select: { id: true, key: true } })).map((p) => [p.key, p.id]));
  const roleIds = new Map<string, string>();
  const roles = [
    ...SYSTEM_ROLES.filter((r) => r.code === 'owner' || r.code === 'admin').map((r) => ({ code: r.code, name: r.name, permissions: r.permissions as readonly string[] })),
    { code: 'clerk', name: 'Clerk', permissions: CLERK_PERMISSIONS },
  ];
  for (const r of roles) {
    const role = await prisma.role.create({ data: { tenantId, code: r.code, name: r.name, isSystem: r.code !== 'clerk' } });
    await prisma.rolePermission.createMany({ data: r.permissions.map((k) => ({ tenantId, roleId: role.id, permissionId: permissionId.get(k)! })) });
    roleIds.set(r.code, role.id);
  }

  const user = async (username: string, role: string, shops: string[]) => {
    const row = await prisma.user.create({
      data: {
        tenantId, username, passwordHash: 'x', fullName: username, phone: '9999999999',
        role: role === 'clerk' ? 'others' : (role as 'owner' | 'admin'), roleId: roleIds.get(role)!,
      },
    });
    await prisma.userShop.createMany({ data: shops.map((shopId, i) => ({ tenantId, userId: row.id, shopId, isPrimary: i === 0 })) });
    const token = app.jwt.sign({ userId: row.id, username, role: row.role, tenantId, shopId: shops[0], isMobileOnly: false });
    return { id: row.id, token };
  };
  const owner = await user('owner', 'owner', [shopA.id, shopB.id]);
  const ownerA = await user('owner-a', 'owner', [shopA.id]);
  const admin = await user('admin', 'admin', [shopA.id, shopB.id]);
  const clerk = await user('clerk', 'clerk', [shopA.id, shopB.id]);

  const category = await prisma.productCategory.create({ data: { tenantId, name: 'Fans', slug: `fans-${tag}`, path: `fans-${tag}`, isLeaf: true } });
  const category2 = await prisma.productCategory.create({ data: { tenantId, name: 'Coolers', slug: `coolers-${tag}`, path: `coolers-${tag}`, isLeaf: true } });

  const call = (
    method: 'GET' | 'POST' | 'PUT',
    url: string,
    as: { token: string } = owner,
    payload?: object,
    shopHeader?: string,
  ) =>
    app.inject({
      method,
      url: `/api/v1/distributors${url}`,
      headers: { 'x-tenant-slug': slug, authorization: `Bearer ${as.token}`, ...(shopHeader ? { 'x-shop-id': shopHeader } : {}) },
      payload,
    });

  let n = 0;
  const supplier = (companyName: string, extra: Record<string, unknown> = {}) =>
    prisma.distributor.create({
      data: {
        tenantId, shopId: shopA.id, companyName, contactPerson: 'Contact', phone: `90000${String(++n).padStart(5, '0')}`,
        addressLine1: 'Market Road', city: 'Testpur', state: 'Uttar Pradesh', pincode: '201001', ...extra,
      },
    });
  const bill = (
    shopId: string,
    distributorId: string,
    invoiceNumber: string,
    date: string,
    amount: number,
    extra: Record<string, unknown> = {},
  ) =>
    prisma.purchase.create({
      data: { tenantId, shopId, distributorId, invoiceNumber, invoiceDate: day(date), totalAmount: amount, netAmount: amount, ...extra },
    });
  const unit = (shopId: string, distributorId: string, purchaseId: string | null, status: 'in_stock' | 'sold' = 'in_stock') =>
    prisma.product.create({
      data: {
        tenantId, shopId, categoryId: category.id, distributorId, purchaseId, brand: 'Testbrand', modelNumber: 'TB-1',
        mrp: 1000, sellingPrice: 900, purchasePrice: 800, status,
      },
    });
  const bankRow = async (shopId: string, distributorId: string) => {
    const statement = await prisma.bankStatement.create({
      data: { tenantId, shopId, fileName: 's.pdf', fileHash: `h-${randomUUID()}`, fileType: 'pdf', fileSize: 1, bank: 'Test Bank', parseMethod: 'pdf-text' },
    });
    return prisma.statementTransaction.create({
      data: {
        tenantId, statementId: statement.id, shopId, bank: 'Test Bank', date: day('2026-09-15'), description: 'TO SUPPLIER',
        amount: -500, direction: 'debit', channel: 'NEFT/IMPS/RTGS', fingerprint: randomUUID(), rowIndex: 0, distributorId,
      },
    });
  };
  const billState = async (...ids: string[]) =>
    Object.fromEntries(
      (await prisma.purchase.findMany({ where: { id: { in: ids } } })).map((b) => [b.invoiceNumber, [toNumber(b.amountPaid), b.paymentStatus]]),
    );

  return {
    tenantId, slug, shopA: shopA.id, shopB: shopB.id, owner, ownerA, admin, clerk, category: category.id, category2: category2.id,
    call, supplier, bill, unit, bankRow, billState,
  };
}

const pay = (tenders: Array<{ amount: number; paymentMode: string; referenceNumber?: string }>, paymentDate = '2026-10-01') => ({
  tenders,
  paymentDate,
});

describe('P. Paying a supplier', () => {
  it('P1 splits one payment over the oldest bills of the header shop, keeping each part\'s mode and reference', async () => {
    const w = await world();
    const s = await w.supplier('Alpha Traders');
    const elsewhere = await w.bill(w.shopB, s.id, 'B-OLD', '2026-08-01', 1000);
    const a1 = await w.bill(w.shopA, s.id, 'A-1', '2026-09-01', 1000);
    const a2 = await w.bill(w.shopA, s.id, 'A-2', '2026-09-10', 1000);

    const res = await w.call('POST', `/${s.id}/payments`, w.owner, pay([
      { amount: 1500, paymentMode: 'cash' },
      { amount: 1000, paymentMode: 'cheque', referenceNumber: 'CHQ-1' },
    ]), w.shopA);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ totalDistributed: 2000, invoicesPaidFull: 2, invoicesPaidPartial: 0, advanceAmount: 500, remainingAmount: 0 });

    expect(await w.billState(elsewhere.id, a1.id, a2.id)).toEqual({ 'B-OLD': [0, 'pending'], 'A-1': [1000, 'paid'], 'A-2': [1000, 'paid'] });
    const rows = await prisma.purchasePayment.findMany({ where: { purchaseId: { in: [a1.id, a2.id] } }, orderBy: [{ amount: 'desc' }] });
    expect(rows.map((r) => [r.purchaseId, toNumber(r.amount), r.paymentMode, r.referenceNumber])).toEqual([
      [a1.id, 1000, 'cash', null],
      [a2.id, 500, 'cash', null],
      [a2.id, 500, 'cheque', 'CHQ-1'],
    ]);
    const advance = await prisma.supplierAdvance.findFirstOrThrow({ where: { distributorId: s.id } });
    expect([toNumber(advance.remaining), advance.shopId, advance.paymentMode, advance.referenceNumber]).toEqual([500, w.shopA, 'cheque', 'CHQ-1']);
  });

  it('P2 parts that add up to the bill leave it paid, to the paisa', async () => {
    const w = await world();
    const s = await w.supplier('Paisa Traders');
    const b = await w.bill(w.shopA, s.id, 'P-1', '2026-09-01', 300.3);
    const res = await w.call('POST', `/${s.id}/payments`, w.owner, pay([
      { amount: 100.1, paymentMode: 'cash' },
      { amount: 200.2, paymentMode: 'upi', referenceNumber: 'UPI-1' },
    ]), w.shopA);
    expect(res.json().data).toMatchObject({ totalDistributed: 300.3, invoicesPaidFull: 1, invoicesPaidPartial: 0, advanceAmount: 0 });
    expect(await w.billState(b.id)).toEqual({ 'P-1': [300.3, 'paid'] });
  });

  it('P3 bills of the same date are paid in the order they were entered', async () => {
    const w = await world();
    const s = await w.supplier('Order Traders');
    // Entered second but stored first, so only the entry time can tell them apart.
    const second = await w.bill(w.shopA, s.id, 'SECOND', '2026-09-01', 1000, { createdAt: new Date('2026-09-02T10:00:00Z') });
    const first = await w.bill(w.shopA, s.id, 'FIRST', '2026-09-01', 1000, { createdAt: new Date('2026-09-01T10:00:00Z') });
    await w.call('POST', `/${s.id}/payments`, w.owner, pay([{ amount: 1000, paymentMode: 'cash' }]), w.shopA);
    expect(await w.billState(first.id, second.id)).toEqual({ FIRST: [1000, 'paid'], SECOND: [0, 'pending'] });
  });

  it('P4 All Shops pays every shop\'s bills and keeps the excess as an advance in the supplier\'s own shop', async () => {
    const w = await world();
    const s = await w.supplier('Everywhere Traders');
    const b = await w.bill(w.shopB, s.id, 'B-1', '2026-08-01', 1000);
    const a = await w.bill(w.shopA, s.id, 'A-1', '2026-09-01', 1000);
    const res = await w.call('POST', `/${s.id}/payments`, w.owner, pay([{ amount: 2500, paymentMode: 'bank_transfer' }]), 'all');
    expect(res.json().data).toMatchObject({ totalDistributed: 2000, advanceAmount: 500, remainingAmount: 0 });
    expect(await w.billState(a.id, b.id)).toEqual({ 'B-1': [1000, 'paid'], 'A-1': [1000, 'paid'] });
    // Nothing owed anywhere: the whole payment is an advance, as with one shop selected.
    const more = await w.call('POST', `/${s.id}/payments`, w.owner, pay([{ amount: 10, paymentMode: 'cash' }]), 'all');
    expect([more.statusCode, more.json().data.advanceAmount]).toEqual([200, 10]);
    const held = await prisma.supplierAdvance.findMany({ where: { distributorId: s.id }, orderBy: { amount: 'desc' } });
    expect(held.map((x) => [x.shopId, toNumber(x.remaining), x.paymentMode])).toEqual([[w.shopA, 500, 'bank_transfer'], [w.shopA, 10, 'cash']]);
  });

  it('P5 a header shop with nothing owed keeps the whole payment as its advance; the old one-amount request still works', async () => {
    const w = await world();
    const s = await w.supplier('Advance Traders');
    const b = await w.bill(w.shopB, s.id, 'B-1', '2026-08-01', 1000);
    const res = await w.call('POST', `/${s.id}/payments`, w.owner, { amount: 700, paymentMode: 'upi', referenceNumber: 'U-9', paymentDate: '2026-10-01' }, w.shopA);
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toMatchObject({ totalDistributed: 0, advanceAmount: 700 });
    expect(await w.billState(b.id)).toEqual({ 'B-1': [0, 'pending'] });
    const advance = await prisma.supplierAdvance.findFirstOrThrow({ where: { distributorId: s.id } });
    expect([advance.shopId, advance.paymentMode, advance.referenceNumber]).toEqual([w.shopA, 'upi', 'U-9']);
  });

  it('P6 an unknown payment mode is refused before anything is written; payment needs purchases.record_payment', async () => {
    const w = await world();
    const s = await w.supplier('Mode Traders');
    await w.bill(w.shopA, s.id, 'M-1', '2026-09-01', 1000);
    const bad = await w.call('POST', `/${s.id}/payments`, w.owner, pay([{ amount: 100, paymentMode: 'cash' }, { amount: 100, paymentMode: 'barter' }]), w.shopA);
    expect(bad.statusCode).toBe(400);
    const legacy = await w.call('POST', `/${s.id}/payments`, w.owner, { amount: 100, paymentMode: 'barter', paymentDate: '2026-10-01' }, w.shopA);
    expect(legacy.statusCode).toBe(400);
    expect(await prisma.purchasePayment.count({ where: { purchase: { distributorId: s.id } } })).toBe(0);

    const clerk = await w.call('POST', `/${s.id}/payments`, w.clerk, pay([{ amount: 100, paymentMode: 'cash' }]), w.shopA);
    expect(clerk.statusCode).toBe(403);
  });

  it('P7 totals: paid includes unused advances, pending goes negative, and sorting by pending spans pages', async () => {
    const w = await world();
    const owes = await w.supplier('Owes Most');
    const some = await w.supplier('Owes Some');
    const ahead = await w.supplier('Paid Ahead');
    await w.bill(w.shopA, owes.id, 'O-1', '2026-09-01', 5000);
    await w.bill(w.shopA, some.id, 'S-1', '2026-09-01', 2000, { amountPaid: 500, paymentStatus: 'partial' });
    await w.call('POST', `/${ahead.id}/payments`, w.owner, pay([{ amount: 800, paymentMode: 'cash' }]), w.shopA);

    const page = async (p: number) =>
      (await w.call('GET', `/?sortBy=pendingPayment&sortDir=desc&pageSize=1&page=${p}`)).json();
    expect((await page(1)).data[0]).toMatchObject({ companyName: 'Owes Most', pendingPayment: 5000 });
    expect((await page(2)).data[0]).toMatchObject({ companyName: 'Owes Some', pendingPayment: 1500, totalPaymentPaid: 500 });
    const last = await page(3);
    expect(last.data[0]).toMatchObject({ companyName: 'Paid Ahead', pendingPayment: -800, totalPaymentPaid: 800, advanceBalance: 800 });
    expect(last.pagination.totalItems).toBe(3);

    const detail = (await w.call('GET', `/${ahead.id}`)).json().data;
    expect(detail.advanceBalance).toBe(800);
    expect(detail.advances).toMatchObject([{ shop: { id: w.shopA }, remaining: 800 }]);
  });
  it('P8 a supplier\'s invoices: all of them, or only those still owed on (several statuses at once)', async () => {
    const w = await world();
    const s = await w.supplier('Invoice Traders');
    await w.bill(w.shopA, s.id, 'I-PENDING', '2026-09-01', 1000);
    await w.bill(w.shopA, s.id, 'I-PARTIAL', '2026-09-02', 1000, { amountPaid: 400, paymentStatus: 'partial' });
    await w.bill(w.shopA, s.id, 'I-PAID', '2026-09-03', 1000, { amountPaid: 1000, paymentStatus: 'paid' });
    await w.bill(w.shopA, s.id, 'I-SETTLED', '2026-09-04', 1000, { paymentStatus: 'settled' });
    const invoices = async (status: string) => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/v1/purchases?distributorId=${s.id}&paymentStatus=${status}&allShops=true`,
        headers: { 'x-tenant-slug': w.slug, authorization: `Bearer ${w.owner.token}`, 'x-shop-id': w.shopA },
      });
      return (res.json().data as Array<{ invoiceNumber: string }>).map((p) => p.invoiceNumber);
    };
    expect(await invoices('')).toEqual(['I-SETTLED', 'I-PAID', 'I-PARTIAL', 'I-PENDING']);
    expect(await invoices('pending,partial')).toEqual(['I-PARTIAL', 'I-PENDING']);
    expect(await invoices('paid')).toEqual(['I-PAID']);
  });

  it('P9 what is owed counts every open bill, however many, of the shops a payment would reach', async () => {
    const w = await world();
    const s = await w.supplier('Many Bills');
    await prisma.purchase.createMany({
      data: Array.from({ length: 130 }, (_, i) => ({
        tenantId: w.tenantId, shopId: w.shopA, distributorId: s.id, invoiceNumber: `M-${i}`, invoiceDate: day('2026-09-01'),
        totalAmount: 100.1, netAmount: 100.1, ...(i === 0 ? { amountPaid: 0.1, paymentStatus: 'partial' } : {}),
      })),
    });
    await w.bill(w.shopB, s.id, 'B-1', '2026-09-01', 50);
    await w.bill(w.shopA, s.id, 'DONE', '2026-09-01', 999, { paymentStatus: 'settled' });
    const owed = async (shop: string) => (await w.call('GET', `/${s.id}`, w.owner, undefined, shop)).json().data.openBills;
    expect(await owed(w.shopA)).toEqual({ count: 130, due: 13012.9 });
    expect(await owed('all')).toEqual({ count: 131, due: 13062.9 });
  });
});

describe('X. Clearing, deleting and merging', () => {
  it('X1 clearing needs the permission, covers only the user\'s shops, and the preview shows what stays elsewhere', async () => {
    const w = await world();
    const s = await w.supplier('Clear Traders');
    const a = await w.bill(w.shopA, s.id, 'A-1', '2026-09-01', 1000, { amountPaid: 400, paymentStatus: 'partial' });
    const b = await w.bill(w.shopB, s.id, 'B-1', '2026-09-01', 2000, { amountPaid: 500, paymentStatus: 'partial' });

    expect((await w.call('POST', '/clear-payments/preview', w.admin, { ids: [s.id] })).statusCode).toBe(403);

    const preview = (await w.call('POST', '/clear-payments/preview', w.ownerA, { ids: [s.id] })).json().data;
    expect(preview).toMatchObject({ paid: 400, pending: 600, bills: 1 });
    expect(preview.notCovered).toEqual({ paid: 500, pending: 1500, shops: [{ shopId: w.shopB, shopName: 'SB Shop', paid: 500, pending: 1500 }] });

    const full = (await w.call('POST', '/clear-payments/preview', w.owner, { ids: [s.id] })).json().data;
    expect(full.notCovered).toEqual({ paid: 0, pending: 0, shops: [] });

    const done = await w.call('POST', '/clear-payments', w.ownerA, { ids: [s.id] });
    expect(done.json().data).toEqual({ suppliers: 1, paid: 400, pending: 600 });
    expect(await w.billState(a.id, b.id)).toEqual({ 'A-1': [0, 'settled'], 'B-1': [500, 'partial'] });
    const listed = (await w.call('GET', '/')).json().data[0];
    expect(listed).toMatchObject({ pendingPayment: 1500, totalPaymentPaid: 500 });
  });

  it('X2 clearing several suppliers is all or nothing', async () => {
    const w = await world();
    const one = await w.supplier('First Clear');
    const two = await w.supplier('Second Clear');
    const b1 = await w.bill(w.shopA, one.id, 'F-1', '2026-09-01', 1000, { amountPaid: 300, paymentStatus: 'partial' });
    const b2 = await w.bill(w.shopA, two.id, 'S-1', '2026-09-01', 1000, { amountPaid: 300, paymentStatus: 'partial' });

    const real = distributorsService.clearPaymentsWithin.bind(distributorsService);
    const spy = vi.spyOn(distributorsService, 'clearPaymentsWithin')
      .mockImplementationOnce(real)
      .mockImplementationOnce(async () => { throw new Error('disk full'); });
    try {
      const res = await w.call('POST', '/clear-payments', w.owner, { ids: [one.id, two.id] });
      expect(res.statusCode).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(await w.billState(b1.id, b2.id)).toEqual({ 'F-1': [300, 'partial'], 'S-1': [300, 'partial'] });
    expect(await prisma.auditLog.count({ where: { entityId: { in: [one.id, two.id] }, action: 'clear_payments' } })).toBe(0);

    const ok = await w.call('POST', '/clear-payments', w.owner, { ids: [one.id, two.id] });
    expect(ok.json().data).toEqual({ suppliers: 2, paid: 600, pending: 1400 });
    expect(await w.billState(b1.id, b2.id)).toEqual({ 'F-1': [0, 'settled'], 'S-1': [0, 'settled'] });
  });

  it('X3 plain delete refuses suppliers with bills or stock, and removes clean ones with their categories', async () => {
    const w = await world();
    const traded = await w.supplier('Traded');
    await w.bill(w.shopA, traded.id, 'T-1', '2026-09-01', 1000);
    const stocked = await w.supplier('Stocked');
    await w.unit(w.shopA, stocked.id, null);
    const clean = await w.supplier('Clean', { categories: { create: [{ tenantId: w.tenantId, categoryId: w.category }] } });
    const row = await w.bankRow(w.shopA, clean.id);

    expect((await w.call('POST', '/deletion-impact', w.owner, { ids: [traded.id, stocked.id] })).json().data).toEqual(
      expect.arrayContaining([
        { id: traded.id, companyName: 'Traded', purchases: 1, products: 0, bankRows: 0 },
        { id: stocked.id, companyName: 'Stocked', purchases: 0, products: 1, bankRows: 0 },
      ]),
    );
    const refused = await w.call('POST', '/delete', w.owner, { ids: [clean.id, traded.id] });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error).toMatch(/Traded cannot be deleted: 1 purchase/);
    expect(await prisma.distributor.count({ where: { id: clean.id } })).toBe(1);
    expect((await w.call('POST', '/delete', w.owner, { ids: [stocked.id] })).json().error).toMatch(/carries its name/);
    expect((await w.call('POST', '/delete', w.clerk, { ids: [clean.id] })).statusCode).toBe(403);
    expect((await w.call('POST', '/delete', w.owner, { ids: [randomUUID()] })).statusCode).toBe(404);

    expect((await w.call('POST', '/delete', w.owner, { ids: [clean.id] })).json().data).toEqual({ distributors: 1 });
    expect(await prisma.distributorCategory.count({ where: { distributorId: clean.id } })).toBe(0);
    // The bank row stays, no longer pointing at a supplier.
    expect((await prisma.statementTransaction.findUniqueOrThrow({ where: { id: row.id } })).distributorId).toBeNull();
  });

  it('X4 delete with history is stopped by paid bills or stock that has left, and otherwise takes bills, units and trails', async () => {
    const w = await world();
    const paid = await w.supplier('Paid Bill');
    await w.bill(w.shopA, paid.id, 'PB-1', '2026-09-01', 1000, { amountPaid: 100, paymentStatus: 'partial' });
    const sold = await w.supplier('Sold Unit');
    const sb = await w.bill(w.shopA, sold.id, 'SU-1', '2026-09-01', 1000);
    await w.unit(w.shopA, sold.id, sb.id, 'sold');

    const p = await w.call('POST', '/delete', w.owner, { ids: [paid.id], cascade: true });
    expect([p.statusCode, p.json().error]).toEqual([409, expect.stringMatching(/PB-1 cannot be deleted: it has payments/)]);
    const s = await w.call('POST', '/delete', w.owner, { ids: [sold.id], cascade: true });
    expect([s.statusCode, s.json().error]).toEqual([409, expect.stringMatching(/SU-1 cannot be deleted: 1 of its units are no longer in stock/)]);

    const gone = await w.supplier('Going');
    const gb = await w.bill(w.shopA, gone.id, 'G-1', '2026-09-01', 2000);
    const u1 = await w.unit(w.shopA, gone.id, gb.id);
    await w.unit(w.shopA, gone.id, gb.id);
    await w.unit(w.shopB, gone.id, null);
    await prisma.productAuditTrail.create({ data: { tenantId: w.tenantId, productId: u1.id, eventType: 'purchased' } });

    const done = await w.call('POST', '/delete', w.owner, { ids: [gone.id], cascade: true });
    expect(done.json().data).toEqual({ distributors: 1, purchases: 1, units: 3 });
    expect(await prisma.product.count({ where: { distributorId: gone.id } })).toBe(0);
    expect(await prisma.productAuditTrail.count({ where: { productId: u1.id } })).toBe(0);
    expect(await prisma.purchase.count({ where: { id: gb.id } })).toBe(0);
  });

  it('X5 merge moves bills, stock, advances, categories and bank rows to the kept supplier, and uses the advance', async () => {
    const w = await world();
    const keep = await w.supplier('Keep Co', { categories: { create: [{ tenantId: w.tenantId, categoryId: w.category }] } });
    const open = await w.bill(w.shopA, keep.id, 'K-1', '2026-09-01', 1000);
    const dup1 = await w.supplier('Keep Company', {
      categories: { create: [{ tenantId: w.tenantId, categoryId: w.category }, { tenantId: w.tenantId, categoryId: w.category2 }] },
    });
    const dupBill = await w.bill(w.shopB, dup1.id, 'D-1', '2026-09-05', 500);
    await w.unit(w.shopB, dup1.id, dupBill.id);
    const row = await w.bankRow(w.shopA, dup1.id);
    // An advance the duplicate holds at shop A, where the kept supplier has an open bill.
    await w.call('POST', `/${dup1.id}/payments`, w.owner, pay([{ amount: 600, paymentMode: 'cash' }]), w.shopA);
    const dup2 = await w.supplier('Keep Co.', { categories: { create: [{ tenantId: w.tenantId, categoryId: w.category2 }] } });

    expect((await w.call('POST', '/merge', w.owner, { sourceIds: [keep.id], targetId: keep.id })).statusCode).toBe(409);
    expect((await w.call('POST', '/merge', w.owner, { sourceIds: [randomUUID()], targetId: keep.id })).statusCode).toBe(404);
    expect((await w.call('POST', '/merge', w.clerk, { sourceIds: [dup1.id], targetId: keep.id })).statusCode).toBe(403);
    // Each shop's suppliers are its own: one shop's supplier cannot absorb another's.
    const shopBs = await w.supplier('Keep Co B', { shopId: w.shopB });
    const across = await w.call('POST', '/merge', w.owner, { sourceIds: [shopBs.id], targetId: keep.id }, 'all');
    expect([across.statusCode, across.json().error]).toEqual([409, expect.stringMatching(/belongs to another shop/)]);

    const res = await w.call('POST', '/merge', w.owner, { sourceIds: [dup1.id, dup2.id], targetId: keep.id });
    expect(res.json().data).toEqual({ keptName: 'Keep Co', merged: 2, purchases: 1, products: 1, categories: 1 });
    expect(await prisma.distributor.count({ where: { id: { in: [dup1.id, dup2.id] } } })).toBe(0);
    const cats = await prisma.distributorCategory.findMany({ where: { distributorId: keep.id } });
    expect(cats.map((c) => c.categoryId).sort()).toEqual([w.category, w.category2].sort());
    expect((await prisma.purchase.findUniqueOrThrow({ where: { id: dupBill.id } })).distributorId).toBe(keep.id);
    expect((await prisma.statementTransaction.findUniqueOrThrow({ where: { id: row.id } })).distributorId).toBe(keep.id);

    // The 600 paid ahead at shop A settles most of the kept supplier's open bill there.
    expect(await w.billState(open.id)).toEqual({ 'K-1': [600, 'partial'] });
    const advance = await prisma.supplierAdvance.findFirstOrThrow({ where: { distributorId: keep.id } });
    expect(toNumber(advance.remaining)).toBe(0);
    const listed = (await w.call('GET', `/?search=Keep`)).json().data[0];
    expect(listed).toMatchObject({ companyName: 'Keep Co', pendingPayment: 900, totalPaymentPaid: 600, advanceBalance: 0 });
  });
});

/**
 * Several requests that really overlap, each on its own database connection. A separate
 * connection holds the rows `hold` locks; each action is started in turn and must either finish
 * or be waiting on a lock before the next one starts. Only then are the rows let go, so every
 * run has the same overlap instead of depending on timing.
 */
async function overlapping<T>(hold: (tx: Prisma.TransactionClient) => Promise<unknown>, actions: Array<() => Promise<T>>) {
  const results: Array<Promise<PromiseSettledResult<T>>> = [];
  let finished = 0;
  await holder.$transaction(async (tx) => {
    await hold(tx);
    for (const [i, action] of actions.entries()) {
      results.push(Promise.allSettled([action()]).then(([r]) => { finished += 1; return r; }));
      for (let tries = 0; ; tries++) {
        // Asked outside the holding transaction, which would keep seeing its first answer.
        const [{ waiting }] = await prisma.$queryRaw<[{ waiting: number }]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (finished + waiting > i) break;
        if (tries > 300) throw new Error(`Action ${i + 1} neither finished nor waited for a lock.`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }, { timeout: 20_000 });
  return Promise.all(results);
}

const holdBill = (id: string) => (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT id FROM purchases WHERE id = ${id} FOR UPDATE`;
const statusOf = (r: PromiseSettledResult<{ statusCode: number }>) => (r.status === 'fulfilled' ? r.value.statusCode : String(r.reason));

describe('S. Two people at the same moment', () => {
  type World = Awaited<ReturnType<typeof world>>;
  const payBy = (w: World, supplierId: string, amount: number, referenceNumber: string) => () =>
    w.call('POST', `/${supplierId}/payments`, w.owner, pay([{ amount, paymentMode: 'upi', referenceNumber }]), w.shopA).then((r) => r);
  const purchases = (w: World, method: 'POST' | 'PUT', url: string, payload: object) => () =>
    app.inject({
      method, url: `/api/v1/purchases${url}`, payload,
      headers: { 'x-tenant-slug': w.slug, authorization: `Bearer ${w.owner.token}`, 'x-shop-id': w.shopA },
    }).then((r) => r);
  const payInvoice = (w: World, purchaseId: string, amount: number, referenceNumber: string) =>
    purchases(w, 'POST', `/${purchaseId}/payments`, { amount, paymentMode: 'cash', paymentDate: '2026-10-01', referenceNumber });
  const bank = (w: World, distributorId: string, rowId: string, asAdvance = false) => () =>
    tenantContext.runAs(w.tenantId, () =>
      recordSupplierPayment({ tenantId: w.tenantId, shopIds: [w.shopA] }, rowId, { distributorId, asAdvance }, w.owner.id));
  const paidOnBill = async (purchaseId: string) =>
    (await prisma.purchasePayment.findMany({ where: { purchaseId }, orderBy: { createdAt: 'asc' } })).map((p) => toNumber(p.amount));
  const advanceLeft = async (distributorId: string) =>
    toNumber((await prisma.supplierAdvance.aggregate({ where: { distributorId }, _sum: { remaining: true } }))._sum.remaining ?? 0);

  it('S1 two supplier payments both count on the bill', async () => {
    const w = await world();
    const s = await w.supplier('Both Count');
    const b = await w.bill(w.shopA, s.id, 'B-1', '2026-09-01', 1000);
    const done = await overlapping(holdBill(b.id), [payBy(w, s.id, 400, 'ONE'), payBy(w, s.id, 300, 'TWO')]);
    expect(done.map(statusOf)).toEqual([200, 200]);
    expect(await w.billState(b.id)).toEqual({ 'B-1': [700, 'partial'] });
    expect((await paidOnBill(b.id)).sort()).toEqual([300, 400]);
  });

  it('S2 two supplier payments that together exceed the bill pay it once and keep the rest as the shop\'s advance', async () => {
    const w = await world();
    const s = await w.supplier('Too Much');
    const b = await w.bill(w.shopA, s.id, 'B-1', '2026-09-01', 1000);
    const done = await overlapping(holdBill(b.id), [payBy(w, s.id, 700, 'ONE'), payBy(w, s.id, 700, 'TWO')]);
    expect(done.map(statusOf)).toEqual([200, 200]);
    expect(await w.billState(b.id)).toEqual({ 'B-1': [1000, 'paid'] });
    expect((await paidOnBill(b.id)).sort()).toEqual([300, 700]);
    expect(await advanceLeft(s.id)).toBe(400);
  });

  it('S3 a payment on one invoice and a supplier payment both count', async () => {
    const w = await world();
    const s = await w.supplier('Two Screens');
    const b = await w.bill(w.shopA, s.id, 'B-1', '2026-09-01', 1000);
    const done = await overlapping(holdBill(b.id), [payInvoice(w, b.id, 400, 'ONE'), payBy(w, s.id, 300, 'TWO')]);
    expect(done.map(statusOf)).toEqual([201, 200]);
    expect(await w.billState(b.id)).toEqual({ 'B-1': [700, 'partial'] });
  });

  it('S4 two payments on one invoice never pay it beyond what it owes; the rest goes to the next bill, then an advance', async () => {
    const w = await world();
    const s = await w.supplier('Same Invoice');
    const b = await w.bill(w.shopA, s.id, 'B-1', '2026-09-01', 1000);
    const next = await w.bill(w.shopA, s.id, 'B-2', '2026-09-02', 150);
    const done = await overlapping(holdBill(b.id), [payInvoice(w, b.id, 700, 'ONE'), payInvoice(w, b.id, 700, 'TWO')]);
    expect(done.map(statusOf)).toEqual([201, 201]);
    expect(await w.billState(b.id, next.id)).toEqual({ 'B-1': [1000, 'paid'], 'B-2': [150, 'paid'] });
    expect((await paidOnBill(b.id)).sort()).toEqual([300, 700]);
    expect(await advanceLeft(s.id)).toBe(250);
    const advance = await prisma.supplierAdvance.findFirstOrThrow({ where: { distributorId: s.id } });
    expect([toNumber(advance.amount), advance.shopId, advance.paymentMode]).toEqual([400, w.shopA, 'cash']);

    // Nothing left to pay on the invoice: the money is all advance, with no zero payment on the bill.
    const late = await payInvoice(w, b.id, 50, 'THREE')();
    expect([late.statusCode, late.json().data.payment, late.json().data.advanceAmount]).toEqual([201, null, 50]);
    expect(await paidOnBill(b.id)).toHaveLength(2);
    expect(await advanceLeft(s.id)).toBe(300);
  });

  it('S5 one advance is not spent on two bills entered together', async () => {
    const w = await world();
    const s = await w.supplier('One Advance');
    const enter = (invoiceNumber: string) =>
      purchases(w, 'POST', '', {
        distributorId: s.id, invoiceNumber, invoiceDate: '2026-09-01', totalAmount: 500,
        items: [{ categoryId: w.category, brand: 'Testbrand', modelNumber: 'TB-1', mrp: 600, sellingPrice: 600, purchasePrice: 500 }],
      });
    // An earlier bill for the same goods, paid off with 500 to spare: the two below then have no
    // new brand, model or category to save, which would make one wait for the other anyway.
    await enter('N-0')();
    await payBy(w, s.id, 1000, 'ADV')();
    const advance = await prisma.supplierAdvance.findFirstOrThrow({ where: { distributorId: s.id } });
    const done = await overlapping(
      (tx) => tx.$queryRaw`SELECT id FROM supplier_advances WHERE id = ${advance.id} FOR UPDATE`,
      [enter('N-1'), enter('N-2')],
    );
    expect(done.map(statusOf)).toEqual([201, 201]);
    const bills = await prisma.purchase.findMany({ where: { distributorId: s.id, invoiceNumber: { not: 'N-0' } } });
    expect(bills.map((b) => toNumber(b.amountPaid)).sort()).toEqual([0, 500]);
    expect(await advanceLeft(s.id)).toBe(0);
  });

  it('S6 a bank withdrawal and a supplier payment both count; if the bill is meanwhile paid off, the bank entry asks first', async () => {
    const w = await world();
    const s = await w.supplier('Bank And Hand');
    const b = await w.bill(w.shopA, s.id, 'B-1', '2026-09-01', 1000);
    const row = await w.bankRow(w.shopA, s.id);
    const both = await overlapping(holdBill(b.id), [payBy(w, s.id, 300, 'HAND'), bank(w, s.id, row.id)]);
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await w.billState(b.id)).toEqual({ 'B-1': [800, 'partial'] });

    // The withdrawal fits the bill when both start; once the hand payment is in, 100 of it does not.
    const second = await w.supplier('Bank Asks');
    const small = await w.bill(w.shopA, second.id, 'B-2', '2026-09-01', 500);
    const row2 = await w.bankRow(w.shopA, second.id);
    const [, asked] = await overlapping(holdBill(small.id), [payBy(w, second.id, 100, 'HAND'), bank(w, second.id, row2.id)]);
    expect(asked).toMatchObject({ status: 'rejected', reason: { statusCode: 422 } });
    expect(await w.billState(small.id)).toEqual({ 'B-2': [100, 'partial'] });
  });

  it('S7 the same bank withdrawal recorded twice at once is recorded once', async () => {
    const w = await world();
    const s = await w.supplier('Double Click');
    const b = await w.bill(w.shopA, s.id, 'B-1', '2026-09-01', 2000);
    const row = await w.bankRow(w.shopA, s.id);
    const done = await overlapping(holdBill(b.id), [bank(w, s.id, row.id), bank(w, s.id, row.id)]);
    expect(done).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { statusCode: 409 } }]);
    expect(await w.billState(b.id)).toEqual({ 'B-1': [500, 'partial'] });
  });

  it('S8 taking back a bank payment does not take a new payment with it', async () => {
    const w = await world();
    const s = await w.supplier('Undo Bank');
    const b = await w.bill(w.shopA, s.id, 'B-1', '2026-09-01', 1000);
    const row = await w.bankRow(w.shopA, s.id);
    await bank(w, s.id, row.id)();
    const undo = () =>
      tenantContext.runAs(w.tenantId, () => deleteTransactions({ tenantId: w.tenantId, shopIds: [w.shopA] }, [row.id], { canUndoPayments: true }));
    const done = await overlapping<unknown>(holdBill(b.id), [undo, payBy(w, s.id, 300, 'NEW')]);
    expect(done.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    expect(await w.billState(b.id)).toEqual({ 'B-1': [300, 'partial'] });
    expect(await paidOnBill(b.id)).toEqual([300]);
  });

  it('S9 merging a duplicate that holds an advance keeps a payment made meanwhile', async () => {
    const w = await world();
    const keep = await w.supplier('Keep');
    const b = await w.bill(w.shopA, keep.id, 'B-1', '2026-09-01', 1000);
    const dup = await w.supplier('Keep Dup');
    await payBy(w, dup.id, 400, 'ADV')();
    const merge = () => w.call('POST', '/merge', w.owner, { sourceIds: [dup.id], targetId: keep.id }).then((r) => r);
    const done = await overlapping(holdBill(b.id), [merge, payBy(w, keep.id, 300, 'NEW')]);
    expect(done.map(statusOf)).toEqual([200, 200]);
    expect(await w.billState(b.id)).toEqual({ 'B-1': [700, 'partial'] });
  });

  it('S10 a payment made while the supplier is cleared does not reopen the settled bill', async () => {
    const w = await world();
    const s = await w.supplier('Clearing');
    const b = await w.bill(w.shopA, s.id, 'B-1', '2026-09-01', 1000);
    const clear = () => w.call('POST', '/clear-payments', w.owner, { ids: [s.id] }).then((r) => r);
    const done = await overlapping(holdBill(b.id), [clear, payBy(w, s.id, 300, 'NEW')]);
    expect(done.map(statusOf)).toEqual([200, 200]);
    expect(await w.billState(b.id)).toEqual({ 'B-1': [0, 'settled'] });
    expect(await paidOnBill(b.id)).toEqual([]);
    expect(await advanceLeft(s.id)).toBe(300);
  });

  it('S11 correcting a bill\'s amount while it is being paid leaves the right status', async () => {
    const w = await world();
    const s = await w.supplier('Correcting');
    const b = await w.bill(w.shopA, s.id, 'B-1', '2026-09-01', 1000);
    const correct = purchases(w, 'PUT', `/${b.id}`, { totalAmount: 500 });
    const done = await overlapping(holdBill(b.id), [payBy(w, s.id, 500, 'NEW'), correct]);
    expect(done.map(statusOf)).toEqual([200, 200]);
    expect(await w.billState(b.id)).toEqual({ 'B-1': [500, 'paid'] });
  });

  it.each(['purchase', 'supplier'] as const)('S12 deleting a %s never takes a payment made meanwhile with it', async (what) => {
    const w = await world();
    const s = await w.supplier('Deleting');
    const b = await w.bill(w.shopA, s.id, 'B-1', '2026-09-01', 1000);
    const unit = await w.unit(w.shopA, s.id, b.id);
    const trail = await prisma.productAuditTrail.create({ data: { tenantId: w.tenantId, productId: unit.id, eventType: 'purchased' } });
    const remove = what === 'purchase'
      ? purchases(w, 'POST', '/delete', { ids: [b.id] })
      : () => w.call('POST', '/delete', w.owner, { ids: [s.id], cascade: true }).then((r) => r);
    const [removed, paid] = await overlapping(
      (tx) => tx.$queryRaw`SELECT id FROM product_audit_trail WHERE id = ${trail.id} FOR UPDATE`,
      [remove, payBy(w, s.id, 300, 'NEW')],
    );
    expect(statusOf(removed)).toBe(200);
    // Whatever was answered, the money is on the books exactly when the payment was accepted.
    const kept = (await paidOnBill(b.id)).reduce((sum, n) => sum + n, 0) + (await advanceLeft(s.id));
    expect([statusOf(paid), kept]).toEqual(what === 'purchase' ? [200, 300] : [404, 0]);
  });
});
describe('W. Waiting too long for a supplier', () => {
  it.each(['supplier payment', 'invoice payment', 'bank entry'] as const)('W1 a %s says so, records nothing and can be sent again', async (what) => {
    const w = await world();
    const s = await w.supplier('Busy Traders');
    const b = await w.bill(w.shopA, s.id, 'B-1', '2026-09-01', 1000);
    const row = await w.bankRow(w.shopA, s.id);
    const send = async (): Promise<[number, string]> => {
      if (what === 'bank entry') {
        return tenantContext.runAs(w.tenantId, () =>
          recordSupplierPayment({ tenantId: w.tenantId, shopIds: [w.shopA] }, row.id, { distributorId: s.id, asAdvance: false }, w.owner.id))
          .then(() => [200, ''] as [number, string], (e) => [e.statusCode, e.message] as [number, string]);
      }
      const res = what === 'supplier payment'
        ? await w.call('POST', `/${s.id}/payments`, w.owner, pay([{ amount: 500, paymentMode: 'cash' }]), w.shopA)
        : await app.inject({
            method: 'POST', url: `/api/v1/purchases/${b.id}/payments`, payload: { amount: 500, paymentMode: 'cash', paymentDate: '2026-10-01' },
            headers: { 'x-tenant-slug': w.slug, authorization: `Bearer ${w.owner.token}`, 'x-shop-id': w.shopA },
          });
      return [res.statusCode, res.json().error ?? ''];
    };
    const [status, message] = await holder.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM distributors WHERE id = ${s.id} FOR UPDATE`;
      return send();
    }, { timeout: 20_000 });
    expect([status, message]).toEqual([409, expect.stringMatching(/nothing was saved.*try again/i)]);
    expect(await w.billState(b.id)).toEqual({ 'B-1': [0, 'pending'] });
    expect(await prisma.purchasePayment.count({ where: { purchaseId: b.id } })).toBe(0);

    expect((await send())[0]).toBeLessThan(300);
    expect(await w.billState(b.id)).toEqual({ 'B-1': [500, 'partial'] });
  });
});

describe('I. Supplier identity', () => {
  const body = (over: Record<string, unknown> = {}) => ({
    companyName: 'Identity Traders', contactPerson: 'Contact', phone: '9000012345', addressLine1: 'Market Road',
    city: 'Testpur', state: 'Uttar Pradesh', pincode: '201001', ...over,
  });

  it('I7 each shop keeps its own suppliers: added, listed, opened, checked and bought from in that shop only', async () => {
    const w = await world();
    const gst = { gstNumber: '09AAACK7777K1Z5' };
    const a = await w.call('POST', '/', w.owner, body({ companyName: 'Kavya Traders', ...gst }), w.shopA);
    expect([a.statusCode, a.json().data.shopId]).toEqual([201, w.shopA]);
    // The same business is a separate record in another shop; a second one in the same shop is a clash.
    const b = await w.call('POST', '/', w.owner, body({ companyName: 'Kavya Traders', ...gst }), w.shopB);
    expect([b.statusCode, b.json().data.shopId]).toEqual([201, w.shopB]);
    expect((await w.call('POST', '/', w.owner, body({ companyName: 'Kavya Again', ...gst, phone: '9000099999' }), w.shopA)).statusCode).toBe(409);
    // In All Shops there is no shop to add it to.
    const all = await w.call('POST', '/', w.owner, body({ companyName: 'Nowhere Co', phone: '9000088888' }), 'all');
    expect([all.statusCode, all.json().error]).toEqual([400, expect.stringMatching(/Choose a shop/)]);

    const names = async (shop: string) => (await w.call('GET', '/?pageSize=50', w.owner, undefined, shop)).json().data.map((d: any) => d.shop.code);
    expect(await names(w.shopA)).toEqual(['SA']);
    expect((await names('all')).sort()).toEqual(['SA', 'SB']);
    const idA = a.json().data.id;
    expect((await w.call('GET', `/${idA}`, w.owner, undefined, w.shopB)).statusCode).toBe(404);
    expect((await w.call('GET', `/${idA}`, w.owner, undefined, 'all')).statusCode).toBe(200);

    // The add form's check looks only at this shop's suppliers.
    const check = (shop: string) =>
      w.call('POST', '/check-duplicates', w.owner, { candidates: [{ rowNumber: 1, companyName: 'Kavya Traders', ...gst }] }, shop);
    expect((await check(w.shopA)).json().data[0].clashes).toHaveLength(1);
    const inB = await w.call('POST', '/', w.owner, body({ companyName: 'Only In B', phone: '9000077777' }), w.shopB);
    const onlyB = (await w.call('POST', '/check-duplicates', w.owner, { candidates: [{ rowNumber: 1, companyName: 'Only In B', phone: '9000077777' }] }, w.shopA)).json().data[0];
    expect([inB.statusCode, onlyB.clashes, onlyB.similar]).toEqual([201, [], []]);

    // A purchase in shop B cannot be billed to shop A's supplier.
    const { purchasesService } = await import('../../src/modules/purchases/purchases.service.js');
    const bill = (shopId: string) => tenantContext.runAs(w.tenantId, () => purchasesService.create(shopId, w.tenantId, {
      distributorId: idA, invoiceNumber: `KV-${shopId.slice(0, 4)}`, invoiceDate: '2026-09-01', totalAmount: 1000,
      items: [{ categoryId: w.category, brand: 'Testbrand', modelNumber: 'TB-1', mrp: 1200, sellingPrice: 1200, purchasePrice: 1000 }],
    }, w.owner.id));
    await expect(bill(w.shopB)).rejects.toThrow('Distributor not found');
    await expect(bill(w.shopA)).resolves.toBeTruthy();
  });

  it('I1 creates and edits suppliers, refusing exact GSTIN, PAN or bank account clashes', async () => {
    const w = await world();
    const created = await w.call('POST', '/', w.owner, body({
      gstNumber: '09AAACI1234A1Z5', panNumber: 'AAACI1234A', bankAccountNumber: '000111222333', categoryIds: [w.category],
    }));
    expect(created.statusCode).toBe(201);
    const first = created.json().data;
    expect(first.categories.map((c: any) => c.category.id)).toEqual([w.category]);

    expect((await w.call('POST', '/', w.owner, body({ companyName: 'Bad Cat', phone: '9000033333', categoryIds: [randomUUID()] }))).statusCode).toBe(400);
    for (const clash of [{ gstNumber: '09AAACI1234A1Z5' }, { panNumber: 'AAACI1234A' }, { bankAccountNumber: '000111222333' }]) {
      expect((await w.call('POST', '/', w.owner, body({ companyName: 'Clash', ...clash }))).statusCode).toBe(409);
    }
    expect((await w.call('POST', '/', w.owner, body({ pincode: '123' }))).statusCode).toBe(400);
    expect((await w.call('POST', '/', w.clerk, body({ companyName: 'Clerk Made' }))).statusCode).toBe(403);

    const other = (await w.call('POST', '/', w.owner, body({ companyName: 'Second Traders', phone: '9000022222' }))).json().data;
    expect((await w.call('PUT', `/${other.id}`, w.owner, { gstNumber: '09AAACI1234A1Z5' })).statusCode).toBe(409);
    const self = await w.call('PUT', `/${first.id}`, w.owner, { gstNumber: '09AAACI1234A1Z5', city: 'Newtown', categoryIds: [w.category2] });
    expect(self.statusCode).toBe(200);
    expect(self.json().data).toMatchObject({ city: 'Newtown' });
    expect(self.json().data.categories.map((c: any) => c.category.id)).toEqual([w.category2]);
    expect((await w.call('PUT', `/${randomUUID()}`, w.owner, { city: 'X' })).statusCode).toBe(404);
  });

  it('I8 saving refuses what the import would: another spelling of the GSTIN or bank account, or the same phone', async () => {
    const w = await world();
    const first = (await w.call('POST', '/', w.owner, body({ gstNumber: '09AAACI1234A1Z5', bankAccountNumber: '000111222333' }))).json().data;
    const spellings = [{ gstNumber: '09aaaci1234a1z5' }, { panNumber: 'aaaci1234a' }, { bankAccountNumber: '000 111 222 333' }, { phone: '+91 9000012345' }];
    for (const same of spellings) {
      const res = await w.call('POST', '/', w.owner, body({ companyName: 'Clash', phone: '9000022222', ...same }));
      expect([res.statusCode, res.json().error]).toEqual([409, expect.stringMatching(/already exists \(Identity Traders\)/)]);
    }
    const other = (await w.call('POST', '/', w.owner, body({ companyName: 'Second Traders', phone: '9000022222' }))).json().data;
    for (const same of spellings) expect((await w.call('PUT', `/${other.id}`, w.owner, same)).statusCode).toBe(409);
    // Stored the way it is written on a bill, whatever was typed.
    const typed = await w.call('PUT', `/${first.id}`, w.owner, { gstNumber: '09aaaci1234a1z5', bankIfsc: 'test0000001' });
    expect(typed.json().data).toMatchObject({ gstNumber: '09AAACI1234A1Z5', bankIfsc: 'TEST0000001' });
  });

  it('I9 one business registered in two states: both can be edited, and both come in from a Tally sheet', async () => {
    const w = await world();
    const up = await w.supplier('Kaveri Sales', { gstNumber: '09AAACK5555K1Z5', panNumber: 'AAACK5555K', phone: '9811100009' });
    const delhi = await w.supplier('Kaveri Sales Delhi', { gstNumber: '07AAACK5555K1Z5', panNumber: 'AAACK5555K', phone: '9811100009' });
    for (const [s, gstNumber] of [[up, '09AAACK5555K1Z5'], [delhi, '07AAACK5555K1Z5']] as const) {
      const identity = { gstNumber, panNumber: 'AAACK5555K', phone: '9811100009' };
      const saved = await w.call('PUT', `/${s.id}`, w.owner, { ...identity, city: 'Newtown' });
      expect([saved.statusCode, saved.json().data?.city]).toEqual([200, 'Newtown']);
      const check = await w.call('POST', '/check-duplicates', w.owner, { candidates: [{ companyName: s.companyName, excludeId: s.id, ...identity }] });
      expect(check.json().data[0]).toMatchObject({ clashes: [], similar: [] });
      // In All Shops the supplier's own shop is the one checked.
      expect((await w.call('POST', '/check-duplicates', w.owner, { candidates: [{ companyName: s.companyName, excludeId: s.id }] }, 'all')).statusCode).toBe(200);
    }

    const row = (rowNumber: number, companyName: string, gstNumber: string, phone: string) => ({
      rowNumber, companyName, contactPerson: companyName, phone, altPhone: null, email: null, gstNumber, panNumber: gstNumber.slice(2, 12),
      addressLine1: 'Main Road', city: 'Testpur', state: 'Uttar Pradesh', pincode: '201001', balances: { closingCr: 0, closingDr: 0, net: 0, group: 'Sundry Creditors' }, rejected: [],
    });
    const rows = [
      row(2, 'Godavari Agency', '09AAACG6666G1Z5', '9811100008'), row(3, 'Godavari Agency', '07AAACG6666G1Z5', '9811100008'),
      // The same name as a supplier on file, but its registration in a third state.
      row(4, 'Kaveri Sales', '06AAACK5555K1Z5', '9811100009'),
    ];
    const res = await w.call('POST', '/import', w.owner, { rows }, w.shopA);
    expect([res.statusCode, res.json().data]).toEqual([200, { created: 3, filled: 0, unchanged: 0 }]);
    // Importing the same sheet again changes nothing.
    expect((await w.call('POST', '/import', w.owner, { rows }, w.shopA)).json().data).toEqual({ created: 0, filled: 0, unchanged: 3 });
  });

  it('I10 optional details can be emptied, and details a person cannot see survive their save', async () => {
    const w = await world();
    const hidden = { gstNumber: '09AAACS1234A1Z5', panNumber: 'AAACS1234A', bankName: 'Test Bank', bankAccountNumber: '999888777', bankIfsc: 'TEST0000001', bankBranch: 'Main', creditLimit: 50000 };
    const s = await w.supplier('Guarded Traders', { ...hidden, email: 'a@example.com', altPhone: '9000000000', paymentTerms: 'Net 30' });
    const edit = await prisma.permission.findUniqueOrThrow({ where: { key: 'distributors.edit' } });
    await prisma.userPermission.create({ data: { tenantId: w.tenantId, userId: w.clerk.id, permissionId: edit.id, effect: 'grant' } });
    // What the old form sent for someone who sees none of it: the limit as 0.
    const res = await w.call('PUT', `/${s.id}`, w.clerk, { city: 'Newtown', creditLimit: 0, gstNumber: null, panNumber: null, bankName: null, bankAccountNumber: null });
    expect(res.statusCode).toBe(200);
    const after = await prisma.distributor.findUniqueOrThrow({ where: { id: s.id } });
    expect({ ...after, creditLimit: toNumber(after.creditLimit) }).toMatchObject({ ...hidden, city: 'Newtown' });

    const cleared = { email: null, altPhone: null, paymentTerms: null, gstNumber: null, panNumber: null, bankName: null, bankAccountNumber: null, bankIfsc: null, bankBranch: null };
    expect((await w.call('PUT', `/${s.id}`, w.owner, { ...cleared, creditLimit: 0 })).json().data).toMatchObject(cleared);
  });

  it('I11 before a delete, says how many bank entries would lose their supplier', async () => {
    const w = await world();
    const linked = await w.supplier('Bank Linked');
    const rows = [await w.bankRow(w.shopA, linked.id), await w.bankRow(w.shopA, linked.id)];
    const clean = await w.supplier('Not Linked');
    const impact = (await w.call('POST', '/deletion-impact', w.owner, { ids: [linked.id, clean.id] })).json().data as Array<{ id: string; bankRows: number }>;
    expect(Object.fromEntries(impact.map((d) => [d.id, d.bankRows]))).toEqual({ [linked.id]: 2, [clean.id]: 0 });
    expect((await w.call('POST', '/delete', w.owner, { ids: [linked.id] })).statusCode).toBe(200);
    expect(await prisma.statementTransaction.count({ where: { id: { in: rows.map((r) => r.id) }, distributorId: null } })).toBe(2);
  });

  it('I1b a supplier can be added or edited without a phone (flagged on the web as missing it); a short one is refused', async () => {
    const w = await world();
    const noPhone = await w.call('POST', '/', w.owner, body({ companyName: 'No Phone Traders', phone: undefined }));
    expect([noPhone.statusCode, noPhone.json().data.phone]).toEqual([201, '']);
    const blank = await w.call('POST', '/', w.owner, body({ companyName: 'Blank Phone Traders', phone: '' }));
    expect([blank.statusCode, blank.json().data.phone]).toEqual([201, '']);
    expect((await w.call('POST', '/', w.owner, body({ companyName: 'Short Phone', phone: '12345' }))).statusCode).toBe(400);

    const cleared = await w.call('PUT', `/${blank.json().data.id}`, w.owner, { phone: '' });
    expect([cleared.statusCode, cleared.json().data.phone]).toEqual([200, '']);
  });

  it('I2 hides bank, tax and credit fields from users without those permissions', async () => {
    const w = await world();
    const s = await w.supplier('Secret Traders', {
      gstNumber: '09AAACS1234A1Z5', panNumber: 'AAACS1234A', bankName: 'Test Bank', bankAccountNumber: '999888777', bankIfsc: 'TEST0000001', creditLimit: 50000,
    });
    const hidden = ['gstNumber', 'panNumber', 'bankName', 'bankAccountNumber', 'bankIfsc', 'bankBranch', 'creditLimit'];
    const asClerk = (await w.call('GET', `/${s.id}`, w.clerk)).json().data;
    expect(asClerk.companyName).toBe('Secret Traders');
    for (const field of hidden) expect(asClerk).not.toHaveProperty(field);
    const listed = (await w.call('GET', '/', w.clerk)).json().data[0];
    for (const field of hidden) expect(listed).not.toHaveProperty(field);

    const asOwner = (await w.call('GET', `/${s.id}`, w.owner)).json().data;
    expect(asOwner).toMatchObject({ gstNumber: '09AAACS1234A1Z5', bankAccountNumber: '999888777' });
  });

  it('I3 stays inside the tenant and behind the distributors feature switch', async () => {
    const w = await world();
    const other = await world();
    const theirs = await other.supplier('Their Supplier');
    expect((await w.call('GET', `/${theirs.id}`)).statusCode).toBe(404);
    expect((await w.call('GET', `/?search=Their`)).json().data).toEqual([]);

    const off = await world({ features: { distributors: false } });
    expect((await off.call('GET', '/')).statusCode).toBe(403);
  });

  it('I4 duplicate check: normalized GSTIN, PAN and phone clash; similar names only warn; a batch checks itself', async () => {
    const w = await world();
    const existing = await w.supplier('Sharma Electricals', { gstNumber: '09AAACS9999A1Z5', panNumber: 'AAACS9999A', phone: '9811100001' });
    const res = await w.call('POST', '/check-duplicates', w.owner, {
      candidates: [
        { rowNumber: 1, companyName: 'Other Name', gstNumber: ' 09aaacs9999a1z5 ' },
        { rowNumber: 2, companyName: 'Phone Clash', phone: '+91 98111 00001' },
        { rowNumber: 3, companyName: 'Sharma Electricals', excludeId: existing.id, gstNumber: '09AAACS9999A1Z5' },
        { rowNumber: 4, companyName: 'Sharma Electrical' },
        { rowNumber: 5, companyName: 'Batch One', panNumber: 'BBBBB1111B' },
        { rowNumber: 6, companyName: 'Batch Two', panNumber: 'bbbbb1111b' },
      ],
    });
    const reports = res.json().data as Array<{ rowNumber: number; clashes: Array<{ field: string; existingId: string }>; similar: Array<{ existingId: string }> }>;
    const at = (n: number) => reports.find((r) => r.rowNumber === n)!;
    expect(at(1).clashes).toMatchObject([{ field: 'gstNumber', existingId: existing.id }]);
    expect(at(2).clashes).toMatchObject([{ field: 'phone', existingId: existing.id }]);
    expect(at(3).clashes).toEqual([]);
    expect(at(4).clashes).toEqual([]);
    expect(at(4).similar.map((s) => s.existingId)).toContain(existing.id);
    expect(at(5).clashes).toEqual([]);
    expect(at(6).clashes).toMatchObject([{ field: 'panNumber', existingId: 'candidate:5' }]);
    expect((await w.call('POST', '/check-duplicates', w.clerk, { candidates: [{ companyName: 'X' }] })).statusCode).toBe(403);
  });

  it('I6 a blank PAN is taken from the GSTIN: on create, on edit and when a purchase import fills a supplier in', async () => {
    const w = await world();
    const created = (await w.call('POST', '/', w.owner, body({ companyName: 'Gst Only', gstNumber: '09AAACN1234F1Z5' }))).json().data;
    expect(created.panNumber).toBe('AAACN1234F');
    // The same PAN under another state's GSTIN is a branch, not a clash.
    const branch = await w.call('POST', '/', w.owner, body({ companyName: 'Gst Only Delhi', gstNumber: '07AAACN1234F1Z7', phone: '9000054321' }));
    expect([branch.statusCode, branch.json().data.panNumber]).toEqual([201, 'AAACN1234F']);
    // A PAN someone typed stands.
    const typed = (await w.call('POST', '/', w.owner, body({ companyName: 'Typed Pan', gstNumber: '09AAACT1111T1Z5', panNumber: 'ZZZZZ9999Z', phone: '9000011111' }))).json().data;
    expect(typed.panNumber).toBe('ZZZZZ9999Z');
    const legacy = await w.supplier('Old Record');
    const edited = (await w.call('PUT', `/${legacy.id}`, w.owner, { gstNumber: '09AAACO2222O1Z5' })).json().data;
    expect(edited.panNumber).toBe('AAACO2222O');

    const onFile = await w.supplier('On File Traders', { gstNumber: '09AAACF3333F1Z5' });
    const line = (rowNumber: number, invoiceNumber: string, distributorName: string, distributorGst: string): PurchaseImportRow => ({
      rowNumber, invoiceNumber, invoiceDate: '2026-09-01', distributorName, distributorGst, categoryId: w.category,
      brand: 'Testbrand', modelNumber: 'TB-1', quantity: 1, rate: 1000, gstAmount: 180,
    });
    const rows = [line(2, 'NEW-1', 'Brand New Supplier', '09AAACB4444B1Z5'), line(3, 'OLD-1', 'On File Traders', '09AAACF3333F1Z5')];
    const ctx = { tenantId: w.tenantId, shopId: w.shopA };
    const preview = await tenantContext.runAs(w.tenantId, () => purchaseImportService.preview({ rows, updateDistributors: true }, ctx));
    expect(preview.invoices.find((i) => i.invoiceNumber === 'OLD-1')!.distributor.fieldsToFill).toContainEqual(
      expect.objectContaining({ field: 'panNumber', value: 'AAACF3333F' }),
    );
    const result = await tenantContext.runAs(w.tenantId, () =>
      purchaseImportService.commit({ rows, updateDistributors: true, fileName: 'sheet.xlsx' }, { ...ctx, userId: w.owner.id }),
    );
    // A supplier not on file is added through the form, never by the import.
    expect(result.results.find((r) => r.invoiceNumber === 'NEW-1')).toMatchObject({ status: 'failed' });
    expect(await prisma.distributor.count({ where: { tenantId: w.tenantId, companyName: 'Brand New Supplier' } })).toBe(0);
    expect((await prisma.distributor.findUniqueOrThrow({ where: { id: onFile.id } })).panNumber).toBe('AAACF3333F');
  });

  it('I5 creditor import previews, refuses clashes whole, fills only blanks and keeps Tally balances as notes', async () => {
    const w = await world();
    const kiran = await w.supplier('Kiran Agencies', { phone: '9811100002', city: 'Oldtown' });
    const byGst = await w.supplier('Registered Name', { gstNumber: '09BBBBB1111B1Z5', email: 'old@example.com' });
    const row = (rowNumber: number, companyName: string, over: Record<string, unknown> = {}) => ({
      rowNumber, companyName, contactPerson: '', phone: '', altPhone: null, email: null, gstNumber: null, panNumber: null,
      addressLine1: '', city: '', state: '', pincode: '', balances: { closingCr: 0, closingDr: 0, net: 0, group: 'Sundry Creditors' }, rejected: [], ...over,
    });
    const rows = [
      row(1, 'Kiran Agencies', { email: 'kiran@example.com', city: 'Newtown', phone: '9811199999' }),
      row(2, 'Sheet Spelling', { gstNumber: '09BBBBB1111B1Z5', email: 'new@example.com' }),
      row(3, 'Fresh Supplier', { phone: '9811100003', balances: { closingCr: 1200, closingDr: 0, net: -1200, group: 'Sundry Creditors' } }),
    ];
    const clashing = [...rows, row(4, 'Copy Of Kiran', { phone: '98111 00002' })];

    const preview = (await w.call('POST', '/import/preview', w.owner, { rows: clashing })).json().data;
    expect(preview.counts).toEqual({ create: 2, fill: 1, unchanged: 1 });
    expect(preview.rows.find((r: any) => r.rowNumber === 1)).toMatchObject({ action: 'fill', matchedId: kiran.id, matchedBy: 'name', fills: ['email'] });
    expect(preview.rows.find((r: any) => r.rowNumber === 2)).toMatchObject({ action: 'unchanged', matchedId: byGst.id, matchedBy: 'gst' });
    expect(preview.duplicates).toMatchObject([{ rowNumber: 4, clashes: [{ field: 'phone', existingId: kiran.id }] }]);

    const blocked = await w.call('POST', '/import', w.owner, { rows: clashing });
    expect(blocked.statusCode).toBe(409);
    expect(await prisma.distributor.count({ where: { tenantId: w.tenantId } })).toBe(2);

    expect((await w.call('POST', '/import', w.owner, { rows })).json().data).toEqual({ created: 1, filled: 1, unchanged: 1 });
    const after = await prisma.distributor.findUniqueOrThrow({ where: { id: kiran.id } });
    expect([after.email, after.city, after.phone]).toEqual(['kiran@example.com', 'Oldtown', '9811100002']);
    expect((await prisma.distributor.findUniqueOrThrow({ where: { id: byGst.id } })).email).toBe('old@example.com');
    const fresh = await prisma.distributor.findFirstOrThrow({ where: { tenantId: w.tenantId, companyName: 'Fresh Supplier' } });
    expect(fresh.dynamicAttributes).toMatchObject({ needsReview: true, tallyClosingCr: 1200, tallyNetBalance: -1200 });
    expect(await prisma.purchase.count({ where: { distributorId: fresh.id } })).toBe(0);

    const again = (await w.call('POST', '/import/preview', w.owner, { rows })).json().data;
    expect(again.counts).toEqual({ create: 0, fill: 0, unchanged: 3 });
  });
});
