import type { FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from '../../config/database.js';
import { requirePermission } from '../../middleware/permissions.js';
import { requireInView, shopsInView } from '../../middleware/shop-view.js';

const ofShops = (shopIds: string[]) => ({ sale: { shopId: { in: shopIds } } });
const NOT_FOUND = 'Installment account not found in this shop';

const countAccounts = (id: string, shopIds: string[]) =>
  prisma.installmentSchedule.count({ where: { id, ...ofShops(shopIds) } });

export const accountInView = requireInView(NOT_FOUND, countAccounts, 'scheduleId');

export const emiInView = requireInView(
  NOT_FOUND,
  (id, shopIds) => prisma.installment.count({ where: { id, schedule: ofShops(shopIds) } }),
  'installmentId',
);

export const paymentInView = requireInView(
  'Payment not found in this shop',
  (id, shopIds) => prisma.installmentPayment.count({ where: { id, installment: { schedule: ofShops(shopIds) } } }),
  'paymentId',
);

export const chargeInView = requireInView(
  'Penalty charge not found in this shop',
  (id, shopIds) => prisma.installmentInterestApplication.count({ where: { id, schedule: ofShops(shopIds) } }),
  'applicationId',
);

export const promiseInView = requireInView('Promise not found in this shop', (id, shopIds) =>
  prisma.installmentPromise.count({ where: { id, schedule: ofShops(shopIds) } }),
);

/** The same check for a new promise, which names its account in the body. */
export async function bodyAccountInView(request: FastifyRequest, reply: FastifyReply) {
  const { scheduleId } = request.body as { scheduleId: string };
  if ((await countAccounts(scheduleId, shopsInView(request.shopFilter!))) === 0) {
    return reply.status(404).send({ success: false, error: NOT_FOUND });
  }
}

const requireCharging = requirePermission('installments.interest.apply');

/** A payment, move or correction may carry a penalty or interest charge; that part needs the penalty permission. */
export async function chargeAllowed(request: FastifyRequest, reply: FastifyReply) {
  const body = request.body as { applyPenalty?: boolean; applyInterest?: object; applyInterestOnTarget?: object };
  if (body.applyPenalty || body.applyInterest || body.applyInterestOnTarget) return requireCharging(request, reply);
}

/**
 * Whether a person's scheduled collections are only the accounts assigned to
 * them. Read from the database, not the login token, so a new role counts at
 * once. A built-in role decides by itself; someone on a custom role keeps the
 * label they had before it, so moving there never shows them more.
 */
export async function limitedToOwnCollections(userId: string): Promise<boolean> {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { role: true, customRole: { select: { code: true, isSystem: true } } },
  });
  return (user.customRole?.isSystem ? user.customRole.code : user.role) === 'employee';
}
