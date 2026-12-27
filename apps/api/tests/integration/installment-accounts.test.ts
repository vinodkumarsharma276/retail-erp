import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ROLE_EMPLOYEE_PERMISSIONS } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { day, iso, prisma, toNumber } from '../helpers/fixtures';
import { monthly, openAccount, seedPermissions } from '../helpers/installment-account';

/**
 * Moving and undoing payments, settlement, the sale's status, and who may reach an account,
 * through the real HTTP app. "Today" is 4 Oct 2026 (see tests/setup-env.ts).
 */
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await seedPermissions();
});

afterAll(async () => {
  await app.close();
});

const account = (options: Parameters<typeof openAccount>[1]) => openAccount(app, options);
const OPEN = { account: 'active', credit: 0, saleCompleted: false, salePending: 0 };
const CLOSED = { account: 'completed', credit: 0, saleCompleted: true, salePending: 0 };

// ---------------------------------------------------------------------------
describe('N. Moving a payment to another EMI', () => {
  it('N1 what the chosen EMI does not need goes to the oldest unpaid EMI, so no money disappears', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04', '2026-12-04']) });
    await a.pay(2000, { shortfall: 'keep' });
    const [payment] = await a.pay(3000, { explicitInstallmentId: a.emis[1] });
    await a.move(payment, 1);
    expect(await a.balances()).toEqual([[3000, 3000, 0], [3000, 2000, 1000], [3000, 0, 3000]]);
    expect((await a.rows()).reduce((s, r) => s + r.amount, 0)).toBe(5000);
  });

  it('N2 a shortfall the payment had spread goes back, and the payment keeps its id, mode, reference and collector', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04', '2026-12-04']) });
    const [payment] = await a.pay(2000, { paymentMode: 'upi', referenceNumber: 'UPI-77' });
    expect((await a.balances())[2]).toEqual([3500, 0, 3500]);
    await a.move(payment, 2);
    expect(await a.balances()).toEqual([[3000, 0, 3000], [3000, 2000, 1000], [3000, 0, 3000]]);
    expect(await prisma.installmentPayment.findUniqueOrThrow({ where: { id: payment } })).toMatchObject({
      installmentId: a.emis[1], paymentMode: 'upi', referenceNumber: 'UPI-77', collectedBy: a.userId,
    });
  });

  it('N3 only what is left after every EMI is paid becomes credit, and the sale completes', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04']) });
    await a.pay(2000, { explicitInstallmentId: a.emis[1] });
    // Before this fix, a move could leave an EMI holding more than its amount.
    const payment = await prisma.installmentPayment.create({
      data: { tenantId: a.tenantId, installmentId: a.emis[0], amount: 5000, paymentMode: 'cash', paymentDate: day('2026-10-04') },
    });
    await prisma.installment.update({ where: { id: a.emis[0] }, data: { amountPaid: 5000, remainingAmount: 0, status: 'paid' } });
    await a.move(payment.id, 2);
    expect(await a.balances()).toEqual([[3000, 3000, 0], [3000, 3000, 0]]);
    expect(await a.status()).toEqual({ ...CLOSED, credit: 1000 });
  });

  it('N4 credit left by the same payment survives the move and still goes when the payment is undone', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04']) });
    const [first] = await a.pay(3000);
    const [second] = await a.pay(4000);
    await a.undo(first);
    await a.move(second, 1);
    expect(await a.balances()).toEqual([[3000, 3000, 0], [3000, 0, 3000]]);
    expect((await a.status()).credit).toBe(1000);
    await a.undo(second);
    expect((await a.status()).credit).toBe(0);
  });

  it('N5 a move to a paid EMI or another account is refused and changes nothing', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04', '2026-12-04']) });
    const [p1, p2] = await a.pay(6000);
    const paid = await a.call('POST', `/payments/${p1}/move`, { targetInstallmentId: a.emis[1], reason: 'x' });
    expect([paid.statusCode, paid.json().error]).toEqual([400, 'Target installment is already fully paid']);
    const other = await account({ emis: monthly(['2026-09-04']) });
    expect((await a.call('POST', `/payments/${p2}/move`, { targetInstallmentId: other.emis[0], reason: 'x' })).statusCode).toBe(404);
    expect(await a.balances()).toEqual([[3000, 3000, 0], [3000, 3000, 0], [3000, 0, 3000]]);
  });
});

