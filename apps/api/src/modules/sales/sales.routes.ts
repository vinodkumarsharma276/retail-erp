import type { FastifyInstance } from 'fastify';
import { salesController } from './sales.controller.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission, requireAnyPermission } from '../../middleware/permissions.js';
import { shopScope } from '../../middleware/shop-scope.js';
import { requireInView } from '../../middleware/shop-view.js';
import { prisma } from '../../config/database.js';
import { validate } from '../../middleware/validate.js';
import { createSaleSchema, updateSaleSchema, recordFinancePaymentSchema, recordPendingPaymentSchema } from './sales.validation.js';

export async function saleRoutes(app: FastifyInstance) {
  const scoped = [authenticate, shopScope];
  /** One sale by ID: its shop must be one the user is looking at. */
  const saleInView = requireInView('Sale not found in this shop', (id, shopIds) =>
    prisma.saleRecord.count({ where: { id, shopId: { in: shopIds } } }));

  // List finance companies (any authenticated user)
  app.get('/finance-companies', { preHandler: [authenticate] }, salesController.listFinanceCompanies as any);

  // List sales (requires sales.list permission)
  app.get('/', { preHandler: [...scoped, requirePermission('sales.list')] }, salesController.list as any);

  // Create sale (requires at least one sales.create_* permission)
  // "Others" can create but sale form hides installment options from them
  app.post('/', {
    preHandler: [
      ...scoped,
      requireAnyPermission(
        'sales.create_full_payment',
        'sales.create_partial_with_promise',
        'sales.create_self_finance',
        'sales.create_company_finance',
      ),
      validate(createSaleSchema),
    ],
  }, salesController.create as any);

  // Get single sale detail (requires sales.detail permission)
  app.get('/:id', { preHandler: [...scoped, requirePermission('sales.detail'), saleInView] }, salesController.getById as any);

  // Update sale (requires sales.edit permission)
  app.put('/:id', {
    preHandler: [
      ...scoped,
      requirePermission('sales.edit'),
      saleInView,
      validate(updateSaleSchema),
    ],
  }, salesController.update as any);

  // Get installment schedule (requires sales.detail + sales.view_real)
  app.get('/:id/installments', {
    preHandler: [...scoped, requirePermission('sales.detail'), requirePermission('sales.view_real'), saleInView],
  }, salesController.getInstallments as any);

  // Get sale activity / audit log (requires sales.view_history — Owner-only by default)
  app.get('/:id/activity', {
    preHandler: [...scoped, requirePermission('sales.view_history'), saleInView],
  }, salesController.getActivity as any);

  // Record finance company payment (requires sales.record_company_finance_payment)
  app.put('/:id/finance-payment', {
    preHandler: [
      ...scoped,
      requirePermission('sales.record_company_finance_payment'),
      saleInView,
      validate(recordFinancePaymentSchema),
    ],
  }, salesController.recordFinancePayment as any);

  // Record pending payment (requires sales.mark_partial_settled)
  app.put('/:id/record-payment', {
    preHandler: [
      ...scoped,
      requirePermission('sales.mark_partial_settled'),
      saleInView,
      validate(recordPendingPaymentSchema),
    ],
  }, salesController.recordPendingPayment as any);

  // Pending-approval count — used by the badge on the "Approve" button
  // in the Sale list. Anyone with sales.list can read it; the button itself
  // needs sales.approve.
  app.get('/pending-approval/count', {
    preHandler: [...scoped, requirePermission('sales.list')],
  }, salesController.getPendingApprovalCount as any);

  // Approve a pending sale (requires sales.approve)
  app.post('/:id/approve', {
    preHandler: [...scoped, requirePermission('sales.approve'), saleInView],
  }, salesController.approveSale as any);
}
