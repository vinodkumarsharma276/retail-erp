import type { FastifyRequest, FastifyReply } from 'fastify';
import { prisma } from '../../config/database.js';
import { GoodsValueError, purchasesService, PurchaseInUseError } from './purchases.service.js';
import { purchaseImportService } from './purchases.import.js';
import { DraftError, purchaseImportDrafts } from './purchases.drafts.js';
import { itemClassifier } from './item-classifier.js';
import { checkInvoices, DuplicateInvoiceError } from './purchases.duplicates.js';
import { unbilledSeriesService } from './unbilled-series.js';
import type {
  ClassifyItemsRequest,
  CreateImportDraftRequest,
  PurchaseImportRequest,
  ForgetClassificationsRequest,
  LookupItemRequest,
  SaveClassificationsRequest,
} from '@retailerp/shared-types';
import { SupplierBusyError } from '../distributors/supplier-advances.js';
import { getCurrentUserPermissions } from '../../middleware/permissions.js';
import { shopsInView } from '../../middleware/shop-view.js';
import { sendSuccess, sendError, sendPaginated } from '../../utils/response.js';
import { parsePagination } from '../../utils/pagination.js';

/** Refuse a bill already on file, with the recorded one for the screen to show. */
const refuseDuplicate = (reply: FastifyReply, error: DuplicateInvoiceError) =>
  reply.status(409).send({ success: false, error: error.message, duplicate: error.existing });

