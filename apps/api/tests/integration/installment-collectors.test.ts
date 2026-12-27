import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ROLE_EMPLOYEE_PERMISSIONS } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { invalidatePermissionCache } from '../../src/middleware/permissions.js';
import { day, prisma } from '../helpers/fixtures';
import { addAccount, addPerson, monthly, openAccount, seedPermissions, type Account } from '../helpers/installment-account';

/** Collectors work only on the accounts assigned to them, through the real HTTP app. "Today" is 4 Oct 2026. */
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await seedPermissions();
});

afterAll(async () => {
  await app.close();
});

const EMIS = monthly(['2026-09-04', '2026-10-04', '2026-11-04']);
const COLLECTOR = [
  ...ROLE_EMPLOYEE_PERMISSIONS, 'installments.tab.search', 'installments.revert_payment', 'installments.final_settlement',
  'installments.interest.rollback', 'shop.switch', 'customers.list', 'dashboard.view', 'dashboard.overdue_table', 'dashboard.summary_cards',
];

const assign = (a: Account, scheduleId: string, employeeId: string) =>
  prisma.employeeCollectionAssignment.create({ data: { tenantId: a.tenantId, scheduleId, employeeId, shopId: a.shopId } });

/** A collector with one assigned account, and a second account of the same shop that is not theirs. */
async function world() {
  const a = await openAccount(app, { emis: EMIS });
  const other = await addAccount(a, { emis: EMIS });
  const role = await a.role('collector', false, COLLECTOR);
  const collector = await addPerson(a, 'ravi', role);
  await assign(a, a.scheduleId, collector.id);
  const get = async (url: string, as = collector.token) => {
    const res = await a.callAs(as, 'GET', url);
    expect(res.statusCode, `${url} ${res.body}`).toBe(200);
    return res.json().data;
  };
  return { a, other, collector, role, get };
}

/** Which accounts each list shows. */
const LISTS: Array<[string, (data: any) => string[]]> = [
  ['/installments', (d) => d.map((r: any) => r.id)],
  ['/installments/call-list', (d) => d.rows.map((r: any) => r.scheduleId)],
  ['/installments/overdue', (d) => d.map((r: any) => r.scheduleId)],
  ['/installments/collections/today', (d) => d.collections.map((r: any) => r.scheduleId)],
  ['/installments/collections/date/2026-11-04', (d) => d.collections.map((r: any) => r.scheduleId)],
  ['/installments/collections/range?dateFrom=2026-10-01&dateTo=2026-10-04', (d) => d.collections.map((r: any) => r.scheduleId)],
  ['/installments/collections/paid-range?dateFrom=2026-09-01&dateTo=2026-10-04', (d) => d.collections.map((r: any) => r.scheduleId)],
  ['/installments/search?q=S-&filterBy=sale_number', (d) => d.map((r: any) => r.id)],
  ['/promises', (d) => d.map((r: any) => r.scheduleId)],
  ['/dashboard/overdue-installments', (d) => d.map((r: any) => r.scheduleId)],
];

