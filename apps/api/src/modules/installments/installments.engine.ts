import { InstallmentStatus, type PaymentMode, Prisma, type PrismaClient } from '@prisma/client';
import { computeEarlyPaymentDeduction, computeLatePenalty } from '@retailerp/shared-utils';
import type { PaymentPreview } from '@retailerp/shared-types';
import { businessDay, businessToday } from '../../utils/business-date.js';
import { promisesService } from '../promises/promises.service.js';
import { allocatePayment } from './installments.allocator.js';
import {
  computeDaysOverdue,
  computeInstallmentStatus,
  mergeInstallmentSettings,
  toDateOnly,
} from './installments.derivations.js';
import { syncScheduleAndSale } from './installments.rules.js';

const D = (value: Prisma.Decimal | number | string) => new Prisma.Decimal(value);

type Tx = Prisma.TransactionClient;

type Client = PrismaClient | Tx;

export interface InstallmentEngineContext {
  tenantId: string;
  actorUserId: string;
}

export interface EngineRecordPaymentInput {
  scheduleId?: string;
  installmentId?: string;
  amount: number;
  paymentMode: PaymentMode;
  /** One payment in several modes. Must add up to `amount`; replaces `paymentMode`. */
  paymentBreakdown?: Array<{ mode: PaymentMode; amount: number }>;
  paymentDate?: Date;
  collectedBy?: string;
  referenceNumber?: string | null;
  notes?: string | null;
  explicitInstallmentId?: string;
  /**
   * Legacy: charge a penalty of a caller-supplied amount. Kept for older
   * clients. New clients send `applyPenalty` and let the server work it out.
   */
  applyInterest?: {
    installmentId: string;
    appliedAmount: number;
    daysOverdue?: number;
    notes?: string | null;
  };
  /** Collector ticked "apply late penalty". Amount comes from the sale's ₹/day rate. */
  applyPenalty?: boolean;
  /** Collector ticked "deduct early-payment interest from the last installment". */
  applyEarlyPaymentDeduction?: boolean;
  /**
   * "Will pay the rest on <date>". Covers the listed EMIs, or by default every
   * EMI still owing that was due by the payment date. Amount defaults to what
   * is left on them after this payment.
   */
  promise?: {
    promisedDate: string;
    promisedAmount?: number;
    coveredInstallmentIds?: string[];
    notes?: string | null;
  };
  /**
   * What to do when a due EMI is left short. `spread` (default without a
   * promise): the EMI counts as paid and the shortfall is shared equally by
   * the EMIs after it. `keep` (default with a promise): it stays owed on the EMI.
   */
  shortfall?: 'spread' | 'keep';
}

type PaymentPart = { mode: PaymentMode; amount: Prisma.Decimal };

/** The payment's modes and amounts, checked to add up to what was received. */
function resolvePaymentParts(
  input: Pick<EngineRecordPaymentInput, 'amount' | 'paymentMode' | 'paymentBreakdown'>,
): PaymentPart[] {
  if (!input.paymentBreakdown?.length) return [{ mode: input.paymentMode, amount: D(input.amount) }];
  const parts = input.paymentBreakdown.map((part) => ({ mode: part.mode, amount: D(part.amount).toDecimalPlaces(2) }));
  const total = parts.reduce((sum, part) => sum.plus(part.amount), D(0));
  const amount = D(input.amount).toDecimalPlaces(2);
  if (!total.equals(amount)) {
    throw new Error(
      `The payment modes add up to ₹${total.toFixed(2)}, but the payment is ₹${amount.toFixed(2)}. Make them match.`,
    );
  }
  return parts;
}

/** Take `amount` off the front of `parts` (mutated), returning the modes it came from. */
function takeFromParts<T extends { mode: PaymentMode | null; amount: Prisma.Decimal }>(
  parts: T[],
  amount: Prisma.Decimal,
): Array<{ mode: T['mode']; amount: Prisma.Decimal }> {
  const taken: Array<{ mode: T['mode']; amount: Prisma.Decimal }> = [];
  let left = amount;
  while (left.gt(0) && parts.length > 0) {
    const share = Prisma.Decimal.min(left, parts[0].amount);
    taken.push({ mode: parts[0].mode, amount: share });
    left = left.minus(share);
    parts[0].amount = parts[0].amount.minus(share);
    if (parts[0].amount.lte(0)) parts.shift();
  }
  return taken;
}

const describeParts = (parts: PaymentPart[]) =>
  parts.map((part) => `₹${part.amount.toFixed(2)} ${part.mode.replace(/_/g, ' ')}`).join(' + ');

/** One change at a time per account; read balances only after this. */
async function lockAccount(tx: Tx, scheduleId: string, tenantId: string) {
  await tx.$queryRaw`
    SELECT id FROM installment_schedules WHERE id = ${scheduleId} AND tenant_id = ${tenantId} FOR NO KEY UPDATE`;
}

/** A payment as it stands once its account is locked. */
async function lockPayment(tx: Tx, paymentId: string, tenantId: string) {
  const read = () =>
    tx.installmentPayment.findFirst({ where: { id: paymentId, tenantId }, include: { installment: true } });
  const found = await read();
  if (found) await lockAccount(tx, found.installment.scheduleId, tenantId);
  const payment = found && (await read());
  if (!payment) throw new Error('Payment not found');
  return payment;
}

type LockedPayment = Awaited<ReturnType<typeof lockPayment>>;

/**
 * Money an EMI holds beyond its own amount (moves used to cause this) was never
 * credited to another EMI, so taking it away leaves nothing owed.
 */
function owedAfterTaking(amount: Prisma.Decimal, emi: { amountPaid: Prisma.Decimal; amountDue: Prisma.Decimal }) {
  const excess = Prisma.Decimal.max(D(emi.amountPaid).minus(emi.amountDue), 0);
  return Prisma.Decimal.max(amount.minus(excess), 0);
}

// ---------------------------------------------------------------------------
// Credit: money received beyond everything owed
// ---------------------------------------------------------------------------

interface CreditEntry {
  /** The `credit_added` log entry. */
  id: string;
  receivedOn: Date;
  receivedBy: string | null;
  /** Payments recorded in the same entry. */
  paymentIds: string[];
  /** What is left, in the modes it came in. */
  parts: Array<{ mode: PaymentMode | null; amount: Prisma.Decimal }>;
  /** Payments made out of it, when it was used. */
  uses: Array<{ paymentId: string; amount: Prisma.Decimal }>;
}

const sumParts = (parts: Array<{ amount: Prisma.Decimal }>) => parts.reduce((sum, part) => sum.plus(part.amount), D(0));

/**
 * Credit on an account, oldest first. The balance is on the schedule; where it
 * came from and went is in the roll log: `credit_added`, then `credit_used`
 * (became a payment), `credit_returned` (that payment was undone) and
 * `credit_removed` (the payment it came with was undone), each naming its entry.
 */
