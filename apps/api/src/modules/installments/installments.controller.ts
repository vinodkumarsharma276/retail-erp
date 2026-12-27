import type { FastifyRequest, FastifyReply } from 'fastify';
import { PaymentMode } from '@prisma/client';
import { prisma } from '../../config/database.js';
import {
  applyInterest,
  buildPaymentPreview,
  correctPayment,
  getSettlementQuote,
  movePayment,
  recordFinalSettlement,
  recordPayment as recordPatternBPayment,
  revertPayment as revertPatternBPayment,
  rollbackInterest,
} from './installments.engine.js';
import { installmentsService } from './installments.service.js';
import { accountScope } from './installments.access.js';
import { assignAccounts, countOwnAccounts, listAssignments, summariseAssignments } from './installments.assignments.js';
import { shopsInView } from '../../middleware/shop-view.js';
import { sendSuccess, sendError, sendPaginated } from '../../utils/response.js';
import { parsePagination } from '../../utils/pagination.js';
import { addDays, businessToday, isoDay } from '../../utils/business-date.js';

export const installmentsController = {
  async listSchedules(
    request: FastifyRequest<{
      Querystring: {
        page?: string;
        pageSize?: string;
        status?: string;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const { status } = request.query;

      const { schedules, totalItems } = await installmentsService.listSchedules(
        await accountScope(request),
        {
          page,
          pageSize,
          skip,
          take,
          status,
        },
      );

      return sendPaginated(reply, schedules, { page, pageSize, totalItems });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch installment schedules';
      return sendError(reply, message, 500);
    }
  },

  /** GET /installments/call-list?date=YYYY-MM-DD — who to call that day, one row per sale. */
  async getCallList(
    request: FastifyRequest<{ Querystring: { date?: string; zone?: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const date = request.query.date ?? isoDay(businessToday());
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendError(reply, 'date must be YYYY-MM-DD', 400);
      const result = await installmentsService.getCallList(
        await accountScope(request),
        request.tenant!.id,
        date,
        { zone: request.query.zone || undefined },
      );
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to build call list';
      return sendError(reply, message, 500);
    }
  },

  async getOverdue(
    request: FastifyRequest<{ Querystring: { zone?: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const overdue = await installmentsService.getOverdue(
        await accountScope(request),
        { zone: request.query.zone || undefined },
      );
      return sendSuccess(reply, overdue);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch overdue installments';
      return sendError(reply, message, 500);
    }
  },

  async getCollectionsToday(
    request: FastifyRequest<{
      Querystring: { employeeId?: string; zone?: string };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const { employeeId } = request.query;

      const today = isoDay(businessToday());
      const result = await installmentsService.getCollectionsForDate(
        await accountScope(request),
        today,
        employeeId,
        { zone: request.query.zone || undefined },
      );

      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch today\'s collections';
      return sendError(reply, message, 500);
    }
  },

  async getCollectionsForDate(
    request: FastifyRequest<{
      Params: { date: string };
      Querystring: { employeeId?: string; zone?: string };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const { date } = request.params;
      const { employeeId } = request.query;

      // Validate date format
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return sendError(reply, 'Date must be in YYYY-MM-DD format', 400);
      }

      const result = await installmentsService.getCollectionsForDate(
        await accountScope(request),
        date,
        employeeId,
        { zone: request.query.zone || undefined },
      );

      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch collections';
      return sendError(reply, message, 500);
    }
  },

  async getCollectionsForDateRange(
    request: FastifyRequest<{
      Querystring: { dateFrom?: string; dateTo?: string; employeeId?: string; zone?: string };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const today = isoDay(businessToday());
      const twoWeeksAgo = isoDay(addDays(businessToday(), -14));

      const dateFrom = request.query.dateFrom || twoWeeksAgo;
      const dateTo = request.query.dateTo || today;
      const employeeId = request.query.employeeId;

      const result = await installmentsService.getCollectionsForDateRange(
        await accountScope(request),
        dateFrom,
        dateTo,
        employeeId,
        { zone: request.query.zone || undefined },
      );
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch collections';
      return sendError(reply, message, 500);
    }
  },

  async getPaidCollectionsForDateRange(
    request: FastifyRequest<{
      Querystring: { dateFrom?: string; dateTo?: string; zone?: string };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const today = isoDay(businessToday());
      const twoWeeksAgo = isoDay(addDays(businessToday(), -14));

      const dateFrom = request.query.dateFrom || twoWeeksAgo;
      const dateTo = request.query.dateTo || today;

      const result = await installmentsService.getPaidCollectionsForDateRange(
        await accountScope(request),
        dateFrom,
        dateTo,
        { zone: request.query.zone || undefined },
      );
      return sendSuccess(reply, result);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to fetch paid collections';
      return sendError(reply, message, 500);
    }
  },

  async searchSchedules(
    request: FastifyRequest<{
      Querystring: { q?: string; filterBy?: string };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const query = request.query.q || '';
      const filterBy = request.query.filterBy || 'all';

      const results = await installmentsService.searchSchedules(
        await accountScope(request),
        query,
        filterBy,
      );
      return sendSuccess(reply, results);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Search failed';
      return sendError(reply, message, 500);
    }
  },

  // ---- Assigning accounts to collectors ------------------------------------

  /** How many accounts are assigned to the person asking, for a collector's empty screen. */
  async getOwnAccounts(request: FastifyRequest, reply: FastifyReply) {
    const { collectorId } = await accountScope(request);
    if (!collectorId) return sendSuccess(reply, { onlyAssigned: false, here: 0, otherShops: 0 });
    const counts = await countOwnAccounts(collectorId, shopsInView(request.shopFilter!));
    return sendSuccess(reply, { onlyAssigned: true, ...counts });
  },

  async getAssignmentSummary(request: FastifyRequest, reply: FastifyReply) {
    return sendSuccess(reply, await summariseAssignments(request.tenant!.id, shopsInView(request.shopFilter!)));
  },

  async listAssignments(
    request: FastifyRequest<{ Querystring: { page?: string; pageSize?: string; collector?: string; zone?: string; q?: string } }>,
    reply: FastifyReply,
  ) {
    const { page, pageSize, skip, take } = parsePagination(request.query);
    const { collector, zone, q } = request.query;
    const { rows, totalItems } = await listAssignments(request.tenant!.id, shopsInView(request.shopFilter!), {
      collector: collector || undefined, zone: zone || undefined, q: q?.trim() || undefined, skip, take,
    });
    return sendPaginated(reply, rows, { page, pageSize, totalItems });
  },

  async assignAccounts(
    request: FastifyRequest<{ Body: { scheduleIds: string[]; collectorId: string | null } }>,
    reply: FastifyReply,
  ) {
    const result = await assignAccounts(request.body, shopsInView(request.shopFilter!), {
      tenantId: request.tenant!.id,
      actorUserId: request.currentUser!.userId,
    });
    if ('error' in result) return sendError(reply, result.error, result.status);
    return sendSuccess(reply, result);
  },

  async getScheduleDetail(
    request: FastifyRequest<{ Params: { scheduleId: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const schedule = await installmentsService.getScheduleDetail(request.params.scheduleId);
      if (!schedule) {
        return sendError(reply, 'Installment schedule not found', 404);
      }
      return sendSuccess(reply, schedule);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch schedule detail';
      return sendError(reply, message, 500);
    }
  },

  async getTimeline(
    request: FastifyRequest<{ Params: { scheduleId: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const timeline = await installmentsService.getTimeline(request.params.scheduleId);
      if (!timeline) {
        return sendError(reply, 'Installment schedule not found', 404);
      }
      return sendSuccess(reply, timeline);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch timeline';
      return sendError(reply, message, 500);
    }
  },

  async recordPayment(
    request: FastifyRequest<{
      Params: { installmentId: string };
      Body: {
        scenario?: 'full_payment' | 'reschedule' | 'partial_reschedule';
        amount?: number;
        amountPaid?: number;
        paymentMode?: string;
        /** One payment in several modes; must add up to the amount. */
        paymentBreakdown?: Array<{ mode: PaymentMode; amount: number }>;
        explicitInstallmentId?: string;
        paymentDate?: string;
        newDate?: string;
        referenceNumber?: string;
        notes?: string;
        applyInterest?: { installmentId?: string; amount?: number; appliedAmount?: number; daysOverdue?: number; notes?: string };
        /** Collector ticked "apply late penalty" — server computes the amount. */
        applyPenalty?: boolean;
        /** Collector ticked "deduct early-payment interest from last installment". */
        applyEarlyPaymentDeduction?: boolean;
        /** Balance promised for a later date, saved with the payment. */
        promise?: { promisedDate: string; promisedAmount?: number; coveredInstallmentIds?: string[]; notes?: string };
        /** Short on a due EMI: spread over later EMIs (default) or keep it owed. */
        shortfall?: 'spread' | 'keep';
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const userId = request.currentUser!.userId;
      const amount = request.body.amount ?? request.body.amountPaid;
      if (!amount) return sendError(reply, 'amount is required', 400);
      if (!request.body.paymentMode) return sendError(reply, 'paymentMode is required', 400);

      // Older clients send scenario=partial_reschedule + newDate for "the rest later".
      const promiseInput = request.body.promise
        ?? (request.body.scenario === 'partial_reschedule' && request.body.newDate
          ? { promisedDate: request.body.newDate, notes: request.body.notes }
          : undefined);

      const interestAmount = request.body.applyInterest?.appliedAmount ?? request.body.applyInterest?.amount;
      const result = await recordPatternBPayment(prisma, {
        installmentId: request.params.installmentId,
        amount,
        paymentMode: request.body.paymentMode as PaymentMode,
        paymentBreakdown: request.body.paymentBreakdown,
        paymentDate: request.body.paymentDate ? new Date(request.body.paymentDate) : undefined,
        explicitInstallmentId: request.body.explicitInstallmentId,
        referenceNumber: request.body.referenceNumber,
        notes: request.body.notes,
        applyInterest: interestAmount
          ? {
              installmentId: request.body.applyInterest?.installmentId ?? request.params.installmentId,
              appliedAmount: interestAmount,
              daysOverdue: request.body.applyInterest?.daysOverdue,
              notes: request.body.applyInterest?.notes,
            }
          : undefined,
        applyPenalty: request.body.applyPenalty === true,
        applyEarlyPaymentDeduction: request.body.applyEarlyPaymentDeduction === true,
        promise: promiseInput,
        shortfall: request.body.shortfall,
      }, { tenantId: request.tenant!.id, actorUserId: userId });

      return sendSuccess(reply, result, 201);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to record payment';
      if (
        message === 'Installment not found'
      ) {
        return sendError(reply, message, 404);
      }
      if (
        message === 'Installment is already fully paid' ||
        message === 'Installment has been rescheduled. Pay the rescheduled installment instead.' ||
        message.startsWith('Amount') ||
        message.startsWith('Partial amount') ||
        message.startsWith('The payment modes add up') ||
        message.startsWith('Early-payment deduction') ||
        message.startsWith('The early-payment deduction') ||
        message === 'Schedule is already fully paid' ||
        message === 'Installment does not belong to this schedule' ||
        message.startsWith('Promise') ||
        message.startsWith('Promised') ||
        message.startsWith('Pick at least') ||
        message.startsWith('Nothing left owing') ||
        message === 'Target installment not found in this schedule'
      ) {
        return sendError(reply, message, 400);
      }
      return sendError(reply, message, 500);
    }
  },

  /**
   * GET /installments/:installmentId/payment-preview?paymentDate=YYYY-MM-DD
   * The penalty the collector may charge and the early-payment deduction they
   * may give, for one EMI on a given date. Read-only.
   */
  async getPaymentPreview(
    request: FastifyRequest<{
      Params: { installmentId: string };
      Querystring: { paymentDate?: string; targetInstallmentId?: string };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const raw = request.query.paymentDate;
      if (raw && !/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        return sendError(reply, 'paymentDate must be YYYY-MM-DD', 400);
      }
      const preview = await buildPaymentPreview(
        prisma,
        request.params.installmentId,
        { paymentDate: raw ? new Date(raw) : undefined, targetInstallmentId: request.query.targetInstallmentId },
        { tenantId: request.tenant!.id },
      );
      return sendSuccess(reply, preview);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to build payment preview';
      if (message === 'That EMI has nothing left to pay') return sendError(reply, message, 400);
      return sendError(reply, message, message === 'Installment not found' ? 404 : 500);
    }
  },

  /**
   * PATCH /installments/schedules/:scheduleId/penalty-per-day
   * Change the late-penalty rate (₹/day) on an existing sale. Affects only
   * penalty charged from now on; charges already made are untouched.
   */
  async updatePenaltyPerDay(
    request: FastifyRequest<{
      Params: { scheduleId: string };
      Body: { penaltyPerDay: number };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const schedule = await prisma.installmentSchedule.findFirst({
        where: { id: request.params.scheduleId, tenantId: request.tenant!.id },
        select: { saleId: true },
      });
      if (!schedule) return sendError(reply, 'Installment schedule not found', 404);

      const sale = await prisma.saleRecord.update({
        where: { id: schedule.saleId },
        data: { penaltyPerDay: request.body.penaltyPerDay },
        select: { id: true, penaltyPerDay: true },
      });
      return sendSuccess(reply, { saleId: sale.id, penaltyPerDay: Number(sale.penaltyPerDay) });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to update penalty rate';
      return sendError(reply, message, 500);
    }
  },

  async getRollLog(
    request: FastifyRequest<{ Params: { scheduleId: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const log = await installmentsService.getRollLog(request.params.scheduleId);
      return sendSuccess(reply, log);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch roll log';
      return sendError(reply, message, 500);
    }
  },

  async revertPayment(
    request: FastifyRequest<{
      Params: { paymentId: string };
      Body: {
        reason: string;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const patternBResult = await revertPatternBPayment(
        prisma,
        request.params.paymentId,
        request.body.reason,
        { tenantId: request.tenant!.id, actorUserId: request.currentUser?.userId ?? '' },
      );
      return sendSuccess(reply, patternBResult);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to revert payment';
      if (message === 'Payment not found') {
        return sendError(reply, message, 404);
      }
      if (message.endsWith('payment first.')) {
        return sendError(reply, message, 400);
      }
      return sendError(reply, message, 500);
    }
  },

  async getSettlementQuote(
    request: FastifyRequest<{ Params: { scheduleId: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const quote = await getSettlementQuote(prisma, request.params.scheduleId, { tenantId: request.tenant!.id });
      return sendSuccess(reply, quote);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to compute quote';
      return sendError(reply, message, 500);
    }
  },

  async recordFinalSettlement(
    request: FastifyRequest<{
      Params: { scheduleId: string };
      Body: {
        paymentMode: string;
        paymentDate?: string;
        referenceNumber?: string;
        notes?: string;
        expectedAmount?: number;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const { paymentMode, paymentDate, ...rest } = request.body;
      const result = await recordFinalSettlement(prisma, request.params.scheduleId, {
        ...rest,
        paymentMode: paymentMode as PaymentMode,
        paymentDate: paymentDate ? new Date(paymentDate) : undefined,
      }, { tenantId: request.tenant!.id, actorUserId: request.currentUser!.userId });
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to record settlement';
      return sendError(reply, message, 400);
    }
  },

  async getInterestAccrual(
    request: FastifyRequest<{ Params: { scheduleId: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const data = await installmentsService.getInterestAccrual(request.params.scheduleId);
      if (data === null) return sendError(reply, 'Schedule not found', 404);
      return sendSuccess(reply, data);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to compute interest accrual';
      return sendError(reply, message, 500);
    }
  },

  async applyOverdueInterest(
    request: FastifyRequest<{
      Params: { installmentId: string };
      Body: { amount: number; notes?: string };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const result = await applyInterest(prisma, request.params.installmentId, request.body, {
        tenantId: request.tenant!.id,
        actorUserId: request.currentUser?.userId ?? '',
      });
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to apply interest';
      return sendError(reply, message, 400);
    }
  },

  async rollbackInterestApplication(
    request: FastifyRequest<{
      Params: { applicationId: string };
      Body: { reason: string };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const result = await rollbackInterest(
        prisma,
        request.params.applicationId,
        request.body.reason,
        { tenantId: request.tenant!.id, actorUserId: request.currentUser?.userId ?? '' },
      );
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to rollback interest';
      return sendError(reply, message, 400);
    }
  },

  async movePayment(
    request: FastifyRequest<{
      Params: { paymentId: string };
      Body: {
        targetInstallmentId: string;
        reason: string;
        paymentDate?: string;
        applyInterestOnTarget?: { amount: number; notes?: string };
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const { paymentDate, ...rest } = request.body;
      const result = await movePayment(prisma, request.params.paymentId, {
        ...rest,
        paymentDate: paymentDate ? new Date(paymentDate) : undefined,
      }, { tenantId: request.tenant!.id, actorUserId: request.currentUser!.userId });
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to move payment';
      if (message === 'Payment not found' || message === 'Target installment not found') {
        return sendError(reply, message, 404);
      }
      return sendError(reply, message, 400);
    }
  },

  async correctPayment(
    request: FastifyRequest<{
      Params: { paymentId: string };
      Body: {
        correctAmount: number;
        reason: string;
        applyInterest?: { amount: number; notes?: string };
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const result = await correctPayment(prisma, request.params.paymentId, request.body, {
        tenantId: request.tenant!.id,
        actorUserId: request.currentUser?.userId ?? '',
      });
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to correct payment';
      if (message === 'Payment not found') {
        return sendError(reply, message, 404);
      }
      return sendError(reply, message, 400);
    }
  },
};
