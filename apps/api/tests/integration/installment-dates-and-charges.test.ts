import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ALL_PERMISSION_KEYS } from '@retailerp/shared-types';
import { buildApp } from '../../src/app.js';
import { runResolvePromisesJob } from '../../src/jobs/resolve-promises.job.js';
import { iso, prisma } from '../helpers/fixtures';
import { monthly, openAccount, seedPermissions } from '../helpers/installment-account';

/** Late-night dates and the penalty permission, through the real HTTP app. */
let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await seedPermissions();
});

afterAll(async () => {
  await app.close();
});

describe('T. Between midnight and 5:30 am in India', () => {
  // 1:30 am on 5 October in India; still 4 October in UTC.
  const NIGHT = new Date('2026-10-04T20:00:00.000Z');
  const MIDDAY = new Date('2026-10-04T06:30:00.000Z');
  afterEach(() => vi.setSystemTime(MIDDAY));

  const atNight = async (dates: string[]) => {
    const a = await openAccount(app, { emis: monthly(dates) });
    vi.setSystemTime(NIGHT);
    const token = a.tokenFor(a.userId, 'owner', a.shopId); // the first one has expired by now
    const get = async (url: string) => (await a.callAs(token, 'GET', `/installments${url}`)).json().data;
    const post = (url: string, payload: object) => a.callAs(token, 'POST', url, payload);
    return { ...a, get, post };
  };
  const numbers = (rows: Array<{ installmentNumber: number }>) => rows.map((r) => r.installmentNumber);

  it('T1 the lists already show the new day', async () => {
    const a = await atNight(['2026-10-04', '2026-10-05', '2026-10-06']);
    expect(numbers((await a.get('/collections/today')).collections)).toEqual([2]);
    expect(numbers((await a.get('/collections/range')).collections)).toEqual([1, 2]);
    const overdue = await a.get('/overdue');
    expect(overdue.map((r: { installmentNumber: number; daysOverdue: number }) => [r.installmentNumber, r.daysOverdue])).toEqual([[1, 1]]);
    expect((await a.get('/call-list')).date).toBe('2026-10-05');
    expect((await a.emiStates()).map((e) => e.status)).toEqual(['overdue', 'due_today', 'upcoming']);
    expect((await a.get(`/schedules/${a.scheduleId}/interest-accrual`))[0].uncharged).toEqual({ days: 1, amount: 2 });
  });

  it('T2 a payment or settlement without a date gets the new day, in the payment and in the log', async () => {
    const a = await atNight(['2026-10-04', '2026-11-04']);
    expect((await a.post(`/installments/${a.emis[0]}/pay`, { amount: 3002, paymentMode: 'cash', applyPenalty: true })).statusCode).toBe(201);
    expect((await a.balances())[0]).toEqual([3002, 3002, 0]);
    expect((await a.post(`/installments/schedules/${a.scheduleId}/final-settlement`, { paymentMode: 'cash' })).statusCode).toBe(200);
    const payments = await prisma.installmentPayment.findMany({ where: { installmentId: { in: a.emis } } });
    expect(payments.map((p) => iso(p.paymentDate))).toEqual(['2026-10-05', '2026-10-05']);
    const log = await prisma.installmentRollLog.findMany({ where: { scheduleId: a.scheduleId } });
    expect([...new Set(log.map((e) => iso(e.eventDate)))]).toEqual(['2026-10-05']);
  });

  it('T3 yesterday is too late for a promise, and a promise for yesterday is judged', async () => {
    const a = await openAccount(app, { emis: monthly(['2026-09-04']) });
    const body = (promisedDate: string) => ({
      scheduleId: a.scheduleId, customerId: a.customerId, coveredInstallmentIds: [a.emis[0]], promisedDate, promisedAmount: 500,
    });
    expect((await a.callAs(a.token, 'POST', '/promises', body('2026-10-04'))).statusCode).toBe(201);
    vi.setSystemTime(NIGHT);
    const token = a.tokenFor(a.userId, 'owner', a.shopId);
    expect((await a.callAs(token, 'POST', '/promises', body('2026-10-04'))).statusCode).toBe(400);
    await runResolvePromisesJob(prisma, { info: () => {}, error: () => {} });
    const [promise] = await prisma.installmentPromise.findMany({ where: { scheduleId: a.scheduleId } });
    expect(promise.status).toBe('broken');
  });
});

describe('U. Charging a penalty needs its own permission', () => {
  it('U1 paying, moving and correcting are refused with a charge and allowed without one', async () => {
    const a = await openAccount(app, { emis: monthly(['2026-08-04', '2026-09-04', '2026-11-04']) });
    const role = await a.role('cashier', false, ALL_PERMISSION_KEYS.filter((k) => !['installments.interest.apply', 'sales.view_sanitized'].includes(k)));
    const user = await prisma.user.create({
      data: { tenantId: a.tenantId, username: 'cashier', passwordHash: 'x', fullName: 'Cashier', phone: '9999999999', role: 'others', roleId: role },
    });
    await prisma.userShop.create({ data: { tenantId: a.tenantId, userId: user.id, shopId: a.shopId, isPrimary: true } });
    const token = a.tokenFor(user.id, 'others', a.shopId);
    const send = async (url: string, payload: object) => {
      const res = await a.callAs(token, 'POST', `/installments${url}`, payload);
      return [res.statusCode, res.json().error];
    };
    const refused = [403, 'Missing permission: installments.interest.apply'];
    const [payment] = await a.pay(1000, { shortfall: 'keep' });
    const pay = { amount: 100, paymentMode: 'cash', shortfall: 'keep' };

    expect(await send(`/${a.emis[0]}/pay`, { ...pay, applyPenalty: true })).toEqual(refused);
    expect(await send(`/${a.emis[0]}/pay`, { ...pay, applyInterest: { amount: 10 } })).toEqual(refused);
    const move = { targetInstallmentId: a.emis[1], reason: 'x' };
    expect(await send(`/payments/${payment}/move`, { ...move, applyInterestOnTarget: { amount: 10 } })).toEqual(refused);
    const correct = { correctAmount: 900, reason: 'x' };
    expect(await send(`/payments/${payment}/correct`, { ...correct, applyInterest: { amount: 10 } })).toEqual(refused);
    expect(await a.balances()).toEqual([[3000, 1000, 2000], [3000, 0, 3000], [3000, 0, 3000]]);

    expect((await send(`/${a.emis[0]}/pay`, { ...pay, applyPenalty: false }))[0]).toBe(201);
    expect((await send(`/payments/${payment}/correct`, correct))[0]).toBe(200);
    expect((await send(`/payments/${payment}/move`, move))[0]).toBe(200);
    expect(await prisma.installmentInterestApplication.count({ where: { scheduleId: a.scheduleId } })).toBe(0);
  });
});