export const purchasesController = {
  async list(
    request: FastifyRequest<{
      Querystring: {
        page?: string;
        pageSize?: string;
        distributorId?: string;
        dateFrom?: string;
        dateTo?: string;
        paymentStatus?: string;
        search?: string;
        source?: string;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const { distributorId, dateFrom, dateTo, paymentStatus, search, source } = request.query;

      const { purchases, totalItems } = await purchasesService.list(shopsInView(request.shopFilter!), {
        page,
        pageSize,
        skip,
        take,
        distributorId,
        dateFrom,
        dateTo,
        paymentStatus,
        source,
        search,
      });

      return sendPaginated(reply, purchases, { page, pageSize, totalItems });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch purchases';
      return sendError(reply, message, 500);
    }
  },

  async getById(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const purchase = await purchasesService.getById(request.params.id);
      if (!purchase) {
        return sendError(reply, 'Purchase not found', 404);
      }
      return sendSuccess(reply, purchase);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch purchase';
      return sendError(reply, message, 500);
    }
  },

  async checkInvoice(
    request: FastifyRequest<{
      Querystring: { distributorId?: string; invoiceNumber?: string; invoiceDate?: string };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const { distributorId, invoiceNumber, invoiceDate } = request.query;
      if (!invoiceNumber) {
        return sendError(reply, 'invoiceNumber is required', 400);
      }
      const [result] = await checkInvoices(prisma, shopsInView(request.shopFilter!), [
        { distributorId: distributorId || null, invoiceNumber, invoiceDate: invoiceDate ?? '', billed: true },
      ]);
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to check invoice';
      return sendError(reply, message, 500);
    }
  },

  /** POST /purchases/import/preview — check a mapped sheet; nothing is saved. */
  async importPreview(request: FastifyRequest<{ Body: PurchaseImportRequest }>, reply: FastifyReply) {
    try {
      if (request.shopFilter!.allShops) return sendError(reply, 'Switch to a single shop to import purchases', 400);
      const ctx = { tenantId: request.currentUser!.tenantId, shopId: request.shopFilter!.shopId };
      const draft = request.body.draftId ? await purchaseImportDrafts.load(request.body.draftId, ctx, request.body.billed !== false) : null;
      const preview = await purchaseImportService.preview(request.body, {
        ...ctx,
        skipKeys: draft ? new Set(draft.discardedKeys) : undefined,
      });
      // Each check saves the rows and answers it ran with, so nothing is lost.
      if (draft) await purchaseImportDrafts.recordPreview(draft, request.body, preview);
      return sendSuccess(reply, preview);
    } catch (error) {
      if (error instanceof DraftError) return sendError(reply, error.message, error.status);
      const message = error instanceof Error ? error.message : 'Failed to check the import';
      return sendError(reply, message, 500);
    }
  },

  /** POST /purchases/import — save every invoice that passed the check. */
  async importCommit(request: FastifyRequest<{ Body: PurchaseImportRequest }>, reply: FastifyReply) {
    try {
      if (request.shopFilter!.allShops) return sendError(reply, 'Switch to a single shop to import purchases', 400);
      const ctx = { tenantId: request.currentUser!.tenantId, shopId: request.shopFilter!.shopId };
      const draft = request.body.draftId ? await purchaseImportDrafts.load(request.body.draftId, ctx, request.body.billed !== false) : null;
      const body = draft ? { ...request.body, batchId: draft.batchId ?? undefined } : request.body;
      const result = await purchaseImportService.commit(body, {
        ...ctx,
        userId: request.currentUser!.userId,
        skipKeys: draft ? new Set([...draft.discardedKeys, ...Object.keys(draft.imported)]) : undefined,
      });
      if (draft) await purchaseImportDrafts.recordCommit(draft, body, result);
      return sendSuccess(reply, result, 201);
    } catch (error) {
      if (error instanceof DraftError) return sendError(reply, error.message, error.status);
      const message = error instanceof Error ? error.message : 'Failed to import purchases';
      return sendError(reply, message, 500);
    }
  },

  /** POST /purchases/import/drafts — keep a sheet as soon as it is read. */
  async createImportDraft(request: FastifyRequest<{ Body: CreateImportDraftRequest }>, reply: FastifyReply) {
    try {
      const draft = await purchaseImportDrafts.create(request.body, {
        ...request.shopFilter!,
        userId: request.currentUser!.userId,
      });
      return sendSuccess(reply, draft, 201);
    } catch (error) {
      if (error instanceof DraftError) return sendError(reply, error.message, error.status);
      return sendError(reply, error instanceof Error ? error.message : 'Failed to save the sheet', 500);
    }
  },

  /** GET /purchases/import/drafts/pending — invoices under review in the shops in view. */
  async pendingImports(request: FastifyRequest, reply: FastifyReply) {
    try {
      const held = await getCurrentUserPermissions(request);
      const kinds = [
        ...(held.includes('purchases.create') ? [true] : []),
        ...(held.includes('purchases.create_unbilled') ? [false] : []),
      ];
      return sendSuccess(reply, await purchaseImportDrafts.pending(request.shopFilter!, kinds));
    } catch (error) {
      return sendError(reply, error instanceof Error ? error.message : 'Failed to list imports under review', 500);
    }
  },

  /** GET /purchases/import/drafts/:id — a saved import, to carry on with. */
  async getImportDraft(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
    try {
      return sendSuccess(reply, await purchaseImportDrafts.load(request.params.id, request.shopFilter!));
    } catch (error) {
      if (error instanceof DraftError) return sendError(reply, error.message, error.status);
      return sendError(reply, error instanceof Error ? error.message : 'Failed to open the import', 500);
    }
  },

  /** POST /purchases/import/drafts/:id/discard-invoices — set invoices aside, or bring them back. */
  async discardDraftInvoices(
    request: FastifyRequest<{ Params: { id: string }; Body: { keys: string[]; discard: boolean } }>,
    reply: FastifyReply,
  ) {
    try {
      const draft = await purchaseImportDrafts.discardInvoices(
        request.params.id, request.body.keys, request.body.discard, request.shopFilter!,
      );
      return sendSuccess(reply, draft);
    } catch (error) {
      if (error instanceof DraftError) return sendError(reply, error.message, error.status);
      return sendError(reply, error instanceof Error ? error.message : 'Failed to update the import', 500);
    }
  },

  /** DELETE /purchases/import/drafts/:id — throw away an import under review. */
  async discardImportDraft(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) {
    try {
      await purchaseImportDrafts.discard(request.params.id, request.shopFilter!);
      return sendSuccess(reply, { discarded: true });
    } catch (error) {
      if (error instanceof DraftError) return sendError(reply, error.message, error.status);
      return sendError(reply, error instanceof Error ? error.message : 'Failed to discard the import', 500);
    }
  },

  /**
   * POST /purchases/import/classify — say what each item name on the sheet is.
   *
   * A purchase register names products in the shop own shorthand and has no
   * category, brand or colour column, so this runs before the preview.
   */
  async classifyItems(request: FastifyRequest<{ Body: ClassifyItemsRequest }>, reply: FastifyReply) {
    try {
      const result = await itemClassifier.classify(request.body, {
        tenantId: request.currentUser!.tenantId,
      });
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to identify the items';
      return sendError(reply, message, 500);
    }
  },

  /** POST /purchases/import/lookup — fetch one product’s details from the web. */
  async lookupItem(request: FastifyRequest<{ Body: LookupItemRequest }>, reply: FastifyReply) {
    try {
      const result = await itemClassifier.lookup(request.body, {
        tenantId: request.currentUser!.tenantId,
      });
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to look the product up';
      return sendError(reply, message, 500);
    }
  },

  /** PUT /purchases/import/classifications — keep a correction for later imports. */
  async saveClassifications(request: FastifyRequest<{ Body: SaveClassificationsRequest }>, reply: FastifyReply) {
    try {
      const result = await itemClassifier.save(request.body, {
        tenantId: request.currentUser!.tenantId,
      });
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to save the corrections';
      return sendError(reply, message, 500);
    }
  },

  /** DELETE /purchases/import/classifications — forget stored answers. */
  async forgetClassifications(request: FastifyRequest<{ Body: ForgetClassificationsRequest }>, reply: FastifyReply) {
    try {
      const result = await itemClassifier.forget(request.body, {
        tenantId: request.currentUser!.tenantId,
      });
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to forget those answers';
      return sendError(reply, message, 500);
    }
  },

  /**
   * GET /purchases/unbilled-series — product types bought without a bill,
   * each with the invoice number its next purchase would take.
   */
  async listUnbilledSeries(request: FastifyRequest, reply: FastifyReply) {
    try {
      return sendSuccess(reply, await unbilledSeriesService.list(request.currentUser!.tenantId));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load the numbering';
      return sendError(reply, message, 500);
    }
  },

  /**
   * GET /purchases/unbilled-types — what the "without a bill" picker offers:
   * each type bought that way, the kinds of goods filed under it, and the
   * invoice number its next purchase would take.
   */
  async listUnbilledTypes(request: FastifyRequest, reply: FastifyReply) {
    try {
      return sendSuccess(reply, await unbilledSeriesService.types(request.currentUser!.tenantId));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load the product types';
      return sendError(reply, message, 500);
    }
  },

  /** PUT /purchases/unbilled-series — set where a type’s numbering starts. */
  async startUnbilledSeries(
    request: FastifyRequest<{ Body: { categoryId: string; prefix: string; startNumber: number } }>,
    reply: FastifyReply,
  ) {
    try {
      const saved = await unbilledSeriesService.start(
        request.currentUser!.tenantId,
        request.body,
        request.currentUser!.userId,
      );
      return sendSuccess(reply, saved);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to save the numbering';
      return sendError(reply, message, 400);
    }
  },

  /** GET /purchases/import/batches — past import runs. */
  async importBatches(request: FastifyRequest<{ Querystring: { limit?: string } }>, reply: FastifyReply) {
    try {
      const batches = await purchaseImportService.listBatches(
        {
          tenantId: request.currentUser!.tenantId,
          shopIds: shopsInView(request.shopFilter!),
        },
        Number(request.query.limit) || 20,
      );
      return sendSuccess(reply, batches);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load the import history';
      return sendError(reply, message, 500);
    }
  },

  async create(
    request: FastifyRequest<{
      Body: {
        distributorId: string;
        invoiceNumber: string;
        invoiceDate: string;
        totalAmount: number;
        gstAmount?: number;
        discountAmount?: number;
        notes?: string | null;
        items: Array<{
          categoryId: string;
          brand: string;
          modelNumber: string;
          serialNumber?: string | null;
          mrp: number;
          sellingPrice?: number;
          purchasePrice: number;
          color?: string | null;
          weightKg?: number | null;
          warrantyMonths?: number | null;
          barcode?: string | null;
          dynamicAttributes?: Record<string, unknown>;
        }>;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      if (request.shopFilter!.allShops) {
        return sendError(reply, 'Switch to a single shop to record a purchase', 400);
      }
      const shopId = request.shopFilter!.shopId;
      const userId = request.currentUser!.userId;
      const tenantId = request.currentUser!.tenantId;

      const purchase = await purchasesService.create(shopId, tenantId, request.body, userId);
      return sendSuccess(reply, purchase, 201);
    } catch (error) {
      if (error instanceof DuplicateInvoiceError) return refuseDuplicate(reply, error);
      if (error instanceof GoodsValueError) return sendError(reply, error.message, 400);
      const message = error instanceof Error ? error.message : 'Failed to create purchase';
      if (message === 'Distributor not found') {
        return sendError(reply, message, 404);
      }
      if (message === 'One or more category IDs are invalid') {
        return sendError(reply, message, 400);
      }
      if (message.startsWith('Required attribute')) {
        return sendError(reply, message, 400);
      }
      if (message.includes('already exists')) {
        return sendError(reply, message, 409);
      }
      return sendError(reply, message, error instanceof SupplierBusyError ? 409 : 500);
    }
  },

  /**
   * POST /purchases/unbilled — a purchase with no supplier bill behind it.
   *
   * The response carries the invoice number the series handed out, because
   * the screen cannot know it until the purchase is saved.
   */
  async createUnbilled(
    request: FastifyRequest<{
      Body: {
        distributorId: string;
        seriesCategoryId: string;
        invoiceDate: string;
        notes?: string | null;
        items: Array<{
          categoryId: string;
          brand: string;
          modelNumber: string;
          serialNumber?: string | null;
          mrp?: number;
          sellingPrice?: number;
          purchasePrice: number;
          color?: string | null;
          warrantyMonths?: number | null;
          barcode?: string | null;
          dynamicAttributes?: Record<string, unknown>;
        }>;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      if (request.shopFilter!.allShops) {
        return sendError(reply, 'Switch to a single shop to record a purchase', 400);
      }
      const purchase = await purchasesService.createUnbilled(
        request.shopFilter!.shopId,
        request.currentUser!.tenantId,
        request.body,
        request.currentUser!.userId,
      );
      return sendSuccess(reply, purchase, 201);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to record the purchase';
      if (message === 'Distributor not found' || message === 'Product type not found') {
        return sendError(reply, message, 404);
      }
      if (message === 'One or more category IDs are invalid') {
        return sendError(reply, message, 400);
      }
      if (message.startsWith('Required attribute') || message.includes('no numbering yet')) {
        return sendError(reply, message, 400);
      }
      if (message.includes('already exists')) {
        return sendError(reply, message, 409);
      }
      return sendError(reply, message, error instanceof SupplierBusyError ? 409 : 500);
    }
  },

  async update(
    request: FastifyRequest<{
      Params: { id: string };
      Body: {
        invoiceNumber?: string;
        invoiceDate?: string;
        totalAmount?: number;
        gstAmount?: number;
        discountAmount?: number;
        notes?: string | null;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const updated = await purchasesService.update(request.params.id, request.body);
      if (!updated) {
        return sendError(reply, 'Purchase not found', 404);
      }
      return sendSuccess(reply, updated);
    } catch (error) {
      if (error instanceof DuplicateInvoiceError) return refuseDuplicate(reply, error);
      if (error instanceof GoodsValueError) return sendError(reply, error.message, 400);
      const message = error instanceof Error ? error.message : 'Failed to update purchase';
      if (message.includes('already exists')) {
        return sendError(reply, message, 409);
      }
      return sendError(reply, message, error instanceof SupplierBusyError ? 409 : 500);
    }
  },

  /** Delete one purchase, or a batch of them, with the units they brought in. */
  async remove(
    request: FastifyRequest<{ Body: { ids: string[] } }>,
    reply: FastifyReply,
  ) {
    try {
      const { shopId, shopIds } = request.shopFilter!;
      const result = await purchasesService.remove(request.body.ids, { shopId, shopIds });
      return sendSuccess(reply, result);
    } catch (error) {
      if (error instanceof PurchaseInUseError) {
        return sendError(reply, error.message, 409);
      }
      const message = error instanceof Error ? error.message : 'Failed to delete purchases';
      return sendError(reply, message, 400);
    }
  },

  async recordPayment(
    request: FastifyRequest<{
      Params: { id: string };
      Body: {
        amount: number;
        paymentMode: string;
        paymentDate: string;
        referenceNumber?: string | null;
        notes?: string | null;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const userId = request.currentUser!.userId;
      const result = await purchasesService.recordPayment(
        request.params.id,
        request.body,
        userId,
      );
      return sendSuccess(reply, result, 201);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to record payment';
      if (message === 'Purchase not found') {
        return sendError(reply, message, 404);
      }
      if (message.startsWith('This bill was settled') || error instanceof SupplierBusyError) {
        return sendError(reply, message, 409);
      }
      return sendError(reply, message, 500);
    }
  },
};
