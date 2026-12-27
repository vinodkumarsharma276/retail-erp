import { prisma } from '../../config/database.js';
import { getSaleForRestrictedViewer, listSalesForRestrictedViewer } from './sales.public-view.js';
import { Prisma } from '@prisma/client';
import { tenantContext } from '../../config/tenant-context.js';
import { nextSaleNumber } from '../../utils/id-generator.js';
import { calculateEMI, formatINR } from '@retailerp/shared-utils';

/** A request the sales rules refuse. The message is meant for the person who made it. */
export class SaleError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export interface SaleInput {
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
  /** Late penalty in ₹ per day per sale (not per EMI). Null/omitted = shop default. */
  penaltyPerDay?: number | null;
  fileCharge?: number | null;
  numInstallments?: number | null;
  guarantorId?: string | null;
  financeCompanyId?: string | null;
  financedAmount?: number | null;
  expectedPaymentDate?: string | null;
  notes?: string | null;
}

type Tx = Prisma.TransactionClient;

// Raw SQL is not limited to the tenant for us; outside a tenant (scripts) nothing else is either.
const inTenant = () => {
  const tenantId = tenantContext.currentTenantId();
  return tenantId ? Prisma.sql`AND tenant_id = ${tenantId}` : Prisma.empty;
};

/**
 * Take turns on a sale until the transaction ends. Its figures are read, worked
 * out and written back, so two people at the same moment would each start from
 * the same ones and the second would overwrite the first: read them only after this.
 */
const lockSale = (tx: Tx, saleId: string) =>
  tx.$queryRaw`SELECT id FROM sale_records WHERE id = ${saleId} ${inTenant()} FOR NO KEY UPDATE`;

/**
 * The same for a sale's EMI account, which an edit may replace. Always before
 * `lockSale`: recording an EMI payment takes the account first and the sale after,
 * and the other order would leave the two waiting for each other.
 */
const lockEmiAccount = (tx: Tx, saleId: string) =>
  tx.$queryRaw`SELECT id FROM installment_schedules WHERE sale_id = ${saleId} ${inTenant()} FOR UPDATE`;

type PaymentSplit = { mode: string; amount: number };

interface PaymentTerms {
  saleType: string;
  sellingPrice: number;
  downPayment: number;
  splits: PaymentSplit[];
}

const paise = (amount: unknown) => Math.round(Number(amount ?? 0) * 100);
const sameMoney = (a: unknown, b: unknown) => paise(a) === paise(b);
const sumOf = (splits: PaymentSplit[]) => splits.reduce((sum, s) => sum + Number(s.amount), 0);
const paidAtSale = (t: PaymentTerms) => (t.saleType === 'full_payment' ? t.sellingPrice : t.downPayment);

function assertSplitsAddUp(splits: PaymentSplit[], paid: number) {
  if (splits.length > 0 && !sameMoney(sumOf(splits), paid)) {
    throw new SaleError(`The payment modes add up to ${formatINR(sumOf(splits))}, but ${formatINR(paid)} is being paid. They must match.`);
  }
}

/**
 * The money taken at the sale must fit its price and its payment modes.
 * On an edit, figures left as they were are not questioned: collecting a
 * pending balance raises the down payment but not the first payment's split.
 */
function assertPaymentTerms(now: PaymentTerms, before?: PaymentTerms) {
  const priceUntouched =
    before?.saleType === now.saleType &&
    sameMoney(before.sellingPrice, now.sellingPrice) &&
    sameMoney(before.downPayment, now.downPayment);
  if (!priceUntouched) {
    if (paise(now.downPayment) > paise(now.sellingPrice)) {
      throw new SaleError('Down payment cannot be more than the selling price');
    }
    if (now.saleType === 'self_finance' && sameMoney(now.downPayment, now.sellingPrice)) {
      throw new SaleError('Down payment must be less than the selling price for an installment sale');
    }
  }
  const signature = (t: PaymentTerms) => JSON.stringify([paise(paidAtSale(t)), t.splits.map((s) => [s.mode, paise(s.amount)])]);
  if (!before || signature(before) !== signature(now)) assertSplitsAddUp(now.splits, paidAtSale(now));
}