async function loadCredits(client: Client, scheduleId: string, tenantId: string): Promise<CreditEntry[]> {
  const events = await client.installmentRollLog.findMany({
    where: {
      tenantId,
      scheduleId,
      eventType: { in: ['credit_added', 'credit_used', 'credit_returned', 'credit_removed'] },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  type Meta = {
    amount: string;
    paymentIds?: string[];
    parts?: Array<{ mode: PaymentMode; amount: string }>;
    creditId?: string;
    paymentId?: string;
  };
  return events
    .filter((event) => event.eventType === 'credit_added')
    .map((event) => {
      const meta = event.metadata as unknown as Meta;
      const parts: CreditEntry['parts'] = meta.parts?.length
        ? meta.parts.map((part) => ({ mode: part.mode, amount: D(part.amount) }))
        : [{ mode: null, amount: D(meta.amount) }];
      const changes = events
        .map((other) => ({ type: other.eventType, ...(other.metadata as unknown as Meta) }))
        .filter((change) => change.creditId === event.id);
      const returned = changes.filter((change) => change.type === 'credit_returned');
      const gone = changes.reduce(
        (sum, change) => (change.type === 'credit_returned' ? sum.minus(change.amount) : sum.plus(change.amount)),
        D(0),
      );
      takeFromParts(parts, gone);
      const uses = changes.filter(
        (change) => change.type === 'credit_used' && !returned.some((back) => back.paymentId === change.paymentId),
      );
      return {
        id: event.id,
        receivedOn: event.eventDate,
        receivedBy: event.actorUserId,
        paymentIds: meta.paymentIds ?? [],
        parts,
        uses: uses.map((use) => ({ paymentId: use.paymentId!, amount: D(use.amount) })),
      };
    });
}

async function changeCredit(
  tx: Tx,
  scheduleId: string,
  creditId: string,
  change: { type: 'credit_used' | 'credit_returned' | 'credit_removed'; amount: Prisma.Decimal; paymentId: string; on: Date; message: string },
  ctx: InstallmentEngineContext,
) {
  await tx.installmentSchedule.update({
    where: { id: scheduleId },
    data: { creditBalance: change.type === 'credit_returned' ? { increment: change.amount } : { decrement: change.amount } },
  });
  await tx.installmentRollLog.create({
    data: {
      tenantId: ctx.tenantId,
      scheduleId,
      eventType: change.type,
      eventDate: change.on,
      displayMessage: change.message,
      metadata: { creditId, amount: change.amount.toString(), paymentId: change.paymentId },
      actorUserId: ctx.actorUserId,
    },
  });
}

/** On an `InstallmentRebate`: interest waived by closing the account early. */
const SETTLEMENT_WAIVER = 'Interest waived by final settlement';

/** Changing one payment would leave the others with interest waived for a settlement that no longer holds. */
async function refuseIfSettled(tx: Tx, payment: LockedPayment, tenantId: string) {
  const waiver = await tx.installmentRebate.count({
    where: { tenantId, rolledBackAt: null, notes: SETTLEMENT_WAIVER, paymentIds: { has: payment.id } },
  });
  if (waiver > 0) {
    throw new Error('This account was closed with a final settlement. Undo a settlement payment first.');
  }
}

type OpenInstallment = {
  id: string;
  installmentNumber: number;
  dueDate: Date;
  amountDue: Prisma.Decimal;
  amountPaid: Prisma.Decimal;
  remainingAmount: Prisma.Decimal;
  status: InstallmentStatus;
};

/**
 * Move what is left on `short` onto the EMIs in `later`, in equal whole-rupee
 * shares; the odd rupees and paise go on the first of them. The short EMI is
 * then paid. Each move is recorded, so the reason for every increase can be
 * shown and a payment revert can undo it. Mutates the passed rows.
 */
async function spreadShortfall(
  tx: Tx,
  scheduleId: string,
  short: OpenInstallment,
  later: OpenInstallment[],
  paymentIds: string[],
  paymentDate: Date,
  ctx: InstallmentEngineContext,
) {
  const total = D(short.remainingAmount);
  const each = total.dividedBy(later.length).floor();
  const shares = later.map((_, index) => (index === 0 ? total.minus(each.times(later.length - 1)) : each));

  const amountDue = D(short.amountDue).minus(total);
  await tx.installment.update({
    where: { id: short.id },
    data: { amountDue, remainingAmount: 0, status: InstallmentStatus.paid },
  });
  short.amountDue = amountDue;
  short.remainingAmount = D(0);
  short.status = InstallmentStatus.paid;

  for (const [index, target] of later.entries()) {
    const share = shares[index];
    if (share.lte(0)) continue;
    const targetDue = D(target.amountDue).plus(share);
    const targetRemaining = D(target.remainingAmount).plus(share);
    const status = computeInstallmentStatus({ ...target, remainingAmount: targetRemaining }, paymentDate);
    await tx.installment.update({
      where: { id: target.id },
      data: { amountDue: targetDue, remainingAmount: targetRemaining, status },
    });
    target.amountDue = targetDue;
    target.remainingAmount = targetRemaining;
    target.status = status;
    await tx.installmentCarryForward.create({
      data: {
        tenantId: ctx.tenantId,
        scheduleId,
        fromInstallmentId: short.id,
        toInstallmentId: target.id,
        amount: share,
        paymentIds,
        createdBy: ctx.actorUserId,
      },
    });
  }

  await tx.installmentRollLog.create({
    data: {
      tenantId: ctx.tenantId,
      scheduleId,
      installmentId: short.id,
      eventType: 'shortfall_spread',
      eventDate: paymentDate,
      displayMessage:
        `EMI #${short.installmentNumber} paid short by ₹${total.toFixed(2)}; ` +
        `spread over EMI ${later.map((t) => `#${t.installmentNumber}`).join(', ')}` +
        (later.length > 1 ? ` (₹${each.toFixed(0)} each).` : '.'),
      metadata: { amount: total.toString(), paymentIds, targets: later.map((t) => t.id) },
      actorUserId: ctx.actorUserId,
    },
  });
}

// ---------------------------------------------------------------------------
// Shared context for the two discretionary adjustments
// ---------------------------------------------------------------------------

async function loadAdjustmentContext(client: Client, installmentId: string, tenantId: string) {
  const installment = await client.installment.findFirst({
    where: { id: installmentId, tenantId },
    include: {
      schedule: {
        select: {
          id: true,
          totalInterest: true,
          numInstallments: true,
          sale: { select: { penaltyPerDay: true } },
          tenant: { select: { settings: true } },
          // Penalty is per SALE, so the history that matters is the whole
          // schedule's, not just this EMI's.
          interestApplications: {
            where: { rolledBackAt: null },
            select: { appliedAmount: true, appliedAt: true, chargedThrough: true },
          },
          // The oldest EMI that still has money owing starts the clock.
          installments: {
            where: { parentInstallmentNumber: null, isClosed: false, remainingAmount: { gt: 0 } },
            orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }],
            take: 1,
            select: { dueDate: true },
          },
        },
      },
    },
  });
  if (!installment) throw new Error('Installment not found');

  const settings = mergeInstallmentSettings(installment.schedule.tenant.settings);
  const salePerDay = installment.schedule.sale.penaltyPerDay;
  const perDay = salePerDay !== null && salePerDay !== undefined
    ? Number(salePerDay)
    : settings.defaultPenaltyPerDay;

  // The last day an earlier penalty on this sale already covered. Legacy
  // charges predate `chargedThrough`, so their applied date stands in for it.
  let chargedThrough: Date | null = null;
  for (const app of installment.schedule.interestApplications) {
    const covered = app.chargedThrough ?? businessDay(app.appliedAt);
    if (!chargedThrough || covered > chargedThrough) chargedThrough = covered;
  }
  const alreadyCharged = installment.schedule.interestApplications.reduce(
    (sum, app) => sum.plus(app.appliedAmount),
    D(0),
  );
  const oldestUnpaidDueDate = installment.schedule.installments[0]?.dueDate ?? null;

  return { installment, settings, perDay, chargedThrough, alreadyCharged, oldestUnpaidDueDate };
}

/**
 * Plan which installments an early-payment deduction reduces: the LAST unpaid
 * one first, spilling to the one before only if the last can't absorb it all.
 * Never takes an installment below zero.
 */
async function planDeductionTargets(
  client: Client,
  scheduleId: string,
  tenantId: string,
  amount: Prisma.Decimal,
) {
  const candidates = await client.installment.findMany({
    where: {
      scheduleId,
      tenantId,
      parentInstallmentNumber: null,
      isClosed: false,
      remainingAmount: { gt: 0 },
    },
    orderBy: { installmentNumber: 'desc' },
    select: { id: true, installmentNumber: true, remainingAmount: true },
  });

  const plan: Array<{ installmentId: string; installmentNumber: number; amount: Prisma.Decimal }> = [];
  let left = amount;
  for (const candidate of candidates) {
    if (left.lte(0)) break;
    const take = Prisma.Decimal.min(left, D(candidate.remainingAmount));
    if (take.gt(0)) {
      plan.push({ installmentId: candidate.id, installmentNumber: candidate.installmentNumber, amount: take });
      left = left.minus(take);
    }
  }
  return plan;
}

/** Why the early-payment deduction isn't on offer, or null if it is. */
async function earlyDeductionBlocker(
  client: Client,
  ctx: Awaited<ReturnType<typeof loadAdjustmentContext>>,
  paymentDate: Date,
  tenantId: string,
): Promise<{ reason: string | null; daysEarly: number; amount: Prisma.Decimal }> {
  const { installment, settings } = ctx;
  const result = computeEarlyPaymentDeduction({
    dueDate: installment.dueDate,
    paymentDate,
    minDaysEarly: settings.earlyPaymentMinDays,
    totalInterest: Number(installment.schedule.totalInterest),
    numInstallments: installment.schedule.numInstallments,
  });
  const amount = D(result.amount);

  if (D(installment.remainingAmount).lte(0)) {
    return { reason: 'This EMI is already paid.', daysEarly: result.daysEarly, amount };
  }
  if (result.amount <= 0) {
    return { reason: 'This sale has no interest to deduct.', daysEarly: result.daysEarly, amount };
  }
  if (ctx.oldestUnpaidDueDate && ctx.oldestUnpaidDueDate < installment.dueDate) {
    return { reason: 'Older EMIs are still unpaid.', daysEarly: result.daysEarly, amount };
  }
  if (!result.eligible) {
    return {
      reason: `Offered only when paid at least ${settings.earlyPaymentMinDays} days before the due date.`,
      daysEarly: result.daysEarly,
      amount,
    };
  }
  const existing = await client.installmentRebate.findFirst({
    where: { tenantId, sourceInstallmentId: installment.id, rolledBackAt: null },
    select: { id: true },
  });
  if (existing) {
    return { reason: 'A deduction has already been given for this EMI.', daysEarly: result.daysEarly, amount };
  }
  return { reason: null, daysEarly: result.daysEarly, amount };
}

/**
 * What the collector should see before recording a payment on one EMI:
 * the late penalty they MAY charge and the early-payment deduction they MAY
 * give. Pure read — nothing is applied here.
 */
export async function buildPaymentPreview(
  prisma: PrismaClient,
  installmentId: string,
  input: { paymentDate?: Date; targetInstallmentId?: string },
  ctx: { tenantId: string },
): Promise<PaymentPreview> {
  const asOf = toDateOnly(input.paymentDate ?? businessToday());
  const opened = await prisma.installment.findFirst({
    where: { id: installmentId, tenantId: ctx.tenantId },
    select: { scheduleId: true },
  });
  if (!opened) throw new Error('Installment not found');

  // Every EMI still owing, oldest first — the order money is applied in.
  const owing = await prisma.installment.findMany({
    where: {
      tenantId: ctx.tenantId,
      scheduleId: opened.scheduleId,
      parentInstallmentNumber: null,
      isClosed: false,
      remainingAmount: { gt: 0 },
    },
    orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }],
    select: {
      id: true,
      installmentNumber: true,
      dueDate: true,
      remainingAmount: true,
      amountDue: true,
      plannedAmount: true,
      carriedIn: {
        where: { rolledBackAt: null },
        select: { amount: true, fromInstallment: { select: { installmentNumber: true } } },
      },
    },
  });
  if (input.targetInstallmentId && !owing.some((row) => row.id === input.targetInstallmentId)) {
    throw new Error('That EMI has nothing left to pay');
  }

  // The preview is about the EMI that receives money first.
  const firstTargetId = input.targetInstallmentId ?? owing[0]?.id ?? installmentId;
  const adj = await loadAdjustmentContext(prisma, firstTargetId, ctx.tenantId);
  const { installment } = adj;
  const remaining = Number(installment.remainingAmount);

  const penalty = computeLatePenalty({
    perDay: adj.perDay,
    oldestUnpaidDueDate: adj.oldestUnpaidDueDate,
    asOf,
    chargedThrough: adj.chargedThrough,
  });
  const overdueSince =
    adj.oldestUnpaidDueDate && toDateOnly(adj.oldestUnpaidDueDate) < asOf
      ? adj.oldestUnpaidDueDate.toISOString().slice(0, 10)
      : null;

  const early = await earlyDeductionBlocker(prisma, adj, asOf, ctx.tenantId);
  const targets = early.reason
    ? []
    : await planDeductionTargets(prisma, installment.schedule.id, ctx.tenantId, early.amount);

  return {
    installmentId: installment.id,
    installmentNumber: installment.installmentNumber,
    dueDate: installment.dueDate.toISOString().slice(0, 10),
    asOf: asOf.toISOString().slice(0, 10),
    remainingAmount: remaining,
    outstanding: owing.map((row) => ({
      installmentId: row.id,
      installmentNumber: row.installmentNumber,
      dueDate: row.dueDate.toISOString().slice(0, 10),
      remainingAmount: Number(row.remainingAmount),
      plannedAmount: Number(row.plannedAmount ?? row.amountDue),
      carriedIn: row.carriedIn.map((c) => ({
        fromInstallmentNumber: c.fromInstallment.installmentNumber,
        amount: Number(c.amount),
      })),
    })),
    penalty: {
      perDay: penalty.perDay,
      overdueSince,
      days: penalty.days,
      amount: penalty.amount,
      applicable: penalty.amount > 0,
      alreadyCharged: adj.alreadyCharged.toNumber(),
    },
    earlyPayment: {
      applicable: early.reason === null && targets.length > 0,
      daysEarly: early.daysEarly,
      minDaysEarly: adj.settings.earlyPaymentMinDays,
      amount: targets.reduce((sum, t) => sum.plus(t.amount), D(0)).toNumber() || early.amount.toNumber(),
      targetInstallmentNumbers: targets.map((t) => t.installmentNumber),
      reason: early.reason ?? undefined,
    },
  };
}

