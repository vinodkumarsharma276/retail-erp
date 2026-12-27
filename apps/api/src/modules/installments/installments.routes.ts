import type { FastifyInstance } from 'fastify';
import { installmentsController } from './installments.controller.js';
import { authenticate } from '../../middleware/auth.js';
import { shopScope } from '../../middleware/shop-scope.js';
import { validate } from '../../middleware/validate.js';
import { requirePermission } from '../../middleware/permissions.js';
import { accountInView, chargeAllowed, chargeInView, emiInView, paymentInView } from './installments.access.js';
import {
  assignAccountsSchema,
  recordPaymentSchema,
  finalSettlementSchema,
  applyInterestSchema,
  rollbackInterestSchema,
  movePaymentSchema,
  correctPaymentSchema,
  penaltyPerDaySchema,
  revertPaymentSchema,
} from './installments.validation.js';

export async function installmentRoutes(app: FastifyInstance) {
  // List schedules (admin, accountant — shop-scoped)
  app.get('/', { preHandler: [authenticate, shopScope, requirePermission('installments.list')] }, installmentsController.listSchedules as any);

  // Who to call on a given day — due today, promises due, broken promises,
  // overdue not covered by a later promise (admin, accountant, employee).
  app.get('/call-list', { preHandler: [authenticate, shopScope, requirePermission('installments.list')] }, installmentsController.getCallList as any);

  // Get overdue installments (admin, accountant — shop-scoped)
  app.get('/overdue', { preHandler: [authenticate, shopScope, requirePermission('installments.tab.all_overdue')] }, installmentsController.getOverdue as any);

  // Get collections for date range (admin, accountant, employee — shop-scoped)
  app.get('/collections/range', { preHandler: [authenticate, shopScope, requirePermission('installments.tab.todays_scheduled')] }, installmentsController.getCollectionsForDateRange as any);

  // Get paid installments for a date range (admin, accountant — shop-scoped)
  app.get('/collections/paid-range', { preHandler: [authenticate, shopScope, requirePermission('installments.list')] }, installmentsController.getPaidCollectionsForDateRange as any);

  // Get today's collections (admin, accountant, employee — shop-scoped)
  app.get('/collections/today', { preHandler: [authenticate, shopScope, requirePermission('installments.tab.todays_scheduled')] }, installmentsController.getCollectionsToday as any);

  // Get collections for a specific date (admin, accountant, employee — shop-scoped)
  app.get('/collections/date/:date', { preHandler: [authenticate, shopScope, requirePermission('installments.tab.todays_scheduled')] }, installmentsController.getCollectionsForDate as any);

  // Search installment schedules (admin, accountant, employee — shop-scoped)
  app.get('/search', { preHandler: [authenticate, shopScope, requirePermission('installments.tab.search')] }, installmentsController.searchSchedules as any);

  // ---- Collectors ---------------------------------------------------------
  // Everything in this file shows a collector only the accounts assigned to them
  // (installments.access.ts). These routes hand the accounts out.
  app.get('/my-accounts', { preHandler: [authenticate, shopScope, requirePermission('installments.list')] }, installmentsController.getOwnAccounts as any);
  app.get('/assignments', { preHandler: [authenticate, shopScope, requirePermission('installments.assign_to_employee')] }, installmentsController.listAssignments as any);
  app.get('/assignments/summary', { preHandler: [authenticate, shopScope, requirePermission('installments.assign_to_employee')] }, installmentsController.getAssignmentSummary as any);
  app.post('/assignments', {
    preHandler: [authenticate, shopScope, requirePermission('installments.assign_to_employee'), validate(assignAccountsSchema)],
  }, installmentsController.assignAccounts as any);

  // Get schedule detail (admin, accountant, employee)
  app.get('/:scheduleId', { preHandler: [authenticate, shopScope, requirePermission('installments.detail'), accountInView] }, installmentsController.getScheduleDetail as any);

  // Get timeline (admin, accountant)
  app.get('/:scheduleId/timeline', { preHandler: [authenticate, shopScope, requirePermission('installments.payment_timeline'), accountInView] }, installmentsController.getTimeline as any);

  // What the collector may charge (late penalty) or give (early-payment
  // deduction) before recording a payment. Read-only.
  app.get(
    '/:installmentId/payment-preview',
    { preHandler: [authenticate, shopScope, requirePermission('installments.record_payment'), emiInView] },
    installmentsController.getPaymentPreview as any,
  );

  // Change the ₹/day late-penalty rate on an existing sale.
  app.patch(
    '/schedules/:scheduleId/penalty-per-day',
    { preHandler: [authenticate, shopScope, requirePermission('installments.interest.apply'), accountInView, validate(penaltyPerDaySchema)] },
    installmentsController.updatePenaltyPerDay as any,
  );

  // Record payment (admin, accountant, employee — the main action)
  app.post('/:installmentId/pay', {
    preHandler: [authenticate, shopScope, requirePermission('installments.record_payment'), emiInView, validate(recordPaymentSchema), chargeAllowed],
  }, installmentsController.recordPayment as any);

  // Roll log (audit trail for a schedule — admin, accountant, employee)
  app.get('/:scheduleId/roll-log', { preHandler: [authenticate, shopScope, requirePermission('installments.payment_timeline'), accountInView] }, installmentsController.getRollLog as any);

  // Revert a payment (admin only)
  app.post('/payments/:paymentId/revert', {
    preHandler: [authenticate, shopScope, requirePermission('installments.revert_payment'), paymentInView, validate(revertPaymentSchema)],
  }, installmentsController.revertPayment as any);

  // Move a mis-recorded payment to the correct installment (admin, accountant)
  app.post('/payments/:paymentId/move', {
    preHandler: [authenticate, shopScope, requirePermission('installments.revert_payment'), paymentInView, validate(movePaymentSchema), chargeAllowed],
  }, installmentsController.movePayment as any);

  // Correct a payment recorded with the wrong (higher) amount (admin, accountant)
  app.post('/payments/:paymentId/correct', {
    preHandler: [authenticate, shopScope, requirePermission('installments.revert_payment'), paymentInView, validate(correctPaymentSchema), chargeAllowed],
  }, installmentsController.correctPayment as any);

  // ---- Final settlement (early closure) ----------------------------------
  app.get(
    '/schedules/:scheduleId/settlement-quote',
    { preHandler: [authenticate, shopScope, requirePermission('installments.detail'), accountInView] },
    installmentsController.getSettlementQuote as any,
  );
  app.post(
    '/schedules/:scheduleId/final-settlement',
    {
      preHandler: [
        authenticate,
        shopScope,
        requirePermission('installments.final_settlement'),
        accountInView,
        validate(finalSettlementSchema),
      ],
    },
    installmentsController.recordFinalSettlement as any,
  );

  // ---- Overdue interest accrual + apply / rollback -----------------------
  app.get(
    '/schedules/:scheduleId/interest-accrual',
    { preHandler: [authenticate, shopScope, requirePermission('installments.detail'), accountInView] },
    installmentsController.getInterestAccrual as any,
  );
  app.post(
    '/:installmentId/apply-interest',
    {
      preHandler: [
        authenticate,
        shopScope,
        requirePermission('installments.interest.apply'),
        emiInView,
        validate(applyInterestSchema),
      ],
    },
    installmentsController.applyOverdueInterest as any,
  );
  app.post(
    '/interest-applications/:applicationId/rollback',
    {
      preHandler: [
        authenticate,
        shopScope,
        requirePermission('installments.interest.rollback'),
        chargeInView,
        validate(rollbackInterestSchema),
      ],
    },
    installmentsController.rollbackInterestApplication as any,
  );
}
