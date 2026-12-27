import type { FastifyRequest, FastifyReply } from 'fastify';
import { SaleError, salesService } from './sales.service.js';
import { sendSuccess, sendError, sendPaginated } from '../../utils/response.js';
import { parsePagination } from '../../utils/pagination.js';
import { getCurrentUserPermissions } from '../../middleware/permissions.js';
import { getTenantFeatureSnapshot } from '../../middleware/feature-gate.js';
import { FeatureKey } from '@retailerp/shared-types';

const SALE_TYPE_PERMISSION: Record<string, string> = {
  full_payment: 'sales.create_full_payment',
  partial_with_promise: 'sales.create_partial_with_promise',
  self_finance: 'sales.create_self_finance',
  company_finance: 'sales.create_company_finance',
};

function sendFailure(reply: FastifyReply, error: unknown, fallback: string) {
  if (error instanceof SaleError) return sendError(reply, error.message, error.status);
  return sendError(reply, error instanceof Error ? error.message : fallback, 500);
}

/** Without "see real sales", self-finance sales are only ever shown as their cash copy. */
const isRestrictedViewer = async (request: FastifyRequest) =>
  !(await getCurrentUserPermissions(request)).includes('sales.view_real');

export const salesController = {
  async list(
    request: FastifyRequest<{
      Querystring: {
        page?: string;
        pageSize?: string;
        dateFrom?: string;
        dateTo?: string;
        saleType?: string;
        customerSearch?: string;
        maxProfitPct?: string;
        minProfitPct?: string;
        approvalStatus?: 'pending' | 'approved';
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const { dateFrom, dateTo, saleType, customerSearch, maxProfitPct, minProfitPct, approvalStatus } = request.query;
      // shopFilter is set by the shopScope middleware. When `allShops`
      // is true (user picked "All Shops" in the header and has the
      // `shops.view_all` permission) we forward `shopIds` so the service
      // queries across every accessible shop.
      const { shopId, shopIds, allShops } = request.shopFilter!;
      // Without "see real sales" a user gets the restricted view: real records,
      // except self-finance sales, which show as their cash-sale copy.
      const restrictedViewer = await isRestrictedViewer(request);

      // Filtering by profit would tell the cost to someone who isn't shown it.
      const canSeeProfit = (await getCurrentUserPermissions(request)).includes('sales.section.profit');
      const parsePct = (v?: string) => {
        if (!canSeeProfit || v === undefined || v === '') return undefined;
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      };

      const { sales, totalItems } = await salesService.list(
        { shopId, shopIds: allShops ? shopIds : undefined },
        restrictedViewer,
        {
          page,
          pageSize,
          skip,
          take,
          dateFrom,
          dateTo,
          saleType,
          customerSearch,
          maxProfitPct: parsePct(maxProfitPct),
          minProfitPct: parsePct(minProfitPct),
          approvalStatus,
        },
      );

      return sendPaginated(reply, sales, { page, pageSize, totalItems });
    } catch (error) {
      return sendFailure(reply, error, 'Failed to fetch sales');
    }
  },

  async create(
    request: FastifyRequest<{
      Body: {
        productId: string;
        customerId: string;
        ledgerNumber: string;
        saleDate?: string;
        saleType: 'full_payment' | 'partial_with_promise' | 'self_finance' | 'company_finance';
        sellingPrice: number;
        discountAmount?: number;
        gstRate?: number;
        downPayment?: number;
        paymentMode: string;
        paymentBreakdown?: Array<{mode: string; amount: number}> | null;
        promiseDate?: string | null;
        interestRate?: number | null;
        fileCharge?: number | null;
        numInstallments?: number | null;
        guarantorId?: string | null;
        financeCompanyId?: string | null;
        financedAmount?: number | null;
        expectedPaymentDate?: string | null;
        notes?: string | null;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const shopId = request.shopFilter!.shopId;
      const userId = request.currentUser!.userId;

      const perms = await getCurrentUserPermissions(request);
      // The route accepts anyone who can create SOME sale; this sale type
      // needs its own permission (e.g. self-finance).
      const needed = SALE_TYPE_PERMISSION[request.body.saleType];
      if (!needed || !perms.includes(needed)) {
        return sendError(reply, `You can't record a ${request.body.saleType.replace(/_/g, ' ')} sale.`, 403);
      }
      // With the approval workflow on, sales by users without `sales.approve`
      // wait for review; with it off there is nothing to approve.
      const workflowOn = (await getTenantFeatureSnapshot(request.tenant!.id)).flags[FeatureKey.SALE_APPROVAL_WORKFLOW] === true;
      const autoApprove = !workflowOn || perms.includes('sales.approve');

      const sale = await salesService.create(shopId, request.body, userId, { autoApprove });
      return sendSuccess(reply, sale, 201);
    } catch (error) {
      return sendFailure(reply, error, 'Failed to create sale');
    }
  },

  async getById(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const restrictedViewer = await isRestrictedViewer(request);
      const sale = await salesService.getById(request.params.id, restrictedViewer);
      if (!sale) {
        return sendError(reply, 'Sale not found', 404);
      }
      return sendSuccess(reply, sale);
    } catch (error) {
      return sendFailure(reply, error, 'Failed to fetch sale');
    }
  },

  async update(
    request: FastifyRequest<{
      Params: { id: string };
      Body: {
        productId: string;
        customerId: string;
        ledgerNumber: string;
        saleDate?: string;
        saleType: 'full_payment' | 'partial_with_promise' | 'self_finance' | 'company_finance';
        sellingPrice: number;
        discountAmount?: number;
        gstRate?: number;
        downPayment?: number;
        paymentMode: string;
        paymentBreakdown?: Array<{mode: string; amount: number}> | null;
        promiseDate?: string | null;
        interestRate?: number | null;
        fileCharge?: number | null;
        numInstallments?: number | null;
        guarantorId?: string | null;
        financeCompanyId?: string | null;
        financedAmount?: number | null;
        expectedPaymentDate?: string | null;
        notes?: string | null;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const userId = request.currentUser!.userId;
      const sale = await salesService.update(request.params.id, request.body, userId);
      return sendSuccess(reply, sale);
    } catch (error) {
      return sendFailure(reply, error, 'Failed to update sale');
    }
  },

  async getInstallments(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const schedule = await salesService.getInstallments(request.params.id);
      if (schedule === null) {
        return sendError(reply, 'Sale not found', 404);
      }
      if (!schedule) {
        return sendError(reply, 'No installment schedule found for this sale', 404);
      }
      return sendSuccess(reply, schedule);
    } catch (error) {
      return sendFailure(reply, error, 'Failed to fetch installments');
    }
  },

  async getActivity(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const logs = await salesService.getActivity(request.params.id);
      if (logs === null) {
        return sendError(reply, 'Sale not found', 404);
      }
      return sendSuccess(reply, logs);
    } catch (error) {
      return sendFailure(reply, error, 'Failed to fetch activity');
    }
  },

  async recordFinancePayment(
    request: FastifyRequest<{
      Params: { id: string };
      Body: {
        financePaymentStatus: string;
        financePaymentReceivedDate?: string | null;
        financeReferenceNumber?: string | null;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const updated = await salesService.recordFinancePayment(
        request.params.id,
        request.body,
      );
      return sendSuccess(reply, updated);
    } catch (error) {
      return sendFailure(reply, error, 'Failed to record finance payment');
    }
  },

  async recordPendingPayment(
    request: FastifyRequest<{
      Params: { id: string };
      Body: {
        amount: number;
        paymentMode: string;
        paymentBreakdown?: Array<{mode: string; amount: number}> | null;
        notes?: string | null;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const updated = await salesService.recordPendingPayment(
        request.params.id,
        request.body,
      );
      return sendSuccess(reply, updated);
    } catch (error) {
      return sendFailure(reply, error, 'Failed to record payment');
    }
  },

  async listFinanceCompanies(
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    try {
      const companies = await salesService.listFinanceCompanies();
      return sendSuccess(reply, companies);
    } catch (error) {
      return sendFailure(reply, error, 'Failed to fetch finance companies');
    }
  },

  async getPendingApprovalCount(
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    try {
      const { shopId, shopIds, allShops } = request.shopFilter!;
      const count = await salesService.getPendingApprovalCount({
        shopId,
        shopIds: allShops ? shopIds : undefined,
      });
      return sendSuccess(reply, { count });
    } catch (error) {
      return sendFailure(reply, error, 'Failed to fetch pending count');
    }
  },

  async approveSale(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const userId = request.currentUser!.userId;
      const updated = await salesService.approveSale(request.params.id, userId);
      return sendSuccess(reply, (await isRestrictedViewer(request)) ? await salesService.getById(updated.id, true) : updated);
    } catch (error) {
      return sendFailure(reply, error, 'Failed to approve sale');
    }
  },
};