export async function recordPayment(
  prisma: PrismaClient,
  input: EngineRecordPaymentInput,
  ctx: InstallmentEngineContext,
) {
  return prisma.$transaction((tx) => recordPaymentInTx(tx, input, ctx));
}

async function recordPaymentInTx(
  tx: Tx,
  input: EngineRecordPaymentInput,
  ctx: InstallmentEngineContext,
  /** Id for the first payment row, so a moved payment stays the same payment. */
  firstPaymentId?: string,
) {
  if (input.amount <= 0) throw new Error('Amount must be positive');
  const paymentDate = input.paymentDate ?? businessToday();
  const parts = resolvePaymentParts(input);
  const isSplit = parts.length > 1;

  const targetScheduleId = input.scheduleId ?? await resolveScheduleIdForInstallment(tx, input.installmentId, ctx.tenantId);
  await lockAccount(tx, targetScheduleId, ctx.tenantId);
  const schedule = await tx.installmentSchedule.findFirst({
    where: { id: targetScheduleId, tenantId: ctx.tenantId },
    include: {
      sale: { select: { id: true, tenantId: true, shopId: true, saleNumber: true, customerId: true } },
      installments: {
        where: { parentInstallmentNumber: null, isClosed: false },
        orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }],
      },
    },
  });
  if (!schedule) throw new Error('Installment schedule not found');

  // A specific EMI is used only when the collector deliberately chooses one.
  // The route's `:installmentId` just says which account was opened.
  if (
    input.explicitInstallmentId &&
    !schedule.installments.some((installment) => installment.id === input.explicitInstallmentId)
  ) {
    throw new Error('Installment does not belong to this schedule');
  }

  if (input.applyInterest) {
    await applyInterestInTx(tx, input.applyInterest.installmentId, {
      amount: input.applyInterest.appliedAmount,
      daysOverdue: input.applyInterest.daysOverdue,
      notes: input.applyInterest.notes ?? null,
    }, ctx);

    const target = schedule.installments.find((installment) => installment.id === input.applyInterest!.installmentId);
    if (target) {
      const amount = D(input.applyInterest.appliedAmount);
      target.amountDue = D(target.amountDue).plus(amount);
      target.remainingAmount = D(target.remainingAmount).plus(amount);
    }
  }

  const paymentDay = toDateOnly(paymentDate);

  // Where the money goes first: the chosen EMI, else the oldest one owing.
  // Penalty is added to it and an early-payment deduction is judged on it.
  const firstTargetId =
    input.explicitInstallmentId ??
    schedule.installments.find((installment) => D(installment.remainingAmount).gt(0))?.id;
  const sourceInstallmentId = firstTargetId;

  // --- Late penalty (opt-in) ---------------------------------------------
  // Per SALE: the sale's ₹/day for each day it has had an overdue EMI and
  // not yet been charged — never per late EMI, never taken from the client.
  // It is added to the EMI that receives money first, so it is collected in
  // this same entry.
  if (input.applyPenalty && firstTargetId) {
    const adj = await loadAdjustmentContext(tx, firstTargetId, ctx.tenantId);
    if (adj.installment.scheduleId !== schedule.id) {
      throw new Error('Installment does not belong to this schedule');
    }
    const penalty = computeLatePenalty({
      perDay: adj.perDay,
      oldestUnpaidDueDate: adj.oldestUnpaidDueDate,
      asOf: paymentDay,
      chargedThrough: adj.chargedThrough,
    });
    if (penalty.amount > 0) {
      await applyInterestInTx(tx, firstTargetId, {
        amount: penalty.amount,
        daysOverdue: penalty.days,
        chargedThrough: paymentDay,
        perDay: penalty.perDay,
        notes: `Late penalty ₹${penalty.perDay}/day × ${penalty.days} day${penalty.days === 1 ? '' : 's'}`,
      }, ctx);
      const target = schedule.installments.find((installment) => installment.id === firstTargetId);
      if (target) {
        target.amountDue = D(target.amountDue).plus(penalty.amount);
        target.remainingAmount = D(target.remainingAmount).plus(penalty.amount);
      }
    }
  }

  // --- Early-payment deduction (opt-in) ----------------------------------
  // Reduce the LAST installment(s) before allocating, so that when the EMI
  // being paid IS the last one, the collector collects the reduced amount.
  let deductionPlan: Awaited<ReturnType<typeof planDeductionTargets>> = [];
  let deductionDaysEarly = 0;
  if (input.applyEarlyPaymentDeduction) {
    if (!sourceInstallmentId) throw new Error('Pick the EMI being paid early');
    const adj = await loadAdjustmentContext(tx, sourceInstallmentId, ctx.tenantId);
    if (adj.installment.scheduleId !== schedule.id) {
      throw new Error('Installment does not belong to this schedule');
    }
    const early = await earlyDeductionBlocker(tx, adj, paymentDay, ctx.tenantId);
    if (early.reason) throw new Error(`Early-payment deduction not available: ${early.reason}`);

    deductionPlan = await planDeductionTargets(tx, schedule.id, ctx.tenantId, early.amount);
    deductionDaysEarly = early.daysEarly;

    for (const step of deductionPlan) {
      const target = schedule.installments.find((installment) => installment.id === step.installmentId);
      if (!target) throw new Error('Deduction target not found in this schedule');
      const amountDue = D(target.amountDue).minus(step.amount);
      const remainingAmount = D(target.remainingAmount).minus(step.amount);
      const status = computeInstallmentStatus({ ...target, remainingAmount }, paymentDate);
      await tx.installment.update({
        where: { id: target.id },
        data: { amountDue, remainingAmount, status },
      });
      target.amountDue = amountDue;
      target.remainingAmount = remainingAmount;
      target.status = status;
    }
  }

  const activeInstallments = schedule.installments.filter((installment) => D(installment.remainingAmount).gt(0));
  if (activeInstallments.length === 0) throw new Error('Schedule is already fully paid');

  const allocation = allocatePayment(input.amount, activeInstallments, input.explicitInstallmentId);
  const paymentIds: string[] = [];

  for (const line of allocation.lines) {
    const installment = activeInstallments.find((item) => item.id === line.installmentId);
    if (!installment) throw new Error('Target installment not found in this schedule');

    // One row per EMI and mode, so each mode still adds up to what was received.
    const lineParts = takeFromParts(parts, line.amount);
    const linePaymentIds: string[] = [];
    for (const part of lineParts) {
      const payment = await tx.installmentPayment.create({
        data: {
          ...(firstPaymentId && paymentIds.length + linePaymentIds.length === 0 ? { id: firstPaymentId } : {}),
          tenantId: ctx.tenantId,
          installmentId: line.installmentId,
          amount: part.amount,
          paymentMode: part.mode,
          paymentDate,
          collectedBy: input.collectedBy ?? ctx.actorUserId,
          referenceNumber: input.referenceNumber ?? null,
          notes: input.notes ?? null,
        },
      });
      linePaymentIds.push(payment.id);
    }
    paymentIds.push(...linePaymentIds);

    const amountPaid = D(installment.amountPaid).plus(line.amount);
    const remainingAmount = D(installment.remainingAmount).minus(line.amount);
    const status = computeInstallmentStatus({ ...installment, amountPaid, remainingAmount }, paymentDate);

    await tx.installment.update({
      where: { id: installment.id },
      data: { amountPaid, remainingAmount, status },
    });

    installment.amountPaid = amountPaid;
    installment.remainingAmount = remainingAmount;
    installment.status = status;

    await tx.installmentRollLog.create({
      data: {
        tenantId: ctx.tenantId,
        scheduleId: schedule.id,
        installmentId: installment.id,
        eventType: 'payment_recorded',
        eventDate: paymentDate,
        displayMessage:
          `Payment of ₹${line.amount.toFixed(2)} recorded for EMI #${installment.installmentNumber}` +
          (isSplit ? ` (${describeParts(lineParts)}).` : '.'),
        metadata: { paymentId: linePaymentIds[0], paymentIds: linePaymentIds, amount: line.amount.toString() },
        actorUserId: ctx.actorUserId,
      },
    });
  }

  // A deduction is earned by paying the EMI in full, early. If this payment
  // left a balance on it, undo everything by failing the transaction.
  if (deductionPlan.length > 0) {
    const source = schedule.installments.find((installment) => installment.id === sourceInstallmentId);
    if (!source || D(source.remainingAmount).gt(0)) {
      throw new Error(
        'The early-payment deduction needs this EMI paid in full. Collect the full amount or untick the deduction.',
      );
    }
    for (const step of deductionPlan) {
      const rebate = await tx.installmentRebate.create({
        data: {
          tenantId: ctx.tenantId,
          scheduleId: schedule.id,
          installmentId: step.installmentId,
          sourceInstallmentId: sourceInstallmentId!,
          paymentIds,
          amount: step.amount,
          daysEarly: deductionDaysEarly,
          appliedBy: ctx.actorUserId,
          notes: `EMI paid ${deductionDaysEarly} days early`,
        },
      });
      await tx.installmentRollLog.create({
        data: {
          tenantId: ctx.tenantId,
          scheduleId: schedule.id,
          installmentId: step.installmentId,
          eventType: 'early_payment_deduction',
          eventDate: paymentDay,
          displayMessage: `Early-payment deduction of ₹${step.amount.toFixed(2)} taken off EMI #${step.installmentNumber}.`,
          metadata: {
            rebateId: rebate.id,
            sourceInstallmentId,
            amount: step.amount.toString(),
            daysEarly: deductionDaysEarly,
          },
          actorUserId: ctx.actorUserId,
        },
      });
    }
  }

  // --- Short payment on a due EMI ------------------------------------------
  // Default (shop practice): the EMI counts as paid with what was given and
  // the shortfall is spread equally over the EMIs after it. With a promise
  // date the shortfall stays on the EMI instead, to be collected that day.
  const shortfallMode = input.shortfall ?? (input.promise ? 'keep' : 'spread');
  if (shortfallMode === 'spread') {
    const paidNow = new Set(allocation.lines.map((line) => line.installmentId));
    const shortEmis = schedule.installments.filter(
      (installment) =>
        paidNow.has(installment.id) &&
        D(installment.remainingAmount).gt(0) &&
        toDateOnly(installment.dueDate) <= paymentDay,
    );
    for (const short of shortEmis) {
      const later = schedule.installments
        .filter((installment) => installment.installmentNumber > short.installmentNumber && D(installment.remainingAmount).gt(0))
        .sort((a, b) => a.installmentNumber - b.installmentNumber);
      if (later.length === 0) continue; // last EMI: nothing to spread onto; it stays owed.
      await spreadShortfall(tx, schedule.id, short, later, paymentIds, paymentDate, ctx);
    }
  }

  if (allocation.unallocated.gt(0)) {
    await tx.installmentSchedule.update({
      where: { id: schedule.id },
      data: { creditBalance: { increment: allocation.unallocated } },
    });
    await tx.installmentRollLog.create({
      data: {
        tenantId: ctx.tenantId,
        scheduleId: schedule.id,
        eventType: 'credit_added',
        eventDate: paymentDate,
        displayMessage:
          `Credit balance increased by ₹${allocation.unallocated.toFixed(2)}` +
          (isSplit ? ` (${describeParts(parts)}).` : '.'),
        // Credit has no payment row, so its modes and the payments it came
        // with are recorded only here (see loadCredits).
        metadata: {
          amount: allocation.unallocated.toString(),
          paymentIds,
          parts: parts.map((part) => ({ mode: part.mode, amount: part.amount.toString() })),
        },
        actorUserId: ctx.actorUserId,
      },
    });
  }

  await syncScheduleAndSale(tx, schedule.id, ctx.actorUserId);

  // A part payment with "the rest on <date>": the promise is saved in the
  // same transaction, so either both are recorded or neither is.
  let promise = null;
  if (input.promise) {
    const coveredIds = input.promise.coveredInstallmentIds?.length
      ? input.promise.coveredInstallmentIds
      : schedule.installments
        .filter((installment) => D(installment.remainingAmount).gt(0) && installment.dueDate <= paymentDay)
        .map((installment) => installment.id);
    const covered = schedule.installments.filter(
      (installment) => coveredIds.includes(installment.id) && D(installment.remainingAmount).gt(0),
    );
    if (covered.length === 0) throw new Error('Nothing left owing for the promise to cover');
    const owed = covered.reduce((sum, installment) => sum.plus(installment.remainingAmount), D(0));
    promise = await promisesService.createInTx(tx, {
      scheduleId: schedule.id,
      customerId: schedule.sale.customerId,
      coveredInstallmentIds: covered.map((installment) => installment.id),
      promisedDate: input.promise.promisedDate,
      promisedAmount: input.promise.promisedAmount ?? owed.toNumber(),
      notes: input.promise.notes ?? undefined,
    }, ctx);
  }

  return { paymentIds, creditAdded: allocation.unallocated.toNumber(), promise };
}

