import { Prisma } from '@prisma/client';
import { seesOnlyAssignedAccounts, type AssignableAccount, type AssignmentSummary } from '@retailerp/shared-types';
import { prisma } from '../../config/database.js';
import { loadUsablePermissions } from '../../middleware/permissions.js';
import { businessToday, isoDay } from '../../utils/business-date.js';

interface Collector {
  id: string;
  name: string;
  /** Shops of the request this person works in. */
  shopIds: string[];
  seesAllAccounts: boolean;
}

/**
 * People who can collect in the given shops today: switched on, with the shop,
 * and allowed to record payments. An assignment counts only while its collector
 * is one of them, so an account is never stuck with someone who has left; it
 * counts again if they come back before it is given to somebody else.
 */
async function findCollectors(tenantId: string, shopIds: string[], userId?: string): Promise<Collector[]> {
  const shops = { shopId: { in: shopIds }, shop: { isActive: true } };
  const users = await prisma.user.findMany({
    where: { tenantId, id: userId, isActive: true, userShops: { some: shops } },
    select: { id: true, fullName: true, userShops: { where: shops, select: { shopId: true } } },
    orderBy: { fullName: 'asc' },
  });
  const collectors: Collector[] = [];
  for (const user of users) {
    const perms = await loadUsablePermissions(user.id, tenantId);
    if (!perms.has('installments.record_payment')) continue;
    collectors.push({
      id: user.id,
      name: user.fullName,
      shopIds: user.userShops.map((s) => s.shopId),
      seesAllAccounts: !seesOnlyAssignedAccounts(perms),
    });
  }
  return collectors;
}

/** Accounts whose assignment counts, optionally with one collector only. */
const heldBy = (collectors: Collector[], shopIds: string[]): Prisma.InstallmentScheduleWhereInput => ({
  OR: shopIds.map((shopId) => ({
    sale: { shopId },
    collectionAssigns: {
      some: { isActive: true, employeeId: { in: collectors.filter((c) => c.shopIds.includes(shopId)).map((c) => c.id) } },
    },
  })),
});

const openAccounts = (shopIds: string[]): Prisma.InstallmentScheduleWhereInput => ({
  status: 'active',
  sale: { shopId: { in: shopIds } },
});

/** The collector of one account, if the assignment counts. */
export async function currentCollector(scheduleId: string, tenantId: string, shopId: string) {
  const assignment = await prisma.employeeCollectionAssignment.findUnique({
    where: { scheduleId },
    select: { isActive: true, employee: { select: { id: true, fullName: true, username: true } } },
  });
  if (!assignment?.isActive) return null;
  const [collector] = await findCollectors(tenantId, [shopId], assignment.employee.id);
  return collector ? assignment.employee : null;
}

/** A collector's open accounts, in the shops on screen and in their other shops. */
export async function countOwnAccounts(collectorId: string, shopIds: string[]) {
  const own = { status: 'active', collectionAssigns: { some: { employeeId: collectorId, isActive: true } } };
  const [here, otherShops] = await Promise.all([
    prisma.installmentSchedule.count({ where: { ...own, sale: { shopId: { in: shopIds } } } }),
    prisma.installmentSchedule.count({
      where: {
        ...own,
        sale: { shopId: { notIn: shopIds }, shop: { isActive: true, userShops: { some: { userId: collectorId } } } },
      },
    }),
  ]);
  return { here, otherShops };
}

/** Who can be given accounts, how many open ones each has, and how many nobody has. */
export async function summariseAssignments(tenantId: string, shopIds: string[]): Promise<AssignmentSummary> {
  const collectors = await findCollectors(tenantId, shopIds);
  const [total, unassigned, ...counts] = await Promise.all([
    prisma.installmentSchedule.count({ where: openAccounts(shopIds) }),
    prisma.installmentSchedule.count({ where: { ...openAccounts(shopIds), NOT: heldBy(collectors, shopIds) } }),
    ...collectors.map((c) => prisma.installmentSchedule.count({ where: { AND: [openAccounts(shopIds), heldBy([c], shopIds)] } })),
  ]);
  return { total, unassigned, collectors: collectors.map((c, i) => ({ ...c, accounts: counts[i] })) };
}

