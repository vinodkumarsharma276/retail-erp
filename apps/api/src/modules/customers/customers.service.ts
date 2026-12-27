import { prisma, tenantStamped } from '../../config/database.js';
import type { Prisma } from '@prisma/client';
import type { ZodError } from 'zod';
import { accountSearchText } from '@retailerp/shared-utils';
import { generateCustomerCode, lastCustomerCode } from '../../utils/id-generator.js';
import { toPublicSales } from '../sales/sales.public-view.js';
import { createCustomerSchema, type CustomerUpdateInput } from './customers.validation.js';

/** A refusal the person can act on; `details` names the fields at fault. */
export class CustomerError extends Error {
  constructor(message: string, readonly statusCode: number, readonly details?: Array<{ field: string; message: string }>) {
    super(message);
  }
}

/** The refusal for values that fail `createCustomerSchema`, naming each field at fault. */
export function invalidCustomer(error: ZodError) {
  const details = error.issues.map((issue) => ({ field: issue.path.join('.'), message: issue.message }));
  return new CustomerError(details.map((d) => d.message).join('. '), 400, details);
}

const refuseField = (field: string, message: string) => new CustomerError(message, 400, [{ field, message }]);

/** The fields that differ from what is stored; blank and null are the same. */
function changedFields(data: CustomerUpdateInput, existing: Record<string, unknown>): CustomerUpdateInput {
  return Object.fromEntries(
    Object.entries(data).filter(([key, value]) => value !== undefined && (value ?? '') !== (existing[key] ?? '')),
  );
}

/** Refuses a guarantor who is, through their own guarantors, guaranteed by this customer. */
async function assertGuarantorAllowed(tx: Pick<Prisma.TransactionClient, 'customer'>, customerId: string, guarantorId: string) {
  if (guarantorId === customerId) throw refuseField('guarantorId', 'A customer cannot be their own guarantor');
  const seen = new Set<string>();
  let next: string | null = guarantorId;
  while (next && !seen.has(next)) {
    seen.add(next);
    const person: { guarantorId: string | null } | null = await tx.customer.findUnique({ where: { id: next }, select: { guarantorId: true } });
    if (!person && next === guarantorId) throw new CustomerError('Guarantor not found', 404);
    next = person?.guarantorId ?? null;
    if (next === customerId) {
      throw refuseField('guarantorId', 'This person is already guaranteed by this customer, so they cannot be the guarantor');
    }
  }
}