/** Put an early-payment deduction, or interest waived at settlement, back on the EMI it came off. */
async function takeBackDeduction(
  tx: Tx,
  rebate: Prisma.InstallmentRebateGetPayload<{ include: { installment: true } }>,
  paymentId: string,
  cause: 'reverted' | 'corrected' | 'moved',
  reason: string,
  ctx: InstallmentEngineContext,
) {
  const target = rebate.installment;
  const label = rebate.notes === SETTLEMENT_WAIVER ? 'Interest waived at settlement' : 'Early-payment deduction';
  const remainingAmount = D(target.remainingAmount).plus(rebate.amount);
  await tx.installment.update({
    where: { id: target.id },
    data: {
      amountDue: D(target.amountDue).plus(rebate.amount),
      remainingAmount,
      status: computeInstallmentStatus({ ...target, remainingAmount }),
    },
  });
  await tx.installmentRebate.update({
    where: { id: rebate.id },
    data: { rolledBackAt: new Date(), rolledBackBy: ctx.actorUserId, rollbackReason: `Payment ${cause}: ${reason}` },
  });
  await tx.installmentRollLog.create({
    data: {
      tenantId: ctx.tenantId,
      scheduleId: rebate.scheduleId,
      installmentId: target.id,
      eventType: 'early_payment_deduction_reversed',
      eventDate: businessToday(),
      displayMessage: `${label} (₹${D(rebate.amount).toFixed(2)}) put back on EMI #${target.installmentNumber} because a payment was ${cause}.`,
      metadata: { rebateId: rebate.id, paymentId, amount: rebate.amount.toString() },
      actorUserId: ctx.actorUserId,
    },
  });
}

