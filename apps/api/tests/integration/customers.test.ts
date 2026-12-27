import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ROLE_ACCOUNTANT_PERMISSIONS, ROLE_OTHERS_PERMISSIONS } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { computeCustomerReliability } from '../../src/modules/customers/customers.reliability.js';
import { apiFor } from '../helpers/api';
import { createInstallmentSale, day, prisma, type SaleFixture } from '../helpers/fixtures';

/** CU — The general customer routes, through the real HTTP app. */
describe('CU. Customers', () => {
  let app: FastifyInstance;
  let api: Awaited<ReturnType<typeof apiFor>>;
  let sale: SaleFixture;
  let otherShopId: string;

  const BASE = '/api/v1/customers';
  let seq = 0;
  const seed = (values: Record<string, unknown> = {}) =>
    prisma.customer.create({
      data: { tenantId: sale.tenantId, shopId: sale.shopId, customerCode: `X-${++seq}`, name: `Made Up ${seq}`, phone: '9876501234', ...values },
    });
  const reload = (id: string) => prisma.customer.findUniqueOrThrow({ where: { id } });
  const edit = (who: string, id: string, payload: object, headers?: Record<string, string>) => api.call(who, 'PUT', `${BASE}/${id}`, payload, headers);

  beforeAll(async () => {
    app = await buildApp();
    sale = await createInstallmentSale({ emis: [{ due: '2026-08-04', amount: 3000 }, { due: '2026-09-04', amount: 3000 }] });
    const tag = randomUUID().slice(0, 4);
    const other = await prisma.shop.create({
      data: {
        tenantId: sale.tenantId, name: 'Second Shop', code: `S${tag}`, gstNumber: `09SECN${tag.toUpperCase()}1Z5`, panNumber: 'AAAAA0000A',
        addressLine1: '2 Test Road', city: 'Ghaziabad', state: 'Uttar Pradesh', pincode: '201001', phone: '9999999998',
      },
    });
    otherShopId = other.id;
    api = await apiFor(app, sale.tenantId, sale.shopId);
    const editor = ROLE_ACCOUNTANT_PERMISSIONS;
    await api.addUser('editor', editor);
    await api.addUser('bothShops', editor, [sale.shopId, otherShopId]);
    await api.addUser('bothNoSwitch', editor.filter((k) => k !== 'shop.switch'), [sale.shopId, otherShopId]);
    await api.addUser('editorNoGuarantor', editor.filter((k) => k !== 'customers.view_guarantor_chain'));
    await api.addUser('staff', ROLE_OTHERS_PERMISSIONS);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('Create', () => {
    it('CU1 numbers customers in one sequence, tidies the numbers and files them under the current shop', async () => {
      await seed({ customerCode: 'CUST-9999' });
      await seed({ customerCode: 'CUST-10000' });
      const res = await api.call('staff', 'POST', BASE, {
        name: 'New Person', phone: '+91 98765-43210', altPhone: '0120 2345678', aadhaarNumber: '1234 5678 9012', pincode: '201001', city: '',
      });
      expect(res.statusCode, res.body).toBe(201);
      expect(await reload(res.json().data.id)).toMatchObject({
        customerCode: 'CUST-10001', phone: '9876543210', altPhone: '01202345678', aadhaarNumber: '123456789012', pincode: '201001', city: null, shopId: sale.shopId,
      });
    });

    it.each([
      ['phone', '12345678901'],
      ['phone', 'abcdefghij'],
      ['altPhone', '12345'],
      ['aadhaarNumber', '12345678'],
      ['pincode', '01234'],
    ])('CU2 refuses a bad %s (%s) and names the field', async (field, value) => {
      const res = await api.call('staff', 'POST', BASE, { name: 'New Person', phone: '9876543210', [field]: value });
      expect(res.statusCode).toBe(400);
      expect(res.json().details).toEqual([expect.objectContaining({ field })]);
    });
  });

  /** Every field the form offers, filled in as staff would. */
  const FULL = {
    name: 'Meera Traders', phone: '9811122233', altPhone: '01204567890', aadhaarNumber: '234567890123',
    addressLine1: 'Shop 14, Ground Floor, Sample Market Complex, 12 Main Road', addressLine2: 'Near Clock Tower, Sector 18',
    city: 'Ghaziabad', state: 'Uttar Pradesh', pincode: '201010', zone: 'Ghaziabad',
    customerType: 'business', businessName: 'Meera Traders and Sons Pvt Ltd', gstNumber: '09ABCDE1234F1Z5',
  };

  it('CU13 saves every field on create, and each one changed on an edit', async () => {
    const guarantor = await seed();
    const created = await api.call('editor', 'POST', BASE, { ...FULL, isGuarantor: true, guarantorId: guarantor.id });
    expect(created.statusCode, created.body).toBe(201);
    expect(await reload(created.json().data.id)).toMatchObject({ ...FULL, isGuarantor: true, guarantorId: guarantor.id });

    const plain = await seed();
    for (const [field, value] of Object.entries({ ...FULL, isGuarantor: true, guarantorId: guarantor.id })) {
      const res = await edit('editor', plain.id, { [field]: value });
      expect(res.statusCode, `${field}: ${res.body}`).toBe(200);
      expect(await reload(plain.id)).toMatchObject({ [field]: value });
    }
  });

  it.each([
    ['name', 200], ['addressLine1', 255], ['addressLine2', 255], ['city', 100], ['state', 100], ['businessName', 200],
  ])('CU14 %s takes its full %i characters and no more', async (field, max) => {
    const c = await seed();
    const longest = 'x'.repeat(max);
    expect((await edit('editor', c.id, { [field]: longest })).statusCode).toBe(200);
    expect(await reload(c.id)).toMatchObject({ [field]: longest });
    expect((await edit('editor', c.id, { [field]: longest + 'x' })).statusCode).toBe(400);
  });

  describe('Edit', () => {
    it('CU3 clears an address, Aadhaar, second phone and guarantor', async () => {
      const guarantor = await seed({ isGuarantor: true });
      const c = await seed({ addressLine1: '1 Road', altPhone: '9876500000', aadhaarNumber: '123456789012', pincode: '201001', guarantorId: guarantor.id });
      const res = await edit('editor', c.id, { addressLine1: null, altPhone: '', aadhaarNumber: '', pincode: null, guarantorId: null });
      expect(res.statusCode, res.body).toBe(200);
      expect(await reload(c.id)).toMatchObject({ addressLine1: null, altPhone: null, aadhaarNumber: null, pincode: null, guarantorId: null, phone: '9876501234' });
    });

    it('CU4 keeps old imperfect values that are sent back unchanged, but refuses a new bad one', async () => {
      const c = await seed({ phone: '', aadhaarNumber: '1234', pincode: '12', altPhone: '555', gstNumber: 'OLDGST' });
      const unchanged = { phone: '', aadhaarNumber: '1234', pincode: '12', altPhone: '555', gstNumber: 'OLDGST' };
      const ok = await edit('editor', c.id, { ...unchanged, city: 'Noida' });
      expect(ok.statusCode, ok.body).toBe(200);
      expect(await reload(c.id)).toMatchObject({ ...unchanged, city: 'Noida' });

      const bad = await edit('editor', c.id, { ...unchanged, city: 'Delhi', aadhaarNumber: '12345' });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().details).toEqual([{ field: 'aadhaarNumber', message: 'Aadhaar must be 12 digits' }]);
      expect(await reload(c.id)).toMatchObject({ city: 'Noida', aadhaarNumber: '1234' });
    });

    it('CU5 refuses a customer as their own guarantor, directly or round a loop', async () => {
      const a = await seed();
      const b = await seed({ guarantorId: a.id });
      const c = await seed({ guarantorId: b.id });
      for (const guarantorId of [a.id, b.id, c.id]) {
        const res = await edit('editor', a.id, { guarantorId });
        expect(res.statusCode, res.body).toBe(400);
        expect(res.json().details[0].field).toBe('guarantorId');
      }
      expect((await reload(a.id)).guarantorId).toBeNull();

      const outsider = await seed();
      expect((await edit('editor', a.id, { guarantorId: outsider.id })).statusCode).toBe(200);
      expect((await edit('editor', a.id, { guarantorId: randomUUID() })).statusCode).toBe(404);
    });

    it('CU6 a loop already in the data does not block other edits', async () => {
      const a = await seed();
      const b = await seed({ guarantorId: a.id });
      await prisma.customer.update({ where: { id: a.id }, data: { guarantorId: b.id } });
      expect((await edit('editor', a.id, { guarantorId: b.id, city: 'Noida' })).statusCode).toBe(200);
      const c = await seed();
      expect((await edit('editor', c.id, { guarantorId: a.id })).statusCode).toBe(200);
    });

    it('CU7 needs access to the customer\'s own shop; opening one from another shop stays allowed', async () => {
      const theirs = await seed({ shopId: otherShopId });
      const opened = await api.call('editor', 'GET', `${BASE}/${theirs.id}`);
      expect(opened.json().data).toMatchObject({ id: theirs.id, canEdit: false });
      for (const who of ['editor', 'bothNoSwitch']) {
        const res = await edit(who, theirs.id, { city: 'Changed' });
        expect(res.statusCode, who).toBe(403);
      }
      expect((await reload(theirs.id)).city).toBeNull();

      expect((await api.call('bothShops', 'GET', `${BASE}/${theirs.id}`)).json().data.canEdit).toBe(true);
      expect((await edit('bothShops', theirs.id, { city: 'Changed' })).statusCode).toBe(200);
      expect((await api.call('staff', 'GET', `${BASE}/${sale.customerId}`)).json().data.canEdit).toBe(false);
    });

    it('CU8 someone who cannot see guarantors cannot change them, and keeps them when editing the rest', async () => {
      const guarantor = await seed();
      const c = await seed({ isGuarantor: true, guarantorId: guarantor.id });
      expect((await edit('editorNoGuarantor', c.id, { guarantorId: null })).statusCode).toBe(403);
      expect((await edit('editorNoGuarantor', c.id, { isGuarantor: false })).statusCode).toBe(403);
      expect((await edit('editorNoGuarantor', c.id, { city: 'Noida' })).statusCode).toBe(200);
      expect(await reload(c.id)).toMatchObject({ city: 'Noida', isGuarantor: true, guarantorId: guarantor.id });
    });
  });

  describe('Reading', () => {
    it('CU9 the list stays in the current shop; quick search covers every shop but no other tenant', async () => {
      const stranger = await createInstallmentSale({ emis: [{ due: '2026-11-04', amount: 1000 }] });
      await prisma.customer.update({ where: { id: stranger.customerId }, data: { name: 'Findme Stranger' } });
      const here = await seed({ name: 'Findme Here' });
      const there = await seed({ name: 'Findme There', shopId: otherShopId });
      const ids = async (url: string) => (await api.call('staff', 'GET', url)).json().data.map((c: { id: string }) => c.id).sort();
      expect(await ids(`${BASE}?search=findme`)).toEqual([here.id]);
      expect(await ids(`${BASE}/search?query=findme`)).toEqual([here.id, there.id].sort());
      expect((await api.call('staff', 'GET', `${BASE}/search?query=f`)).statusCode).toBe(400);
      expect((await api.call('staff', 'GET', `${BASE}/${stranger.customerId}`)).statusCode).toBe(404);
      expect((await edit('editor', stranger.customerId, { city: 'X' })).statusCode).toBe(404);
    });

    it('CU10 customer detail leaves sales out for someone without purchase-history access', async () => {
      const staff = (await api.call('staff', 'GET', `${BASE}/${sale.customerId}`)).json().data;
      expect(staff.name).toBe('Asha Verma');
      expect(staff).not.toHaveProperty('saleRecords');
      expect((await api.call('staff', 'GET', `${BASE}/${sale.customerId}/sales`)).statusCode).toBe(403);
      const editor = (await api.call('editor', 'GET', `${BASE}/${sale.customerId}`)).json().data;
      expect(editor.saleRecords).toHaveLength(1);
    });

    it('CU11 average days late counts a split payment once', async () => {
      const pay = (installmentId: string, date: string, paymentMode: 'cash' | 'upi', amount: number) =>
        prisma.installmentPayment.create({ data: { tenantId: sale.tenantId, installmentId, paymentDate: day(date), paymentMode, amount } });
      // EMI 1 paid 12 days late in two modes; EMI 2 paid on time.
      await pay(sale.emis[0], '2026-08-16', 'cash', 1000);
      await pay(sale.emis[0], '2026-08-16', 'upi', 2000);
      await pay(sale.emis[1], '2026-09-04', 'cash', 3000);
      const metrics = (await api.call('editor', 'GET', `${BASE}/${sale.customerId}/reliability`)).json().data;
      expect(metrics).toMatchObject({ avgDpdAtPayment: 6, windowDays: 365 });
    });

    it('CU12 an EMI is overdue once its due date has passed with money owed, whatever its stored status', async () => {
      // Today is 2026-10-04.
      const other = await createInstallmentSale({
        emis: ['2026-06-04', '2026-07-04', '2026-08-04', '2026-09-04', '2026-10-03', '2026-10-04', '2026-11-04'].map((due) => ({ due, amount: 3000 })),
      });
      const [replaced, absorbed, settled, partPaidLate, staleLate, dueToday, partPaidEarly] = other.emis;
      const set = (id: string, data: object) => prisma.installment.update({ where: { id }, data });
      await set(replaced, { status: 'rescheduled', isRescheduled: true });
      await set(absorbed, { status: 'overdue', isClosed: true });
      await set(settled, { status: 'overdue', amountPaid: 3000, remainingAmount: 0 });
      await set(partPaidLate, { status: 'partially_paid', amountPaid: 1000, remainingAmount: 2000 });
      await set(staleLate, { status: 'upcoming' });
      await set(dueToday, { status: 'due_today' });
      await set(partPaidEarly, { status: 'partially_paid', amountPaid: 1000, remainingAmount: 2000 });

      const risk = () => computeCustomerReliability(prisma, other.customerId, other.tenantId);
      expect(await risk()).toMatchObject({ activeOverdueEmiCount: 2, riskBand: 'medium' });

      await set(partPaidLate, { status: 'paid', amountPaid: 3000, remainingAmount: 0 });
      await set(staleLate, { status: 'paid', amountPaid: 3000, remainingAmount: 0 });
      expect(await risk()).toMatchObject({ activeOverdueEmiCount: 0, riskBand: 'low' });
    });
  });
});
