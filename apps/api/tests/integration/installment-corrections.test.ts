import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { createInstallmentSale, day, emiStates, prisma, toNumber, type SaleOptions } from '../helpers/fixtures';

/**
 * Correcting ("Modify") and splitting EMI payments through the real HTTP app, so request
 * validation is covered too. "Today" is 4 Oct 2026 (see tests/setup-env.ts).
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

const monthly = (dates: string[], amount = 3000) => dates.map((due) => ({ due, amount }));

async function account(options: SaleOptions) {
  const sale = await createInstallmentSale(options);
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: sale.tenantId } });
  await prisma.tenantFeature.createMany({
    data: ALL_FEATURE_KEYS.map((featureKey) => ({ tenantId: sale.tenantId, featureKey, enabled: true })),
  });
  const role = await prisma.role.create({ data: { tenantId: sale.tenantId, code: 'owner', name: 'Owner', isSystem: true } });
  const permissions = await prisma.permission.findMany({ select: { id: true } });
  await prisma.rolePermission.createMany({
    data: permissions.map((p) => ({ tenantId: sale.tenantId, roleId: role.id, permissionId: p.id })),
  });
  await prisma.user.update({ where: { id: sale.userId }, data: { role: 'owner', roleId: role.id } });
  await prisma.userShop.create({ data: { tenantId: sale.tenantId, userId: sale.userId, shopId: sale.shopId, isPrimary: true } });
  const token = app.jwt.sign({
    userId: sale.userId, username: 'owner', role: 'owner', tenantId: sale.tenantId, shopId: sale.shopId, isMobileOnly: false,
  });

  const call = (method: 'GET' | 'POST', url: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1/installments${url}`,
      headers: { 'x-tenant-slug': tenant.slug, authorization: `Bearer ${token}` },
      payload,
    });
  const pay = async (amount: number, extra: Record<string, unknown> = {}): Promise<string[]> => {
    const res = await call('POST', `/${sale.emis[0]}/pay`, { amount, paymentMode: 'cash', paymentDate: '2026-10-04', ...extra });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().data.paymentIds;
  };
  const correct = async (paymentId: string, correctAmount: number, extra: Record<string, unknown> = {}) => {
    const res = await call('POST', `/payments/${paymentId}/correct`, { correctAmount, reason: 'typed wrong', ...extra });
    expect(res.statusCode, res.body).toBe(200);
  };
  const rows = async (emi: number) =>
    (await prisma.installmentPayment.findMany({ where: { installmentId: sale.emis[emi - 1] } }))
      .map((p) => ({ mode: p.paymentMode as string, amount: toNumber(p.amount) }))
      .sort((a, b) => a.mode.localeCompare(b.mode) || a.amount - b.amount);

  return { ...sale, call, pay, correct, rows, emiStates: () => emiStates(sale.scheduleId) };
}

// ---------------------------------------------------------------------------
describe('L. Correcting a payment recorded too high', () => {
  it('L1 keeps the EMI\'s other payments: 2,000 + 3,000 with the second corrected to 2,500 is 4,500 paid', async () => {
    const a = await account({ emis: [{ due: '2026-09-04', amount: 5000 }, { due: '2026-11-04', amount: 5000 }] });
    await a.pay(2000, { shortfall: 'keep' });
    const [second] = await a.pay(3000);
    // The account screen offers the newest payment first, even for two on one day.
    const detail = (await a.call('GET', `/${a.scheduleId}`)).json().data;
    expect(detail.installments[0].payments[0].id).toBe(second);
    await a.correct(second, 2500);

    const [e1, e2] = await a.emiStates();
    expect(e1).toMatchObject({ amountDue: 5000, paid: 4500, remaining: 500, status: 'partially_paid' });
    expect(e2).toMatchObject({ amountDue: 5000, remaining: 5000 });
    expect(await a.rows(1)).toEqual([{ mode: 'cash', amount: 2000 }, { mode: 'cash', amount: 2500 }]);
  });

  it('L2 correcting the last payment of a finished account opens it again with only the difference owed', async () => {
    const a = await account({ emis: monthly(['2026-09-04']) });
    await a.pay(1000);
    const [second] = await a.pay(2000);
    await a.correct(second, 1800);

    expect((await a.emiStates())[0]).toMatchObject({ paid: 2800, remaining: 200, status: 'partially_paid' });
    const schedule = await prisma.installmentSchedule.findUniqueOrThrow({ where: { id: a.scheduleId }, include: { sale: true } });
    expect(schedule.status).toBe('active');
    expect(toNumber(schedule.sale.pendingAmount)).toBe(200);
  });

  it('L3 interest charged with the correction is added to the same EMI', async () => {
    const a = await account({ emis: [{ due: '2026-09-04', amount: 5000 }] });
    await a.pay(2000);
    const [second] = await a.pay(3000);
    await a.correct(second, 2500, { applyInterest: { amount: 40 } });
    expect((await a.emiStates())[0]).toMatchObject({ amountDue: 5040, paid: 4500, remaining: 540 });
  });

  it('L4 a shortfall already spread stays spread, and undoing the corrected payment still restores every EMI', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04', '2026-12-04']) });
    const [payment] = await a.pay(2000);
    await a.correct(payment, 1500);
    expect((await a.emiStates()).map((e) => [e.amountDue, e.paid, e.remaining])).toEqual([[2000, 1500, 500], [3500, 0, 3500], [3500, 0, 3500]]);

    expect((await a.call('POST', `/payments/${payment}/revert`, { reason: 'not received' })).statusCode).toBe(200);
    expect((await a.emiStates()).map((e) => [e.amountDue, e.paid, e.remaining])).toEqual([[3000, 0, 3000], [3000, 0, 3000], [3000, 0, 3000]]);
  });

  it('L5 an early-payment deduction is taken back, because the EMI was not paid in full after all', async () => {
    const a = await account({ emis: monthly(['2026-11-10', '2026-12-10', '2027-01-10', '2027-02-10']), totalInterest: 1200 });
    const [first] = await a.pay(1000);
    await a.pay(2000, { applyEarlyPaymentDeduction: true });
    expect((await a.emiStates())[3].amountDue).toBe(2700);

    // The deduction was earned by the second payment, but correcting the first also leaves the EMI unpaid.
    await a.correct(first, 600);
    const emis = await a.emiStates();
    expect(emis[0]).toMatchObject({ paid: 2600, remaining: 400 });
    expect(emis[3]).toMatchObject({ amountDue: 3000, remaining: 3000 });
    expect(await prisma.installmentRebate.count({ where: { scheduleId: a.scheduleId, rolledBackAt: null } })).toBe(0);
  });

  it('L6 on an EMI holding more than it owes, only what is really missing becomes owed and other EMIs do not go up', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04']) });
    // A payment moved here can leave an EMI holding more than its amount.
    const payment = await prisma.installmentPayment.create({
      data: { tenantId: a.tenantId, installmentId: a.emis[0], amount: 5000, paymentMode: 'cash', paymentDate: day('2026-10-04') },
    });
    await prisma.installment.update({ where: { id: a.emis[0] }, data: { amountPaid: 5000, remainingAmount: 0, status: 'paid' } });

    await a.correct(payment.id, 3500);
    expect((await a.emiStates()).map((e) => [e.paid, e.remaining, e.amountDue])).toEqual([[3500, 0, 3000], [0, 3000, 3000]]);
    await a.correct(payment.id, 2500);
    expect((await a.emiStates()).map((e) => [e.paid, e.remaining, e.amountDue])).toEqual([[2500, 500, 3000], [0, 3000, 3000]]);
  });
});

// ---------------------------------------------------------------------------
describe('M. One payment in more than one mode', () => {
  const cashAndUpi = (cash: number, upi: number) => ({
    paymentBreakdown: [{ mode: 'cash', amount: cash }, { mode: 'upi', amount: upi }],
  });

  it('M1 3,000 cash + 2,000 UPI is saved and shown as exactly that', async () => {
    const a = await account({ emis: [{ due: '2026-09-04', amount: 5000 }, { due: '2026-11-04', amount: 5000 }] });
    await a.pay(5000, cashAndUpi(3000, 2000));
    expect(await a.rows(1)).toEqual([{ mode: 'cash', amount: 3000 }, { mode: 'upi', amount: 2000 }]);
    expect((await a.emiStates())[0]).toMatchObject({ paid: 5000, remaining: 0, status: 'paid' });

    const detail = (await a.call('GET', `/${a.scheduleId}`)).json().data;
    const shown = detail.installments[0].payments.map((p: { paymentMode: string; amount: string }) => [p.paymentMode, Number(p.amount)]);
    expect(shown.sort()).toEqual([['cash', 3000], ['upi', 2000]]);
  });

  it('M2 across two EMIs and into credit, each mode still adds up to what was received', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04']) });
    await a.pay(6500, cashAndUpi(4000, 2500));
    expect(await a.rows(1)).toEqual([{ mode: 'cash', amount: 3000 }]);
    expect(await a.rows(2)).toEqual([{ mode: 'cash', amount: 1000 }, { mode: 'upi', amount: 2000 }]);
    const credit = await prisma.installmentRollLog.findFirstOrThrow({ where: { scheduleId: a.scheduleId, eventType: 'credit_added' } });
    expect(credit.metadata).toMatchObject({ amount: '500', parts: [{ mode: 'upi', amount: '500' }] });
  });

  it('M3 parts that do not add up to the payment are refused with a clear message and nothing is saved', async () => {
    const a = await account({ emis: [{ due: '2026-09-04', amount: 5000 }] });
    for (const [cash, upi] of [[3000, 1999.6], [3000, 2500]]) {
      const res = await a.call('POST', `/${a.emis[0]}/pay`, { amount: 5000, paymentMode: 'cash', ...cashAndUpi(cash, upi) });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe(`The payment modes add up to ₹${(cash + upi).toFixed(2)}, but the payment is ₹5000.00. Make them match.`);
    }
    expect(await a.rows(1)).toEqual([]);
    expect((await a.emiStates())[0].paid).toBe(0);
  });

  it('M4 one part can be corrected or undone and the other part stays', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04']) });
    await a.pay(2000, cashAndUpi(1200, 800)); // ₹1,000 short, spread onto EMI 2
    const upi = await prisma.installmentPayment.findFirstOrThrow({ where: { installmentId: a.emis[0], paymentMode: 'upi' } });

    await a.correct(upi.id, 700);
    expect((await a.emiStates()).map((e) => [e.amountDue, e.paid, e.remaining])).toEqual([[2000, 1900, 100], [4000, 0, 4000]]);

    await a.call('POST', `/payments/${upi.id}/revert`, { reason: 'UPI failed' });
    expect(await a.rows(1)).toEqual([{ mode: 'cash', amount: 1200 }]);
    expect((await a.emiStates()).map((e) => [e.amountDue, e.paid, e.remaining])).toEqual([[3000, 1200, 1800], [3000, 0, 3000]]);
  });
});