describe('V. A collector sees and touches only assigned accounts', () => {
  it('V1 every list shows the assigned account and not the other one; the owner still sees both', async () => {
    const { a, other, get } = await world();
    for (const acc of [a, other]) {
      await a.callAs(a.token, 'POST', `/installments/${acc.emis[0]}/pay`, { amount: 500, paymentMode: 'cash', shortfall: 'keep' });
      await a.callAs(a.token, 'POST', '/promises', {
        scheduleId: acc.scheduleId, customerId: acc.customerId, coveredInstallmentIds: [acc.emis[0]], promisedDate: '2026-10-20', promisedAmount: 500,
      });
    }
    for (const [url, ids] of LISTS) {
      expect([...new Set(ids(await get(url)))], url).toEqual([a.scheduleId]);
      expect(new Set(ids(await get(url, a.token))), url).toEqual(new Set([a.scheduleId, other.scheduleId]));
    }
    // Asking for a colleague's work by name does not widen it.
    const colleague = await addPerson(a, 'sunil', (await prisma.role.findFirstOrThrow({ where: { tenantId: a.tenantId, code: 'collector' } })).id);
    await assign(a, other.scheduleId, colleague.id);
    expect((await get(`/installments/collections/today?employeeId=${colleague.id}`)).collections).toEqual([]);
  });

  it('V2 someone else\'s account is refused by ID everywhere, and nothing changes; the assigned one works', async () => {
    const { a, other, collector } = await world();
    const pay = async (emi: string, extra: object = {}) =>
      (await a.callAs(a.token, 'POST', `/installments/${emi}/pay`, { amount: 500, paymentMode: 'cash', shortfall: 'keep', ...extra })).json().data;
    const payment = (await pay(other.emis[0], { applyInterest: { amount: 20 } })).paymentIds[0];
    const own = (await pay(a.emis[0])).paymentIds[0];
    const charge = await prisma.installmentInterestApplication.findFirstOrThrow({ where: { scheduleId: other.scheduleId } });
    const promiseBody = (acc: typeof other) => ({
      scheduleId: acc.scheduleId, customerId: acc.customerId, coveredInstallmentIds: [acc.emis[1]], promisedDate: '2026-10-20', promisedAmount: 500,
    });
    const promise = (await a.callAs(a.token, 'POST', '/promises', promiseBody(other))).json().data;

    const requests: Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string, object?]> = [
      ['GET', `/installments/${other.scheduleId}`],
      ['GET', `/installments/${other.scheduleId}/timeline`],
      ['GET', `/installments/${other.scheduleId}/roll-log`],
      ['GET', `/installments/schedules/${other.scheduleId}/settlement-quote`],
      ['GET', `/installments/schedules/${other.scheduleId}/interest-accrual`],
      ['GET', `/installments/${other.emis[0]}/payment-preview`],
      ['PATCH', `/installments/schedules/${other.scheduleId}/penalty-per-day`, { penaltyPerDay: 9 }],
      ['POST', `/installments/${other.emis[0]}/pay`, { amount: 100, paymentMode: 'cash' }],
      ['POST', `/installments/${other.emis[0]}/apply-interest`, { amount: 10 }],
      ['POST', `/installments/payments/${payment}/correct`, { correctAmount: 400, reason: 'x' }],
      ['POST', `/installments/payments/${payment}/move`, { targetInstallmentId: other.emis[1], reason: 'x' }],
      ['POST', `/installments/payments/${payment}/revert`, { reason: 'x' }],
      ['POST', `/installments/interest-applications/${charge.id}/rollback`, { reason: 'x' }],
      ['POST', `/installments/schedules/${other.scheduleId}/final-settlement`, { paymentMode: 'cash' }],
      ['POST', '/promises', promiseBody(other)],
      ['DELETE', `/promises/${promise.id}`],
      ['GET', `/customers/${other.customerId}/reliability`],
      ['GET', `/customers/${other.customerId}/installment-history`],
    ];
    const state = async () => JSON.stringify([
      await prisma.installment.findMany({ where: { scheduleId: other.scheduleId }, orderBy: { installmentNumber: 'asc' } }),
      await prisma.installmentPromise.findMany({ where: { scheduleId: other.scheduleId } }),
      await prisma.saleRecord.findUnique({ where: { id: other.saleId } }),
    ]);
    const before = await state();
    for (const [method, url, payload] of requests) {
      expect((await a.callAs(collector.token, method, url, payload)).statusCode, `${method} ${url}`).toBe(404);
    }
    expect(await state()).toBe(before);

    const status = async (...request: (typeof requests)[number]) => (await a.callAs(collector.token, ...request)).statusCode;
    expect(await status('GET', `/installments/${a.scheduleId}`)).toBe(200);
    expect(await status('POST', `/installments/${a.emis[0]}/pay`, { amount: 100, paymentMode: 'cash', shortfall: 'keep' })).toBe(201);
    expect(await status('POST', '/promises', promiseBody(a))).toBe(201);
    expect(await status('POST', `/installments/payments/${own}/revert`, { reason: 'x' })).toBe(200);
    expect(await status('GET', `/customers/${a.customerId}/reliability`)).toBe(200);
    // Taken away again: refused from the next request on.
    await prisma.employeeCollectionAssignment.updateMany({ where: { scheduleId: a.scheduleId }, data: { isActive: false } });
    expect(await status('GET', `/installments/${a.scheduleId}`)).toBe(404);
  });

  it('V3 totals and customer figures count only assigned accounts', async () => {
    const { a, get } = await world();
    // A second account of the SAME customer, assigned to nobody.
    const second = await addAccount(a, { emis: monthly(['2026-09-04']), customerId: a.customerId });
    expect(await get(`/customers/${a.customerId}/reliability`)).toMatchObject({ activeOverdueEmiCount: 1, totalOutstanding: 9000 });
    expect(await get(`/customers/${a.customerId}/reliability`, a.token)).toMatchObject({ activeOverdueEmiCount: 2, totalOutstanding: 12000 });
    expect(await get(`/customers/${a.customerId}/installment-history`)).toMatchObject({ totalSchedules: 1, totalInstallments: 3 });
    expect(await get(`/customers/${a.customerId}/installment-history`, a.token)).toMatchObject({ totalSchedules: 2, totalInstallments: 4 });

    await a.callAs(a.token, 'POST', `/installments/${second.emis[0]}/pay`, { amount: 500, paymentMode: 'cash', shortfall: 'keep' });
    expect((await get('/dashboard/summary')).pendingInstallments).toEqual({ count: 1, totalAmount: 3000 });
    expect((await get('/dashboard/summary', a.token)).pendingInstallments).toEqual({ count: 3, totalAmount: 8500 });
    expect((await get('/dashboard/summary')).todaysCollections.collectedCount).toBe(0);
  });

  it('V4 a sale screen never shows the EMI account of an account that is not theirs', async () => {
    const { a, other, get } = await world();
    const role = await a.role('seller-collector', false, [...COLLECTOR, 'sales.list', 'sales.detail', 'sales.view_real', 'customers.view_purchase_history']);
    const person = await addPerson(a, 'both', role);
    await assign(a, other.scheduleId, person.id);
    const schedules = (sales: any[]) => Object.fromEntries(sales.map((s) => [s.id, s.installmentSchedule?.id ?? null]));
    const expected = { [a.saleId]: null, [other.saleId]: other.scheduleId };
    expect(schedules(await get('/sales', person.token))).toEqual(expected);
    expect(schedules([await get(`/sales/${a.saleId}`, person.token), await get(`/sales/${other.saleId}`, person.token)])).toEqual(expected);
    expect(schedules(await get(`/customers/${a.customerId}/sales`, person.token))).toEqual({ [a.saleId]: null });
    expect((await a.callAs(person.token, 'GET', `/sales/${a.saleId}/installments`)).statusCode).toBe(404);
    expect((await a.callAs(person.token, 'GET', `/sales/${other.saleId}/installments`)).statusCode).toBe(200);
  });

  it('V5 the permission decides, not the role name, and personal grants and denies count', async () => {
    const { a, role, get } = await world();
    const key = await prisma.permission.findUniqueOrThrow({ where: { key: 'installments.view_all_accounts' } });
    const override = async (name: string, roleId: string, effect: 'grant' | 'deny') => {
      const person = await addPerson(a, name, roleId);
      await prisma.userPermission.create({ data: { tenantId: a.tenantId, userId: person.id, permissionId: key.id, effect } });
      return (await get('/installments', person.token)).length;
    };
    const manager = await a.role('manager', false, [...COLLECTOR, 'installments.view_all_accounts']);
    expect((await get('/installments', (await addPerson(a, 'meena', manager)).token)).length).toBe(2);
    expect((await get('/installments', (await addPerson(a, 'new', role)).token)).length).toBe(0);
    expect(await override('trusted', role, 'grant')).toBe(2);
    expect(await override('limited', manager, 'deny')).toBe(0);
  });

  it('V6 bank matching does not name a customer whose account is not theirs', async () => {
    const { a, other } = await world();
    for (const acc of [a, other]) {
      await a.callAs(a.token, 'POST', `/installments/${acc.emis[0]}/pay`, { amount: 500, paymentMode: 'upi', paymentDate: '2026-10-04', shortfall: 'keep' });
    }
    const account = await prisma.bankAccount.create({
      data: { tenantId: a.tenantId, shopId: a.shopId, bankName: 'Test Bank', accountNumber: '1' },
    });
    const txn = await prisma.bankTransaction.create({
      data: { tenantId: a.tenantId, bankAccountId: account.id, transactionDate: day('2026-10-04'), amount: 500, txnType: 'credit' },
    });
    const person = await addPerson(a, 'banker', await a.role('banker', false, [...COLLECTOR, 'bank.view']));
    await assign(a, other.scheduleId, person.id);
    const count = async (token: string) => {
      const res = await a.callAs(token, 'GET', `/bank/transactions/${txn.id}/suggestions`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json().data.filter((s: any) => s.type === 'installment_payment').length;
    };
    expect([await count(person.token), await count(a.token)]).toEqual([1, 2]);
  });
});