/**
 * Take a payment off its EMI together with everything that hung on it: a
 * shortfall it spread, a deduction it earned and, when the money was never
 * received ('reverted'), credit it left. The caller logs why and re-syncs.
 */
async function removePayment(
  tx: Tx,
  payment: LockedPayment,
  cause: 'reverted' | 'moved',
  reason: string,
  ctx: InstallmentEngineContext,
) {
  const installment = payment.installment;
  if (cause === 'reverted') {
    const credits = await loadCredits(tx, installment.scheduleId, ctx.tenantId);
    for (const credit of credits.filter((entry) => entry.paymentIds.includes(payment.id))) {
      if (credit.uses.length > 0) {
        const used = await tx.installmentPayment.findFirstOrThrow({
          where: { id: credit.uses[0].paymentId },
          select: { installment: { select: { installmentNumber: true } } },
        });
        throw new Error(
          `The extra from this payment was used on EMI #${used.installment.installmentNumber}. Undo that payment first.`,
        );
      }
      const amount = sumParts(credit.parts);
      if (amount.lte(0)) continue;
      await changeCredit(tx, installment.scheduleId, credit.id, {
        type: 'credit_removed', amount, paymentId: payment.id, on: businessToday(),
        message: `Credit of ₹${amount.toFixed(2)} removed because the payment it came with was undone.`,
      }, ctx);
    }
    // Undoing a payment made out of credit gives the credit back: that money was received.
    for (const credit of credits) {
      const use = credit.uses.find((entry) => entry.paymentId === payment.id);
      if (!use) continue;
      const amount = Prisma.Decimal.min(use.amount, payment.amount);
      await changeCredit(tx, installment.scheduleId, credit.id, {
        type: 'credit_returned', amount, paymentId: payment.id, on: businessToday(),
        message: `₹${amount.toFixed(2)} went back to credit.`,
      }, ctx);
    }
  }

  const amountPaid = D(installment.amountPaid).minus(payment.amount);
  const remainingAmount = D(installment.remainingAmount).plus(owedAfterTaking(D(payment.amount), installment));
  const status = computeInstallmentStatus({ ...installment, amountPaid, remainingAmount });

  await tx.installmentPayment.delete({ where: { id: payment.id } });
  await tx.installment.update({
    where: { id: installment.id },
    data: { amountPaid, remainingAmount, status },
  });

  // If this payment earned an early-payment deduction, the EMI is no longer
  // paid early — put the deducted amount back on the installment it came off.
  // Read after the update above, since the target may be this same EMI.
  const rebates = await tx.installmentRebate.findMany({
    where: { tenantId: ctx.tenantId, rolledBackAt: null, paymentIds: { has: payment.id } },
    include: { installment: true },
  });
  for (const rebate of rebates) {
    await takeBackDeduction(tx, rebate, payment.id, cause, reason, ctx);
  }
  // If this payment left its EMI short and the shortfall was spread over
  // later EMIs, take the shares back and put them on the EMI again.
  const carries = await tx.installmentCarryForward.findMany({
    where: { tenantId: ctx.tenantId, rolledBackAt: null, paymentIds: { has: payment.id } },
    include: { toInstallment: true },
  });
  for (const carry of carries) {
    const target = carry.toInstallment;
    const targetDue = D(target.amountDue).minus(carry.amount);
    if (D(target.amountPaid).gt(targetDue.plus(0.001))) {
      throw new Error(
        `EMI #${target.installmentNumber} has already been paid including ₹${D(carry.amount).toFixed(2)} carried to it. Revert that payment first.`,
      );
    }
    const targetRemaining = targetDue.minus(target.amountPaid);
    await tx.installment.update({
      where: { id: target.id },
      data: {
        amountDue: targetDue,
        remainingAmount: targetRemaining,
        status: computeInstallmentStatus({ ...target, remainingAmount: targetRemaining }),
      },
    });
    const source = await tx.installment.findUniqueOrThrow({ where: { id: carry.fromInstallmentId } });
    const sourceRemaining = D(source.remainingAmount).plus(carry.amount);
    await tx.installment.update({
      where: { id: source.id },
      data: {
        amountDue: D(source.amountDue).plus(carry.amount),
        remainingAmount: sourceRemaining,
        status: computeInstallmentStatus({ ...source, remainingAmount: sourceRemaining }),
      },
    });
    await tx.installmentCarryForward.update({
      where: { id: carry.id },
      data: { rolledBackAt: new Date(), rolledBackBy: ctx.actorUserId, rollbackReason: `Payment ${cause}: ${reason}` },
    });
  }
  if (carries.length > 0) {
    await tx.installmentRollLog.create({
      data: {
        tenantId: ctx.tenantId,
        scheduleId: installment.scheduleId,
        installmentId: installment.id,
        eventType: 'shortfall_spread_reversed',
        eventDate: businessToday(),
        displayMessage: `Spread shortfall of ₹${carries.reduce((s, c) => s.plus(c.amount), D(0)).toFixed(2)} moved back to EMI #${installment.installmentNumber}.`,
        metadata: { paymentId: payment.id, carryIds: carries.map((c) => c.id) },
        actorUserId: ctx.actorUserId,
      },
    });
  }
}

