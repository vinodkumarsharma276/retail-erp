import type { Prisma, PrismaClient } from '@prisma/client';
import { businessToday } from '../../utils/business-date.js';
import { toDateOnly } from './installments.derivations.js';

type Tx = Prisma.TransactionClient | PrismaClient;

/**
 * Bring the account and its sale in line with what the EMIs still owe. Call it
 * at the end of every change to an EMI, in the same transaction.
 *
 * An EMI sale's `pendingAmount` is always 0: its balance lives on the EMIs, and
 * a pending amount would offer a second, unconnected way to pay it.
 */
export async function syncScheduleAndSale(tx: Tx, scheduleId: string, actorUserId?: string): Promise<void> {
  const schedule = await tx.installmentSchedule.findUniqueOrThrow({
    where: { id: scheduleId },
    select: {
      tenantId: true,
      status: true,
      saleId: true,
      sale: { select: { completedAt: true, pendingAmount: true, saleNumber: true } },
    },
  });
  const owing = await tx.installment.count({
    where: { scheduleId, isRescheduled: false, remainingAmount: { gt: 0 } },
  });
  const wasCompleted = schedule.status === 'completed';
  const nowCompleted = owing === 0;

  if (nowCompleted !== wasCompleted) {
    await tx.installmentSchedule.update({
      where: { id: scheduleId },
      data: { status: nowCompleted ? 'completed' : 'active' },
    });
  }
  const completedAt = nowCompleted ? (schedule.sale.completedAt ?? new Date()) : null;
  if (completedAt?.getTime() !== schedule.sale.completedAt?.getTime() || Number(schedule.sale.pendingAmount) !== 0) {
    await tx.saleRecord.update({ where: { id: schedule.saleId }, data: { completedAt, pendingAmount: 0 } });
  }
  if (nowCompleted && !wasCompleted) {
    await tx.installmentRollLog.create({
      data: {
        tenantId: schedule.tenantId,
        scheduleId,
        eventType: 'schedule_completed',
        eventDate: businessToday(),
        actorUserId: actorUserId ?? null,
        displayMessage: `All installments settled. Sale ${schedule.sale.saleNumber} marked as completed.`,
        metadata: { scheduleId, saleId: schedule.saleId },
      },
    });
  }
}

/**
 * For rows whose dueDate <= today with status 'upcoming' / 'due_today' and
 * remaining > 0, flip status to 'overdue'. Idempotent.
 *
 * Legacy: also promotes 'upcoming' → 'due_today' first for visibility; the
 * service's collection queries treat both 'due_today' and 'overdue' as live.
 */
export async function markOverdueForToday(
  tx: Tx,
  today: Date,
  scope: { scheduleId?: string; shopId?: string; shopIds?: string[] },
): Promise<number> {
  const todayDate = toDateOnly(today);

  const where: Prisma.InstallmentWhereInput = {
    dueDate: { lte: todayDate },
    status: { in: ['upcoming', 'due_today'] },
    isRescheduled: false,
    remainingAmount: { gt: 0 },
  };

  if (scope.scheduleId) {
    where.scheduleId = scope.scheduleId;
  } else if (scope.shopIds && scope.shopIds.length > 0) {
    where.schedule = { status: 'active', sale: { shopId: { in: scope.shopIds } } };
  } else if (scope.shopId) {
    where.schedule = { status: 'active', sale: { shopId: scope.shopId } };
  } else {
    where.schedule = { status: 'active' };
  }

  const rows = await tx.installment.findMany({
    where,
    select: { id: true, dueDate: true, scheduleId: true, installmentNumber: true, subSequence: true },
  });
  if (rows.length === 0) return 0;

  // Split into: rows whose dueDate === today → due_today, and rows whose
  // dueDate < today → overdue.
  const dueToday: string[] = [];
  const overdue: string[] = [];
  for (const r of rows) {
    if (toDateOnly(r.dueDate).getTime() === todayDate.getTime()) {
      dueToday.push(r.id);
    } else {
      overdue.push(r.id);
    }
  }

  if (dueToday.length > 0) {
    await tx.installment.updateMany({
      where: { id: { in: dueToday }, status: 'upcoming' },
      data: { status: 'due_today' },
    });
  }
  if (overdue.length > 0) {
    await tx.installment.updateMany({
      where: { id: { in: overdue } },
      data: { status: 'overdue' },
    });
  }

  return rows.length;
}
