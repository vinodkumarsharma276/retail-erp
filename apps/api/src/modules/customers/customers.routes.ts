import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { customersController } from './customers.controller.js';
import { authenticate } from '../../middleware/auth.js';
import { getCurrentUserPermissions, requirePermission, requireAnyPermission } from '../../middleware/permissions.js';
import { shopScope } from '../../middleware/shop-scope.js';
import { validate } from '../../middleware/validate.js';
import { sendError } from '../../utils/response.js';
import { invalidCustomer } from './customers.service.js';
import { createCustomerSchema, updateCustomerSchema } from './customers.validation.js';

/** Like `validate`, but the message says what is wrong: the sale screen shows only that. */
async function validateNewCustomer(request: FastifyRequest, reply: FastifyReply) {
  const parsed = createCustomerSchema.safeParse(request.body);
  if (!parsed.success) {
    const { message, details } = invalidCustomer(parsed.error);
    return reply.status(400).send({ success: false, error: message, details });
  }
  request.body = parsed.data;
}

/**
 * An installment summary gives away which "cash" sales are really EMI sales,
 * so it is refused to anyone who sees sales only in the restricted view.
 * Collectors, who have installment access and no sales access, keep it.
 */
async function refuseRestrictedSalesViewer(request: FastifyRequest, reply: FastifyReply) {
  const perms = await getCurrentUserPermissions(request);
  const seesSales = ['sales.list', 'sales.detail', 'sales.view_sanitized'].some((key) => perms.includes(key));
  if (seesSales && !perms.includes('sales.view_real')) {
    return sendError(reply, 'Missing permission: sales.view_real', 403);
  }
}

export async function customerRoutes(app: FastifyInstance) {

  // List customers (admin, accountant, others — shop-scoped)
  app.get('/', { preHandler: [authenticate, shopScope, requirePermission('customers.list')] }, customersController.list as any);

  // Quick search across ALL shops (any authenticated user)
  app.get('/search', { preHandler: [authenticate, requireAnyPermission('customers.list', 'customers.detail')] }, customersController.search as any);

  // Tenant-scoped installment reliability metrics.
  app.get('/:id/reliability', { preHandler: [authenticate, requirePermission('installments.detail'), refuseRestrictedSalesViewer] }, customersController.getReliability as any);

  // Create customer (admin, accountant, others — shop-scoped)
  app.post('/', {
    preHandler: [authenticate, shopScope, requirePermission('customers.create'), validateNewCustomer],
  }, customersController.create as any);

  // Get single customer detail (admin, accountant, others)
  app.get('/:id', { preHandler: [authenticate, shopScope, requirePermission('customers.detail')] }, customersController.getById as any);

  // Update customer (admin, accountant only)
  app.put('/:id', {
    preHandler: [authenticate, shopScope, requirePermission('customers.edit'), validate(updateCustomerSchema)],
  }, customersController.update as any);

  // Get customer's sales (admin, accountant only)
  app.get('/:id/sales', { preHandler: [authenticate, requirePermission('customers.view_purchase_history')] }, customersController.getSales as any);

  // Lifetime installment summary.
  app.get(
    '/:id/installment-history',
    { preHandler: [authenticate, requireAnyPermission('installments.list', 'sales.create_self_finance'), refuseRestrictedSalesViewer] },
    customersController.getInstallmentHistory as any,
  );
}