export const salesService = {
  /**
   * Create a sale of any of the 4 types in one transaction, with its EMI
   * schedule and sanitized cash copy when it is self-finance.
   */
  async create(shopId: string, data: SaleInput, userId: string, options?: { autoApprove?: boolean }) {
    // 1. Validate product exists, is in_stock, belongs to this shop
    const product = await prisma.product.findUnique({
      where: { id: data.productId },
      include: {
        shop: { select: { id: true, code: true } },
        purchase: { select: { invoiceDate: true } },
      },
    });
    if (!product) {
      throw new SaleError('Product not found', 404);
    }
    if (product.shopId !== shopId) {
      throw new SaleError('Product does not belong to this shop');
    }
    if (product.status !== 'in_stock') {
      throw new SaleError('Product is not available for sale');
    }

    // 2. Validate customer exists
    const customer = await prisma.customer.findUnique({
      where: { id: data.customerId },
    });
    if (!customer) {
      throw new SaleError('Customer not found', 404);
    }

    // Validate guarantor if self_finance
    if (data.saleType === 'self_finance') {
      if (!data.guarantorId) {
        throw new SaleError('Guarantor is required for self-finance sales');
      }
      const guarantor = await prisma.customer.findUnique({
        where: { id: data.guarantorId },
      });
      if (!guarantor) {
        throw new SaleError('Guarantor not found', 404);
      }
      if (!data.numInstallments || data.numInstallments < 1) {
        throw new SaleError('Number of installments is required for self-finance sales');
      }
      if (data.interestRate === undefined || data.interestRate === null) {
        throw new SaleError('Interest rate is required for self-finance sales');
      }
    }

    // Validate finance company if company_finance
    if (data.saleType === 'company_finance') {
      if (!data.financeCompanyId) {
        throw new SaleError('Finance company is required for company-finance sales');
      }
      const financeCompany = await prisma.financeCompany.findUnique({
        where: { id: data.financeCompanyId },
      });
      if (!financeCompany) {
        throw new SaleError('Finance company not found', 404);
      }
    }

    assertPaymentTerms({
      saleType: data.saleType, sellingPrice: data.sellingPrice, downPayment: data.downPayment ?? 0, splits: data.paymentBreakdown ?? [],
    });

    // 3. Check the sale date
    const saleDate = data.saleDate ? new Date(data.saleDate) : new Date();
    const shopCode = product.shop.code.toUpperCase();

    // Sale date cannot be before the product's purchase invoice date, nor in the future.
    const today = new Date();
    today.setHours(23, 59, 59, 999);
    if (saleDate.getTime() > today.getTime()) {
      throw new SaleError('Sale date cannot be in the future');
    }
    if (product.purchase?.invoiceDate) {
      const invoiceDate = new Date(product.purchase.invoiceDate);
      invoiceDate.setHours(0, 0, 0, 0);
      const saleDay = new Date(saleDate);
      saleDay.setHours(0, 0, 0, 0);
      if (saleDay.getTime() < invoiceDate.getTime()) {
        throw new SaleError(
          `Sale date cannot be before the product's purchase invoice date (${invoiceDate.toISOString().slice(0, 10)})`,
        );
      }
    }

    // 4. Calculate financials
    const sellingPrice = data.sellingPrice;
    const discountAmount = data.discountAmount ?? 0;
    const gstRate = data.gstRate ?? 0;
    const downPayment = data.downPayment ?? 0;
    const fileCharge = data.fileCharge ?? 0;
    const interestRate = data.interestRate ?? 0;
    const numInstallments = data.numInstallments ?? 0;

    // Selling price is GST-inclusive. Extract GST via reverse calculation.
    const gstAmount = gstRate > 0 ? Math.round(sellingPrice * gstRate / (100 + gstRate)) : 0;
    const netAmount = sellingPrice - gstAmount; // Pre-tax base price
    const totalAmount = sellingPrice; // SP is already GST-inclusive

    // Snapshot DP and calculate input GST (ITC) from purchase price
    const purchasePrice = Number(product.purchasePrice);
    const purchaseGstAmount = gstRate > 0 ? Math.round(purchasePrice * gstRate / (100 + gstRate)) : 0;

    // For self_finance: use calculateEMI to compute financing details
    let totalFinancedAmount: number | null = null;
    let emiAmount: number | null = null;
    let emiResult: ReturnType<typeof calculateEMI> | null = null;
    let effectiveMonthlyRate: number | null = null;

    if (data.saleType === 'self_finance') {
      emiResult = calculateEMI({
        sellingPrice, // SP is already GST-inclusive
        downPayment,
        interestRate,
        fileCharge,
        numInstallments,
        startDate: saleDate,
      });
      totalFinancedAmount = emiResult.totalPayable;
      emiAmount = emiResult.emiAmount;
      // Effective monthly rate blends the interest % per month with the file
      // charge spread across the tenure: interest + (fileCharge / principal / months) × 100.
      const principal = sellingPrice - downPayment;
      if (principal > 0 && numInstallments > 0) {
        effectiveMonthlyRate =
          Math.round(
            (interestRate + (fileCharge / principal / numInstallments) * 100) * 1000,
          ) / 1000;
      } else {
        effectiveMonthlyRate = interestRate;
      }
    }

    // Balance still owed on the sale itself. An EMI sale's balance lives on its EMIs, so it stays 0.
    let pendingAmount = 0;
    if (data.saleType === 'partial_with_promise') {
      pendingAmount = totalAmount - downPayment;
    }

    // For company_finance
    const financedAmount = data.saleType === 'company_finance' ? (data.financedAmount ?? totalAmount - downPayment) : null;
    const expectedPaymentDate = data.saleType === 'company_finance'
      ? (data.expectedPaymentDate ? new Date(data.expectedPaymentDate) : (() => { const d = new Date(); d.setDate(d.getDate() + 1); return d; })())
      : null;

    // 5-9. Create everything in a transaction. Wrapped in a retry loop to
    // survive the rare race where two concurrent sale-creates compute the
    // same `saleNumber` before either has committed —
    // Postgres' default Read Committed isolation does not lock unread rows.
    // On P2002 (`sale_number` unique conflict) we re-read and try again
    // up to a small bound; any other error bubbles up unchanged.
    let result: Awaited<ReturnType<typeof prisma.saleRecord.create>> | null = null;
    let attempt = 0;
    const MAX_ATTEMPTS = 5;
    while (result === null) {
      try {
        result = await prisma.$transaction(async (tx) => {
      const saleNumber = await nextSaleNumber(tx, shopCode, saleDate);

      // 5. Create SaleRecord
      // Tenant is taken from the product being sold — the one row here that is
      // guaranteed to belong to the right tenant. Every write below uses it.
      const tenantId = product.tenantId;

      const saleRecord = await tx.saleRecord.create({
        data: {
          tenantId,
          saleNumber,
          ledgerNumber: data.ledgerNumber,
          shopId,
          productId: data.productId,
          customerId: data.customerId,
          saleDate,
          saleType: data.saleType as any,
          mrp: Number(product.mrp),
          sellingPrice,
          discountAmount,
          netAmount,
          gstRate,
          gstAmount,
          purchasePrice,
          purchaseGstAmount,
          totalAmount,
          downPayment,
          paymentMode: data.paymentMode as any,
          // Prisma rejects a bare `null` for a JSON column at runtime, so a
          // sale without a split payment omits the field instead.
          paymentBreakdown: data.paymentBreakdown ?? undefined,
          // Partial with promise
          promiseDate: data.saleType === 'partial_with_promise' && data.promiseDate
            ? new Date(data.promiseDate)
            : null,
          pendingAmount,
          // Self finance
          interestRate: data.saleType === 'self_finance' ? interestRate : null,
          penaltyPerDay: data.saleType === 'self_finance' ? (data.penaltyPerDay ?? null) : null,
          fileCharge: data.saleType === 'self_finance' ? fileCharge : 0,
          effectiveMonthlyRate,
          totalFinancedAmount,
          numInstallments: data.saleType === 'self_finance' ? numInstallments : null,
          emiAmount,
          guarantorId: data.saleType === 'self_finance' ? data.guarantorId : null,
          // Company finance
          financeCompanyId: data.saleType === 'company_finance' ? data.financeCompanyId : null,
          financedAmount,
          expectedPaymentDate,
          financePaymentStatus: data.saleType === 'company_finance' ? 'pending' as any : null,
          financePaymentReceivedDate: null,
          financeReferenceNumber: null,
          // Completion — full_payment sales are complete at creation; other
          // types transition to completed when their money flow settles.
          completedAt:
            data.saleType === 'full_payment' || (data.saleType === 'partial_with_promise' && pendingAmount <= 0) ? new Date() : null,
          // Approval — sales created by users with `sales.approve` are
          // auto-approved; others land in 'pending' until reviewed.
          approvalStatus: options?.autoApprove ? 'approved' : 'pending' as any,
          approvedById: options?.autoApprove ? userId : null,
          approvedAt: options?.autoApprove ? new Date() : null,
          // Metadata
          notes: data.notes ?? null,
          createdBy: userId,
        },
      });

      // 6. Self-finance only: a sanitized copy recorded as a cash sale, for
      // users who must not see the shop's own EMI sales (no sales.view_real).
      // Cash, part-payment and NBFC sales are legitimate as they are and have
      // a single record. Same id as SaleRecord.
      if (data.saleType === 'self_finance') await tx.saleRecordSanitized.create({
        data: {
          tenantId,
          id: saleRecord.id,
          saleNumber,
          ledgerNumber: data.ledgerNumber,
          shopId,
          productId: data.productId,
          customerId: data.customerId,
          saleDate,
          saleType: 'full_payment',
          sellingPrice,
          totalAmount,
          paymentMode: 'cash',
          createdBy: userId,
        },
      });

      // 7. Update Product status to 'sold'
      await tx.product.update({
        where: { id: data.productId },
        data: { status: 'sold' },
      });

      // 8. Create ProductAuditTrail entry
      await tx.productAuditTrail.create({
        data: {
          tenantId,
          productId: data.productId,
          eventType: 'sold',
          toShopId: shopId,
          referenceId: saleRecord.id,
          referenceType: 'sale',
          performedBy: userId,
          notes: `Sold to ${customer.name} (${customer.customerCode}), Sale: ${saleNumber}`,
        },
      });

      // 9. If self_finance: Create InstallmentSchedule + individual Installment records
      if (data.saleType === 'self_finance' && emiResult) {
        const schedule = await tx.installmentSchedule.create({
          data: {
            tenantId,
            saleId: saleRecord.id,
            totalPrincipal: emiResult.principal,
            totalInterest: emiResult.totalInterest,
            fileCharge: emiResult.fileCharge,
            totalPayable: emiResult.totalPayable,
            numInstallments: emiResult.schedule.length,
            emiAmount: emiResult.emiAmount,
            startDate: new Date(emiResult.schedule[0].dueDate),
            status: 'active',
          },
        });

        // Create individual installment records
        for (const inst of emiResult.schedule) {
          await tx.installment.create({
            data: {
              tenantId,
              scheduleId: schedule.id,
              installmentNumber: inst.installmentNumber,
              dueDate: new Date(inst.dueDate),
              amountDue: inst.amount,
              plannedAmount: inst.amount,
              amountPaid: 0,
              remainingAmount: inst.amount,
              status: 'upcoming',
              isRescheduled: false,
            },
          });
        }
      }

      return saleRecord;
    });
      } catch (e: any) {
        // Retry only on the specific sale_number unique conflict; everything
        // else is a real error. The unique target may come back as either
        // an array of column names or a string depending on Prisma version.
        const target = e?.meta?.target;
        const conflictsOnSaleNumber =
          (Array.isArray(target) && target.includes('sale_number')) ||
          (typeof target === 'string' && target.includes('sale_number'));
        if (e?.code === 'P2002' && conflictsOnSaleNumber && attempt < MAX_ATTEMPTS) {
          attempt++;
          continue;
        }
        throw e;
      }
    }

    // 10. Return the created sale with all relations
    const fullSale = await prisma.saleRecord.findUnique({
      where: { id: result.id },
      include: {
        product: {
          select: {
            id: true,
            brand: true,
            modelNumber: true,
            serialNumber: true,
            category: { select: { id: true, name: true, slug: true, hsnCode: true } },
          },
        },
        customer: {
          select: { id: true, name: true, phone: true, customerCode: true },
        },
        guarantor: {
          select: { id: true, name: true, phone: true, customerCode: true },
        },
        financeCompany: {
          select: { id: true, name: true, code: true },
        },
        shop: {
          select: { id: true, name: true, code: true },
        },
        creator: {
          select: { id: true, username: true, fullName: true },
        },
        installmentSchedule: {
          include: {
            installments: {
              orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }],
            },
          },
        },
      },
    });

    return fullSale;
  },

  /**
   * Update an existing sale; its product cannot change. Whatever the edit
   * doesn't touch is kept: the EMI schedule is rebuilt only when the terms
   * behind it change (refused once anything has been collected on it), and a
   * finance company's receipt is reset only when what it owes changes.
   *
   * `expectedUpdatedAt` is the version of the sale the editor started from. An
   * edit sends every figure, so one based on an older version would put back
   * what has been collected since; it is refused instead.
   */
  async update(
    saleId: string,
    data: SaleInput & { expectedUpdatedAt: string },
    userId: string,
    mayRecord: (saleType: SaleInput['saleType']) => boolean,
  ) {
    await prisma.$transaction(async (tx) => {
      await lockEmiAccount(tx, saleId);
      await lockSale(tx, saleId);

      // Load existing sale
      const existing = await tx.saleRecord.findUnique({
        where: { id: saleId },
        include: {
          product: { include: { purchase: { select: { invoiceDate: true } } } },
          installmentSchedule: { include: { installments: { select: { id: true } } } },
        },
      });
      if (!existing) {
        throw new SaleError('Sale not found', 404);
      }
      if (existing.updatedAt.getTime() !== new Date(data.expectedUpdatedAt).getTime()) {
        throw new SaleError('Someone changed this sale after you opened it. Reload the page to see the latest figures, then make your change again.', 409);
      }
      if (existing.productId !== data.productId) {
        throw new SaleError('Product cannot be changed when editing a sale');
      }
      const saleTypeChanged = existing.saleType !== data.saleType;
      if (saleTypeChanged && !mayRecord(data.saleType)) {
        throw new SaleError(`You can't record a ${data.saleType.replace(/_/g, ' ')} sale.`, 403);
      }

      assertPaymentTerms(
        { saleType: data.saleType, sellingPrice: data.sellingPrice, downPayment: data.downPayment ?? 0, splits: data.paymentBreakdown ?? [] },
        {
          saleType: existing.saleType,
          sellingPrice: Number(existing.sellingPrice),
          downPayment: Number(existing.downPayment),
          splits: (existing.paymentBreakdown as PaymentSplit[] | null) ?? [],
        },
      );

      // Validate customer exists
      const customer = await tx.customer.findUnique({ where: { id: data.customerId } });
      if (!customer) {
        throw new SaleError('Customer not found', 404);
      }

      // Validate guarantor / finance company by saleType
      if (data.saleType === 'self_finance') {
        if (!data.guarantorId) throw new SaleError('Guarantor is required for self-finance sales');
        const g = await tx.customer.findUnique({ where: { id: data.guarantorId } });
        if (!g) throw new SaleError('Guarantor not found', 404);
        if (!data.numInstallments || data.numInstallments < 1) {
          throw new SaleError('Number of installments is required for self-finance sales');
        }
        if (data.interestRate === undefined || data.interestRate === null) {
          throw new SaleError('Interest rate is required for self-finance sales');
        }
      }
      if (data.saleType === 'company_finance') {
        if (!data.financeCompanyId) throw new SaleError('Finance company is required for company-finance sales');
        const fc = await tx.financeCompany.findUnique({ where: { id: data.financeCompanyId } });
        if (!fc) throw new SaleError('Finance company not found', 404);
      }

      // Validate sale date
      const saleDate = data.saleDate ? new Date(data.saleDate) : existing.saleDate;
      const today = new Date();
      today.setHours(23, 59, 59, 999);
      if (saleDate.getTime() > today.getTime()) {
        throw new SaleError('Sale date cannot be in the future');
      }
      if (existing.product.purchase?.invoiceDate) {
        const invoiceDate = new Date(existing.product.purchase.invoiceDate);
        invoiceDate.setHours(0, 0, 0, 0);
        const saleDay = new Date(saleDate);
        saleDay.setHours(0, 0, 0, 0);
        if (saleDay.getTime() < invoiceDate.getTime()) {
          throw new SaleError(
            `Sale date cannot be before the product's purchase invoice date (${invoiceDate.toISOString().slice(0, 10)})`,
          );
        }
      }

      // Recalculate financials
      const sellingPrice = data.sellingPrice;
      const discountAmount = data.discountAmount ?? 0;
      const gstRate = data.gstRate ?? 0;
      const downPayment = data.downPayment ?? 0;
      const fileCharge = data.fileCharge ?? 0;
      const interestRate = data.interestRate ?? 0;
      const numInstallments = data.numInstallments ?? 0;

      const gstAmount = gstRate > 0 ? Math.round(sellingPrice * gstRate / (100 + gstRate)) : 0;
      const netAmount = sellingPrice - gstAmount;
      const totalAmount = sellingPrice;

      const purchasePrice = Number(existing.product.purchasePrice);
      const purchaseGstAmount = gstRate > 0 ? Math.round(purchasePrice * gstRate / (100 + gstRate)) : 0;

      let totalFinancedAmount: number | null = null;
      let emiAmount: number | null = null;
      let emiResult: ReturnType<typeof calculateEMI> | null = null;
      let effectiveMonthlyRate: number | null = null;

      if (data.saleType === 'self_finance') {
        emiResult = calculateEMI({
          sellingPrice,
          downPayment,
          interestRate,
          fileCharge,
          numInstallments,
          startDate: saleDate,
        });
        totalFinancedAmount = emiResult.totalPayable;
        emiAmount = emiResult.emiAmount;
        const principal = sellingPrice - downPayment;
        if (principal > 0 && numInstallments > 0) {
          effectiveMonthlyRate =
            Math.round(
              (interestRate + (fileCharge / principal / numInstallments) * 100) * 1000,
            ) / 1000;
        } else {
          effectiveMonthlyRate = interestRate;
        }
      }

      let pendingAmount = 0;
      if (data.saleType === 'partial_with_promise') {
        pendingAmount = totalAmount - downPayment;
      }

      const financedAmount = data.saleType === 'company_finance'
        ? (data.financedAmount ?? totalAmount - downPayment)
        : null;
      const expectedPaymentDate = data.saleType === 'company_finance'
        ? (data.expectedPaymentDate ? new Date(data.expectedPaymentDate) : (() => { const d = new Date(); d.setDate(d.getDate() + 1); return d; })())
        : null;

      /*
       * Rebuild the EMI schedule ONLY when the terms that produce it change.
       *
       * The old code tore down and rebuilt the schedule on every edit — which
       * deleted every payment already collected. Fixing a ledger number, or
       * changing the late-penalty rate, silently wiped the customer's history.
       */
      const existingDay = existing.saleDate.toISOString().slice(0, 10);
      const scheduleTermsChanged =
        existing.saleType !== data.saleType ||
        (data.saleType === 'self_finance' &&
          (!sameMoney(existing.sellingPrice, sellingPrice) ||
            !sameMoney(existing.downPayment, downPayment) ||
            !sameMoney(existing.interestRate, interestRate) ||
            !sameMoney(existing.fileCharge, fileCharge) ||
            existing.numInstallments !== numInstallments ||
            (data.saleDate !== undefined && data.saleDate.slice(0, 10) !== existingDay)));

      const rebuildSchedule = !existing.installmentSchedule || scheduleTermsChanged;

      // The finance company still owes the same money, so what it has paid stands.
      const sameReceivable =
        existing.saleType === 'company_finance' &&
        data.saleType === 'company_finance' &&
        existing.financeCompanyId === data.financeCompanyId &&
        sameMoney(existing.financedAmount, financedAmount);

      let completedAt: Date | null;
      if (data.saleType === 'full_payment' || (data.saleType === 'partial_with_promise' && pendingAmount <= 0)) {
        completedAt = existing.completedAt ?? new Date();
      } else if (data.saleType === 'company_finance') {
        completedAt = sameReceivable ? existing.completedAt : null;
      } else {
        completedAt = rebuildSchedule ? null : existing.completedAt;
      }

      // Once money has moved on the account, its terms are fixed. The edit may
      // still change details (ledger number, notes, penalty rate…) — just not
      // anything that would regenerate the EMIs.
      if (existing.installmentSchedule && scheduleTermsChanged) {
        const scheduleId = existing.installmentSchedule.id;
        const installmentIds = existing.installmentSchedule.installments.map((i) => i.id);
        const [payments, penalties, deductions, promises] = await Promise.all([
          tx.installmentPayment.count({ where: { installmentId: { in: installmentIds } } }),
          tx.installmentInterestApplication.count({ where: { scheduleId } }),
          tx.installmentRebate.count({ where: { scheduleId } }),
          tx.installmentPromise.count({ where: { scheduleId } }),
        ]);
        if (payments + penalties + deductions + promises > 0) {
          throw new SaleError(
            'This sale already has installment activity (payments, penalties or promises). ' +
              'Its price, down payment, date and EMI terms can no longer be changed. ' +
              'Ledger number, notes, guarantor and the late-penalty rate can still be edited.',
          );
        }
      }

      // Snapshot of pre-edit values for audit log
      const beforeValues = {
        ledgerNumber: existing.ledgerNumber,
        customerId: existing.customerId,
        saleDate: existing.saleDate,
        saleType: existing.saleType,
        sellingPrice: Number(existing.sellingPrice),
        discountAmount: Number(existing.discountAmount ?? 0),
        gstRate: Number(existing.gstRate ?? 0),
        downPayment: Number(existing.downPayment ?? 0),
        paymentMode: existing.paymentMode,
        promiseDate: existing.promiseDate,
        interestRate: existing.interestRate !== null ? Number(existing.interestRate) : null,
        fileCharge: existing.fileCharge !== null ? Number(existing.fileCharge) : null,
        numInstallments: existing.numInstallments,
        guarantorId: existing.guarantorId,
        financeCompanyId: existing.financeCompanyId,
        financedAmount: existing.financedAmount !== null ? Number(existing.financedAmount) : null,
        expectedPaymentDate: existing.expectedPaymentDate,
        notes: existing.notes,
      };

      // 1. Tear down the existing schedule — only when it is being rebuilt, and
      //    (per the guard above) only when nothing has been collected on it.
      let collector: { employeeId: string; shopId: string; isActive: boolean } | null = null;
      if (existing.installmentSchedule && rebuildSchedule) {
        const scheduleId = existing.installmentSchedule.id;
        collector = await tx.employeeCollectionAssignment.findUnique({
          where: { scheduleId },
          select: { employeeId: true, shopId: true, isActive: true },
        });
        await tx.installmentRollLog.deleteMany({ where: { scheduleId } });
        await tx.employeeCollectionAssignment.deleteMany({ where: { scheduleId } });
        await tx.installment.deleteMany({ where: { scheduleId } });
        await tx.installmentSchedule.delete({ where: { id: scheduleId } });
      }

      // 2. Update SaleRecord
      await tx.saleRecord.update({
        where: { id: saleId },
        data: {
          ledgerNumber: data.ledgerNumber,
          customerId: data.customerId,
          saleDate,
          saleType: data.saleType as any,
          sellingPrice,
          discountAmount,
          netAmount,
          gstRate,
          gstAmount,
          purchasePrice,
          purchaseGstAmount,
          totalAmount,
          downPayment,
          paymentMode: data.paymentMode as any,
          paymentBreakdown: data.paymentBreakdown ?? Prisma.DbNull,
          promiseDate: data.saleType === 'partial_with_promise' && data.promiseDate
            ? new Date(data.promiseDate)
            : null,
          pendingAmount,
          // A kept schedule keeps the EMI it was made with.
          ...(rebuildSchedule ? { totalFinancedAmount, emiAmount } : {}),
          interestRate: data.saleType === 'self_finance' ? interestRate : null,
          penaltyPerDay:
            data.saleType === 'self_finance'
              ? data.penaltyPerDay !== undefined
                ? data.penaltyPerDay
                : existing.penaltyPerDay
              : null,
          fileCharge: data.saleType === 'self_finance' ? fileCharge : 0,
          effectiveMonthlyRate,
          numInstallments: data.saleType === 'self_finance' ? numInstallments : null,
          guarantorId: data.saleType === 'self_finance' ? data.guarantorId : null,
          financeCompanyId: data.saleType === 'company_finance' ? data.financeCompanyId : null,
          financedAmount,
          expectedPaymentDate,
          ...(sameReceivable
            ? {}
            : {
                financePaymentStatus: data.saleType === 'company_finance' ? ('pending' as const) : null,
                financePaymentReceivedDate: null,
                financeReferenceNumber: null,
              }),
          completedAt,
          notes: data.notes ?? null,
        },
      });

      // 3. Keep the sanitized copy in step: it exists only while the sale is
      // self-finance (the type can change on edit).
      if (data.saleType === 'self_finance') {
        await tx.saleRecordSanitized.upsert({
          where: { id: saleId },
          update: { ledgerNumber: data.ledgerNumber, customerId: data.customerId, saleDate, sellingPrice, totalAmount },
          create: {
            tenantId: existing.tenantId, id: saleId, saleNumber: existing.saleNumber, ledgerNumber: data.ledgerNumber,
            shopId: existing.shopId, productId: existing.productId, customerId: data.customerId, saleDate,
            saleType: 'full_payment', sellingPrice, totalAmount, paymentMode: 'cash', createdBy: existing.createdBy,
          },
        });
      } else {
        await tx.saleRecordSanitized.deleteMany({ where: { id: saleId } });
      }

      // 4. Recreate ProductAuditTrail entry for the edit
      await tx.productAuditTrail.create({
        data: {
          tenantId: existing.tenantId,
          productId: existing.productId,
          eventType: 'sold',
          toShopId: existing.shopId,
          referenceId: saleId,
          referenceType: 'sale',
          performedBy: userId,
          notes: rebuildSchedule
            ? `Sale ${existing.saleNumber} edited; installment schedule rebuilt`
            : `Sale ${existing.saleNumber} edited; installment schedule unchanged`,
        },
      });

      // 5. If self_finance and the terms changed, recreate schedule + installments
      if (data.saleType === 'self_finance' && emiResult && rebuildSchedule) {
        const schedule = await tx.installmentSchedule.create({
          data: {
            tenantId: existing.tenantId,
            saleId,
            totalPrincipal: emiResult.principal,
            totalInterest: emiResult.totalInterest,
            fileCharge: emiResult.fileCharge,
            totalPayable: emiResult.totalPayable,
            numInstallments: emiResult.schedule.length,
            emiAmount: emiResult.emiAmount,
            startDate: new Date(emiResult.schedule[0].dueDate),
            status: 'active',
          },
        });
        // The new schedule is the same account to its collector.
        if (collector) {
          await tx.employeeCollectionAssignment.create({
            data: { tenantId: existing.tenantId, scheduleId: schedule.id, ...collector },
          });
        }
        for (const inst of emiResult.schedule) {
          await tx.installment.create({
            data: {
              tenantId: existing.tenantId,
              scheduleId: schedule.id,
              installmentNumber: inst.installmentNumber,
              dueDate: new Date(inst.dueDate),
              amountDue: inst.amount,
              plannedAmount: inst.amount,
              amountPaid: 0,
              remainingAmount: inst.amount,
              status: 'upcoming',
              isRescheduled: false,
            },
          });
        }
      }

      // 6. Audit log entry for the edit
      const afterValues = {
        ledgerNumber: data.ledgerNumber,
        customerId: data.customerId,
        saleDate,
        saleType: data.saleType,
        sellingPrice,
        discountAmount,
        gstRate,
        downPayment,
        paymentMode: data.paymentMode,
        promiseDate: data.saleType === 'partial_with_promise' && data.promiseDate
          ? new Date(data.promiseDate)
          : null,
        interestRate: data.saleType === 'self_finance' ? interestRate : null,
        fileCharge: data.saleType === 'self_finance' ? fileCharge : 0,
        numInstallments: data.saleType === 'self_finance' ? numInstallments : null,
        guarantorId: data.saleType === 'self_finance' ? data.guarantorId : null,
        financeCompanyId: data.saleType === 'company_finance' ? data.financeCompanyId : null,
        financedAmount,
        expectedPaymentDate,
        notes: data.notes ?? null,
      };
      await tx.auditLog.create({
        data: {
          userId,
          shopId: existing.shopId,
          entityType: 'sale',
          entityId: saleId,
          action: saleTypeChanged ? 'update_sale_type' : 'update',
          oldValues: beforeValues as any,
          newValues: afterValues as any,
        },
      });
    });

    // Return updated full sale
    const fullSale = await prisma.saleRecord.findUnique({
      where: { id: saleId },
      include: {
        product: {
          select: {
            id: true,
            brand: true,
            modelNumber: true,
            serialNumber: true,
            category: { select: { id: true, name: true, slug: true, hsnCode: true } },
          },
        },
        customer: { select: { id: true, name: true, phone: true, customerCode: true } },
        guarantor: { select: { id: true, name: true, phone: true, customerCode: true } },
        financeCompany: { select: { id: true, name: true, code: true } },
        shop: { select: { id: true, name: true, code: true } },
        creator: { select: { id: true, username: true, fullName: true } },
        installmentSchedule: {
          include: {
            installments: { orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }] },
          },
        },
      },
    });
    return fullSale;
  },

  /**
   * List sales — CRITICAL RBAC:
   * - 'others' role: query from sale_records_sanitized (never expose real data)
   * - 'admin'/'accountant': query from sale_records with full details
   *
   * The `scope` argument supports two modes:
   *  - single shop: `{ shopId: string }` (default)
   *  - all shops the user has access to: `{ shopId, shopIds: string[] }`
   *    — used when the user picks "All Shops" in the header (gated by
   *    the `shops.view_all` permission in the middleware).
   */
  async list(
    scope: { shopId: string; shopIds?: string[] },
    restrictedViewer: boolean,
    filters: {
      skip: number;
      take: number;
      page: number;
      pageSize: number;
      dateFrom?: string;
      dateTo?: string;
      saleType?: string;
      customerSearch?: string;
      maxProfitPct?: number;
      minProfitPct?: number;
      approvalStatus?: 'pending' | 'approved';
    },
  ) {
    // Without sales.view_real: real records, except self-finance sales which
    // are replaced by their sanitized copy (see sales.public-view.ts).
    if (restrictedViewer) {
      return listSalesForRestrictedViewer(scope, filters);
    }

    return salesService.listReal(scope, filters);
  },

  async listReal(
    scope: { shopId: string; shopIds?: string[] },
    filters: {
      skip: number;
      take: number;
      page: number;
      pageSize: number;
      dateFrom?: string;
      dateTo?: string;
      saleType?: string;
      customerSearch?: string;
      maxProfitPct?: number;
      minProfitPct?: number;
      approvalStatus?: 'pending' | 'approved';
    },
  ) {
    const where: Prisma.SaleRecordWhereInput =
      scope.shopIds && scope.shopIds.length > 0
        ? { shopId: { in: scope.shopIds } }
        : { shopId: scope.shopId };

    if (filters.saleType) {
      where.saleType = filters.saleType as any;
    }

    if (filters.approvalStatus) {
      where.approvalStatus = filters.approvalStatus as any;
    }

    if (filters.dateFrom || filters.dateTo) {
      where.saleDate = {};
      if (filters.dateFrom) {
        (where.saleDate as Prisma.DateTimeFilter).gte = new Date(filters.dateFrom);
      }
      if (filters.dateTo) {
        (where.saleDate as Prisma.DateTimeFilter).lte = new Date(filters.dateTo);
      }
    }

    if (filters.customerSearch) {
      const q = filters.customerSearch;
      where.OR = [
        { ledgerNumber: { contains: q, mode: 'insensitive' } },
        { customer: { name: { contains: q, mode: 'insensitive' } } },
        { customer: { phone: { contains: q, mode: 'insensitive' } } },
        { customer: { customerCode: { contains: q, mode: 'insensitive' } } },
        { product: { modelNumber: { contains: q, mode: 'insensitive' } } },
        { product: { serialNumber: { contains: q, mode: 'insensitive' } } },
        { product: { brand: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const profitFilterActive =
      filters.maxProfitPct !== undefined || filters.minProfitPct !== undefined;

    if (!profitFilterActive) {
      const [sales, totalItems] = await Promise.all([
        prisma.saleRecord.findMany({
          where,
          include: {
            product: {
              select: {
                id: true,
                brand: true,
                modelNumber: true,
                serialNumber: true,
                category: { select: { id: true, name: true, slug: true, hsnCode: true } },
              },
            },
            customer: {
              select: { id: true, name: true, phone: true, customerCode: true },
            },
            guarantor: {
              select: { id: true, name: true, phone: true, customerCode: true },
            },
            financeCompany: {
              select: { id: true, name: true, code: true },
            },
            shop: {
              select: { id: true, name: true, code: true },
            },
            creator: {
              select: { id: true, username: true, fullName: true },
            },
            installmentSchedule: {
              select: { id: true, status: true, numInstallments: true, emiAmount: true, totalPayable: true },
            },
          },
          orderBy: { saleDate: 'desc' },
          skip: filters.skip,
          take: filters.take,
        }),
        prisma.saleRecord.count({ where }),
      ]);

      return { sales, totalItems };
    }

    // Profit-% filter is a derived value — fetch the full match set (capped),
    // compute profit% in memory, filter, then apply pagination.
    const all = await prisma.saleRecord.findMany({
      where,
      include: {
        product: {
          select: {
            id: true,
            brand: true,
            modelNumber: true,
            serialNumber: true,
            category: { select: { id: true, name: true, slug: true, hsnCode: true } },
          },
        },
        customer: {
          select: { id: true, name: true, phone: true, customerCode: true },
        },
        guarantor: {
          select: { id: true, name: true, phone: true, customerCode: true },
        },
        financeCompany: {
          select: { id: true, name: true, code: true },
        },
        shop: {
          select: { id: true, name: true, code: true },
        },
        creator: {
          select: { id: true, username: true, fullName: true },
        },
        installmentSchedule: {
          select: { id: true, status: true, numInstallments: true, emiAmount: true, totalPayable: true },
        },
      },
      orderBy: { saleDate: 'desc' },
      take: 10000,
    });

    const filtered = all.filter((s) => {
      const profitPct = computeNetProfitPct(s);
      if (profitPct === null) return false;
      if (filters.maxProfitPct !== undefined && profitPct > filters.maxProfitPct) return false;
      if (filters.minProfitPct !== undefined && profitPct < filters.minProfitPct) return false;
      return true;
    });

    const totalItems = filtered.length;
    const sales = filtered.slice(filters.skip, filters.skip + filters.take);
    return { sales, totalItems };
  },

  async listSanitized(
    scope: { shopId: string; shopIds?: string[] },
    filters: {
      skip: number;
      take: number;
      page: number;
      pageSize: number;
      dateFrom?: string;
      dateTo?: string;
      saleType?: string;
      customerSearch?: string;
    },
  ) {
    const where: Prisma.SaleRecordSanitizedWhereInput =
      scope.shopIds && scope.shopIds.length > 0
        ? { shopId: { in: scope.shopIds } }
        : { shopId: scope.shopId };

    // saleType filter is ignored for sanitized — always full_payment
    // But we still apply date and customer filters

    if (filters.dateFrom || filters.dateTo) {
      where.saleDate = {};
      if (filters.dateFrom) {
        (where.saleDate as Prisma.DateTimeFilter).gte = new Date(filters.dateFrom);
      }
      if (filters.dateTo) {
        (where.saleDate as Prisma.DateTimeFilter).lte = new Date(filters.dateTo);
      }
    }

    if (filters.customerSearch) {
      const q = filters.customerSearch;
      where.OR = [
        { ledgerNumber: { contains: q, mode: 'insensitive' } },
        { customer: { name: { contains: q, mode: 'insensitive' } } },
        { customer: { phone: { contains: q, mode: 'insensitive' } } },
        { customer: { customerCode: { contains: q, mode: 'insensitive' } } },
        { product: { modelNumber: { contains: q, mode: 'insensitive' } } },
        { product: { serialNumber: { contains: q, mode: 'insensitive' } } },
        { product: { brand: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const [sales, totalItems] = await Promise.all([
      prisma.saleRecordSanitized.findMany({
        where,
        include: {
          product: {
            select: {
              id: true,
              brand: true,
              modelNumber: true,
              serialNumber: true,
            },
          },
          customer: {
            select: { id: true, name: true, phone: true, customerCode: true },
          },
          shop: {
            select: { id: true, name: true, code: true },
          },
          creator: {
            select: { id: true, username: true, fullName: true },
          },
        },
        orderBy: { saleDate: 'desc' },
        skip: filters.skip,
        take: filters.take,
      }),
      prisma.saleRecordSanitized.count({ where }),
    ]);

    return { sales, totalItems };
  },

  /**
   * Get sale by ID — Same RBAC:
   * - 'others' -> sanitized record
   * - 'admin'/'accountant' -> real record with installment schedule, guarantor, finance company
   */
  async getById(id: string, restrictedViewer: boolean) {
    // Without sales.view_real: the sanitized view (self-finance shown as cash).
    if (restrictedViewer) return getSaleForRestrictedViewer(id);

    const sale = await prisma.saleRecord.findUnique({
      where: { id },
      include: {
        product: {
          select: {
            id: true,
            brand: true,
            modelNumber: true,
            serialNumber: true,
            mrp: true,
            purchasePrice: true,
            // dynamicAttributes carries category-specific data (e.g.
            // imeiNumbers for mobile phones) that the invoice prints.
            dynamicAttributes: true,
            category: { select: { id: true, name: true, slug: true, hsnCode: true } },
          },
        },
        customer: {
          select: {
            id: true,
            name: true,
            phone: true,
            customerCode: true,
            addressLine1: true,
            addressLine2: true,
            city: true,
            state: true,
            pincode: true,
            customerType: true,
            businessName: true,
            gstNumber: true,
          },
        },
        guarantor: {
          select: { id: true, name: true, phone: true, customerCode: true },
        },
        financeCompany: {
          select: { id: true, name: true, code: true },
        },
        shop: {
          select: { id: true, name: true, code: true },
        },
        creator: {
          select: { id: true, username: true, fullName: true },
        },
        installmentSchedule: {
          include: {
            installments: {
              orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }],
              include: {
                payments: {
                  orderBy: { paymentDate: 'desc' },
                },
              },
            },
          },
        },
      },
    });

    return sale;
  },

  /**
   * Get audit/activity log for a sale (most recent first)
   */
  async getActivity(saleId: string) {
    const sale = await prisma.saleRecord.findUnique({
      where: { id: saleId },
      select: { id: true },
    });
    if (!sale) return null;
    const logs = await prisma.auditLog.findMany({
      where: { entityType: 'sale', entityId: saleId },
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, username: true, fullName: true } },
      },
    });
    return logs;
  },

  /**
   * Get installment schedule for a sale (admin/accountant only, never others)
   */
  async getInstallments(saleId: string) {
    const sale = await prisma.saleRecord.findUnique({
      where: { id: saleId },
      select: { id: true, saleType: true },
    });
    if (!sale) {
      return null;
    }

    const schedule = await prisma.installmentSchedule.findUnique({
      where: { saleId },
      include: {
        installments: {
          orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }],
          include: {
            payments: {
              include: {
                collector: {
                  select: { id: true, username: true, fullName: true },
                },
              },
              orderBy: { paymentDate: 'desc' },
            },
          },
        },
        sale: {
          select: {
            id: true,
            saleNumber: true,
            saleType: true,
            totalAmount: true,
            downPayment: true,
            customer: {
              select: { id: true, name: true, phone: true, customerCode: true },
            },
            guarantor: {
              select: { id: true, name: true, phone: true, customerCode: true },
            },
          },
        },
      },
    });

    return schedule;
  },

  /**
   * Record finance company payment for company_finance sales.
   * Updates financePaymentStatus, financePaymentReceivedDate, financeReferenceNumber.
   */
  async recordFinancePayment(saleId: string, data: {
    financePaymentStatus: string;
    financePaymentReceivedDate?: string | null;
    financeReferenceNumber?: string | null;
  }) {
    return prisma.$transaction(async (tx) => {
      await lockSale(tx, saleId);
      const sale = await tx.saleRecord.findUnique({
        where: { id: saleId },
      });
      if (!sale) {
        throw new SaleError('Sale not found', 404);
      }
      if (sale.saleType !== 'company_finance') {
        throw new SaleError('Finance payment can only be recorded for company-finance sales');
      }
      if (sale.financePaymentStatus === 'received' && data.financePaymentStatus === 'received') {
        throw new SaleError('This payment is already recorded as received. Reload the page to see it.', 409);
      }

      return tx.saleRecord.update({
        where: { id: saleId },
        data: {
          financePaymentStatus: data.financePaymentStatus as any,
          financePaymentReceivedDate: data.financePaymentReceivedDate
            ? new Date(data.financePaymentReceivedDate)
            : null,
          financeReferenceNumber: data.financeReferenceNumber ?? null,
          // Auto-complete the sale when the finance company pays.
          completedAt:
            data.financePaymentStatus === 'received'
              ? (sale.completedAt ?? new Date())
              : null,
        },
        include: {
          product: {
            select: {
              id: true,
              brand: true,
              modelNumber: true,
              serialNumber: true,
            },
          },
          customer: {
            select: { id: true, name: true, phone: true, customerCode: true },
          },
          financeCompany: {
            select: { id: true, name: true, code: true },
          },
          shop: {
            select: { id: true, name: true, code: true },
          },
        },
      });
    });
  },

  /**
   * Collect the pending balance of a partial-with-promise sale. An EMI sale is
   * only paid through its EMIs, even if an old record still has a pending amount.
   */
  async recordPendingPayment(saleId: string, data: {
    amount: number;
    paymentMode: string;
    paymentBreakdown?: Array<{mode: string; amount: number}> | null;
    notes?: string | null;
  }) {
    return prisma.$transaction(async (tx) => {
      await lockSale(tx, saleId);
      const sale = await tx.saleRecord.findUnique({ where: { id: saleId } });
      if (!sale) throw new SaleError('Sale not found', 404);
      if (sale.saleType === 'self_finance') {
        throw new SaleError('This sale is paid in EMIs. Record the payment on its installment account.');
      }
      if (Number(sale.pendingAmount) <= 0) throw new SaleError('No pending amount for this sale');
      if (data.amount > Number(sale.pendingAmount)) throw new SaleError('Payment amount exceeds pending amount');
      assertSplitsAddUp(data.paymentBreakdown ?? [], data.amount);

      const newPending = Number(sale.pendingAmount) - data.amount;
      const newDownPayment = Number(sale.downPayment) + data.amount;

      // Append payment info to notes for audit trail
      const paymentNote = `Payment received: ₹${data.amount} via ${data.paymentMode}${data.notes ? ' - ' + data.notes : ''} on ${new Date().toISOString().split('T')[0]}`;
      const updatedNotes = sale.notes ? `${sale.notes}\n${paymentNote}` : paymentNote;

      return tx.saleRecord.update({
        where: { id: saleId },
        data: {
          pendingAmount: newPending,
          downPayment: newDownPayment,
          notes: updatedNotes,
          // Sale auto-completes when all pending money is collected.
          completedAt: newPending <= 0 ? (sale.completedAt ?? new Date()) : null,
        },
      });
    });
  },

  async listFinanceCompanies() {
    return prisma.financeCompany.findMany({
      where: { isActive: true },
      orderBy: { name: 'asc' },
    });
  },

  /**
   * Count of sales currently awaiting approval. Drives the badge subscript
   * shown on the "Approve" button in the Sale list page. Scoped to the
   * caller's accessible shops (single-shop or All-Shops mode).
   */
  async getPendingApprovalCount(scope: { shopId: string; shopIds?: string[] }) {
    const where: Prisma.SaleRecordWhereInput =
      scope.shopIds && scope.shopIds.length > 0
        ? { shopId: { in: scope.shopIds }, approvalStatus: 'pending' as any }
        : { shopId: scope.shopId, approvalStatus: 'pending' as any };
    return prisma.saleRecord.count({ where });
  },

  /**
   * Approve a sale (manual review by Owner / a user with `sales.approve`).
   * Idempotent — already-approved sales are returned unchanged.
   */
  async approveSale(saleId: string, approverId: string) {
    return prisma.$transaction(async (tx) => {
      await lockSale(tx, saleId);
      const sale = await tx.saleRecord.findUnique({ where: { id: saleId } });
      if (!sale) throw new SaleError('Sale not found', 404);
      if (sale.approvalStatus === 'approved') return sale;

      return tx.saleRecord.update({
        where: { id: saleId },
        data: {
          approvalStatus: 'approved' as any,
          approvedById: approverId,
          approvedAt: new Date(),
        },
      });
    });
  },
};