// ---------------------------------------------------------------------------
/** A shop with two collectors, and helpers to act as the person in charge. */
async function office() {
  const a = await openAccount(app, { emis: EMIS });
  const role = await a.role('collector', false, COLLECTOR);
  const ravi = await addPerson(a, 'ravi', role);
  const sunil = await addPerson(a, 'sunil', role);
  const post = (scheduleIds: string[], collectorId: string | null, as = a.token, shop?: string) =>
    a.callAs(as, 'POST', '/installments/assignments', { scheduleIds, collectorId }, shop);
  const list = async (query = '', shop?: string) => {
    const res = await a.callAs(a.token, 'GET', `/installments/assignments?${query}`, undefined, shop);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().data as any[];
  };
  const names = async (query = '') => (await list(query)).map((r) => r.customer.name).sort();
  const summary = async (shop?: string) => {
    const data = (await a.callAs(a.token, 'GET', '/installments/assignments/summary', undefined, shop)).json().data;
    return {
      total: data.total,
      unassigned: data.unassigned,
      each: Object.fromEntries(data.collectors.filter((c: any) => !c.seesAllAccounts).map((c: any) => [c.name, c.accounts])),
    };
  };
  const holder = async (scheduleId: string) =>
    (await a.callAs(a.token, 'GET', `/installments/${scheduleId}`)).json().data.collectionAssigns.map((x: any) => x.employee.fullName);
  return { a, role, ravi, sunil, post, list, names, summary, holder };
}