export async function revertPayment(
  prisma: PrismaClient,
  paymentId: string,
  reason: string,
  ctx: InstallmentEngineContext,
) {
  return prisma.$transaction(async (tx) => {
    const payment = await lockPayment(tx, paymentId, ctx.tenantId);
    const installment = payment.installment;
    await removePayment(tx, payment, 'reverted', reason, ctx);
    await tx.installmentRollLog.create({
      data: {
        tenantId: ctx.tenantId,
        scheduleId: installment.scheduleId,
        installmentId: installment.id,
        eventType: 'payment_reverted',
        eventDate: businessToday(),
        displayMessage: `Payment of ₹${payment.amount.toFixed(2)} reverted from EMI #${installment.installmentNumber}.`,
        metadata: { paymentId: payment.id, amount: payment.amount.toString(), reason },
        actorUserId: ctx.actorUserId,
      },
    });
    await syncScheduleAndSale(tx, installment.scheduleId, ctx.actorUserId);

    return { revertedPaymentId: payment.id };
  });
}

/**
 * Move a payment recorded on the wrong EMI. The money is applied again as a
 * normal payment that starts at the chosen EMI: what that EMI does not need goes
 * to the oldest unpaid EMI, and only then to credit. A balance left on an EMI
 * stays there; a move never raises other EMIs.
 */
export async function movePayment(
  prisma: PrismaClient,
  paymentId: string,
  input: {
    targetInstallmentId: string;
    reason: string;
    paymentDate?: Date;
    applyInterestOnTarget?: { amount: number; notes?: string };
  },
  ctx: InstallmentEngineContext,
) {
  return prisma.$transaction(async (tx) => {
    const payment = await lockPayment(tx, paymentId, ctx.tenantId);
    const source = payment.installment;
    if (source.id === input.targetInstallmentId) throw new Error('Source and target installment must be different');
    const target = await tx.installment.findFirst({
      where: { id: input.targetInstallmentId, tenantId: ctx.tenantId },
      select: { id: true, scheduleId: true, installmentNumber: true },
    });
    if (!target) throw new Error('Target installment not found');
    if (target.scheduleId !== source.scheduleId) throw new Error('Target installment belongs to a different schedule');
    await refuseIfSettled(tx, payment, ctx.tenantId);

    await removePayment(tx, payment, 'moved', input.reason, ctx);
    // Read now: a shortfall this payment had spread may just have come off the target.
    const { remainingAmount } = await tx.installment.findUniqueOrThrow({
      where: { id: target.id },
      select: { remainingAmount: true },
    });
    if (D(remainingAmount).lte(0)) throw new Error('Target installment is already fully paid');

    await tx.installmentRollLog.create({
      data: {
        tenantId: ctx.tenantId,
        scheduleId: source.scheduleId,
        installmentId: source.id,
        eventType: 'payment_moved',
        eventDate: businessToday(),
        displayMessage:
          `Payment of ₹${payment.amount.toFixed(2)} moved from EMI #${source.installmentNumber} to EMI #${target.installmentNumber}. ` +
          `Reason: ${input.reason}`,
        metadata: {
          paymentId: payment.id,
          amount: payment.amount.toString(),
          sourceInstallmentId: source.id,
          targetInstallmentId: target.id,
          reason: input.reason,
        },
        actorUserId: ctx.actorUserId,
      },
    });
    const { paymentIds, creditAdded } = await recordPaymentInTx(tx, {
      scheduleId: source.scheduleId,
      explicitInstallmentId: target.id,
      amount: Number(payment.amount),
      paymentMode: payment.paymentMode,
      paymentDate: input.paymentDate ?? payment.paymentDate,
      collectedBy: payment.collectedBy ?? undefined,
      referenceNumber: payment.referenceNumber,
      notes: payment.notes,
      shortfall: 'keep',
      applyInterest: input.applyInterestOnTarget && {
        installmentId: target.id,
        appliedAmount: input.applyInterestOnTarget.amount,
        notes: input.applyInterestOnTarget.notes,
      },
    }, ctx, payment.id);

    return {
      sourceInstallmentId: source.id,
      targetInstallmentId: target.id,
      amountMoved: Number(payment.amount),
      paymentIds,
      creditAdded,
    };
  });
}

/**
 * Lower a payment that was recorded too high ("Modify"). Only this payment
 * changes: the EMI's other payments stay, and the missing money is owed on this
 * EMI again. Shortfalls spread earlier stay spread; an early-payment deduction
 * this EMI earned is taken back, since it is no longer paid in full.
 */
