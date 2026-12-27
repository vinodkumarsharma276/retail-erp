import type { FastifyInstance } from 'fastify';
import { prisma } from '../../config/database.js';
import { productsController } from './products.controller.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission, requireAnyPermission } from '../../middleware/permissions.js';
import { shopScope } from '../../middleware/shop-scope.js';
import { requireInView } from '../../middleware/shop-view.js';
import { validate } from '../../middleware/validate.js';
import { createProductSchema, updateProductSchema, enrichBatchSchema, refileModelSchema } from './products.validation.js';

const productInView = requireInView('Product not found in this shop', (id, shopIds) =>
  prisma.product.count({ where: { id, shopId: { in: shopIds } } }));

export async function productRoutes(app: FastifyInstance) {

  // List products (paginated, filtered, shop-scoped)
  app.get('/', { preHandler: [authenticate, shopScope, requireAnyPermission('products.list', 'transfers.initiate')] }, productsController.list as any);

  // List products grouped by (shop, category, brand, model, status) with qty
  app.get('/grouped', { preHandler: [authenticate, shopScope, requirePermission('products.list')] }, productsController.listGrouped as any);

  // Units per category, so the list can open on a category that has stock.
  app.get('/category-counts', { preHandler: [authenticate, shopScope, requirePermission('products.list')] }, productsController.categoryCounts as any);

  // Move every unit of one model to another category.
  app.post('/refile-model', {
    preHandler: [authenticate, shopScope, requirePermission('products.edit'), validate(refileModelSchema)],
  }, productsController.refileModel as any);

  // Global search across categories (shop-scoped)
  app.get('/search', { preHandler: [authenticate, shopScope, requireAnyPermission('products.list', 'sales.create_full_payment', 'sales.create_partial_with_promise', 'sales.create_self_finance', 'sales.create_company_finance')] }, productsController.globalSearch as any);

  // Fetch missing product details from the web for a whole import run.
  // A pass can take a minute or two, so the client asks for a few models at
  // a time and keeps calling until nothing is left.
  app.get('/enrich/batch/:batchId', {
    preHandler: [authenticate, shopScope, requirePermission('products.edit')],
  }, productsController.enrichBatchStatus as any);

  app.post('/enrich/batch/:batchId', {
    preHandler: [authenticate, shopScope, requirePermission('products.edit'), validate(enrichBatchSchema)],
  }, productsController.enrichBatch as any);

  // Create product (admin + accountant only)
  app.post('/', {
    preHandler: [authenticate, shopScope, requirePermission('products.create'), validate(createProductSchema)],
  }, productsController.create as any);

  // Get single product
  app.get('/:id', { preHandler: [authenticate, shopScope, requirePermission('products.detail'), productInView] }, productsController.getById as any);

  // Update product (admin + accountant only)
  app.put('/:id', {
    preHandler: [authenticate, shopScope, requirePermission('products.edit'), productInView, validate(updateProductSchema)],
  }, productsController.update as any);

  // Fetch missing specifications for one product from the web
  app.post('/:id/enrich', {
    preHandler: [authenticate, shopScope, requirePermission('products.edit'), productInView],
  }, productsController.enrich as any);

  // Get product audit trail / history
  app.get('/:id/history', { preHandler: [authenticate, shopScope, requirePermission('products.audit_trail'), productInView] }, productsController.getHistory as any);

  // Check if product can be sold
  app.get('/:id/can-sell', { preHandler: [authenticate, shopScope, requireAnyPermission('sales.create_full_payment', 'sales.create_partial_with_promise', 'sales.create_self_finance', 'sales.create_company_finance'), productInView] }, productsController.canSell as any);
}