const secondShop = (a: Account) =>
  prisma.shop.create({
    data: {
      tenantId: a.tenantId, name: 'Second Shop', code: `Z${a.tenantId.slice(0, 5)}`.toUpperCase(), gstNumber: `09TEST${a.tenantId.slice(0, 6)}1Z5`,
      panNumber: 'AAAAA0000A', addressLine1: '1 Test Road', city: 'Ghaziabad', state: 'Uttar Pradesh', pincode: '201001', phone: '9999999999',
    },
  });

describe('G. Giving accounts to collectors', () => {
  it('G1 many accounts at once, filtered by area, collector and "not assigned"; moved and taken away again', async () => {
    const { a, ravi, sunil, post, list, names, summary, holder } = await office();
    const east = await addAccount(a, { emis: EMIS, customer: { name: 'Bina East', phone: '9000000001', zone: 'East' } });
    const noida = await addAccount(a, { emis: EMIS, customer: { name: 'Chetan Noida', zone: 'Noida', city: 'Noida' } });
    await prisma.customer.update({ where: { id: a.customerId }, data: { name: 'Asha', zone: 'East' } });
    expect(await summary()).toEqual({ total: 3, unassigned: 3, each: { ravi: 0, sunil: 0 } });
    expect(await names('zone=East')).toEqual(['Asha', 'Bina East']);
    expect(await names('q=9000000001')).toEqual(['Bina East']);
    expect((await list('q=bina'))[0]).toMatchObject({ owed: 9000, overdue: 3000, nextDue: '2026-09-04', collector: null, formerCollector: null });

    expect((await post([a.scheduleId, east.scheduleId], ravi.id)).json().data).toEqual({ changed: 2 });
    expect(await summary()).toEqual({ total: 3, unassigned: 1, each: { ravi: 2, sunil: 0 } });
    expect(await names('collector=none')).toEqual(['Chetan Noida']);
    expect(await names(`collector=${ravi.id}`)).toEqual(['Asha', 'Bina East']);
    expect((await a.callAs(ravi.token, 'GET', '/installments')).json().data).toHaveLength(2);

    // Moving one: it leaves the first collector at once. Giving it again changes nothing.
    expect((await post([a.scheduleId, noida.scheduleId], sunil.id)).json().data).toEqual({ changed: 2 });
    expect((await post([a.scheduleId], sunil.id)).json().data).toEqual({ changed: 0 });
    expect(await holder(a.scheduleId)).toEqual(['sunil']);
    expect((await a.callAs(ravi.token, 'GET', `/installments/${a.scheduleId}`)).statusCode).toBe(404);
    expect((await a.callAs(sunil.token, 'GET', `/installments/${a.scheduleId}`)).statusCode).toBe(200);

    expect((await post([a.scheduleId], null)).json().data).toEqual({ changed: 1 });
    expect(await holder(a.scheduleId)).toEqual([]);
    expect((await a.callAs(sunil.token, 'GET', `/installments/${a.scheduleId}`)).statusCode).toBe(404);
    const log = await prisma.installmentRollLog.findMany({ where: { scheduleId: a.scheduleId }, orderBy: { createdAt: 'asc' } });
    expect(log.map((l) => l.displayMessage)).toEqual([
      'Assigned to ravi.', 'Assigned to sunil (was ravi).', 'Taken from sunil. Not assigned to anyone.',
    ]);
  });

  it('G2 only people who can collect in the shop are offered or accepted, and a refusal assigns nothing', async () => {
    const { a, role, ravi, post, summary } = await office();
    const shop = await secondShop(a);
    await prisma.userShop.create({ data: { tenantId: a.tenantId, userId: a.userId, shopId: shop.id, isPrimary: false } });
    const there = await addAccount(a, { emis: EMIS, shopId: shop.id });
    const elsewhere = await addPerson(a, 'elsewhere', role, [shop.id]);
    const left = await addPerson(a, 'left', role);
    await prisma.user.update({ where: { id: left.id }, data: { isActive: false } });
    const viewer = await addPerson(a, 'viewer', await a.role('viewer', false, ['installments.list', 'installments.detail']));

    expect(Object.keys((await summary()).each)).toEqual(['ravi', 'sunil']);
    expect(Object.keys((await summary('all')).each)).toEqual(['elsewhere', 'ravi', 'sunil']);
    for (const person of [elsewhere, left, viewer]) expect((await post([a.scheduleId], person.id)).statusCode).toBe(400);
    // An account of a shop that is not on screen, or of a shop the collector doesn't work in: none of the list is given.
    expect((await post([a.scheduleId, there.scheduleId], ravi.id)).statusCode).toBe(404);
    const refused = await post([a.scheduleId, there.scheduleId], ravi.id, a.token, 'all');
    expect([refused.statusCode, refused.json().error]).toEqual([400, 'ravi does not work in Second Shop. Nothing was assigned.']);
    expect(await prisma.employeeCollectionAssignment.count({ where: { tenantId: a.tenantId } })).toBe(0);

    // Collectors can't hand out accounts themselves.
    expect((await post([a.scheduleId], ravi.id, ravi.token)).statusCode).toBe(403);
    expect((await a.callAs(ravi.token, 'GET', '/installments/assignments')).statusCode).toBe(403);
    expect((await a.callAs(ravi.token, 'GET', '/installments/assignments/summary')).statusCode).toBe(403);
  });

  it('G3 accounts of someone switched off, without the shop, or who may no longer collect show as not assigned', async () => {
    const { a, role, ravi, post, list, summary, holder } = await office();
    const shop = await secondShop(a);
    await post([a.scheduleId], ravi.id);
    const expectLapsed = async (why: string) => {
      expect(await summary(), why).toMatchObject({ total: 1, unassigned: 1 });
      expect((await list('collector=none'))[0], why).toMatchObject({ scheduleId: a.scheduleId, collector: null, formerCollector: 'ravi' });
      expect(await holder(a.scheduleId), why).toEqual([]);
    };
    const expectBack = async () => {
      expect(await summary()).toEqual({ total: 1, unassigned: 0, each: { ravi: 1, sunil: 0 } });
      expect(await holder(a.scheduleId)).toEqual(['ravi']);
    };
    await expectBack();

    await prisma.user.update({ where: { id: ravi.id }, data: { isActive: false } });
    await expectLapsed('switched off');
    await prisma.user.update({ where: { id: ravi.id }, data: { isActive: true } });
    await expectBack();

    await prisma.userShop.updateMany({ where: { userId: ravi.id }, data: { shopId: shop.id } });
    await expectLapsed('lost the shop');
    await prisma.userShop.updateMany({ where: { userId: ravi.id }, data: { shopId: a.shopId } });
    await expectBack();

    const collect = await prisma.permission.findUniqueOrThrow({ where: { key: 'installments.record_payment' } });
    await prisma.rolePermission.deleteMany({ where: { roleId: role, permissionId: collect.id } });
    invalidatePermissionCache();
    await expectLapsed('may not collect');
  });

  it('G4 two people assigning the same accounts at once leave each account with one collector', async () => {
    const { a, ravi, sunil, post } = await office();
    const ids = [a.scheduleId];
    for (let i = 0; i < 4; i++) ids.push((await addAccount(a, { emis: EMIS })).scheduleId);
    for (let round = 0; round < 5; round++) {
      const done = await Promise.all([post(ids, ravi.id), post([...ids].reverse(), sunil.id), post(ids, null)]);
      expect(done.map((r) => r.statusCode)).toEqual([200, 200, 200]);
      const rows = await prisma.employeeCollectionAssignment.findMany({ where: { scheduleId: { in: ids } } });
      expect(new Set(rows.map((r) => r.scheduleId)).size).toBe(rows.length);
      // One request ran last, for all of them.
      expect(new Set(rows.map((r) => `${r.employeeId} ${r.isActive}`)).size).toBeLessThanOrEqual(1);
    }
    // The database refuses a second collector whatever the code does.
    await post(ids, ravi.id);
    await expect(assign(a, a.scheduleId, sunil.id)).rejects.toThrow(/Unique constraint/);
  });

  it('G5 a collector is told how many accounts are theirs, here and in their other shops', async () => {
    const { a, role, post } = await office();
    const shop = await secondShop(a);
    await prisma.userShop.create({ data: { tenantId: a.tenantId, userId: a.userId, shopId: shop.id, isPrimary: false } });
    const there = await addAccount(a, { emis: EMIS, shopId: shop.id });
    const both = await addPerson(a, 'both', role, [a.shopId, shop.id]);
    const mine = async (as: string, inShop?: string) => (await a.callAs(as, 'GET', '/installments/my-accounts', undefined, inShop)).json().data;
    expect(await mine(both.token)).toEqual({ onlyAssigned: true, here: 0, otherShops: 0 });
    expect((await post([there.scheduleId], both.id, a.token, 'all')).statusCode).toBe(200);
    expect(await mine(both.token)).toEqual({ onlyAssigned: true, here: 0, otherShops: 1 });
    expect(await mine(both.token, shop.id)).toEqual({ onlyAssigned: true, here: 1, otherShops: 0 });
    expect(await mine(a.token)).toEqual({ onlyAssigned: false, here: 0, otherShops: 0 });
  });

  it('G6 the update gives "see every account" to everyone who could open installments, except collectors', async () => {
    const a = await openAccount(app, { emis: EMIS });
    const key = 'installments.view_all_accounts';
    const all = await prisma.permission.findUniqueOrThrow({ where: { key } });
    const list = await prisma.permission.findUniqueOrThrow({ where: { key: 'installments.list' } });
    const roles = {
      manager: await a.role('manager', false, ['installments.list']),
      detailOnly: await a.role('detail-only', false, ['installments.detail']),
      sales: await a.role('sales', false, ['sales.list']),
      collector: await a.role('collector', false, COLLECTOR),
      employee: await a.role('employee', true, COLLECTOR),
    };
    const personal = await addPerson(a, 'personal', roles.sales);
    const collectorToo = await addPerson(a, 'collector-too', roles.collector);
    for (const { id } of [personal, collectorToo]) {
      await prisma.userPermission.create({ data: { tenantId: a.tenantId, userId: id, permissionId: list.id, effect: 'grant' } });
    }
    const sql = readFileSync(new URL('../../prisma/migrations/20261227170100_view_all_accounts_permission/migration.sql', import.meta.url), 'utf8');
    for (let i = 0; i < 2; i++) {
      for (const statement of sql.split(/;\s*$/m).filter((s) => s.trim())) await prisma.$executeRawUnsafe(statement);
    }
    const granted = await prisma.rolePermission.findMany({ where: { tenantId: a.tenantId, permissionId: all.id, roleId: { in: Object.values(roles) } } });
    expect(granted.map((r) => r.roleId).sort()).toEqual([roles.manager, roles.detailOnly].sort());
    const people = await prisma.userPermission.findMany({ where: { tenantId: a.tenantId, permissionId: all.id } });
    expect(people.map((p) => [p.userId, p.effect])).toEqual([[personal.id, 'grant']]);
  });
});