/**
 * Compute net-profit % for a sale record.
 * Formula: ((SP - GST) - (PP - inputGST)) / (PP - inputGST) × 100.
 * Mirrors the front-end calculation used on SaleCreatePage / SaleDetailPage.
 * Returns null when purchase-price (excl GST) is zero (no meaningful %).
 */
export function computeNetProfitPct(sale: {
  sellingPrice: unknown;
  gstAmount: unknown;
  purchasePrice: unknown;
  purchaseGstAmount: unknown;
}): number | null {
  const sp = Number(sale.sellingPrice ?? 0);
  const gst = Number(sale.gstAmount ?? 0);
  const pp = Number(sale.purchasePrice ?? 0);
  const ppGst = Number(sale.purchaseGstAmount ?? 0);
  const spExcl = sp - gst;
  const ppExcl = pp - ppGst;
  if (ppExcl <= 0) return null;
  return ((spExcl - ppExcl) / ppExcl) * 100;
}

/** Net profit (₹) for a sale record. */
export function computeNetProfit(sale: {
  sellingPrice: unknown;
  gstAmount: unknown;
  purchasePrice: unknown;
  purchaseGstAmount: unknown;
}): number {
  const sp = Number(sale.sellingPrice ?? 0);
  const gst = Number(sale.gstAmount ?? 0);
  const pp = Number(sale.purchasePrice ?? 0);
  const ppGst = Number(sale.purchaseGstAmount ?? 0);
  return (sp - gst) - (pp - ppGst);
}
