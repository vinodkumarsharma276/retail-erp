import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Prisma } from '@prisma/client';
import { seesOnlyAssignedAccounts } from '@retailerp/shared-types';
import { prisma } from '../../config/database.js';
import { getCurrentUserPermissions, requirePermission } from '../../middleware/permissions.js';
import { requireInView, shopsInView } from '../../middleware/shop-view.js';

/**
 * Shops a request reads, and whose accounts: `collectorId` is set for a
 * collector, who gets only the accounts assigned to them. Every query on
 * installment data has to honour both (`accountFilter`, `saleScopeFilter`).
 */
export interface AccountScope {
  shopId: string;
  shopIds?: string[];
  collectorId?: string;
}

/** The user's own ID when they may see only accounts assigned to them. */
export async function onlyAssignedTo(request: FastifyRequest): Promise<string | undefined> {
  const limited = seesOnlyAssignedAccounts(new Set(await getCurrentUserPermissions(request)));
  return limited ? request.currentUser!.userId : undefined;
}

export async function accountScope(request: FastifyRequest): Promise<AccountScope> {
  const { shopId, shopIds, allShops } = request.shopFilter!;
  return { shopId, shopIds: allShops ? shopIds : undefined, collectorId: await onlyAssignedTo(request) };
}

/** Accounts a collector works on; everything when no collector is given. */
export const assignedTo = (collectorId: string | undefined): Prisma.InstallmentScheduleWhereInput =>
  collectorId ? { collectionAssigns: { some: { employeeId: collectorId, isActive: true } } } : {};

/** Accounts a request may see and change. */
export async function accountsInView(request: FastifyRequest): Promise<Prisma.InstallmentScheduleWhereInput> {
  return { sale: { shopId: { in: shopsInView(request.shopFilter!) } }, ...assignedTo(await onlyAssignedTo(request)) };
}

/**
 * Sales with the EMI account taken off where it is not one of the viewer's own.
 * What the sale itself says stays: that follows the sales permissions.
 */
export async function hideOthersAccounts<T extends object>(request: FastifyRequest, sales: T[]): Promise<T[]> {
  const collectorId = await onlyAssignedTo(request);
  if (!collectorId) return sales;
  const accountOf = (sale: T) => (sale as { installmentSchedule?: { id: string } | null }).installmentSchedule;
  const ids = sales.flatMap((sale) => accountOf(sale)?.id ?? []);
  const own = await prisma.installmentSchedule.findMany({ where: { id: { in: ids }, ...assignedTo(collectorId) }, select: { id: true } });
  const visible = new Set(own.map((account) => account.id));
  return sales.map((sale) => {
    const account = accountOf(sale);
    return account && !visible.has(account.id) ? { ...sale, installmentSchedule: null } : sale;
  });
}

const NOT_FOUND = 'Installment account not found in this shop, or not assigned to you';

const countAccounts = async (id: string, request: FastifyRequest) =>
  prisma.installmentSchedule.count({ where: { id, ...(await accountsInView(request)) } });

export const accountInView = requireInView(NOT_FOUND, (id, _shopIds, request) => countAccounts(id, request), 'scheduleId');

export const emiInView = requireInView(
  NOT_FOUND,
  async (id, _shopIds, request) => prisma.installment.count({ where: { id, schedule: await accountsInView(request) } }),
  'installmentId',
);

export const paymentInView = requireInView(
  'Payment not found in this shop, or not on an account assigned to you',
  async (id, _shopIds, request) =>
    prisma.installmentPayment.count({ where: { id, installment: { schedule: await accountsInView(request) } } }),
  'paymentId',
);

export const chargeInView = requireInView(
  'Penalty charge not found in this shop, or not on an account assigned to you',
  async (id, _shopIds, request) =>
    prisma.installmentInterestApplication.count({ where: { id, schedule: await accountsInView(request) } }),
  'applicationId',
);

export const promiseInView = requireInView(
  'Promise not found in this shop, or not on an account assigned to you',
  async (id, _shopIds, request) => prisma.installmentPromise.count({ where: { id, schedule: await accountsInView(request) } }),
);

/** The same check for a new promise, which names its account in the body. */
export async function bodyAccountInView(request: FastifyRequest, reply: FastifyReply) {
  const { scheduleId } = request.body as { scheduleId: string };
  if ((await countAccounts(scheduleId, request)) === 0) {
    return reply.status(404).send({ success: false, error: NOT_FOUND });
  }
}

const requireCharging = requirePermission('installments.interest.apply');

/** A payment, move or correction may carry a penalty or interest charge; that part needs the penalty permission. */
export async function chargeAllowed(request: FastifyRequest, reply: FastifyReply) {
  const body = request.body as { applyPenalty?: boolean; applyInterest?: object; applyInterestOnTarget?: object };
  if (body.applyPenalty || body.applyInterest || body.applyInterestOnTarget) return requireCharging(request, reply);
}
