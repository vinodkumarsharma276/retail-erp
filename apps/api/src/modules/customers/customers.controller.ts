import type { FastifyRequest, FastifyReply } from 'fastify';
import { CustomerError, customersService } from './customers.service.js';
import type { CustomerUpdateInput } from './customers.validation.js';
import { prisma } from '../../config/database.js';
import { computeCustomerReliability } from './customers.reliability.js';
import { assignedTo, hideOthersAccounts, onlyAssignedTo } from '../installments/installments.access.js';
import { mergeInstallmentSettings } from '../installments/installments.derivations.js';
import { sendSuccess, sendError, sendPaginated } from '../../utils/response.js';
import { parsePagination } from '../../utils/pagination.js';
import { getCurrentUserPermissions } from '../../middleware/permissions.js';
import { shopsInView } from '../../middleware/shop-view.js';

const isRestrictedViewer = async (request: FastifyRequest) =>
  !(await getCurrentUserPermissions(request)).includes('sales.view_real');

/**
 * Whether the user works in a customer's own shop. Customers are found and
 * opened across shops, so this isn't tied to the shop picked in the header;
 * someone who can't switch shops has only the one they are in.
 */
async function canUseShop(request: FastifyRequest, shopId: string) {
  if (!(await getCurrentUserPermissions(request)).includes('shop.switch')) {
    return shopsInView(request.shopFilter!).includes(shopId);
  }
  const { userId, tenantId } = request.currentUser!;
  return (await prisma.userShop.count({ where: { userId, shopId, tenantId, shop: { isActive: true } } })) > 0;
}

/**
 * The accounts an installment summary may cover: all of the customer's or, for a
 * collector, those assigned to them. Null when a collector has none of this
 * customer's, since an empty summary would read as "no risk".
 */
async function summaryAccounts(request: FastifyRequest, customerId: string) {
  const accounts = assignedTo(await onlyAssignedTo(request));
  if (!accounts.collectionAssigns) return accounts;
  return (await prisma.installmentSchedule.count({ where: { ...accounts, sale: { customerId } } })) > 0 ? accounts : null;
}
const NOT_ASSIGNED = 'No installment account of this customer is assigned to you';

export const customersController = {
  async list(
    request: FastifyRequest<{
      Querystring: {
        page?: string;
        pageSize?: string;
        search?: string;
        zone?: string;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const { page, pageSize, skip, take } = parsePagination(request.query);
      const { search, zone } = request.query;
      const { shopId, shopIds, allShops } = request.shopFilter!;

      const { customers, totalItems } = await customersService.list(
        { shopId, shopIds: allShops ? shopIds : undefined },
        {
          page,
          pageSize,
          skip,
          take,
          search,
          zone: zone || undefined,
        },
      );

      return sendPaginated(reply, customers, { page, pageSize, totalItems });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch customers';
      return sendError(reply, message, 500);
    }
  },

  async search(
    request: FastifyRequest<{
      Querystring: { query: string };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const { query } = request.query;

      if (!query || query.length < 2) {
        return sendError(reply, 'Search query must be at least 2 characters', 400);
      }

      const customers = await customersService.search(query);
      return sendSuccess(reply, customers);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to search customers';
      return sendError(reply, message, 500);
    }
  },

  async getById(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const perms = await getCurrentUserPermissions(request);
      const customer = await customersService.getById(request.params.id, {
        withSales: perms.includes('customers.view_purchase_history'),
        restrictedViewer: await isRestrictedViewer(request),
      });
      if (!customer) {
        return sendError(reply, 'Customer not found', 404);
      }
      const canEdit = perms.includes('customers.edit') && (await canUseShop(request, customer.shopId));
      return sendSuccess(reply, { ...customer, canEdit });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch customer';
      return sendError(reply, message, 500);
    }
  },

  async getReliability(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const accounts = await summaryAccounts(request, request.params.id);
      if (!accounts) return sendError(reply, NOT_ASSIGNED, 404);
      const settings = mergeInstallmentSettings(request.tenant?.settings);
      const metrics = await computeCustomerReliability(
        prisma,
        request.params.id,
        request.tenant!.id,
        settings.reliabilityWindowDays,
        accounts,
      );
      if (!metrics) return sendError(reply, 'Customer not found', 404);
      return sendSuccess(reply, metrics);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch reliability metrics';
      return sendError(reply, message, 500);
    }
  },

  async create(
    request: FastifyRequest<{
      Body: {
        name: string;
        phone: string;
        altPhone?: string | null;
        aadhaarNumber?: string | null;
        addressLine1?: string | null;
        addressLine2?: string | null;
        city?: string | null;
        state?: string | null;
        pincode?: string | null;
        zone?: string | null;
        customerType?: 'individual' | 'business';
        businessName?: string | null;
        gstNumber?: string | null;
        isGuarantor?: boolean;
        guarantorId?: string | null;
        dynamicAttributes?: Record<string, unknown>;
      };
    }>,
    reply: FastifyReply,
  ) {
    try {
      const shopId = request.shopFilter!.shopId;
      const userId = request.currentUser!.userId;

      const customer = await customersService.create(shopId, request.body, userId);
      return sendSuccess(reply, customer, 201);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to create customer';
      if (message === 'Guarantor not found') {
        return sendError(reply, message, 404);
      }
      return sendError(reply, message, 500);
    }
  },

  async update(
    request: FastifyRequest<{ Params: { id: string }; Body: CustomerUpdateInput }>,
    reply: FastifyReply,
  ) {
    try {
      const perms = await getCurrentUserPermissions(request);
      const updated = await customersService.update(request.params.id, request.body, {
        shop: (shopId) => canUseShop(request, shopId),
        guarantor: perms.includes('customers.view_guarantor_chain'),
      });
      return sendSuccess(reply, updated);
    } catch (error) {
      if (error instanceof CustomerError) {
        return reply.status(error.statusCode).send({ success: false, error: error.message, details: error.details });
      }
      const message = error instanceof Error ? error.message : 'Failed to update customer';
      return sendError(reply, message, 500);
    }
  },

  async getSales(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const sales = await customersService.getSales(request.params.id, await isRestrictedViewer(request));
      if (sales === null) {
        return sendError(reply, 'Customer not found', 404);
      }
      return sendSuccess(reply, await hideOthersAccounts<object>(request, sales));
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch customer sales';
      return sendError(reply, message, 500);
    }
  },

  async getInstallmentHistory(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) {
    try {
      const accounts = await summaryAccounts(request, request.params.id);
      if (!accounts) return sendError(reply, NOT_ASSIGNED, 404);
      const summary = await customersService.getInstallmentHistory(request.params.id, accounts);
      if (summary === null) {
        return sendError(reply, 'Customer not found', 404);
      }
      return sendSuccess(reply, summary);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Failed to fetch installment history';
      return sendError(reply, message, 500);
    }
  },
};
