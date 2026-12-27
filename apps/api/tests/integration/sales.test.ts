import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS, ROLE_ACCOUNTANT_PERMISSIONS, ROLE_OTHERS_PERMISSIONS } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import type { Prisma } from '@prisma/client';
import { day, prisma } from '../helpers/fixtures';
import { overlapping } from '../helpers/overlapping';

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
  const ok = async (res: PromiseLike<Awaited<ReturnType<typeof call>>>) => {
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
  /** An edit by someone who has just opened the sale. */
  const edit = async (id: string, payload: object, who = 'owner', shopId?: string) =>
    call(who, 'PUT', `/${id}`, { ...payload, expectedUpdatedAt: (await stored(id)).updatedAt }, shopId);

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
    await addUser('noEmiEditor', [...ROLE_ACCOUNTANT_PERMISSIONS, 'sales.edit'].filter((k) => k !== 'sales.create_self_finance'));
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
    await ok(edit(sale.id, { ...payload, numInstallments: 6 }));
    expect(await prisma.installment.count({ where: { schedule: { saleId: sale.id } } })).toBe(6);
    expect(await pending()).toBe(0);
    // An amount left by older code goes with the next edit.
    await prisma.saleRecord.update({ where: { id: sale.id }, data: { pendingAmount: 500 } });
    await ok(edit(sale.id, { ...payload, numInstallments: 6, notes: 'Checked' }));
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
    await ok(edit(sale.id, { ...payload, notes: 'Edited from All Shops' }, 'owner', 'all'));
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
    await ok(edit(sale.id, { ...payload, paymentMode: 'upi', paymentBreakdown: undefined }));
    expect(await stored(sale.id)).toMatchObject({ paymentMode: 'upi', paymentBreakdown: null });
  });

  it('SL8 editing the notes of a settled sale leaves it settled', async () => {
    const partial = await sell(PARTIAL);
    await ok(call('owner', 'PUT', `/${partial.sale.id}/record-payment`, { amount: 20000, paymentMode: 'upi' }));
    const settled = await stored(partial.sale.id);
    expect(settled.completedAt).not.toBeNull();
    await ok(edit(partial.sale.id, { ...partial.payload, downPayment: 30000, notes: 'Delivered' }));
    expect(await stored(partial.sale.id)).toMatchObject({ completedAt: settled.completedAt, notes: 'Delivered' });
    // Lowering what was paid means money is owed again.
    await ok(edit(partial.sale.id, { ...partial.payload, downPayment: 25000 }));
    expect((await stored(partial.sale.id)).completedAt).toBeNull();

    const finance = await sell(FINANCE());
    const received = { financePaymentStatus: 'received', financePaymentReceivedDate: '2026-10-03', financeReferenceNumber: 'UTR-1' };
    await ok(call('owner', 'PUT', `/${finance.sale.id}/finance-payment`, received));
    await ok(edit(finance.sale.id, { ...finance.payload, notes: 'Delivered' }));
    const kept = await stored(finance.sale.id);
    expect(kept).toMatchObject({ financePaymentStatus: 'received', financeReferenceNumber: 'UTR-1', notes: 'Delivered' });
    expect(kept.completedAt).not.toBeNull();
    // A different amount is a different receivable.
    await ok(edit(finance.sale.id, { ...finance.payload, downPayment: 6000, financedAmount: 24000 }));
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
    await ok(edit(sale.id, { ...payload, downPayment: 15000, notes: 'Delivered' }));
    expect(await stored(sale.id)).toMatchObject({ notes: 'Delivered', paymentBreakdown: split });
    const res = await edit(sale.id, { ...payload, downPayment: 16000 });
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
    await ok(edit(sale.id, { ...payload, ledgerNumber: 'VE099', notes: 'Register checked' }));
    const after = await rows();
    expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
    expect(after[0]).toMatchObject({ dueDate: day('2026-10-04') });
    expect(Number(after[0].amountDue)).toBe(3250);
  });

  it('SL19 new EMI terms rebuild the schedule but the account stays with its collector', async () => {
    const { payload, sale } = await sell(EMI());
    const schedule = () => prisma.installmentSchedule.findUniqueOrThrow({ where: { saleId: sale.id }, include: { collectionAssigns: true } });
    const collector = await prisma.user.findFirstOrThrow({ where: { tenantId, fullName: 'noCost' } });
    const before = await schedule();
    await prisma.employeeCollectionAssignment.create({ data: { tenantId, scheduleId: before.id, employeeId: collector.id, shopId: shops.A.id } });
    await ok(edit(sale.id, { ...payload, numInstallments: 3 }));
    const after = await schedule();
    expect(after.id).not.toBe(before.id);
    expect(after.collectionAssigns).toMatchObject([{ employeeId: collector.id, shopId: shops.A.id, isActive: true }]);
  });

  it('SL12 a refused date is explained as a 400, not a server error', async () => {
    const res = await call('owner', 'POST', '', await base({ saleDate: '2026-10-09' }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/future/);
  });

  it('SL13 turning a sale into another type needs the permission to create that type', async () => {
    const { payload, sale } = await sell();
    const res = await edit(sale.id, { ...payload, ...EMI() }, 'noEmiEditor');
    expect(res.statusCode, res.body).toBe(403);
    expect(await stored(sale.id)).toMatchObject({ saleType: 'full_payment' });
    expect(await prisma.installmentSchedule.count({ where: { saleId: sale.id } })).toBe(0);
    await ok(edit(sale.id, { ...payload, ...PARTIAL }, 'noEmiEditor'));

    // Keeping the type needs nothing more than the edit permission.
    const emi = await sell(EMI());
    await ok(edit(emi.sale.id, { ...emi.payload, notes: 'Checked' }, 'noEmiEditor'));
    expect(await stored(emi.sale.id)).toMatchObject({ saleType: 'self_finance', notes: 'Checked' });
  });

  describe('two people at the same moment', () => {
    const holdSale = (id: string) => (tx: Prisma.TransactionClient) => tx.$queryRaw`SELECT id FROM sale_records WHERE id = ${id} FOR UPDATE`;
    const codes = (done: Array<PromiseSettledResult<{ statusCode: number }>>) =>
      done.map((r) => (r.status === 'fulfilled' ? r.value.statusCode : String(r.reason)));
    const receive = (id: string, amount: number, notes: string) => () =>
      call('owner', 'PUT', `/${id}/record-payment`, { amount, paymentMode: 'cash', notes });

    it('SL14 two balance payments both count', async () => {
      const { sale } = await sell(PARTIAL);
      const done = await overlapping(holdSale(sale.id), [receive(sale.id, 6000, 'ONE'), receive(sale.id, 5000, 'TWO')]);
      expect(codes(done)).toEqual([200, 200]);
      const after = await stored(sale.id);
      expect([Number(after.downPayment), Number(after.pendingAmount)]).toEqual([21000, 9000]);
      expect(after.notes).toMatch(/ONE[\s\S]*TWO/);
    });

    it('SL15 the whole balance is taken only once', async () => {
      const { sale } = await sell(PARTIAL);
      const done = await overlapping(holdSale(sale.id), [receive(sale.id, 20000, 'ONE'), receive(sale.id, 20000, 'TWO')]);
      expect(codes(done)).toEqual([200, 400]);
      const after = await stored(sale.id);
      expect([Number(after.downPayment), Number(after.pendingAmount)]).toEqual([30000, 0]);
      expect(after.completedAt).not.toBeNull();
    });

    it('SL16 a finance receipt is not replaced by a second one', async () => {
      const { sale } = await sell(FINANCE());
      const receipt = (financeReferenceNumber: string) => () =>
        call('owner', 'PUT', `/${sale.id}/finance-payment`, { financePaymentStatus: 'received', financePaymentReceivedDate: '2026-10-03', financeReferenceNumber });
      const done = await overlapping(holdSale(sale.id), [receipt('UTR-1'), receipt('UTR-2')]);
      expect(codes(done)).toEqual([200, 409]);
      expect(await stored(sale.id)).toMatchObject({ financePaymentStatus: 'received', financeReferenceNumber: 'UTR-1' });
      // Undoing it first allows a corrected receipt.
      await ok(call('owner', 'PUT', `/${sale.id}/finance-payment`, { financePaymentStatus: 'pending' }));
      await ok(receipt('UTR-3')());
    });

    it('SL17 an edit cannot undo a payment or an edit saved after its form was opened', async () => {
      const { payload, sale } = await sell(PARTIAL);
      const opened = { ...payload, expectedUpdatedAt: (await stored(sale.id)).updatedAt };
      const save = (notes: string) => () => call('owner', 'PUT', `/${sale.id}`, { ...opened, notes });
      const done = await overlapping(holdSale(sale.id), [receive(sale.id, 5000, 'ONE'), save('Stale')]);
      expect(codes(done)).toEqual([200, 409]);
      expect((await save('Later still')()).statusCode).toBe(409);
      expect(Number((await stored(sale.id)).downPayment)).toBe(15000);

      const again = await sell(PARTIAL);
      const version = (await stored(again.sale.id)).updatedAt;
      const both = await overlapping(holdSale(again.sale.id), ['First', 'Second'].map((notes) => () =>
        call('owner', 'PUT', `/${again.sale.id}`, { ...again.payload, notes, expectedUpdatedAt: version })));
      expect(codes(both)).toEqual([200, 409]);
      expect(await stored(again.sale.id)).toMatchObject({ notes: 'First' });

      // An edit that doesn't say what it started from can't be checked.
      expect((await call('owner', 'PUT', `/${sale.id}`, payload)).statusCode).toBe(400);
    });

    it('SL18 new EMI terms wait for an EMI payment being recorded, and are then refused', async () => {
      const { payload, sale } = await sell(EMI());
      const schedule = await prisma.installmentSchedule.findUniqueOrThrow({ where: { saleId: sale.id }, include: { installments: true } });
      const collector = await prisma.user.findFirstOrThrow({ where: { tenantId } });
      const pay = async (tx: Prisma.TransactionClient) => {
        await tx.$queryRaw`SELECT id FROM installment_schedules WHERE id = ${schedule.id} FOR NO KEY UPDATE`;
        await tx.installmentPayment.create({
          data: { tenantId, installmentId: schedule.installments[0].id, amount: 3257, paymentMode: 'cash', paymentDate: day('2026-10-04'), collectedBy: collector.id },
        });
      };
      const version = (await stored(sale.id)).updatedAt;
      const done = await overlapping(pay, [() => call('owner', 'PUT', `/${sale.id}`, { ...payload, numInstallments: 3, expectedUpdatedAt: version })]);
      expect(codes(done)).toEqual([400]);
      expect(await prisma.installment.count({ where: { scheduleId: schedule.id } })).toBe(7);
      expect(await prisma.installmentPayment.count({ where: { installment: { scheduleId: schedule.id } } })).toBe(1);
    });
  });
});
