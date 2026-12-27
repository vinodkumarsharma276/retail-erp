import { InstallmentPromiseStatus } from '@prisma/client';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { ReliabilityMetrics } from '@retailerp/shared-types';
import { computeDaysOverdue } from '../installments/installments.derivations.js';

/**
 * Installment risk level (low / medium / high): promises and payments of the
 * last `windowDays` days, plus what is overdue and outstanding now. Not the
 * lifetime payment score (`customersService.getInstallmentHistory`).
 */
export async function computeCustomerReliability(
  prisma: PrismaClient,
  customerId: string,
  tenantId: string,
  windowDays = 365,
  /** A collector's figures cover only the accounts assigned to them. */
  accounts: Prisma.InstallmentScheduleWhereInput = {},
): Promise<ReliabilityMetrics | null> {
  const customer = await prisma.customer.findFirst({
    where: { id: customerId, tenantId },
    select: { id: true },
  });
  if (!customer) return null;

  const windowStart = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);

  const [promises, installments, payments] = await Promise.all([
    prisma.installmentPromise.findMany({
      where: { tenantId, customerId, createdAt: { gte: windowStart }, schedule: accounts },
      select: { status: true, coveredInstallmentIds: true },
    }),
    prisma.installment.findMany({
      where: { tenantId, schedule: { ...accounts, sale: { customerId } } },
      select: { dueDate: true, remainingAmount: true, isRescheduled: true, isClosed: true },
    }),
    prisma.installmentPayment.findMany({
      where: {
        tenantId,
        paymentDate: { gte: windowStart },
        installment: { schedule: { ...accounts, sale: { customerId } } },
      },
      select: {
        installmentId: true,
        paymentDate: true,
        installment: { select: { dueDate: true } },
      },
    }),
  ]);

  // Cancelled promises were shop mistakes, not the customer's word.
  const promisesMade = promises.filter((promise) => promise.status !== InstallmentPromiseStatus.cancelled).length;
  const promisesKept = promises.filter((promise) => promise.status === InstallmentPromiseStatus.kept).length;
  const promisesPartiallyKept = promises.filter((promise) => promise.status === InstallmentPromiseStatus.partially_kept).length;
  const brokenPromises = promises.filter((promise) => promise.status === InstallmentPromiseStatus.broken);
  const promisesBroken = brokenPromises.length;
  const promisesBrokenEmiCount = brokenPromises.reduce(
    (sum, promise) => sum + promise.coveredInstallmentIds.length,
    0,
  );

  // From the due date, not the stored status: that can be stale, and a part-paid
  // EMI isn't overdue before it is due. Replaced and absorbed rows are owed elsewhere.
  const activeOverdueEmiCount = installments.filter(
    (emi) => !emi.isRescheduled && !emi.isClosed && Number(emi.remainingAmount) > 0 && computeDaysOverdue(emi.dueDate) > 0,
  ).length;
  const totalOutstanding = installments.reduce(
    (sum, installment) => sum + Number(installment.remainingAmount),
    0,
  );

  // A payment split over several modes is one row per mode, but the EMI was paid
  // late only once: count each day an EMI was paid, not each row.
  const paidDays = new Map(payments.map((p) => [`${p.installmentId}|${p.paymentDate.toISOString().slice(0, 10)}`, p]));
  const dpdValues = [...paidDays.values()].map((payment) => {
    const due = new Date(payment.installment.dueDate);
    const paid = new Date(payment.paymentDate);
    due.setHours(0, 0, 0, 0);
    paid.setHours(0, 0, 0, 0);
    return Math.max(0, Math.floor((paid.getTime() - due.getTime()) / (1000 * 60 * 60 * 24)));
  });
  const avgDpdAtPayment = dpdValues.length > 0
    ? dpdValues.reduce((sum, value) => sum + value, 0) / dpdValues.length
    : null;

  const riskBand: ReliabilityMetrics['riskBand'] =
    promisesBrokenEmiCount >= 3 || activeOverdueEmiCount >= 3
      ? 'high'
      : promisesBrokenEmiCount >= 1 || activeOverdueEmiCount >= 1
        ? 'medium'
        : 'low';

  return {
    customerId,
    windowDays,
    promisesMade,
    promisesKept,
    promisesPartiallyKept,
    promisesBroken,
    promisesBrokenEmiCount,
    activeOverdueEmiCount,
    totalOutstanding,
    avgDpdAtPayment,
    riskBand,
  };
}