export const customersService = {
  /**
   * List customers for a shop (or all shops in All-Shops mode).
   * `scope.shopIds` is set when the user picks "All Shops" in the
   * header (gated by the `shops.view_all` permission).
   */
  async list(
    scope: { shopId: string; shopIds?: string[] },
    filters: {
      skip: number;
      take: number;
      page: number;
      pageSize: number;
      search?: string;
      zone?: string;
    },
  ) {
    const where: Prisma.CustomerWhereInput =
      scope.shopIds && scope.shopIds.length > 0
        ? { shopId: { in: scope.shopIds } }
        : { shopId: scope.shopId };

    if (filters.search) {
      where.OR = [
        { name: { contains: filters.search, mode: 'insensitive' } },
        { phone: { contains: filters.search, mode: 'insensitive' } },
        { customerCode: { contains: filters.search, mode: 'insensitive' } },
      ];
    }

    if (filters.zone) {
      where.zone = filters.zone;
    }

    const [customers, totalItems] = await Promise.all([
      prisma.customer.findMany({
        where,
        include: {
          guarantor: {
            select: { id: true, name: true, phone: true, customerCode: true },
          },
          creator: {
            select: { id: true, username: true, fullName: true },
          },
          shop: {
            select: { id: true, name: true, code: true },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: filters.skip,
        take: filters.take,
      }),
      prisma.customer.count({ where }),
    ]);

    return { customers, totalItems };
  },

  async search(query: string) {
    // Search across ALL shops — for sale form customer lookup (find repeat
    // customers). Matches any of: phone, name, customer code, OR a ledger
    // number from one of the customer's past sales (Ledger # is the manual
    // office-register number staff usually remember best).
    const customers = await prisma.customer.findMany({
      where: {
        OR: [
          { phone: { contains: query, mode: 'insensitive' } },
          { name: { contains: query, mode: 'insensitive' } },
          { customerCode: { contains: query, mode: 'insensitive' } },
          { saleRecords: { some: { ledgerNumber: { contains: query, mode: 'insensitive' } } } },
          // Account Number from the account register (Customer Searching): "BD 12", or odd shapes as written.
          { registerEntries: { some: { accountNumber: { contains: accountSearchText(query), mode: 'insensitive' } } } },
          { registerEntries: { some: { accountNumber: { contains: query.replace(/\s+/g, ''), mode: 'insensitive' } } } },
        ],
      },
      include: {
        shop: {
          select: { id: true, name: true, code: true },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });

    return customers;
  },

  /**
   * `withSales`: may see purchase history; without it the sales are left out.
   * `restrictedViewer`: no `sales.view_real`, so self-finance sales show as cash sales.
   */
  async getById(id: string, options: { withSales: boolean; restrictedViewer: boolean }) {
    const customer = await prisma.customer.findUnique({
      where: { id },
      include: {
        guarantor: {
          select: { id: true, name: true, phone: true, customerCode: true },
        },
        guaranteedCustomers: {
          select: { id: true, name: true, phone: true, customerCode: true },
        },
        shop: {
          select: { id: true, name: true, code: true },
        },
        creator: {
          select: { id: true, username: true, fullName: true },
        },
      },
    });
    if (!customer || !options.withSales) return customer;

    const sales = await prisma.saleRecord.findMany({
      where: { customerId: id },
      include: {
        product: { select: { id: true, brand: true, modelNumber: true, serialNumber: true } },
      },
      orderBy: { saleDate: 'desc' },
    });
    return { ...customer, saleRecords: options.restrictedViewer ? await toPublicSales(sales) : sales };
  },

  async create(shopId: string, data: {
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
  }, userId: string) {
    // Validate guarantor exists if provided
    if (data.guarantorId) {
      const guarantor = await prisma.customer.findUnique({
        where: { id: data.guarantorId },
      });
      if (!guarantor) {
        throw new Error('Guarantor not found');
      }
    }

    const customerCode = generateCustomerCode(await lastCustomerCode(prisma));

    const customer = await prisma.customer.create({
      data: tenantStamped<Prisma.CustomerUncheckedCreateInput>({
        customerCode,
        name: data.name,
        phone: data.phone,
        altPhone: data.altPhone ?? null,
        aadhaarNumber: data.aadhaarNumber ?? null,
        addressLine1: data.addressLine1 ?? null,
        addressLine2: data.addressLine2 ?? null,
        city: data.city ?? null,
        state: data.state ?? null,
        pincode: data.pincode ?? null,
        zone: data.zone ?? null,
        customerType: (data.customerType ?? 'individual') as any,
        businessName: data.businessName ?? null,
        gstNumber: data.gstNumber ?? null,
        isGuarantor: data.isGuarantor ?? false,
        guarantorId: data.guarantorId ?? null,
        dynamicAttributes: (data.dynamicAttributes ?? {}) as any,
        shopId,
        createdBy: userId,
      }),
      include: {
        guarantor: {
          select: { id: true, name: true, phone: true, customerCode: true },
        },
        shop: {
          select: { id: true, name: true, code: true },
        },
        creator: {
          select: { id: true, username: true, fullName: true },
        },
      },
    });

    return customer;
  },

  /** Saves the fields that changed, checking only those (see `updateCustomerSchema`). */
  async update(
    id: string,
    data: CustomerUpdateInput,
    allowed: { shop: (shopId: string) => Promise<boolean>; guarantor: boolean },
  ) {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.customer.findUnique({ where: { id } });
      if (!existing) throw new CustomerError('Customer not found', 404);
      if (!(await allowed.shop(existing.shopId))) {
        throw new CustomerError('This customer belongs to a shop you do not have access to', 403);
      }

      const changed = changedFields(data, existing);
      const guarantorChanged = 'guarantorId' in changed;
      if ((guarantorChanged || 'isGuarantor' in changed) && !allowed.guarantor) {
        throw new CustomerError('Missing permission: customers.view_guarantor_chain', 403);
      }

      const parsed = createCustomerSchema.partial().safeParse(changed);
      if (!parsed.success) throw invalidCustomer(parsed.error);

      if (parsed.data.guarantorId) {
        // One guarantor change at a time per tenant, or two together could close a loop.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`guarantor:${existing.tenantId}`}))`;
        await assertGuarantorAllowed(tx, id, parsed.data.guarantorId);
      }

      return tx.customer.update({
        where: { id },
        data: parsed.data as Prisma.CustomerUncheckedUpdateInput,
        include: {
          guarantor: {
            select: { id: true, name: true, phone: true, customerCode: true },
          },
          shop: {
            select: { id: true, name: true, code: true },
          },
          creator: {
            select: { id: true, username: true, fullName: true },
          },
        },
      });
    });
  },

  async getSales(customerId: string, restrictedViewer: boolean) {
    const customer = await prisma.customer.findUnique({
      where: { id: customerId },
    });
    if (!customer) {
      return null;
    }

    const sales = await prisma.saleRecord.findMany({
      where: { customerId },
      include: {
        product: {
          select: {
            id: true,
            brand: true,
            modelNumber: true,
            serialNumber: true,
            category: {
              select: { id: true, name: true, slug: true },
            },
          },
        },
        shop: {
          select: { id: true, name: true, code: true },
        },
        guarantor: {
          select: { id: true, name: true, phone: true, customerCode: true },
        },
        financeCompany: {
          select: { id: true, name: true, code: true },
        },
        installmentSchedule: {
          select: { id: true, status: true, numInstallments: true, emiAmount: true, totalPayable: true },
        },
      },
      orderBy: { saleDate: 'desc' },
    });

    return restrictedViewer ? toPublicSales(sales) : sales;
  },

  /**
   * Lifetime payment score, 0-100: how every EMI schedule this customer ever
   * had (all shops) was paid. Not the risk level shown on the customer and sale
   * screens - that one covers recent promises and payments and what is owed
   * now (`computeCustomerReliability`). The two can disagree.
   */
  async getInstallmentHistory(customerId: string, accounts: Prisma.InstallmentScheduleWhereInput = {}) {
    const customer = await prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer) return null;

    const schedules = await prisma.installmentSchedule.findMany({
      where: { ...accounts, sale: { customerId } },
      include: {
        sale: { select: { shopId: true, saleDate: true, totalAmount: true } },
        installments: {
          include: { payments: { orderBy: { paymentDate: 'asc' } } },
          orderBy: [{ installmentNumber: 'asc' }, { subSequence: 'asc' }],
        },
      },
    });

    let totalSchedules = 0;
    let completedOnTime = 0;
    let completedLate = 0;
    let active = 0;
    let totalInstallments = 0;
    let paidOnTime = 0;
    let paidLate = 0;
    let absorbed = 0;
    let reschedulesCreated = 0;
    let totalDelayDays = 0;
    let paidInstallmentsWithDelay = 0;
    let longestOverdueDays = 0;
    let lifetimeFinancedAmount = 0;
    let lifetimePaid = 0;

    const now = new Date();
    now.setHours(0, 0, 0, 0);

    for (const sch of schedules) {
      totalSchedules += 1;
      lifetimeFinancedAmount += Number(sch.totalPayable);

      let scheduleHadLate = false;
      let hasUnpaid = false;

      for (const inst of sch.installments) {
        totalInstallments += 1;
        lifetimePaid += Number(inst.amountPaid);

        // Sub-row creation is a reschedule event
        if (inst.parentInstallmentNumber != null) {
          reschedulesCreated += 1;
        }

        if (inst.isClosed) {
          absorbed += 1;
          continue;
        }

        const due = new Date(inst.dueDate);
        due.setHours(0, 0, 0, 0);

        if (inst.status === 'paid') {
          const lastPayment = inst.payments[inst.payments.length - 1];
          if (lastPayment) {
            const pd = new Date(lastPayment.paymentDate);
            pd.setHours(0, 0, 0, 0);
            const delay = Math.max(
              0,
              Math.floor((pd.getTime() - due.getTime()) / (1000 * 60 * 60 * 24)),
            );
            if (delay > 0) {
              paidLate += 1;
              scheduleHadLate = true;
              totalDelayDays += delay;
              paidInstallmentsWithDelay += 1;
            } else {
              paidOnTime += 1;
            }
          } else {
            paidOnTime += 1;
          }
        } else if (inst.status === 'rescheduled') {
          // primary row that was rescheduled — counted via sub creation above
        } else {
          hasUnpaid = true;
          const days = Math.max(
            0,
            Math.floor((now.getTime() - due.getTime()) / (1000 * 60 * 60 * 24)),
          );
          if (days > longestOverdueDays) longestOverdueDays = days;
        }
      }

      if (sch.status === 'active' || hasUnpaid) {
        active += 1;
      } else if (scheduleHadLate) {
        completedLate += 1;
      } else {
        completedOnTime += 1;
      }
    }

    const averageDelayDays =
      paidInstallmentsWithDelay > 0
        ? Math.round((totalDelayDays / paidInstallmentsWithDelay) * 10) / 10
        : 0;

    // Lifetime payment score: 0-100.
    //   Start at 100, subtract penalties.
    //   -3 per late payment, -10 per chain absorbed, -0.5 per avg delay day,
    //   -20 per active schedule with >30 day longest overdue.
    let score = 100;
    score -= paidLate * 3;
    score -= absorbed * 10;
    score -= averageDelayDays * 0.5;
    if (longestOverdueDays > 30 && active > 0) score -= 20;
    score = Math.max(0, Math.min(100, Math.round(score)));

    const lifetimePaymentRating: 'excellent' | 'good' | 'fair' | 'poor' =
      score >= 85 ? 'excellent' : score >= 70 ? 'good' : score >= 50 ? 'fair' : 'poor';

    return {
      customer: {
        id: customer.id,
        name: customer.name,
        customerCode: customer.customerCode,
      },
      totalSchedules,
      completedOnTime,
      completedLate,
      active,
      totalInstallments,
      paidOnTime,
      paidLate,
      absorbed,
      reschedulesCreated,
      averageDelayDays,
      longestOverdueDays,
      lifetimeFinancedAmount: Math.round(lifetimeFinancedAmount * 100) / 100,
      lifetimePaid: Math.round(lifetimePaid * 100) / 100,
      lifetimePaymentScore: score,
      lifetimePaymentRating,
    };
  },
};