/** Open accounts with their collector. `collector` is a user ID, or 'none' for accounts nobody has. */
export async function listAssignments(
  tenantId: string,
  shopIds: string[],
  filters: { collector?: string; zone?: string; q?: string; skip: number; take: number },
): Promise<{ rows: AssignableAccount[]; totalItems: number }> {
  const collectors = await findCollectors(tenantId, shopIds);
  const and: Prisma.InstallmentScheduleWhereInput[] = [openAccounts(shopIds)];
  if (filters.collector === 'none') and.push({ NOT: heldBy(collectors, shopIds) });
  else if (filters.collector) and.push(heldBy(collectors.filter((c) => c.id === filters.collector), shopIds));
  if (filters.zone) and.push({ sale: { customer: { zone: filters.zone } } });
  if (filters.q) {
    const text = { contains: filters.q, mode: 'insensitive' as const };
    and.push({
      sale: {
        OR: [
          { ledgerNumber: text },
          { saleNumber: text },
          { customer: { OR: [{ name: text }, { phone: text }, { city: text }, { addressLine1: text }, { addressLine2: text }] } },
        ],
      },
    });
  }
  const where = { AND: and };
  const [accounts, totalItems] = await Promise.all([
    prisma.installmentSchedule.findMany({
      where,
      select: {
        id: true,
        sale: {
          select: {
            shopId: true,
            saleNumber: true,
            ledgerNumber: true,
            shop: { select: { code: true } },
            customer: { select: { name: true, phone: true, zone: true, city: true, addressLine1: true } },
          },
        },
        installments: {
          where: { isClosed: false, isRescheduled: false, remainingAmount: { gt: 0 } },
          select: { dueDate: true, remainingAmount: true },
          orderBy: { dueDate: 'asc' },
        },
        collectionAssigns: {
          where: { isActive: true },
          select: { employee: { select: { id: true, fullName: true } } },
        },
      },
      orderBy: [{ sale: { customer: { name: 'asc' } } }, { id: 'asc' }],
      skip: filters.skip,
      take: filters.take,
    }),
    prisma.installmentSchedule.count({ where }),
  ]);

  const today = businessToday();
  const sum = (emis: Array<{ remainingAmount: Prisma.Decimal }>) => emis.reduce((s, e) => s.plus(e.remainingAmount), new Prisma.Decimal(0)).toNumber();
  const rows = accounts.map(({ id, sale, installments, collectionAssigns: [assignment] }) => {
    const person = assignment && { id: assignment.employee.id, name: assignment.employee.fullName };
    const counts = !!person && collectors.some((c) => c.id === person.id && c.shopIds.includes(sale.shopId));
    return {
      scheduleId: id,
      saleNumber: sale.saleNumber,
      ledgerNumber: sale.ledgerNumber ?? '',
      shopCode: sale.shop.code,
      customer: {
        name: sale.customer.name,
        phone: sale.customer.phone,
        zone: sale.customer.zone,
        area: [sale.customer.addressLine1, sale.customer.city].filter(Boolean).join(', '),
      },
      owed: sum(installments),
      overdue: sum(installments.filter((e) => e.dueDate < today)),
      nextDue: installments[0] ? isoDay(installments[0].dueDate) : null,
      collector: counts ? person : null,
      formerCollector: person && !counts ? person.name : null,
    };
  });
  return { rows, totalItems };
}

/**
 * Give accounts to one collector, or take them away (`collectorId` null). All of
 * them or none: an account outside the view, or a shop the person does not work
 * in, refuses the whole request.
 */
export async function assignAccounts(
  input: { scheduleIds: string[]; collectorId: string | null },
  shopIds: string[],
  ctx: { tenantId: string; actorUserId: string },
): Promise<{ changed: number } | { error: string; status: number }> {
  const ids = [...new Set(input.scheduleIds)];
  const { tenantId } = ctx;
  let collector: Collector | undefined;
  if (input.collectorId) {
    [collector] = await findCollectors(tenantId, shopIds, input.collectorId);
    if (!collector) return { error: 'This person cannot collect in this shop. Refresh the list and pick someone else.', status: 400 };
  }
  return prisma.$transaction(async (tx) => {
    // In one order, so two people assigning overlapping lists wait instead of colliding.
    await tx.$queryRaw`
      SELECT id FROM installment_schedules WHERE id = ANY(${ids}::text[]) AND tenant_id = ${tenantId} ORDER BY id FOR NO KEY UPDATE`;
    const accounts = await tx.installmentSchedule.findMany({
      where: { id: { in: ids }, sale: { shopId: { in: shopIds } } },
      select: {
        id: true,
        sale: { select: { shopId: true, shop: { select: { name: true } } } },
        collectionAssigns: { where: { isActive: true }, select: { employeeId: true, employee: { select: { fullName: true } } } },
      },
    });
    if (accounts.length !== ids.length) {
      return { error: 'Some of these accounts are not in this shop any more. Refresh the list and try again.', status: 404 };
    }

    const elsewhere = collector && accounts.find((a) => !collector.shopIds.includes(a.sale.shopId));
    if (collector && elsewhere) {
      return { error: `${collector.name} does not work in ${elsewhere.sale.shop.name}. Nothing was assigned.`, status: 400 };
    }

    const changed = accounts.filter((a) => (a.collectionAssigns[0]?.employeeId ?? null) !== (collector?.id ?? null));
    const scheduleId = { in: changed.map((a) => a.id) };
    if (collector) {
      await tx.employeeCollectionAssignment.deleteMany({ where: { scheduleId } });
      await tx.employeeCollectionAssignment.createMany({
        data: changed.map((a) => ({ tenantId, scheduleId: a.id, shopId: a.sale.shopId, employeeId: collector.id })),
      });
    } else {
      await tx.employeeCollectionAssignment.updateMany({ where: { scheduleId }, data: { isActive: false } });
    }
    await tx.installmentRollLog.createMany({
      data: changed.map((a) => {
        const from = a.collectionAssigns[0]?.employee.fullName;
        return {
          tenantId,
          scheduleId: a.id,
          eventType: collector ? 'collector_assigned' : 'collector_removed',
          eventDate: businessToday(),
          displayMessage: collector
            ? `Assigned to ${collector.name}${from ? ` (was ${from})` : ''}.`
            : `Taken from ${from}. Not assigned to anyone.`,
          metadata: { from: a.collectionAssigns[0]?.employeeId ?? null, to: collector?.id ?? null },
          actorUserId: ctx.actorUserId,
        };
      }),
    });
    return { changed: changed.length };
  });
}