export async function correctPayment(
  prisma: PrismaClient,
  paymentId: string,
  input: { correctAmount: number; reason: string; applyInterest?: { amount: number; notes?: string } },
  ctx: InstallmentEngineContext,
) {
  return prisma.$transaction(async (tx) => {
    const payment = await lockPayment(tx, paymentId, ctx.tenantId);
    const installment = payment.installment;
    const correctAmount = D(input.correctAmount).toDecimalPlaces(2);
    if (correctAmount.lte(0)) throw new Error('Correct amount must be positive');
    if (correctAmount.gte(payment.amount)) {
      throw new Error(
        'Correct amount must be less than the recorded amount. To add more payment, use the regular Pay flow.',
      );
    }

    await refuseIfSettled(tx, payment, ctx.tenantId);
    const credit = (await loadCredits(tx, installment.scheduleId, ctx.tenantId))
      .filter((entry) => entry.paymentIds.includes(payment.id))
      .reduce((sum, entry) => sum.plus(sumParts(entry.parts)).plus(sumParts(entry.uses)), D(0));
    if (credit.gt(0)) {
      throw new Error(
        `This payment also left ₹${credit.toFixed(2)} as credit. Undo it and record the right amount instead.`,
      );
    }

    const reduction = D(payment.amount).minus(correctAmount);
    const shortfall = owedAfterTaking(reduction, installment);
    const amountPaid = D(installment.amountPaid).minus(reduction);
    const remainingAmount = D(installment.remainingAmount).plus(shortfall);

    await tx.installmentPayment.update({ where: { id: payment.id }, data: { amount: correctAmount } });
    await tx.installment.update({
      where: { id: installment.id },
      data: {
        amountPaid,
        remainingAmount,
        status: computeInstallmentStatus({ ...installment, amountPaid, remainingAmount }),
      },
    });

    if (remainingAmount.gt(0)) {
      const rebates = await tx.installmentRebate.findMany({
        where: { tenantId: ctx.tenantId, rolledBackAt: null, sourceInstallmentId: installment.id },
        include: { installment: true },
      });
      for (const rebate of rebates) {
        await takeBackDeduction(tx, rebate, payment.id, 'corrected', input.reason, ctx);
      }
    }

    if (input.applyInterest) {
      await applyInterestInTx(tx, installment.id, {
        amount: input.applyInterest.amount,
        notes: input.applyInterest.notes ?? null,
      }, ctx);
    }

    await tx.installmentRollLog.create({
      data: {
        tenantId: ctx.tenantId,
        scheduleId: installment.scheduleId,
        installmentId: installment.id,
        eventType: 'payment_corrected',
        eventDate: businessToday(),
        displayMessage:
          `Payment on EMI #${installment.installmentNumber} corrected from ₹${payment.amount.toFixed(2)} to ₹${correctAmount.toFixed(2)}. ` +
          (shortfall.gt(0) ? `₹${shortfall.toFixed(2)} is owed on this EMI again. ` : '') +
          `Reason: ${input.reason}`,
        metadata: {
          paymentId: payment.id,
          originalAmount: payment.amount.toString(),
          correctAmount: correctAmount.toString(),
          shortfall: shortfall.toString(),
          reason: input.reason,
        },
        actorUserId: ctx.actorUserId,
      },
    });
    const { sale } = await tx.installmentSchedule.findUniqueOrThrow({
      where: { id: installment.scheduleId },
      select: { sale: { select: { shopId: true } } },
    });
    await tx.auditLog.create({
      data: {
        tenantId: ctx.tenantId,
        userId: ctx.actorUserId,
        shopId: sale.shopId,
        entityType: 'installment',
        entityId: installment.id,
        action: 'payment_corrected',
        oldValues: { paymentId: payment.id, paymentAmount: Number(payment.amount), amountPaid: Number(installment.amountPaid) },
        newValues: { paymentId: payment.id, paymentAmount: correctAmount.toNumber(), amountPaid: amountPaid.toNumber() },
      },
    });

    await syncScheduleAndSale(tx, installment.scheduleId, ctx.actorUserId);

    return {
      installmentId: installment.id,
      originalAmount: Number(payment.amount),
      correctAmount: correctAmount.toNumber(),
      shortfall: shortfall.toNumber(),
    };
  });
}

// ---------------------------------------------------------------------------
// Final settlement: close the account early without the remaining interest
// ---------------------------------------------------------------------------

/**
 * What closes the account today. Each unpaid EMI is owed as it stands (part
 * payments, carried shortfalls, deductions and penalty included) minus its share
 * of the sale's interest; credit on the account is used before new money.
 */
async function planSettlement(client: Client, scheduleId: string, tenantId: string) {
  const schedule = await client.installmentSchedule.findFirst({
    where: { id: scheduleId, tenantId },
    include: {
      sale: { select: { id: true, shopId: true, saleNumber: true } },
      installments: {
        where: { isClosed: false, isRescheduled: false, remainingAmount: { gt: 0 } },
        orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }],
      },
    },
  });
  if (!schedule) throw new Error('Schedule not found');

  const interestShare = D(schedule.totalInterest).dividedBy(Math.max(1, schedule.numInstallments)).toDecimalPlaces(2);
  const lines = schedule.installments.map((emi) => {
    const waived = emi.parentInstallmentNumber === null ? Prisma.Decimal.min(interestShare, emi.remainingAmount) : D(0);
    return { emi, waived, toPay: D(emi.remainingAmount).minus(waived) };
  });
  const total = lines.reduce((sum, line) => sum.plus(line.toPay), D(0));
  const credits = await loadCredits(client, scheduleId, tenantId);
  const creditUsed = Prisma.Decimal.min(total, credits.reduce((sum, credit) => sum.plus(sumParts(credit.parts)), D(0)));

  const quote = {
    scheduleId: schedule.id,
    saleId: schedule.sale.id,
    saleNumber: schedule.sale.saleNumber,
    asOf: new Date().toISOString(),
    unpaidCount: lines.length,
    /** Still owed on the unpaid EMIs, interest included. */
    outstanding: lines.reduce((sum, line) => sum.plus(line.emi.remainingAmount), D(0)).toNumber(),
    waivedInterest: lines.reduce((sum, line) => sum.plus(line.waived), D(0)).toNumber(),
    creditUsed: creditUsed.toNumber(),
    /** What the customer pays now. */
    finalSettlement: total.minus(creditUsed).toNumber(),
  };
  return { schedule, lines, credits, creditUsed, quote };
}

export async function getSettlementQuote(prisma: PrismaClient, scheduleId: string, ctx: { tenantId: string }) {
  return (await planSettlement(prisma, scheduleId, ctx.tenantId)).quote;
}

export async function recordFinalSettlement(
  prisma: PrismaClient,
  scheduleId: string,
  input: {
    paymentMode: PaymentMode;
    paymentDate?: Date;
    referenceNumber?: string;
    notes?: string;
    /** The amount the user was shown; refused when it has moved by more than ₹1. */
    expectedAmount?: number;
  },
  ctx: InstallmentEngineContext,
) {
  return prisma.$transaction(async (tx) => {
    await lockAccount(tx, scheduleId, ctx.tenantId);
    const { schedule, lines, credits, creditUsed, quote } = await planSettlement(tx, scheduleId, ctx.tenantId);
    if (lines.length === 0) throw new Error('Nothing is owed on this account');
    if (input.expectedAmount !== undefined && Math.abs(input.expectedAmount - quote.finalSettlement) > 1) {
      throw new Error(
        `Quote out of date. Expected ₹${input.expectedAmount.toFixed(2)} but live quote is ₹${quote.finalSettlement.toFixed(2)}.`,
      );
    }

    const paymentDate = toDateOnly(input.paymentDate ?? businessToday());
    const newPaymentIds: string[] = [];
    let creditLeft = creditUsed;
    for (const line of lines) {
      let toPay = line.toPay;

      // Credit becomes an ordinary payment, in the mode and on the day it was received.
      for (const credit of credits) {
        const parts = takeFromParts(credit.parts, Prisma.Decimal.min(toPay, creditLeft));
        for (const part of parts) {
          const payment = await tx.installmentPayment.create({
            data: {
              tenantId: ctx.tenantId,
              installmentId: line.emi.id,
              amount: part.amount,
              paymentMode: part.mode ?? input.paymentMode,
              paymentDate: credit.receivedOn,
              collectedBy: credit.receivedBy ?? ctx.actorUserId,
              notes: 'Paid from credit on this account',
            },
          });
          newPaymentIds.push(payment.id);
          await changeCredit(tx, schedule.id, credit.id, {
            type: 'credit_used', amount: part.amount, paymentId: payment.id, on: paymentDate,
            message: `₹${part.amount.toFixed(2)} of credit used on EMI #${line.emi.installmentNumber}.`,
          }, ctx);
          toPay = toPay.minus(part.amount);
          creditLeft = creditLeft.minus(part.amount);
        }
      }
      if (toPay.gt(0)) {
        const payment = await tx.installmentPayment.create({
          data: {
            tenantId: ctx.tenantId,
            installmentId: line.emi.id,
            amount: toPay,
            paymentMode: input.paymentMode,
            paymentDate,
            collectedBy: ctx.actorUserId,
            referenceNumber: input.referenceNumber ?? null,
            notes: 'Final settlement (early closure)',
          },
        });
        newPaymentIds.push(payment.id);
      }
      await tx.installment.update({
        where: { id: line.emi.id },
        data: {
          amountDue: D(line.emi.amountDue).minus(line.waived),
          amountPaid: D(line.emi.amountPaid).plus(line.toPay),
          remainingAmount: 0,
          status: InstallmentStatus.paid,
        },
      });
    }

    // The waiver holds only while the account stays closed, so it hangs on every
    // payment of the account: undoing any of them brings the interest back.
    const allPayments = await tx.installmentPayment.findMany({
      where: { tenantId: ctx.tenantId, installment: { scheduleId: schedule.id } },
      select: { id: true },
    });
    for (const line of lines) {
      if (line.waived.lte(0)) continue;
      await tx.installmentRebate.create({
        data: {
          tenantId: ctx.tenantId,
          scheduleId: schedule.id,
          installmentId: line.emi.id,
          sourceInstallmentId: line.emi.id,
          paymentIds: allPayments.map((payment) => payment.id),
          amount: line.waived,
          daysEarly: 0,
          appliedBy: ctx.actorUserId,
          notes: SETTLEMENT_WAIVER,
        },
      });
    }

    const { finalSettlement, waivedInterest, unpaidCount } = quote;
    await tx.installmentRollLog.create({
      data: {
        tenantId: ctx.tenantId,
        scheduleId: schedule.id,
        eventType: 'final_settlement',
        eventDate: paymentDate,
        displayMessage:
          `Account closed with a final settlement of ₹${finalSettlement.toFixed(2)} ` +
          `(₹${waivedInterest.toFixed(2)} interest waived over ${unpaidCount} EMI${unpaidCount === 1 ? '' : 's'}` +
          (quote.creditUsed > 0 ? `, ₹${quote.creditUsed.toFixed(2)} from credit).` : ').') +
          (input.notes ? ` Note: ${input.notes}` : ''),
        metadata: {
          finalSettlement,
          waivedInterest,
          creditUsed: quote.creditUsed,
          unpaidCount,
          paymentIds: newPaymentIds,
          paymentMode: input.paymentMode,
          referenceNumber: input.referenceNumber ?? null,
        },
        actorUserId: ctx.actorUserId,
      },
    });
    await tx.auditLog.create({
      data: {
        tenantId: ctx.tenantId,
        userId: ctx.actorUserId,
        shopId: schedule.sale.shopId,
        entityType: 'sale',
        entityId: schedule.sale.id,
        action: 'final_settlement',
        oldValues: { unpaidCount, outstanding: quote.outstanding },
        newValues: { finalSettlement, waivedInterest, creditUsed: quote.creditUsed, paymentMode: input.paymentMode },
      },
    });
    await syncScheduleAndSale(tx, schedule.id, ctx.actorUserId);

    return { quote, paymentIds: newPaymentIds };
  });
}