// ---------------------------------------------------------------------------
describe('O. Undoing an overpayment', () => {
  it('O1 takes back the extra credit as well', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04']) });
    const [, second] = await a.pay(7000);
    expect(await a.status()).toEqual({ ...CLOSED, credit: 1000 });
    await a.undo(second);
    expect(await a.status()).toEqual(OPEN);
    expect(await a.balances()).toEqual([[3000, 3000, 0], [3000, 0, 3000]]);
  });

  it('O2 undoing a different payment leaves the credit alone', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04']) });
    const [first] = await a.pay(3000);
    await a.pay(4000);
    await a.undo(first);
    expect((await a.status()).credit).toBe(1000);
  });

  it('O3 a payment that left credit cannot be lowered on its own, because the credit would stay', async () => {
    const a = await account({ emis: monthly(['2026-09-04']) });
    const [payment] = await a.pay(4000);
    const res = await a.call('POST', `/payments/${payment}/correct`, { correctAmount: 2500, reason: 'x' });
    expect([res.statusCode, res.json().error]).toEqual([
      400, 'This payment also left ₹1000.00 as credit. Undo it and record the right amount instead.',
    ]);
  });

  it('O4 undo is refused with a reason, not a server error, when a later payment depends on it', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04', '2026-12-04']) });
    const [first] = await a.pay(2000);
    await a.pay(3500, { explicitInstallmentId: a.emis[1] });
    const res = await a.call('POST', `/payments/${first}/revert`, { reason: 'x' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain('Revert that payment first');
    expect((await a.call('POST', `/payments/${first}/revert`)).statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------------------
describe('P. The sale follows its EMIs', () => {
  it('P1 completes with the last payment and reopens on undo, move and correction, never with a pending amount', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04']) });
    const [first] = await a.pay(3000);
    expect(await a.status()).toEqual(OPEN);
    const [second] = await a.pay(3000);
    expect(await a.status()).toEqual(CLOSED);

    await a.undo(first);
    expect(await a.status()).toEqual(OPEN);
    await a.move(second, 1);
    expect(await a.status()).toEqual(OPEN);
    const [last] = await a.pay(3000);
    expect(await a.status()).toEqual(CLOSED);
    await a.correct(last, 2800);
    expect(await a.status()).toEqual(OPEN);
    await a.pay(200);
    expect(await a.status()).toEqual(CLOSED);
  });

  it('P2 taking back the only thing still owed (a late penalty) completes it', async () => {
    const a = await account({ emis: monthly(['2026-09-04']) });
    await a.pay(3000, { applyInterest: { amount: 40 } });
    expect(await a.status()).toEqual(OPEN);
    const charge = await prisma.installmentInterestApplication.findFirstOrThrow({ where: { scheduleId: a.scheduleId } });
    expect((await a.call('POST', `/interest-applications/${charge.id}/rollback`, { reason: 'waived' })).statusCode).toBe(200);
    expect(await a.status()).toEqual(CLOSED);
  });

  it('P3 opening an account or a list does not change the sale', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04']) });
    const before = await prisma.saleRecord.findUniqueOrThrow({ where: { id: a.saleId } });
    for (const url of [`/${a.scheduleId}`, `/${a.scheduleId}/timeline`, '/overdue', '/collections/today', '/collections/range']) {
      expect((await a.call('GET', url)).statusCode, url).toBe(200);
    }
    expect(await prisma.saleRecord.findUniqueOrThrow({ where: { id: a.saleId } })).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
describe('Q. Accounts of another shop', () => {
  it('Q1 every address that names an account, EMI, payment, charge or promise is refused outside its shop', async () => {
    const a = await account({ emis: monthly(['2026-09-04', '2026-11-04']) });
    const [payment] = await a.pay(1000, { shortfall: 'keep', applyInterest: { amount: 20 } });
    const promise = (await a.callAs(a.token, 'POST', '/promises', {
      scheduleId: a.scheduleId, customerId: a.customerId, coveredInstallmentIds: [a.emis[0]], promisedDate: '2026-10-20', promisedAmount: 500,
    })).json().data;
    const charge = await prisma.installmentInterestApplication.findFirstOrThrow({ where: { scheduleId: a.scheduleId } });

    const first = await prisma.shop.findUniqueOrThrow({ where: { id: a.shopId } });
    const { id: _id, createdAt: _c, updatedAt: _u, ...shopData } = first;
    const other = await prisma.shop.create({ data: { ...shopData, code: 'OTHER', gstNumber: '09OTHER0000X1Z5' } });
    await prisma.userShop.create({ data: { tenantId: a.tenantId, userId: a.userId, shopId: other.id, isPrimary: false } });

    const requests: Array<['GET' | 'POST' | 'PATCH' | 'DELETE', string, object?]> = [
      ['GET', `/installments/${a.scheduleId}`],
      ['GET', `/installments/${a.scheduleId}/timeline`],
      ['GET', `/installments/${a.scheduleId}/roll-log`],
      ['GET', `/installments/schedules/${a.scheduleId}/settlement-quote`],
      ['GET', `/installments/schedules/${a.scheduleId}/interest-accrual`],
      ['GET', `/installments/${a.emis[0]}/payment-preview`],
      ['PATCH', `/installments/schedules/${a.scheduleId}/penalty-per-day`, { penaltyPerDay: 9 }],
      ['POST', `/installments/${a.emis[0]}/pay`, { amount: 100, paymentMode: 'cash' }],
      ['POST', `/installments/${a.emis[0]}/apply-interest`, { amount: 10 }],
      ['POST', `/installments/payments/${payment}/correct`, { correctAmount: 500, reason: 'x' }],
      ['POST', `/installments/payments/${payment}/move`, { targetInstallmentId: a.emis[1], reason: 'x' }],
      ['POST', `/installments/payments/${payment}/revert`, { reason: 'x' }],
      ['POST', `/installments/interest-applications/${charge.id}/rollback`, { reason: 'x' }],
      ['POST', `/installments/schedules/${a.scheduleId}/final-settlement`, { paymentMode: 'cash' }],
      ['POST', '/promises', { scheduleId: a.scheduleId, customerId: a.customerId, coveredInstallmentIds: [a.emis[0]], promisedDate: '2026-10-25', promisedAmount: 100 }],
      ['DELETE', `/promises/${promise.id}`],
    ];
    const before = await a.balances();
    for (const [method, url, payload] of requests) {
      expect((await a.callAs(a.token, method, url, payload, other.id)).statusCode, `${method} ${url}`).toBe(404);
    }
    expect(await a.balances()).toEqual(before);
    expect((await prisma.installmentPromise.findUniqueOrThrow({ where: { id: promise.id } })).status).toBe('pending');

    const promisesIn = async (shop: string) => (await a.callAs(a.token, 'GET', `/promises?scheduleId=${a.scheduleId}`, undefined, shop)).json().data.length;
    expect([await promisesIn(other.id), await promisesIn(a.shopId), await promisesIn('all')]).toEqual([0, 1, 1]);
    expect((await a.callAs(a.token, 'GET', `/installments/${a.scheduleId}`, undefined, 'all')).statusCode).toBe(200);
  });
});

// ---------------------------------------------------------------------------
describe('R. Whose scheduled collections a person sees', () => {
  it('R1 follows the current role: an Employee sees only accounts assigned to them, whatever their login says', async () => {
    const a = await account({ emis: monthly(['2026-10-04', '2026-11-04']) });
    const person = async (username: string, label: 'employee' | 'others', roleId: string, loginLabel: string) => {
      const user = await prisma.user.create({
        data: { tenantId: a.tenantId, username, passwordHash: 'x', fullName: username, phone: '9999999999', role: label, roleId },
      });
      await prisma.userShop.create({ data: { tenantId: a.tenantId, userId: user.id, shopId: a.shopId, isPrimary: true } });
      return { id: user.id, token: a.tokenFor(user.id, loginLabel, a.shopId) };
    };
    const seen = async (as: { token: string }) => {
      const counts = [];
      for (const url of ['/collections/today', '/collections/date/2026-10-04', '/collections/range?dateFrom=2026-10-01&dateTo=2026-10-04']) {
        counts.push((await a.callAs(as.token, 'GET', `/installments${url}`)).json().data.collections.length);
      }
      return counts;
    };
    const employeeRole = await a.role('employee', true, ROLE_EMPLOYEE_PERMISSIONS);
    const staffRole = await a.role('others', true, ROLE_EMPLOYEE_PERMISSIONS);
    const customRole = await a.role('collector', false, ROLE_EMPLOYEE_PERMISSIONS);

    // Made an Employee since they last signed in: their login still carries the old label.
    const collector = await person('now-employee', 'employee', employeeRole, 'others');
    expect(await seen(collector)).toEqual([0, 0, 0]);
    await prisma.employeeCollectionAssignment.create({
      data: { tenantId: a.tenantId, employeeId: collector.id, scheduleId: a.scheduleId, shopId: a.shopId },
    });
    expect(await seen(collector)).toEqual([1, 1, 1]);
    // No longer an Employee, still signed in with the old label.
    expect(await seen(await person('was-employee', 'others', staffRole, 'employee'))).toEqual([1, 1, 1]);
    // The role held now decides, not a label left from an earlier one.
    expect(await seen(await person('custom-field', 'employee', customRole, 'employee'))).toEqual([1, 1, 1]);
    expect(await seen(await person('custom-staff', 'others', customRole, 'others'))).toEqual([1, 1, 1]);
  });

  it('R2 the lists use the right day: due today is scheduled, due yesterday is overdue', async () => {
    const a = await account({ emis: monthly(['2026-10-03', '2026-10-04', '2026-10-05']) });
    const numbers = async (url: string) => {
      const data = (await a.call('GET', url)).json().data;
      return (data.collections ?? data).map((r: { installmentNumber: number }) => r.installmentNumber);
    };
    expect(await numbers('/collections/today')).toEqual([2]);
    expect(await numbers('/collections/range?dateFrom=2026-10-04&dateTo=2026-10-05')).toEqual([2, 3]);
    expect(await numbers('/overdue')).toEqual([1]);
    expect((await a.emiStates()).map((e) => e.status)).toEqual(['overdue', 'due_today', 'upcoming']);
  });
});

// ---------------------------------------------------------------------------
describe('S. Final settlement', () => {
  // ₹12,000 over 4 EMIs, of which ₹1,200 is interest: ₹300 in each EMI.
  const loan = (dates = ['2026-09-04', '2026-11-04', '2026-12-04', '2027-01-04']) =>
    account({ emis: monthly(dates), totalInterest: 1200 });
  const received = async (a: Awaited<ReturnType<typeof loan>>) => (await a.rows()).reduce((s, r) => s + r.amount, 0);

  it('S1 waives the interest in every unpaid EMI, closes the account and dates the money correctly', async () => {
    const a = await loan();
    await a.pay(3000);
    expect(await a.quote()).toMatchObject({ unpaidCount: 3, outstanding: 9000, waivedInterest: 900, creditUsed: 0, finalSettlement: 8100 });
    await a.settle({ expectedAmount: 8100 });
    expect(await a.status()).toEqual(CLOSED);
    expect(await a.balances()).toEqual([[3000, 3000, 0], [2700, 2700, 0], [2700, 2700, 0], [2700, 2700, 0]]);
    const dates = await prisma.installmentPayment.findMany({ where: { installmentId: { in: a.emis } }, select: { paymentDate: true } });
    expect([...new Set(dates.map((d) => iso(d.paymentDate)))]).toEqual(['2026-10-04']);
  });

  it('S2 counts what was already paid on an EMI, so the money recorded equals the quote', async () => {
    const a = await loan();
    await a.pay(1000, { shortfall: 'keep' });
    const quote = await a.quote();
    expect(quote.finalSettlement).toBe(9800);
    await a.settle();
    expect(await received(a)).toBe(10800);
  });

  it('S3 a shortfall carried onto later EMIs is still owed', async () => {
    const a = await loan();
    await a.pay(2000); // ₹1,000 spread over EMIs 2 to 4
    expect((await a.quote()).finalSettlement).toBe(9100);
    await a.settle();
    expect(await received(a)).toBe(11100);
  });

  it('S4 an early-payment deduction already given still counts, and a charged penalty is still owed', async () => {
    const early = await loan(['2026-11-10', '2026-12-10', '2027-01-10', '2027-02-10']);
    await early.pay(3000, { applyEarlyPaymentDeduction: true });
    expect((await early.quote()).finalSettlement).toBe(7800);

    const late = await loan();
    await late.pay(1000, { applyInterest: { amount: 60 }, shortfall: 'keep' });
    expect((await late.quote()).finalSettlement).toBe(9860);
  });

  it('S5 credit on the account is used first, as the payment it originally was', async () => {
    const a = await loan(['2026-09-04', '2026-09-20', '2026-10-01', '2026-10-02']);
    const [first] = await a.pay(3000);
    const overpaid = await a.pay(9500, { paymentMode: 'upi', paymentDate: '2026-10-03' });
    await a.undo(first);
    expect(await a.quote()).toMatchObject({ outstanding: 3000, waivedInterest: 300, creditUsed: 500, finalSettlement: 2200 });
    await a.settle();
    expect(await a.rows(1)).toEqual([{ mode: 'cash', amount: 2200 }, { mode: 'upi', amount: 500 }]);
    expect(await a.status()).toEqual(CLOSED);

    // The overpayment's extra is in use now, so it cannot be undone until that is.
    const blocked = await a.call('POST', `/payments/${overpaid[0]}/revert`, { reason: 'x' });
    expect([blocked.statusCode, blocked.json().error]).toEqual([400, 'The extra from this payment was used on EMI #1. Undo that payment first.']);
    const fromCredit = await prisma.installmentPayment.findFirstOrThrow({ where: { installmentId: a.emis[0], paymentMode: 'upi' } });
    expect(iso(fromCredit.paymentDate)).toBe('2026-10-03');
    await a.undo(fromCredit.id);
    expect((await a.status()).credit).toBe(500);
    await a.undo(overpaid[0]);
    expect((await a.status()).credit).toBe(0);
  });

  it('S6 undoing any payment on a settled account brings the waived interest back', async () => {
    const a = await loan();
    const [first] = await a.pay(3000);
    await a.settle();
    const refused = await a.call('POST', `/payments/${first}/correct`, { correctAmount: 2000, reason: 'x' });
    expect([refused.statusCode, refused.json().error]).toEqual([400, 'This account was closed with a final settlement. Undo a settlement payment first.']);

    const last = await prisma.installmentPayment.findFirstOrThrow({ where: { installmentId: a.emis[3] } });
    await a.undo(last.id);
    expect(await a.balances()).toEqual([[3000, 3000, 0], [3000, 2700, 300], [3000, 2700, 300], [3000, 0, 3000]]);
    expect(await a.status()).toEqual(OPEN);
  });

  it('S7 an out-of-date quote and an account with nothing owed are refused', async () => {
    const a = await loan();
    const stale = await a.call('POST', `/schedules/${a.scheduleId}/final-settlement`, { paymentMode: 'cash', expectedAmount: 5000 });
    expect(stale.statusCode).toBe(400);
    expect(await received(a)).toBe(0);
    await a.pay(12000);
    expect((await a.call('POST', `/schedules/${a.scheduleId}/final-settlement`, { paymentMode: 'cash' })).statusCode).toBe(400);
  });

  it('S8 two payments sent at the same moment are both counted', async () => {
    const a = await loan();
    await Promise.all([a.pay(1000, { shortfall: 'keep' }), a.pay(500, { shortfall: 'keep' })]);
    expect((await a.balances())[0]).toEqual([3000, 1500, 1500]);
    expect(toNumber((await prisma.installment.findUniqueOrThrow({ where: { id: a.emis[0] } })).amountPaid)).toBe(1500);
  });
});
