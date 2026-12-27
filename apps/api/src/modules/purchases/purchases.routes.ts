import type { FastifyInstance } from 'fastify';
import { prisma } from '../../config/database.js';
import { purchasesController } from './purchases.controller.js';
import { requireDraftPermission, requireSheetPermission } from './sheet-access.js';
import { authenticate } from '../../middleware/auth.js';
import { requirePermission, requireAnyPermission } from '../../middleware/permissions.js';
import { shopScope } from '../../middleware/shop-scope.js';
import { requireInView } from '../../middleware/shop-view.js';
import { validate } from '../../middleware/validate.js';
import {
  createPurchaseSchema,
  createUnbilledPurchaseSchema,
  updatePurchaseSchema,
  recordPaymentSchema,
  purchaseImportSchema,
  classifyItemsSchema,
  saveClassificationsSchema,
  lookupItemSchema,
  forgetClassificationsSchema,
  startSeriesSchema,
  deletePurchasesSchema,
  createImportDraftSchema,
  discardDraftInvoicesSchema,
} from './purchases.validation.js';

const purchaseInView = requireInView('Purchase not found in this shop', (id, shopIds) =>
  prisma.purchase.count({ where: { id, shopId: { in: shopIds } } }));

/** Work common to either kind of sheet, such as saying what its item names are. */
const mayImport = requireAnyPermission('purchases.create', 'purchases.create_unbilled');

export async function purchaseRoutes(app: FastifyInstance) {

  // List purchases (paginated, filtered, shop-scoped)
  app.get('/', { preHandler: [authenticate, shopScope, requirePermission('purchases.list')] }, purchasesController.list as any);

  // Check whether an invoice number already exists for a distributor
  app.get('/check-invoice', { preHandler: [authenticate, shopScope, requireAnyPermission('purchases.create', 'purchases.edit')] }, purchasesController.checkInvoice as any);

  // Create purchase with products (shop-scoped)
  app.post('/', {
    preHandler: [authenticate, shopScope, requirePermission('purchases.create'), validate(createPurchaseSchema)],
  }, purchasesController.create as any);

  // Bulk import from a spreadsheet: preview (nothing saved), then commit.
  // A year of Tally lines can run to several MB of JSON.
  app.post('/import/preview', {
    bodyLimit: 25 * 1024 * 1024,
    preHandler: [authenticate, shopScope, requireSheetPermission, validate(purchaseImportSchema)],
  }, purchasesController.importPreview as any);

  app.post('/import', {
    bodyLimit: 25 * 1024 * 1024,
    preHandler: [authenticate, shopScope, requireSheetPermission, validate(purchaseImportSchema)],
  }, purchasesController.importCommit as any);

  // Sheets kept under review until every invoice is imported or set aside.
  app.post('/import/drafts', {
    bodyLimit: 25 * 1024 * 1024,
    preHandler: [authenticate, shopScope, requireSheetPermission, validate(createImportDraftSchema)],
  }, purchasesController.createImportDraft as any);

  app.get('/import/drafts/pending', {
    preHandler: [authenticate, shopScope, mayImport],
  }, purchasesController.pendingImports as any);

  app.get('/import/drafts/:id', {
    preHandler: [authenticate, shopScope, requireDraftPermission],
  }, purchasesController.getImportDraft as any);

  app.post('/import/drafts/:id/discard-invoices', {
    preHandler: [authenticate, shopScope, requireDraftPermission, validate(discardDraftInvoicesSchema)],
  }, purchasesController.discardDraftInvoices as any);

  app.delete('/import/drafts/:id', {
    preHandler: [authenticate, shopScope, requireDraftPermission],
  }, purchasesController.discardImportDraft as any);

  // Identify the sheet item names before the preview, and keep corrections.
  app.post('/import/classify', {
    bodyLimit: 2 * 1024 * 1024,
    preHandler: [authenticate, mayImport, validate(classifyItemsSchema)],
  }, purchasesController.classifyItems as any);

  // Fetch one product’s details from the web, from the identify screen.
  app.post('/import/lookup', {
    preHandler: [authenticate, mayImport, validate(lookupItemSchema)],
  }, purchasesController.lookupItem as any);

  app.put('/import/classifications', {
    bodyLimit: 2 * 1024 * 1024,
    preHandler: [authenticate, mayImport, validate(saveClassificationsSchema)],
  }, purchasesController.saveClassifications as any);

  // Forget a stored answer, so the name is worked out again next run.
  app.delete('/import/classifications', {
    preHandler: [authenticate, mayImport, validate(forgetClassificationsSchema)],
  }, purchasesController.forgetClassifications as any);

  // A purchase with no supplier bill behind it. The invoice number is issued
  // from the product type's own series as it saves, so none is sent.
  app.post('/unbilled', {
    preHandler: [authenticate, shopScope, requirePermission('purchases.create_unbilled'), validate(createUnbilledPurchaseSchema)],
  }, purchasesController.createUnbilled as any);

  // What that screen's product-type picker offers.
  app.get('/unbilled-types', {
    preHandler: [authenticate, requirePermission('purchases.create_unbilled')],
  }, purchasesController.listUnbilledTypes as any);

  // The numbering the shop keeps for purchases made without a bill.
  app.get('/unbilled-series', {
    preHandler: [authenticate, requirePermission('purchases.create_unbilled')],
  }, purchasesController.listUnbilledSeries as any);

  app.put('/unbilled-series', {
    preHandler: [authenticate, requirePermission('purchases.create_unbilled'), validate(startSeriesSchema)],
  }, purchasesController.startUnbilledSeries as any);

  // Past import runs.
  app.get('/import/batches', {
    preHandler: [authenticate, shopScope, requirePermission('purchases.list')],
  }, purchasesController.importBatches as any);

  // Get single purchase detail
  app.get('/:id', { preHandler: [authenticate, shopScope, requirePermission('purchases.detail'), purchaseInView] }, purchasesController.getById as any);

  // Update purchase header
  app.put('/:id', {
    preHandler: [authenticate, shopScope, requirePermission('purchases.edit'), purchaseInView, validate(updatePurchaseSchema)],
  }, purchasesController.update as any);

  // Delete purchases. One id or many arrive the same way, so the screen's
  // single-row delete and its tick-several-off delete share a route.
  app.post('/delete', {
    preHandler: [authenticate, shopScope, requirePermission('purchases.delete'), validate(deletePurchasesSchema)],
  }, purchasesController.remove as any);

  // Record a payment for a purchase
  app.post('/:id/payments', {
    preHandler: [authenticate, shopScope, requirePermission('purchases.record_payment'), purchaseInView, validate(recordPaymentSchema)],
  }, purchasesController.recordPayment as any);
}