export async function applyInterest(
  prisma: PrismaClient,
  installmentId: string,
  input: { amount: number; daysOverdue?: number; notes?: string | null },
  ctx: InstallmentEngineContext,
) {
  return prisma.$transaction(async (tx) => {
    const scheduleId = await resolveScheduleIdForInstallment(tx, installmentId, ctx.tenantId);
    await lockAccount(tx, scheduleId, ctx.tenantId);
    const application = await applyInterestInTx(tx, installmentId, input, ctx);
    await syncScheduleAndSale(tx, scheduleId, ctx.actorUserId);
    return application;
  });
}

async function applyInterestInTx(
  tx: Tx,
  installmentId: string,
  input: {
    amount: number;
    daysOverdue?: number;
    notes?: string | null;
    /** Last day this charge covers; the next charge starts the day after. */
    chargedThrough?: Date;
    /** Flat ₹/day rate used, when the charge came from the flat penalty rule. */
    perDay?: number;
  },
  ctx: InstallmentEngineContext,
) {
  if (input.amount <= 0) throw new Error('Amount must be positive');

  const installment = await tx.installment.findFirst({
    where: { id: installmentId, tenantId: ctx.tenantId },
    include: { schedule: { select: { id: true } } },
  });
  if (!installment) throw new Error('Installment not found');
  if (installment.status === InstallmentStatus.paid) throw new Error('Cannot apply interest to a fully-paid installment');

  const amount = D(input.amount).toDecimalPlaces(2);
  const daysOverdue = input.daysOverdue ?? computeDaysOverdue(installment.dueDate);
  if (daysOverdue <= 0) throw new Error('Installment is not overdue');

  const application = await tx.installmentInterestApplication.create({
    data: {
      tenantId: ctx.tenantId,
      installmentId: installment.id,
      scheduleId: installment.scheduleId,
      daysOverdue,
      // Legacy percentage column. Flat ₹/day charges record their rate in
      // `perDay` instead and leave this at 0.
      dailyRate: input.perDay !== undefined ? D(0) : D(0.01).div(30).toDecimalPlaces(6),
      perDay: input.perDay !== undefined ? D(input.perDay) : null,
      chargedThrough: toDateOnly(input.chargedThrough ?? businessToday()),
      baseAmount: installment.remainingAmount,
      appliedAmount: amount,
      appliedBy: ctx.actorUserId,
      notes: input.notes ?? null,
    },
  });

  await tx.installment.update({
    where: { id: installment.id },
    data: {
      amountDue: { increment: amount },
      remainingAmount: { increment: amount },
      status: computeInstallmentStatus({ ...installment, remainingAmount: D(installment.remainingAmount).plus(amount) }),
    },
  });
  await tx.installmentRollLog.create({
    data: {
      tenantId: ctx.tenantId,
      scheduleId: installment.scheduleId,
      installmentId: installment.id,
      eventType: 'interest_applied',
      eventDate: businessToday(),
      displayMessage: `Overdue interest of ₹${amount.toFixed(2)} applied to EMI #${installment.installmentNumber}.`,
      metadata: { applicationId: application.id, amount: amount.toString(), daysOverdue },
      actorUserId: ctx.actorUserId,
    },
  });

  return application;
}

export async function rollbackInterest(
  prisma: PrismaClient,
  applicationId: string,
  reason: string,
  ctx: InstallmentEngineContext,
) {
  return prisma.$transaction(async (tx) => {
    const read = () =>
      tx.installmentInterestApplication.findFirst({
        where: { id: applicationId, tenantId: ctx.tenantId },
        include: { installment: true },
      });
    const found = await read();
    if (found) await lockAccount(tx, found.scheduleId, ctx.tenantId);
    const application = found && (await read());
    if (!application) throw new Error('Interest application not found');
    if (application.rolledBackAt) throw new Error('Interest application is already rolled back');

    const installment = application.installment;
    const amountDue = D(installment.amountDue).minus(application.appliedAmount);
    if (D(installment.amountPaid).gt(amountDue)) {
      throw new Error('Cannot rollback interest below the amount already paid');
    }

    const remainingAmount = D(installment.remainingAmount).minus(application.appliedAmount);
    const status = computeInstallmentStatus({ ...installment, remainingAmount });

    await tx.installmentInterestApplication.update({
      where: { id: application.id },
      data: { rolledBackAt: new Date(), rolledBackBy: ctx.actorUserId, rollbackReason: reason },
    });
    await tx.installment.update({
      where: { id: installment.id },
      data: { amountDue, remainingAmount, status },
    });
    await tx.installmentRollLog.create({
      data: {
        tenantId: ctx.tenantId,
        scheduleId: installment.scheduleId,
        installmentId: installment.id,
        eventType: 'interest_rollback',
        eventDate: businessToday(),
        displayMessage: `Overdue interest of ₹${application.appliedAmount.toFixed(2)} rolled back from EMI #${installment.installmentNumber}.`,
        metadata: { applicationId: application.id, amount: application.appliedAmount.toString(), reason },
        actorUserId: ctx.actorUserId,
      },
    });

    await syncScheduleAndSale(tx, installment.scheduleId, ctx.actorUserId);

    return { rolledBackApplicationId: application.id };
  });
}

async function resolveScheduleIdForInstallment(client: Client, installmentId: string | undefined, tenantId: string): Promise<string> {
  if (!installmentId) throw new Error('Installment or schedule is required');
  const installment = await client.installment.findFirst({
    where: { id: installmentId, tenantId },
    select: { scheduleId: true },
  });
  if (!installment) throw new Error('Installment not found');
  return installment.scheduleId;
}
