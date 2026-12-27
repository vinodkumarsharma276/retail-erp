import type { FastifyInstance } from 'fastify';
import { expensesController } from './expenses.controller.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/permissions.js';
import { shopScope } from '../../middleware/shop-scope.js';
import { requireInView, requireSingleShop } from '../../middleware/shop-view.js';
import { prisma } from '../../config/database.js';
import { validate } from '../../middleware/validate.js';
import { createExpenseSchema, updateExpenseSchema } from './expenses.validation.js';

const inView = requireInView('Expense not found in this shop', (id, shopIds) =>
  prisma.expense.count({ where: { id, shopId: { in: shopIds } } }),
);

export async function expenseRoutes(app: FastifyInstance) {

  // List expenses (paginated, filtered, shop-scoped)
  app.get('/', { preHandler: [authenticate, shopScope, requirePermission('expenses.list')] }, expensesController.list as any);

  // Get expense summary (aggregated by category)
  app.get('/summary', { preHandler: [authenticate, shopScope, requirePermission('expenses.list')] }, expensesController.getSummary as any);

  // Create expense
  app.post('/', {
    preHandler: [authenticate, shopScope, requirePermission('expenses.create'), requireSingleShop('add the expense'), validate(createExpenseSchema)],
  }, expensesController.create as any);

  // Get single expense
  app.get('/:id', { preHandler: [authenticate, shopScope, requirePermission('expenses.detail'), inView] }, expensesController.getById as any);

  // Update expense
  app.put('/:id', {
    preHandler: [authenticate, shopScope, requirePermission('expenses.edit'), inView, validate(updateExpenseSchema)],
  }, expensesController.update as any);

  // Delete expense (admin only)
  app.delete('/:id', { preHandler: [authenticate, shopScope, requirePermission('expenses.delete'), inView] }, expensesController.delete as any);
}
