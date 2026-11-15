import type { FastifyInstance } from 'fastify';
import { distributorsController } from './distributors.controller.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission } from '../../middleware/permissions.js';
import { shopScope } from '../../middleware/shop-scope.js';
import { validate } from '../../middleware/validate.js';
import { requireDistributorsInView } from './distributor-scope.js';
import {
  createDistributorSchema,
  updateDistributorSchema,
  lumpsumPaymentSchema,
  deleteDistributorsSchema,
  distributorImpactSchema,
  mergeDistributorsSchema,
  distributorImportSchema,
  checkDuplicatesSchema,
} from './distributors.validation.js';

export async function distributorRoutes(app: FastifyInstance) {

  // List distributors (paginated, searchable)
  app.get('/', { preHandler: [authenticate, shopScope, requirePermission('distributors.list')] }, distributorsController.list as any);

  // Create distributor
  app.post('/', {
    preHandler: [authenticate, shopScope, requirePermission('distributors.create'), validate(createDistributorSchema)],
  }, distributorsController.create as any);

  // Get single distributor
  app.get('/:id', { preHandler: [authenticate, shopScope, requirePermission('distributors.detail'), requireDistributorsInView] }, distributorsController.getById as any);

  // Update distributor
  app.put('/:id', {
    preHandler: [authenticate, shopScope, requirePermission('distributors.edit'), validate(updateDistributorSchema), requireDistributorsInView],
  }, distributorsController.update as any);

  // Delete distributors. One id or many arrive the same way, so the screen's
  // single-row delete and its tick-several-off delete share a route.
  app.post('/delete', {
    preHandler: [authenticate, shopScope, requirePermission('distributors.delete'), validate(deleteDistributorsSchema), requireDistributorsInView],
  }, distributorsController.remove as any);

  // Who among these suppliers is already on file. Read-only, and used by
  // both the add form and the import preview before anything is written.
  app.post('/check-duplicates', {
    bodyLimit: 5 * 1024 * 1024,
    preHandler: [authenticate, shopScope, requirePermission('distributors.create'), validate(checkDuplicatesSchema)],
  }, distributorsController.checkDuplicates as any);

  // Bulk import from a Tally creditors sheet: preview (nothing saved), then
  // commit. A few hundred suppliers run to a fair amount of JSON.
  app.post('/import/preview', {
    bodyLimit: 10 * 1024 * 1024,
    preHandler: [authenticate, shopScope, requirePermission('distributors.create'), validate(distributorImportSchema)],
  }, distributorsController.importPreview as any);

  app.post('/import', {
    bodyLimit: 10 * 1024 * 1024,
    preHandler: [authenticate, shopScope, requirePermission('distributors.create'), validate(distributorImportSchema)],
  }, distributorsController.importCommit as any);

  // What a delete would take with it, so the confirmation can name the
  // counts before anything happens rather than after.
  app.post('/deletion-impact', {
    preHandler: [authenticate, shopScope, requirePermission('distributors.delete'), validate(distributorImpactSchema), requireDistributorsInView],
  }, distributorsController.impact as any);

  // Fold duplicates into one supplier. Separate from plain delete: this one
  // moves purchases and stock rather than refusing to touch them.
  app.post('/merge', {
    preHandler: [authenticate, shopScope, requirePermission('distributors.merge'), validate(mergeDistributorsSchema), requireDistributorsInView],
  }, distributorsController.merge as any);

  // Get products from this distributor
  app.get('/:id/products', { preHandler: [authenticate, shopScope, requirePermission('distributors.detail'), requireDistributorsInView] }, distributorsController.getProducts as any);

  // Record lumpsum payment for this distributor. Shop-scoped: with one shop in the header only
  // that shop's bills are paid and any excess is kept as its advance; "All Shops" pays every shop.
  app.post('/:id/payments', {
    preHandler: [authenticate, shopScope, requirePermission('purchases.record_payment'), validate(lumpsumPaymentSchema), requireDistributorsInView],
  }, distributorsController.recordLumpsumPayment as any);

  // Get payment history for this distributor
  app.get('/:id/payments', { preHandler: [authenticate, shopScope, requirePermission('distributors.detail'), requireDistributorsInView] }, distributorsController.getPayments as any);

  // Clear the chosen suppliers' accounts in every shop the user can access: payments and advances
  // deleted, bills marked settled, so Total paid and Pending both go to 0. Owner-only by default.
  const clearing = {
    preHandler: [authenticate, shopScope, requirePermission('distributors.clear_payments'), validate(distributorImpactSchema), requireDistributorsInView],
  };
  app.post('/clear-payments/preview', clearing, distributorsController.clearPaymentsImpactMany as any);
  app.post('/clear-payments', clearing, distributorsController.clearPaymentsMany as any);
}
