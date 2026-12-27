import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS, ROLE_ACCOUNTANT_PERMISSIONS, ROLE_OTHERS_PERMISSIONS } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { day, prisma } from '../helpers/fixtures';

/** SL — Recording, opening and editing sales through the API. */
describe('SL. Sales', () => {
  let app: FastifyInstance;
  const slug = `sl-${randomUUID().slice(0, 8)}`;
  let tenantId: string;
  let categoryId: string;
  let customerId: string;
  let guarantorId: string;
  let financeCompanyId: string;
  const shops: Record<'A' | 'B', { id: string; code: string }> = {} as never;
  const tokens = new Map<string, string>();

  type Method = 'GET' | 'POST' | 'PUT';
  const call = (who: string, method: Method, url: string, payload?: object, shopId: string = shops.A.id) =>
    app.inject({
      method, url: `/api/v1/sales${url}`, payload,
      headers: { 'x-tenant-slug': slug, 'x-shop-id': shopId, authorization: `Bearer ${tokens.get(who)}` },
    });
  const ok = async (res: ReturnType<typeof call>) => {
    const r = await res;
    expect(r.statusCode, r.body).toBeLessThan(300);
    return r.json().data;
  };

  async function addUser(name: string, permissions: string[]) {
    const role = await prisma.role.create({ data: { tenantId, code: name, name } });
    const rows = await prisma.permission.findMany({ where: { key: { in: permissions } }, select: { id: true } });
    await prisma.rolePermission.createMany({ data: rows.map((p) => ({ tenantId, roleId: role.id, permissionId: p.id })) });
    const user = await prisma.user.create({
      data: { tenantId, username: `${name}-${slug}`, passwordHash: 'x', fullName: name, phone: '9999999999', role: 'others', roleId: role.id },
    });
    await prisma.userShop.createMany({ data: [shops.A, shops.B].map((s, i) => ({ tenantId, userId: user.id, shopId: s.id, isPrimary: i === 0 })) });
    tokens.set(name, app.jwt.sign({ userId: user.id, username: user.username, role: 'others', tenantId, shopId: shops.A.id, isMobileOnly: false }));
  }

  async function addProduct(shopId = shops.A.id) {
    const p = await prisma.product.create({
      data: { tenantId, shopId, categoryId, brand: 'LG', modelNumber: `M-${randomUUID().slice(0, 6)}`, mrp: 40000, sellingPrice: 30000, purchasePrice: 23600, status: 'in_stock' },
    });
    return p.id;
  }

  const base = async (over: object = {}) => ({
    productId: await addProduct(), customerId, ledgerNumber: 'VE001', saleDate: '2026-10-01', saleType: 'full_payment',
    sellingPrice: 30000, gstRate: 18, downPayment: 30000, paymentMode: 'cash', ...over,
  });
  const PARTIAL = { saleType: 'partial_with_promise', downPayment: 10000, promiseDate: '2026-10-20' };
  const EMI = () => ({ saleType: 'self_finance', downPayment: 10000, interestRate: 2, numInstallments: 7, guarantorId });
  const FINANCE = () => ({ saleType: 'company_finance', downPayment: 5000, financeCompanyId, financedAmount: 25000 });

  /** A sale as created plus the payload that made it, ready to be edited. */
  async function sell(over: object = {}, who = 'owner') {
    const payload = await base(over);
    return { payload, sale: await ok(call(who, 'POST', '', payload)) };
  }
  const stored = (id: string) => prisma.saleRecord.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    app = await buildApp();
    await prisma.permission.createMany({ data: ALL_PERMISSION_KEYS.map((key) => ({ key, module: key.split('.')[0] })), skipDuplicates: true });
    const plan = await prisma.plan.create({ data: { code: slug, name: 'All features' } });
    await prisma.planFeature.createMany({ data: ALL_FEATURE_KEYS.map((featureKey) => ({ planId: plan.id, featureKey, enabled: true })) });
    tenantId = (await prisma.tenant.create({ data: { slug, name: slug, planId: plan.id } })).id;
    for (const key of ['A', 'B'] as const) {
      const code = `${key}${slug.slice(3, 7)}`.toUpperCase();
      const shop = await prisma.shop.create({
        data: { tenantId, name: `Shop ${key}`, code, gstNumber: `09TEST${code}1Z5`, panNumber: 'AAAAA0000A', addressLine1: '1 Test Road', city: 'Ghaziabad', state: 'Uttar Pradesh', pincode: '201001', phone: '9999999999' },
      });
      shops[key] = { id: shop.id, code };
    }
    categoryId = (await prisma.productCategory.create({ data: { tenantId, name: 'LED TV', slug: `tv-${slug}`, path: `tv-${slug}`, isLeaf: true } })).id;
    customerId = (await prisma.customer.create({ data: { tenantId, shopId: shops.A.id, customerCode: 'C-1', name: 'Asha Verma', phone: '9876543210' } })).id;
    guarantorId = (await prisma.customer.create({ data: { tenantId, shopId: shops.A.id, customerCode: 'C-2', name: 'Ramesh Lal', phone: '9876500001', isGuarantor: true } })).id;
    financeCompanyId = (await prisma.financeCompany.upsert({ where: { code: 'BAJAJ' }, update: {}, create: { name: 'Bajaj Finance', code: 'BAJAJ' } })).id;

    await addUser('owner', ALL_PERMISSION_KEYS);
    await addUser('staffApprover', [...ROLE_OTHERS_PERMISSIONS, 'sales.approve']);
    await addUser('noCost', ROLE_ACCOUNTANT_PERMISSIONS.filter((k) => k !== 'sales.section.purchase_price' && k !== 'sales.section.profit'));
  });

  afterAll(async () => {
    await app.close();
  });

  it('SL1 money for an EMI sale cannot be recorded on the sale: its EMIs would stay unpaid', async () => {
    const { sale } = await sell(EMI());
    await prisma.saleRecord.update({ where: { id: sale.id }, data: { pendingAmount: 22800 } });
    const res = await call('owner', 'PUT', `/${sale.id}/record-payment`, { amount: 3000, paymentMode: 'cash' });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error).toMatch(/installment account/i);
    expect(await stored(sale.id)).toMatchObject({ notes: null });
    expect(Number((await stored(sale.id)).downPayment)).toBe(10000);
  });

  it('SL2 an EMI sale never has a pending amount of its own: its balance is on the EMIs', async () => {
    const { payload, sale } = await sell(EMI());
    const pending = async () => Number((await stored(sale.id)).pendingAmount);
    expect(await pending()).toBe(0);
    await ok(call('owner', 'PUT', `/${sale.id}`, { ...payload, numInstallments: 6 }));
    expect(await prisma.installment.count({ where: { schedule: { saleId: sale.id } } })).toBe(6);
    expect(await pending()).toBe(0);
    // An amount left by older code goes with the next edit.
    await prisma.saleRecord.update({ where: { id: sale.id }, data: { pendingAmount: 500 } });
    await ok(call('owner', 'PUT', `/${sale.id}`, { ...payload, numInstallments: 6, notes: 'Checked' }));
    expect(await pending()).toBe(0);
    expect((await stored(sale.id)).completedAt).toBeNull();
  });

  it('SL3 without the cost permission neither the cost nor its GST is sent, nor can a profit filter reveal it', async () => {
    const { sale } = await sell({ ledgerNumber: 'COST-1' });
    const urls = [`/${sale.id}`, '?customerSearch=COST-1'];
    for (const url of urls) {
      const body = (await call('noCost', 'GET', url)).body;
      expect(body).toContain(sale.id);
      expect(body).not.toContain('purchasePrice');
      expect(body).not.toContain('purchaseGstAmount');
    }
    expect((await call('owner', 'GET', `/${sale.id}`)).json().data).toMatchObject({ purchasePrice: '23600', purchaseGstAmount: '3600' });
    const filtered = '?customerSearch=COST-1&minProfitPct=1000';
    expect((await call('owner', 'GET', filtered)).json().data).toHaveLength(0);
    expect((await call('noCost', 'GET', filtered)).json().data).toHaveLength(1);
  });

  it('SL4 a sale of another shop cannot be opened or changed by its ID, unless that shop is in view', async () => {
    const payload = { ...(await base(PARTIAL)), productId: await addProduct(shops.B.id) };
    const sale = await ok(call('owner', 'POST', '', payload, shops.B.id));
    await prisma.saleRecord.update({ where: { id: sale.id }, data: { approvalStatus: 'pending' } });
    const attempts: Array<[Method, string, object?]> = [
      ['GET', ''], ['GET', '/installments'], ['GET', '/activity'], ['PUT', '', payload],
      ['PUT', '/record-payment', { amount: 100, paymentMode: 'cash' }],
      ['PUT', '/finance-payment', { financePaymentStatus: 'received' }],
      ['POST', '/approve'],
    ];
    for (const [method, suffix, body] of attempts) {
      const res = await call('owner', method, `/${sale.id}${suffix}`, body);
      expect(res.statusCode, `${method} ${suffix}`).toBe(404);
    }
    expect(await stored(sale.id)).toMatchObject({ approvalStatus: 'pending', notes: null });

    await ok(call('owner', 'GET', `/${sale.id}`, undefined, 'all'));
    await ok(call('owner', 'PUT', `/${sale.id}`, { ...payload, notes: 'Edited from All Shops' }, 'all'));
    expect(await stored(sale.id)).toMatchObject({ shopId: shops.B.id, notes: 'Edited from All Shops' });
    expect(await prisma.auditLog.findFirst({ where: { entityId: sale.id } })).toMatchObject({ shopId: shops.B.id });
  });

  it('SL5 approving an EMI sale tells someone without "see real sales" only that it is a cash sale', async () => {
    const { sale } = await sell(EMI());
    await prisma.saleRecord.update({ where: { id: sale.id }, data: { approvalStatus: 'pending' } });
    const res = await call('staffApprover', 'POST', `/${sale.id}/approve`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toMatchObject({ saleType: 'full_payment', paymentMode: 'cash', approvalStatus: 'approved' });
    for (const word of ['self_finance', 'interestRate', 'emiAmount', 'guarantor', 'purchasePrice']) expect(res.body, word).not.toContain(word);
    expect(await stored(sale.id)).toMatchObject({ approvalStatus: 'approved' });
  });

  it('SL6 backdated sales get their own numbers although later days already have some', async () => {
    const number = async (saleDate: string) => (await sell({ saleDate })).sale.saleNumber as string;
    expect(await number('2026-09-20')).toBe(`SALE-${shops.A.code}-20260920-001`);
    expect(await number('2026-09-10')).toBe(`SALE-${shops.A.code}-20260910-001`);
    expect(await number('2026-09-10')).toBe(`SALE-${shops.A.code}-20260910-002`);
    // Past 999 a text comparison would call -999 the highest.
    const { sale } = await sell({ saleDate: '2026-09-11' });
    await prisma.saleRecord.update({ where: { id: sale.id }, data: { saleNumber: `SALE-${shops.A.code}-20260911-1000` } });
    const other = await sell({ saleDate: '2026-09-11' });
    await prisma.saleRecord.update({ where: { id: other.sale.id }, data: { saleNumber: `SALE-${shops.A.code}-20260911-999` } });
    expect(await number('2026-09-11')).toBe(`SALE-${shops.A.code}-20260911-1001`);
  });

  it('SL7 changing a split payment to one mode removes the old split', async () => {
    const { payload, sale } = await sell({ paymentBreakdown: [{ mode: 'cash', amount: 20000 }, { mode: 'upi', amount: 10000 }] });
    expect((await stored(sale.id)).paymentBreakdown).toHaveLength(2);
    await ok(call('owner', 'PUT', `/${sale.id}`, { ...payload, paymentMode: 'upi', paymentBreakdown: undefined }));
    expect(await stored(sale.id)).toMatchObject({ paymentMode: 'upi', paymentBreakdown: null });
  });

  it('SL8 editing the notes of a settled sale leaves it settled', async () => {
    const partial = await sell(PARTIAL);
    await ok(call('owner', 'PUT', `/${partial.sale.id}/record-payment`, { amount: 20000, paymentMode: 'upi' }));
    const settled = await stored(partial.sale.id);
    expect(settled.completedAt).not.toBeNull();
    await ok(call('owner', 'PUT', `/${partial.sale.id}`, { ...partial.payload, downPayment: 30000, notes: 'Delivered' }));
    expect(await stored(partial.sale.id)).toMatchObject({ completedAt: settled.completedAt, notes: 'Delivered' });
    // Lowering what was paid means money is owed again.
    await ok(call('owner', 'PUT', `/${partial.sale.id}`, { ...partial.payload, downPayment: 25000 }));
    expect((await stored(partial.sale.id)).completedAt).toBeNull();

    const finance = await sell(FINANCE());
    const received = { financePaymentStatus: 'received', financePaymentReceivedDate: '2026-10-03', financeReferenceNumber: 'UTR-1' };
    await ok(call('owner', 'PUT', `/${finance.sale.id}/finance-payment`, received));
    await ok(call('owner', 'PUT', `/${finance.sale.id}`, { ...finance.payload, notes: 'Delivered' }));
    const kept = await stored(finance.sale.id);
    expect(kept).toMatchObject({ financePaymentStatus: 'received', financeReferenceNumber: 'UTR-1', notes: 'Delivered' });
    expect(kept.completedAt).not.toBeNull();
    // A different amount is a different receivable.
    await ok(call('owner', 'PUT', `/${finance.sale.id}`, { ...finance.payload, downPayment: 6000, financedAmount: 24000 }));
    expect(await stored(finance.sale.id)).toMatchObject({ financePaymentStatus: 'pending', financeReferenceNumber: null, completedAt: null });
  });

  it('SL9 payment modes that do not add up, or a down payment the price cannot hold, are refused', async () => {
    const refused = async (over: object, message: RegExp) => {
      const payload = await base(over);
      const res = await call('owner', 'POST', '', payload);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error).toMatch(message);
      expect(await prisma.product.findUnique({ where: { id: payload.productId } })).toMatchObject({ status: 'in_stock' });
    };
    const split = (a: number, b: number) => ({ paymentBreakdown: [{ mode: 'cash', amount: a }, { mode: 'upi', amount: b }] });
    await refused(split(20000, 9000), /add up/);
    await refused({ ...PARTIAL, ...split(6000, 5000) }, /add up/);
    await refused({ ...PARTIAL, downPayment: 30001 }, /more than the selling price/);
    await refused({ ...FINANCE(), downPayment: 30001 }, /more than the selling price/);
    // Nothing left to pay in EMIs.
    await refused({ ...EMI(), downPayment: 30000 }, /less than the selling price/);

    const { sale } = await sell({ ...PARTIAL, ...split(6000, 4000) });
    const res = await call('owner', 'PUT', `/${sale.id}/record-payment`, { amount: 5000, paymentMode: 'cash', ...split(1000, 1000) });
    expect(res.statusCode, res.body).toBe(400);
    expect(Number((await stored(sale.id)).pendingAmount)).toBe(20000);
  });

  it('SL10 a sale whose stored split no longer matches can still have its notes edited', async () => {
    const split = [{ mode: 'cash', amount: 6000 }, { mode: 'upi', amount: 4000 }];
    const { payload, sale } = await sell({ ...PARTIAL, paymentBreakdown: split });
    // Collecting more raises what was paid; the split still describes the first payment.
    await ok(call('owner', 'PUT', `/${sale.id}/record-payment`, { amount: 5000, paymentMode: 'cash' }));
    await ok(call('owner', 'PUT', `/${sale.id}`, { ...payload, downPayment: 15000, notes: 'Delivered' }));
    expect(await stored(sale.id)).toMatchObject({ notes: 'Delivered', paymentBreakdown: split });
    const res = await call('owner', 'PUT', `/${sale.id}`, { ...payload, downPayment: 16000 });
    expect(res.statusCode).toBe(400);
  });

  it('SL11 the EMIs of a backdated sale run from its sale date and add up; later edits leave them alone', async () => {
    const { payload, sale } = await sell({ ...EMI(), saleDate: '2026-08-31' });
    const rows = () => prisma.installment.findMany({ where: { schedule: { saleId: sale.id } }, orderBy: { installmentNumber: 'asc' } });
    const before = await rows();
    expect(before.slice(0, 3).map((r) => r.dueDate)).toEqual([day('2026-09-30'), day('2026-10-31'), day('2026-11-30')]);
    expect(before.reduce((s, r) => s + Number(r.amountDue), 0)).toBe(22800);
    expect(await prisma.installmentSchedule.findUnique({ where: { saleId: sale.id } })).toMatchObject({ startDate: day('2026-09-30') });

    // A schedule made under the old rules keeps its dates and amounts.
    await prisma.installment.update({ where: { id: before[0].id }, data: { dueDate: day('2026-10-04'), amountDue: 3250 } });
    await ok(call('owner', 'PUT', `/${sale.id}`, { ...payload, ledgerNumber: 'VE099', notes: 'Register checked' }));
    const after = await rows();
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect(after[0]).toMatchObject({ dueDate: day('2026-10-04') });
    expect(Number(after[0].amountDue)).toBe(3250);
  });

  it('SL12 a refused date is explained as a 400, not a server error', async () => {
    const res = await call('owner', 'POST', '', await base({ saleDate: '2026-10-09' }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/future/);
  });
});
