import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import { ALL_FEATURE_KEYS, ALL_PERMISSION_KEYS } from '@retailerp/shared-types';
import { createInstallmentSale, emiStates, prisma, toNumber, type SaleFixture, type SaleOptions } from './fixtures';

export const seedPermissions = () =>
  prisma.permission.createMany({
    data: ALL_PERMISSION_KEYS.map((key) => ({ key, module: key.split('.')[0] })),
    skipDuplicates: true,
  });

export const monthly = (dates: string[], amount = 3000) => dates.map((due) => ({ due, amount }));

/** An installment account in its own tenant, driven through the real HTTP app by its owner. */
export async function openAccount(app: FastifyInstance, options: SaleOptions) {
  const sale = await createInstallmentSale(options);
  const { tenantId } = sale;
  const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } });
  await prisma.tenantFeature.createMany({
    data: ALL_FEATURE_KEYS.map((featureKey) => ({ tenantId, featureKey, enabled: true })),
  });
  const permissions = await prisma.permission.findMany({ select: { id: true, key: true } });

  const role = async (code: string, isSystem: boolean, keys?: readonly string[]) => {
    const row = await prisma.role.create({ data: { tenantId, code, name: code, isSystem } });
    await prisma.rolePermission.createMany({
      data: permissions
        .filter((p) => (keys ? keys.includes(p.key) : p.key !== 'sales.view_sanitized'))
        .map((p) => ({ tenantId, roleId: row.id, permissionId: p.id })),
    });
    return row.id;
  };
  const tokenFor = (userId: string, label: string, shopId: string) =>
    app.jwt.sign({ userId, username: label, role: label, tenantId, shopId, isMobileOnly: false });

  const ownerRole = await role('owner', true);
  await prisma.user.update({ where: { id: sale.userId }, data: { role: 'owner', roleId: ownerRole } });
  await prisma.userShop.create({ data: { tenantId, userId: sale.userId, shopId: sale.shopId, isPrimary: true } });
  const token = tokenFor(sale.userId, 'owner', sale.shopId);

  const callAs = (as: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, shop?: string) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { 'x-tenant-slug': tenant.slug, authorization: `Bearer ${as}`, ...(shop ? { 'x-shop-id': shop } : {}) },
      payload,
    });
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
    callAs(token, method, `/installments${url}`, payload);
  const ok = async (status: number, method: 'GET' | 'POST', url: string, payload?: object) => {
    const res = await call(method, url, payload);
    expect(res.statusCode, res.body).toBe(status);
    return res.json().data;
  };

  return {
    ...sale,
    token,
    role,
    tokenFor,
    call,
    callAs,
    pay: async (amount: number, extra: Record<string, unknown> = {}): Promise<string[]> =>
      (await ok(201, 'POST', `/${sale.emis[0]}/pay`, { amount, paymentMode: 'cash', paymentDate: '2026-10-04', ...extra })).paymentIds,
    correct: (paymentId: string, correctAmount: number, extra: Record<string, unknown> = {}) =>
      ok(200, 'POST', `/payments/${paymentId}/correct`, { correctAmount, reason: 'typed wrong', ...extra }),
    undo: (paymentId: string) => ok(200, 'POST', `/payments/${paymentId}/revert`, { reason: 'not received' }),
    move: (paymentId: string, emi: number, extra: Record<string, unknown> = {}) =>
      ok(200, 'POST', `/payments/${paymentId}/move`, { targetInstallmentId: sale.emis[emi - 1], reason: 'wrong EMI', ...extra }),
    quote: () => ok(200, 'GET', `/schedules/${sale.scheduleId}/settlement-quote`),
    settle: (extra: Record<string, unknown> = {}) =>
      ok(200, 'POST', `/schedules/${sale.scheduleId}/final-settlement`, { paymentMode: 'cash', paymentDate: '2026-10-04', ...extra }),
    /** Payments on one EMI, or on the whole account. */
    rows: async (emi?: number) =>
      (await prisma.installmentPayment.findMany({ where: { installmentId: { in: emi ? [sale.emis[emi - 1]] : sale.emis } } }))
        .map((p) => ({ mode: p.paymentMode as string, amount: toNumber(p.amount) }))
        .sort((a, b) => a.mode.localeCompare(b.mode) || a.amount - b.amount),
    emiStates: () => emiStates(sale.scheduleId),
    /** [amountDue, paid, remaining] per EMI. */
    balances: async () => (await emiStates(sale.scheduleId)).map((e) => [e.amountDue, e.paid, e.remaining]),
    status: async () => {
      const s = await prisma.installmentSchedule.findUniqueOrThrow({ where: { id: sale.scheduleId }, include: { sale: true } });
      return {
        account: s.status,
        credit: toNumber(s.creditBalance),
        saleCompleted: s.sale.completedAt !== null,
        salePending: toNumber(s.sale.pendingAmount),
      };
    },
  };
}

export type Account = Awaited<ReturnType<typeof openAccount>>;

/** Another account in the same shop (or `shopId`), for a new customer unless one is given. */
export async function addAccount(
  a: SaleFixture,
  options: SaleOptions & { customerId?: string; shopId?: string; customer?: { name?: string; phone?: string; zone?: string; city?: string } },
): Promise<SaleFixture> {
  const own = await createInstallmentSale(options);
  const { tenantId } = a;
  const shopId = options.shopId ?? a.shopId;
  const sale = await prisma.saleRecord.findUniqueOrThrow({ where: { id: own.saleId } });
  const moved = { tenantId };
  const customerId = options.customerId ?? own.customerId;
  // Built in a tenant of its own, then handed to this one.
  await prisma.customer.update({ where: { id: own.customerId }, data: { ...moved, shopId, ...options.customer } });
  await prisma.productCategory.updateMany({ where: { tenantId: own.tenantId }, data: moved });
  await prisma.product.update({ where: { id: sale.productId }, data: { ...moved, shopId } });
  await prisma.saleRecord.update({ where: { id: own.saleId }, data: { ...moved, shopId, customerId, createdBy: a.userId } });
  await prisma.installmentSchedule.update({ where: { id: own.scheduleId }, data: moved });
  await prisma.installment.updateMany({ where: { scheduleId: own.scheduleId }, data: moved });
  return { ...own, tenantId, shopId, customerId, userId: a.userId, ctx: { tenantId, actorUserId: a.userId } };
}

/** A signed-in person with a role and shops. */
export async function addPerson(a: Account, username: string, roleId: string, shopIds = [a.shopId]) {
  const { tenantId } = a;
  const user = await prisma.user.create({
    data: { tenantId, username, passwordHash: 'x', fullName: username, phone: '9999999999', role: 'others', roleId },
  });
  await prisma.userShop.createMany({ data: shopIds.map((shopId, i) => ({ tenantId, userId: user.id, shopId, isPrimary: i === 0 })) });
  return { id: user.id, token: a.tokenFor(user.id, 'others', shopIds[0]) };
}
