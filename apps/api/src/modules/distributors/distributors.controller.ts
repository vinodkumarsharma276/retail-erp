import type { FastifyRequest, FastifyReply } from 'fastify';
import {
  distributorsService,
  DistributorClashError,
  DistributorInUseError,
  DISTRIBUTOR_SORT_KEYS,
  type DistributorSortKey,
} from './distributors.service.js';
import {
  planDistributorImport,
  commitDistributorImport,
  DistributorImportBlocked,
} from './distributors.import.js';
import type { ParsedCreditor, CandidateDistributor } from '@retailerp/shared-utils';
import { sendSuccess, sendError, sendPaginated } from '../../utils/response.js';
import { parsePagination } from '../../utils/pagination.js';
import { prisma } from '../../config/database.js';
import { hiddenFieldsFor } from '../../middleware/field-access.js';
import { SupplierBusyError } from './supplier-advances.js';
import { CHOOSE_SHOP_MESSAGE, singleShop } from './distributor-scope.js';
import { shopsInView } from '../../middleware/shop-view.js';

export const distributorsController = {
  async list(
    request: FastifyRequest<{
      Querystring: {
        page?: string;
        pageSize?: string;
        search?: string;
        sortBy?: string;
        sortDir?: string;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const { search } = request.query;

      // An unknown sort is ignored rather than refused: a stale bookmark
      // should still show the list, just in the default order.
      const sortBy = DISTRIBUTOR_SORT_KEYS.includes(request.query.sortBy as DistributorSortKey)
        ? (request.query.sortBy as DistributorSortKey)
        : undefined;
      const sortDir = request.query.sortDir === 'asc' || request.query.sortDir === 'desc'
        ? request.query.sortDir
        : undefined;

      const { distributors, totalItems } = await distributorsService.list({
        page,
        pageSize,
        skip,
        take,
        search,
        sortBy,
        sortDir,
        shopIds: shopsInView(request.shopFilter!),
      });

      return sendPaginated(reply, distributors, { page, pageSize, totalItems });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch distributors';
      return sendError(reply, message, 500);
    }
  },

  async getById(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const distributor = await distributorsService.getById(
        request.params.id,
        request.shopFilter!.allShops ? undefined : request.shopFilter!.shopId,
      );
      if (!distributor) {
        return sendError(reply, 'Distributor not found', 404);
      }
      return sendSuccess(reply, distributor);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch distributor';
      return sendError(reply, message, 500);
    }
  },

  async create(
    request: FastifyRequest<{
      Body: {
        companyName: string;
        contactPerson: string;
        phone: string;
        altPhone?: string | null;
        email?: string | null;
        gstNumber?: string | null;
        panNumber?: string | null;
        addressLine1: string;
        addressLine2?: string | null;
        city: string;
        state: string;
        pincode: string;
        bankName?: string | null;
        bankAccountNumber?: string | null;
        bankIfsc?: string | null;
        bankBranch?: string | null;
        paymentTerms?: string | null;
        creditLimit?: number;
        categoryIds?: string[];
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const userId = request.currentUser!.userId;
      const tenantId = request.currentUser!.tenantId;
      const shopId = singleShop(request.shopFilter!);
      if (!shopId) return sendError(reply, CHOOSE_SHOP_MESSAGE, 400);
      const distributor = await distributorsService.create(request.body, userId, tenantId, shopId);
      return sendSuccess(reply, distributor, 201);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to create distributor';
      if (message === 'One or more category IDs are invalid') {
        return sendError(reply, message, 400);
      }
      if (error instanceof DistributorClashError || error instanceof SupplierBusyError) {
        return sendError(reply, message, 409);
      }
      return sendError(reply, message, 500);
    }
  },

  async update(
    request: FastifyRequest<{
      Params: { id: string };
      Body: {
        companyName?: string;
        contactPerson?: string;
        phone?: string;
        altPhone?: string | null;
        email?: string | null;
        gstNumber?: string | null;
        panNumber?: string | null;
        addressLine1?: string;
        addressLine2?: string | null;
        city?: string;
        state?: string;
        pincode?: string;
        bankName?: string | null;
        bankAccountNumber?: string | null;
        bankIfsc?: string | null;
        bankBranch?: string | null;
        paymentTerms?: string | null;
        creditLimit?: number;
        isActive?: boolean;
        categoryIds?: string[];
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      // A form cannot show what this person may not see, so whatever it sent for those fields is a
      // blank or a zero standing in for the real value.
      const body = { ...request.body };
      for (const field of (await hiddenFieldsFor(request)) ?? []) delete body[field as keyof typeof body];
      const updated = await distributorsService.update(request.params.id, body);
      if (!updated) {
        return sendError(reply, 'Distributor not found', 404);
      }
      return sendSuccess(reply, updated);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to update distributor';
      if (message === 'One or more category IDs are invalid') {
        return sendError(reply, message, 400);
      }
      if (error instanceof DistributorClashError || error instanceof SupplierBusyError) {
        return sendError(reply, message, 409);
      }
      return sendError(reply, message, 500);
    }
  },

  async getProducts(
    request: FastifyRequest<{
      Params: { id: string };
      Querystring: {
        page?: string;
        pageSize?: string;
        dateFrom?: string;
        dateTo?: string;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const { dateFrom, dateTo } = request.query;

      const result = await distributorsService.getProducts(request.params.id, {
        page,
        pageSize,
        skip,
        take,
        dateFrom,
        dateTo,
      });

      if (result === null) {
        return sendError(reply, 'Distributor not found', 404);
      }

      return sendPaginated(reply, result.products, { page, pageSize, totalItems: result.totalItems });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch distributor products';
      return sendError(reply, message, 500);
    }
  },

  async recordLumpsumPayment(
    request: FastifyRequest<{
      Params: { id: string };
      // Already normalised to tenders by `lumpsumPaymentSchema`.
      Body: {
        tenders: Array<{
          amount: number;
          paymentMode: string;
          referenceNumber?: string | null;
          notes?: string | null;
        }>;
        paymentDate: string;
        notes?: string;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const userId = request.currentUser!.userId;
      // One shop in the header: that shop's bills are paid and it holds any excess as an advance.
      // "All Shops" pays every shop's bills, and the supplier's own shop holds the excess.
      const sf = request.shopFilter;
      const single = sf && !sf.allShops ? sf.shopId : undefined;
      const result = await distributorsService.recordLumpsumPayment(
        request.params.id,
        request.body,
        userId,
        { shopId: single, advanceShopId: single ?? 'own' },
      );
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to record payment';
      if (message === 'Distributor not found') {
        return sendError(reply, message, 404);
      }
      if (error instanceof SupplierBusyError) {
        return sendError(reply, message, 409);
      }
      return sendError(reply, message, 500);
    }
  },

  /**
   * The shops a clear-payments request covers: every shop the user can access, whatever the header
   * shows — the suppliers' totals on screen are across all shops, and clearing has to bring them to 0.
   */
  async clearScope(request: FastifyRequest): Promise<string[]> {
    const { userId } = request.currentUser!;
    const shops = await prisma.userShop.findMany({
      where: { userId, shop: { isActive: true } },
      select: { shopId: true },
    });
    return shops.map((s) => s.shopId);
  },

  async clearPaymentsImpactMany(request: FastifyRequest<{ Body: { ids: string[] } }>, reply: FastifyReply) {
    const shops = await distributorsController.clearScope(request);
    // The tenant's other shops: balances there stay after clearing, and the preview says so.
    const outside = await prisma.shop.findMany({ where: { id: { notIn: shops } }, select: { id: true } });
    return sendSuccess(
      reply,
      await distributorsService.clearPaymentsImpactMany(request.body.ids, shops, outside.map((s) => s.id)),
    );
  },

  async clearPaymentsMany(request: FastifyRequest<{ Body: { ids: string[] } }>, reply: FastifyReply) {
    const shops = await distributorsController.clearScope(request);
    return sendSuccess(reply, await distributorsService.clearPaymentsMany(request.body.ids, shops, request.currentUser!.userId));
  },

  async getPayments(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const payments = await distributorsService.getPayments(request.params.id);
      if (payments === null) {
        return sendError(reply, 'Distributor not found', 404);
      }
      return sendSuccess(reply, payments);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch distributor payments';
      return sendError(reply, message, 500);
    }
  },

  /** Who among these suppliers the books already have. */
  async checkDuplicates(
    request: FastifyRequest<{ Body: { candidates: CandidateDistributor[] } }>,
    reply: FastifyReply,
  ) {
    try {
      const { candidates } = request.body;
      // A supplier being edited is checked in its own shop, so All Shops can be checked too.
      const editing = candidates.length === 1 ? candidates[0].excludeId : undefined;
      const shopId = singleShop(request.shopFilter!)
        ?? (editing && (await prisma.distributor.findFirst({
          where: { id: editing, shopId: { in: shopsInView(request.shopFilter!) } },
          select: { shopId: true },
        }))?.shopId);
      if (!shopId) return sendError(reply, CHOOSE_SHOP_MESSAGE, 400);
      const reports = await distributorsService.checkDuplicates(candidates, shopId);
      return sendSuccess(reply, reports);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to check for duplicates';
      return sendError(reply, message, 400);
    }
  },

  /** What a creditors sheet would do, without doing it. */
  async importPreview(
    request: FastifyRequest<{ Body: { rows: ParsedCreditor[] } }>,
    reply: FastifyReply,
  ) {
    try {
      const tenantId = request.currentUser!.tenantId;
      const shopId = singleShop(request.shopFilter!);
      if (!shopId) return sendError(reply, CHOOSE_SHOP_MESSAGE, 400);
      const preview = await planDistributorImport(request.body.rows, tenantId, shopId);
      return sendSuccess(reply, preview);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to read the sheet';
      return sendError(reply, message, 400);
    }
  },

  /** Write the sheet in. */
  async importCommit(
    request: FastifyRequest<{ Body: { rows: ParsedCreditor[] } }>,
    reply: FastifyReply,
  ) {
    try {
      const tenantId = request.currentUser!.tenantId;
      const userId = request.currentUser!.userId;
      const shopId = singleShop(request.shopFilter!);
      if (!shopId) return sendError(reply, CHOOSE_SHOP_MESSAGE, 400);
      const result = await commitDistributorImport(request.body.rows, tenantId, shopId, userId);
      return sendSuccess(reply, result);
    } catch (error) {
      if (error instanceof DistributorImportBlocked) {
        return sendError(reply, error.message, 409);
      }
      const message = error instanceof Error ? error.message : 'Failed to import suppliers';
      return sendError(reply, message, 400);
    }
  },

  /** What deleting these distributors would take with them. */
  async impact(
    request: FastifyRequest<{ Body: { ids: string[] } }>,
    reply: FastifyReply,
  ) {
    try {
      const result = await distributorsService.deletionImpact(request.body.ids);
      return sendSuccess(reply, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to read distributors';
      return sendError(reply, message, 400);
    }
  },

  /**
   * Delete one distributor, or a batch of them. With `cascade`, their
   * invoices and the stock those brought in go too.
   */
  async remove(
    request: FastifyRequest<{ Body: { ids: string[]; cascade?: boolean } }>,
    reply: FastifyReply,
  ) {
    try {
      const { ids, cascade } = request.body;
      const result = cascade
        ? await distributorsService.removeWithHistory(ids)
        : await distributorsService.remove(ids);
      return sendSuccess(reply, result);
    } catch (error) {
      if (error instanceof DistributorInUseError || error instanceof SupplierBusyError) {
        return sendError(reply, error.message, 409);
      }
      const message = error instanceof Error ? error.message : 'Failed to delete distributors';
      return sendError(reply, message, 400);
    }
  },

  /** Fold duplicate distributors into the one being kept. */
  async merge(
    request: FastifyRequest<{ Body: { sourceIds: string[]; targetId: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const { sourceIds, targetId } = request.body;
      const result = await distributorsService.merge(sourceIds, targetId);
      return sendSuccess(reply, result);
    } catch (error) {
      if (error instanceof DistributorInUseError || error instanceof SupplierBusyError) {
        return sendError(reply, error.message, 409);
      }
      const message = error instanceof Error ? error.message : 'Failed to merge distributors';
      return sendError(reply, message, 400);
    }
  },
};
