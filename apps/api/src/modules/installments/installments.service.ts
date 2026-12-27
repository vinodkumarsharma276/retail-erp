import { prisma } from '../../config/database.js';
import type { Prisma } from '@prisma/client';
import { markOverdueForToday } from './installments.rules.js';
import { computeLatePenalty } from '@retailerp/shared-utils';
import { computeDaysOverdue, mergeInstallmentSettings, toDateOnly } from './installments.derivations.js';
import type { CallListResponse, CallListRow } from '@retailerp/shared-types';
import { businessDay, businessToday } from '../../utils/business-date.js';
import { promisesService } from '../promises/promises.service.js';

/**
 * Scope object passed to read endpoints. `shopId` is always set (the user's
 * currently-active shop). When `shopIds` is also set we are in "All Shops"
 * mode: the read should fan out across every accessible shop.
 */
type ReadScope = { shopId: string; shopIds?: string[] };

/**
 * Builds the `sale.shopId` Prisma filter fragment for a read scope. In
 * single-shop mode returns `{ shopId: 'x' }`; in all-shops mode returns
 * `{ shopId: { in: [...] } }`.
 */
function saleScopeFilter(scope: ReadScope): Prisma.SaleRecordWhereInput {
  if (scope.shopIds && scope.shopIds.length > 0) {
    return { shopId: { in: scope.shopIds } };
  }
  return { shopId: scope.shopId };
}

export const installmentsService = {
  /**
   * List installment schedules for a shop (or all shops in All-Shops mode),
   * with optional status filter.
   */
  async listSchedules(
    scope: ReadScope,
    filters: {
      skip: number;
      take: number;
      page: number;
      pageSize: number;
      status?: string;
    },
  ) {
    const where: Prisma.InstallmentScheduleWhereInput = {
      sale: saleScopeFilter(scope),
    };

    if (filters.status) {
      where.status = filters.status;
    }

    const [schedules, totalItems] = await Promise.all([
      prisma.installmentSchedule.findMany({
        where,
        include: {
          sale: {
            select: {
              id: true,
              saleNumber: true,
              saleDate: true,
              totalAmount: true,
              downPayment: true,
              customer: {
                select: {
                  id: true,
                  name: true,
                  phone: true,
                  customerCode: true,
                },
              },
              product: {
                select: {
                  id: true,
                  brand: true,
                  modelNumber: true,
                  serialNumber: true,
                  category: { select: { id: true, name: true } },
                },
              },
              shop: {
                select: { id: true, name: true, code: true },
              },
            },
          },
          installments: {
            where: { isRescheduled: false },
            select: {
              id: true,
              status: true,
              amountPaid: true,
              amountDue: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        skip: filters.skip,
        take: filters.take,
      }),
      prisma.installmentSchedule.count({ where }),
    ]);

    // Enrich with summary: paid count, overdue count, total collected
    const enriched = schedules.map((schedule) => {
      const paidCount = schedule.installments.filter((i) => i.status === 'paid').length;
      const overdueCount = schedule.installments.filter((i) => i.status === 'overdue').length;
      const totalCollected = schedule.installments.reduce(
        (sum, i) => sum + Number(i.amountPaid),
        0,
      );
      const { installments: _omit, ...rest } = schedule;
      return {
        ...rest,
        summary: {
          paidCount,
          overdueCount,
          totalInstallments: schedule.installments.length,
          totalCollected,
        },
      };
    });

    return { schedules: enriched, totalItems };
  },

  /**
   * Get all overdue installments for a shop (or all shops in All-Shops mode).
   * Overdue = dueDate < today AND status NOT in [paid, rescheduled].
   */
  /**
   * The collector's list for one day, one row per sale.
   *
   * - An EMI due that day is always listed, even if an earlier EMI has a
   *   promise running — the collector decides whether to call.
   * - A promise dated that day brings the customer back.
   * - Overdue EMIs covered by a promise dated LATER are snoozed until then.
   * - Once a promise date passes unpaid, its EMIs are overdue again and the
   *   row says the promise was broken.
   *
   * EMI due dates never move; promises only decide when to call.
   */
  async getCallList(
    scope: ReadScope,
    tenantId: string,
    date: string,
    opts?: { zone?: string },
  ): Promise<CallListResponse> {
    const day = new Date(`${date}T00:00:00.000Z`);
    const DAY_MS = 24 * 60 * 60 * 1000;
    const iso = (d: Date) => d.toISOString().slice(0, 10);

    const saleWhere: Prisma.SaleRecordWhereInput = saleScopeFilter(scope);
    if (opts?.zone) saleWhere.customer = { zone: opts.zone };

    const owingWhere: Prisma.InstallmentWhereInput = {
      parentInstallmentNumber: null,
      isClosed: false,
      remainingAmount: { gt: 0 },
    };

    const schedules = await prisma.installmentSchedule.findMany({
      where: {
        tenantId,
        status: 'active',
        sale: saleWhere,
        OR: [
          { installments: { some: { ...owingWhere, dueDate: { lte: day } } } },
          { promises: { some: { status: 'pending', promisedDate: { lte: day } } } },
        ],
      },
      select: {
        id: true,
        installments: {
          where: owingWhere,
          orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }],
          select: {
            id: true,
            installmentNumber: true,
            dueDate: true,
            remainingAmount: true,
            carriedIn: {
              where: { rolledBackAt: null },
              select: { amount: true, fromInstallment: { select: { installmentNumber: true } } },
            },
          },
        },
        promises: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            status: true,
            createdAt: true,
            promisedDate: true,
            promisedAmount: true,
            coveredInstallmentIds: true,
          },
        },
        sale: {
          select: {
            id: true,
            saleNumber: true,
            ledgerNumber: true,
            customer: { select: { id: true, name: true, phone: true, zone: true, city: true } },
            product: { select: { brand: true, modelNumber: true } },
          },
        },
      },
    });

    const labels = await promisesService.labelPromises(
      schedules.flatMap((s) => s.promises),
      tenantId,
    );
    const labelOf = (promiseId: string) => Object.values(labels.get(promiseId) ?? {}).join(', ');

    type Reason = CallListRow['reasons'][number];
    const rank: Record<Reason['kind'], number> = { promise_due: 0, due_today: 1, promise_broken: 2, overdue: 3 };
    const rows: CallListRow[] = [];
    const snoozed: CallListResponse['snoozed'] = [];

    for (const schedule of schedules) {
      const dueNow = schedule.installments.filter((i) => i.dueDate <= day);
      const pending = schedule.promises.filter((p) => p.status === 'pending');
      const future = pending.filter((p) => p.promisedDate > day);
      const coveredLater = new Set(future.flatMap((p) => p.coveredInstallmentIds));
      const reasons: Reason[] = [];

      for (const p of pending.filter((p) => p.promisedDate.getTime() === day.getTime())) {
        reasons.push({ kind: 'promise_due', label: labelOf(p.id), amount: Number(p.promisedAmount) });
      }
      for (const i of dueNow.filter((i) => i.dueDate.getTime() === day.getTime())) {
        reasons.push({ kind: 'due_today', installmentNumber: i.installmentNumber, amount: Number(i.remainingAmount) });
      }

      const lateUncovered = dueNow.filter((i) => i.dueDate < day && !coveredLater.has(i.id));
      if (lateUncovered.length > 0) {
        // The most recent promise on these EMIs, if its date has passed and
        // it wasn't kept, is a broken promise worth mentioning.
        const lateIds = new Set(lateUncovered.map((i) => i.id));
        const lastPromise = [...schedule.promises]
          .reverse()
          .find(
            (p) =>
              p.status !== 'cancelled' &&
              p.status !== 'replaced' &&
              p.coveredInstallmentIds.some((id) => lateIds.has(id)),
          );
        if (
          lastPromise &&
          lastPromise.promisedDate < day &&
          (lastPromise.status === 'pending' || lastPromise.status === 'broken' || lastPromise.status === 'partially_kept')
        ) {
          reasons.push({
            kind: 'promise_broken',
            label: labelOf(lastPromise.id),
            promisedDate: iso(lastPromise.promisedDate),
            daysSince: Math.round((day.getTime() - lastPromise.promisedDate.getTime()) / DAY_MS),
          });
        }
        const oldest = lateUncovered[0];
        reasons.push({
          kind: 'overdue',
          oldestInstallmentNumber: oldest.installmentNumber,
          daysLate: Math.round((day.getTime() - oldest.dueDate.getTime()) / DAY_MS),
        });
      }

      const nextPromise = [...future].sort((a, b) => a.promisedDate.getTime() - b.promisedDate.getTime())[0];
      const openPromise = nextPromise
        ? { label: labelOf(nextPromise.id), promisedDate: iso(nextPromise.promisedDate), amount: Number(nextPromise.promisedAmount) }
        : null;

      if (reasons.length === 0) {
        if (nextPromise && dueNow.length > 0) {
          snoozed.push({
            scheduleId: schedule.id,
            customerName: schedule.sale.customer.name,
            label: openPromise!.label,
            promisedDate: openPromise!.promisedDate,
            amount: openPromise!.amount,
          });
        }
        continue;
      }

      reasons.sort((a, b) => rank[a.kind] - rank[b.kind]);
      rows.push({
        scheduleId: schedule.id,
        saleId: schedule.sale.id,
        saleNumber: schedule.sale.saleNumber,
        ledgerNumber: schedule.sale.ledgerNumber ?? '',
        customer: schedule.sale.customer,
        product: { brand: schedule.sale.product.brand, modelNumber: schedule.sale.product.modelNumber },
        reasons,
        dueNow: dueNow.map((i) => ({
          installmentId: i.id,
          installmentNumber: i.installmentNumber,
          dueDate: iso(i.dueDate),
          remainingAmount: Number(i.remainingAmount),
          carriedIn: i.carriedIn.map((c) => ({
            fromInstallmentNumber: c.fromInstallment.installmentNumber,
            amount: Number(c.amount),
          })),
        })),
        totalDueNow: dueNow.reduce((sum, i) => sum + Number(i.remainingAmount), 0),
        nextEmi: (() => {
          const next = schedule.installments.find((i) => i.dueDate > day);
          return next
            ? {
                installmentId: next.id,
                installmentNumber: next.installmentNumber,
                dueDate: iso(next.dueDate),
                remainingAmount: Number(next.remainingAmount),
              }
            : null;
        })(),
        openPromise,
      });
    }

    const daysLate = (row: CallListRow) => {
      const overdue = row.reasons.find((r) => r.kind === 'overdue');
      return overdue && overdue.kind === 'overdue' ? overdue.daysLate : 0;
    };
    rows.sort((a, b) => rank[a.reasons[0].kind] - rank[b.reasons[0].kind] || daysLate(b) - daysLate(a));
    snoozed.sort((a, b) => a.promisedDate.localeCompare(b.promisedDate));

    return { date, rows, snoozed };
  },

  async getOverdue(scope: ReadScope, opts?: { zone?: string }) {
    const today = businessToday();

    // Stored statuses only move when something reads or pays them; bring them up to date first.
    await markOverdueForToday(prisma, today, { shopId: scope.shopId, shopIds: scope.shopIds });

    // Optional zone filter — narrows by Customer.zone via the Sale relation.
    const saleWhere: Prisma.SaleRecordWhereInput = saleScopeFilter(scope);
    if (opts?.zone) {
      saleWhere.customer = { zone: opts.zone };
    }

    const overdueInstallments = await prisma.installment.findMany({
      where: {
        dueDate: { lt: today },
        status: { notIn: ['paid', 'rescheduled'] },
        isRescheduled: false,
        remainingAmount: { gt: 0 },
        schedule: {
          sale: saleWhere,
          status: 'active',
        },
      },
      include: {
        schedule: {
          select: {
            id: true,
            emiAmount: true,
            totalPayable: true,
            sale: {
              select: {
                id: true,
                saleNumber: true,
                ledgerNumber: true,
                saleDate: true,
                customer: {
                  select: {
                    id: true,
                    name: true,
                    phone: true,
                    customerCode: true,
                    addressLine1: true,
                    city: true,
                    zone: true,
                  },
                },
                product: {
                  select: {
                    id: true,
                    brand: true,
                    modelNumber: true,
                    category: { select: { id: true, name: true } },
                  },
                },
                shop: {
                  select: { id: true, name: true, code: true },
                },
              },
            },
          },
        },
      },
      orderBy: { dueDate: 'asc' },
    });

    // Flatten and enrich with days overdue
    return overdueInstallments.map((inst) => {
      const sale = inst.schedule?.sale;
      const customer = sale?.customer;
      const product = sale?.product;
      return {
        id: inst.id,
        scheduleId: inst.scheduleId,
        installmentNumber: inst.installmentNumber,
        parentInstallmentNumber: inst.parentInstallmentNumber,
        subSequence: inst.subSequence,
        dueDate: inst.dueDate,
        amountDue: inst.amountDue,
        amountPaid: inst.amountPaid,
        remainingAmount: inst.remainingAmount,
        status: inst.status,
        daysOverdue: Math.floor(
          (today.getTime() - new Date(inst.dueDate).getTime()) / (1000 * 60 * 60 * 24),
        ),
        customerName: customer?.name ?? '',
        customerPhone: customer?.phone ?? '',
        customerAddress: [customer?.addressLine1, customer?.city].filter(Boolean).join(', ') || undefined,
        customerZone: customer?.zone ?? null,
        productName: product?.modelNumber ?? '',
        productBrand: product?.brand ?? '',
        saleId: sale?.id ?? '',
        saleNumber: (sale as any)?.saleNumber ?? '',
        ledgerNumber: (sale as any)?.ledgerNumber ?? '',
        shop: (sale as any)?.shop ?? null,
      };
    });
  },

  /**
   * Get all installments due on a specific date for a shop (or all shops in
   * All-Shops mode). This is THE daily collection list — the core feature
   * for employees. Optionally filter by assigned employee.
   */
  async getCollectionsForDate(
    scope: ReadScope,
    date: string,
    employeeId?: string,
    opts?: { zone?: string },
  ) {
    const targetDate = toDateOnly(new Date(date));

    const today = businessToday();

    // Bring stored statuses up to date, only when looking at today.
    if (targetDate.getTime() === today.getTime()) {
      await markOverdueForToday(prisma, today, { shopId: scope.shopId, shopIds: scope.shopIds });
    }

    // Optional zone narrowing via Customer.zone
    const saleWhere: Prisma.SaleRecordWhereInput = saleScopeFilter(scope);
    if (opts?.zone) {
      saleWhere.customer = { zone: opts.zone };
    }

    // Build the base where clause
    const where: Prisma.InstallmentWhereInput = {
      dueDate: targetDate,
      status: { notIn: ['paid', 'rescheduled'] },
      isRescheduled: false,
      remainingAmount: { gt: 0 },
      schedule: {
        sale: saleWhere,
        status: 'active',
      },
    };

    // If employeeId is provided, filter by assigned employee
    if (employeeId) {
      where.schedule = {
        ...where.schedule as object,
        collectionAssigns: {
          some: {
            employeeId,
            isActive: true,
          },
        },
      };
    }

    const collections = await prisma.installment.findMany({
      where,
      include: {
        schedule: {
          select: {
            id: true,
            emiAmount: true,
            numInstallments: true,
            totalPayable: true,
            sale: {
              select: {
                id: true,
                saleNumber: true,
                ledgerNumber: true,
                saleDate: true,
                totalAmount: true,
                downPayment: true,
                customer: {
                  select: {
                    id: true,
                    name: true,
                    phone: true,
                    customerCode: true,
                    addressLine1: true,
                    addressLine2: true,
                    city: true,
                    pincode: true,
                    zone: true,
                  },
                },
                product: {
                  select: {
                    id: true,
                    brand: true,
                    modelNumber: true,
                    serialNumber: true,
                    category: { select: { id: true, name: true } },
                  },
                },
                guarantor: {
                  select: {
                    id: true,
                    name: true,
                    phone: true,
                  },
                },
                shop: {
                  select: { id: true, name: true, code: true },
                },
              },
            },
            collectionAssigns: {
              where: { isActive: true },
              select: {
                employee: {
                  select: { id: true, fullName: true, username: true },
                },
              },
            },
          },
        },
        payments: {
          orderBy: { paymentDate: 'desc' },
          select: {
            id: true,
            amount: true,
            paymentMode: true,
            paymentDate: true,
          },
        },
        // Include rescheduled-from info so we can show notes about rescheduled installments
        rescheduledFrom: {
          select: {
            id: true,
            installmentNumber: true,
            dueDate: true,
            amountDue: true,
            notes: true,
          },
        },
      },
      orderBy: [
        { schedule: { sale: { customer: { name: 'asc' } } } },
        { installmentNumber: 'asc' },
      ],
    });

    // Also find installments where a rescheduled version exists on a LATER date
    // but the original due date is today — these should show with a note
    const rescheduledNotes = await prisma.installment.findMany({
      where: {
        dueDate: targetDate,
        status: 'rescheduled',
        isRescheduled: true,
        schedule: {
          sale: saleScopeFilter(scope),
          status: 'active',
          ...(employeeId ? { collectionAssigns: { some: { employeeId, isActive: true } } } : {}),
        },
      },
      include: {
        rescheduledTo: {
          select: {
            id: true,
            dueDate: true,
            amountDue: true,
            status: true,
          },
        },
        schedule: {
          select: {
            id: true,
            sale: {
              select: {
                saleNumber: true,
                customer: {
                  select: { id: true, name: true, phone: true },
                },
              },
            },
          },
        },
      },
    });

    return { collections: flattenCollections(collections), rescheduledNotes };
  },

  /**
   * Get installments whose dueDate is within the range AND that have received
   * at least one payment (full or partial). Used by the "Paid" tab to show
   * who actually paid (on or around their due date) over a period.
   */
  async getPaidCollectionsForDateRange(
    scope: ReadScope,
    dateFrom: string,
    dateTo: string,
    opts?: { zone?: string },
  ) {
    const fromDate = toDateOnly(new Date(dateFrom));
    const toDate = toDateOnly(new Date(dateTo));

    const saleWhere: Prisma.SaleRecordWhereInput = saleScopeFilter(scope);
    if (opts?.zone) {
      saleWhere.customer = { zone: opts.zone };
    }

    const collections = await prisma.installment.findMany({
      where: {
        dueDate: { gte: fromDate, lte: toDate },
        amountPaid: { gt: 0 },
        schedule: {
          sale: saleWhere,
        },
      },
      include: {
        schedule: {
          select: {
            id: true,
            numInstallments: true,
            sale: {
              select: {
                id: true,
                saleNumber: true,
                ledgerNumber: true,
                customer: {
                  select: {
                    id: true,
                    name: true,
                    phone: true,
                    customerCode: true,
                    addressLine1: true,
                    addressLine2: true,
                    city: true,
                    pincode: true,
                    zone: true,
                  },
                },
                product: {
                  select: {
                    id: true,
                    brand: true,
                    modelNumber: true,
                    serialNumber: true,
                  },
                },
                shop: {
                  select: { id: true, name: true, code: true },
                },
              },
            },
          },
        },
        payments: {
          orderBy: { paymentDate: 'asc' },
          select: {
            id: true,
            amount: true,
            paymentMode: true,
            paymentDate: true,
          },
        },
      },
      orderBy: [{ dueDate: 'desc' }, { installmentNumber: 'asc' }],
    });

    return { collections: flattenPaidCollections(collections) };
  },

  /**
   * Get all installments due within a date range for a shop (or all shops
   * in All-Shops mode). Used to show pending collections for a period
   * (e.g., last 2 weeks to today). Optionally filter by assigned employee.
   */
  async getCollectionsForDateRange(
    scope: ReadScope,
    dateFrom: string,
    dateTo: string,
    employeeId?: string,
    opts?: { zone?: string },
  ) {
    const fromDate = toDateOnly(new Date(dateFrom));
    const toDate = toDateOnly(new Date(dateTo));

    const today = businessToday();

    // Bring stored statuses up to date if the range includes today.
    if (toDate.getTime() >= today.getTime()) {
      await markOverdueForToday(prisma, today, { shopId: scope.shopId, shopIds: scope.shopIds });
    }

    const saleWhere: Prisma.SaleRecordWhereInput = saleScopeFilter(scope);
    if (opts?.zone) {
      saleWhere.customer = { zone: opts.zone };
    }

    const where: Prisma.InstallmentWhereInput = {
      dueDate: { gte: fromDate, lte: toDate },
      status: { notIn: ['paid', 'rescheduled'] },
      isRescheduled: false,
      remainingAmount: { gt: 0 },
      schedule: {
        sale: saleWhere,
        status: 'active',
      },
    };

    if (employeeId) {
      where.schedule = {
        ...where.schedule as object,
        collectionAssigns: {
          some: {
            employeeId,
            isActive: true,
          },
        },
      };
    }

    const collections = await prisma.installment.findMany({
      where,
      include: {
        schedule: {
          select: {
            id: true,
            emiAmount: true,
            numInstallments: true,
            totalPayable: true,
            sale: {
              select: {
                id: true,
                saleNumber: true,
                ledgerNumber: true,
                saleDate: true,
                totalAmount: true,
                downPayment: true,
                customer: {
                  select: {
                    id: true,
                    name: true,
                    phone: true,
                    customerCode: true,
                    addressLine1: true,
                    addressLine2: true,
                    city: true,
                    pincode: true,
                    zone: true,
                  },
                },
                product: {
                  select: {
                    id: true,
                    brand: true,
                    modelNumber: true,
                    serialNumber: true,
                    category: { select: { id: true, name: true } },
                  },
                },
                guarantor: {
                  select: {
                    id: true,
                    name: true,
                    phone: true,
                  },
                },
                shop: {
                  select: { id: true, name: true, code: true },
                },
              },
            },
            collectionAssigns: {
              where: { isActive: true },
              select: {
                employee: {
                  select: { id: true, fullName: true, username: true },
                },
              },
            },
          },
        },
        payments: {
          orderBy: { paymentDate: 'desc' },
          select: {
            id: true,
            amount: true,
            paymentMode: true,
            paymentDate: true,
          },
        },
        rescheduledFrom: {
          select: {
            id: true,
            installmentNumber: true,
            dueDate: true,
            amountDue: true,
            notes: true,
          },
        },
      },
      orderBy: { dueDate: 'asc' },
    });

    // Also find installments where a rescheduled version exists on a LATER date
    // but the original due date is within the range — these should show with a note
    const rescheduledNotes = await prisma.installment.findMany({
      where: {
        dueDate: { gte: fromDate, lte: toDate },
        status: 'rescheduled',
        isRescheduled: true,
        schedule: {
          sale: saleScopeFilter(scope),
          status: 'active',
          ...(employeeId ? { collectionAssigns: { some: { employeeId, isActive: true } } } : {}),
        },
      },
      include: {
        rescheduledTo: {
          select: {
            id: true,
            dueDate: true,
            amountDue: true,
            status: true,
          },
        },
        schedule: {
          select: {
            id: true,
            sale: {
              select: {
                saleNumber: true,
                customer: {
                  select: { id: true, name: true, phone: true },
                },
              },
            },
          },
        },
      },
    });

    return { collections: flattenCollections(collections), rescheduledNotes };
  },

  /**
   * Full schedule detail with all installments, payments, and rescheduling chain.
   */
  async getScheduleDetail(scheduleId: string) {
    // Bring the EMI statuses up to date. The sale is only changed by payments, never by reading.
    const today = businessToday();
    await markOverdueForToday(prisma, today, { scheduleId });

    const schedule = await prisma.installmentSchedule.findUnique({
      where: { id: scheduleId },
      include: {
        sale: {
          select: {
            id: true,
            saleNumber: true,
            ledgerNumber: true,
            saleDate: true,
            saleType: true,
            totalAmount: true,
            downPayment: true,
            interestRate: true,
            penaltyPerDay: true,
            fileCharge: true,
            numInstallments: true,
            emiAmount: true,
            customer: {
              select: {
                id: true,
                name: true,
                phone: true,
                customerCode: true,
                addressLine1: true,
                city: true,
                aadhaarNumber: true,
              },
            },
            product: {
              select: {
                id: true,
                brand: true,
                modelNumber: true,
                serialNumber: true,
                category: { select: { id: true, name: true } },
              },
            },
            guarantor: {
              select: {
                id: true,
                name: true,
                phone: true,
                customerCode: true,
                addressLine1: true,
                city: true,
              },
            },
            shop: {
              select: { id: true, name: true, code: true },
            },
          },
        },
        installments: {
          orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }, { createdAt: 'asc' }],
          include: {
            payments: {
              include: {
                collector: {
                  select: { id: true, username: true, fullName: true },
                },
              },
              orderBy: [{ paymentDate: 'desc' }, { createdAt: 'desc' }],
            },
            // Why an EMI differs from plan: shortfalls spread onto it / off it.
            carriedIn: {
              where: { rolledBackAt: null },
              select: { amount: true, fromInstallment: { select: { installmentNumber: true } } },
            },
            carriedOut: {
              where: { rolledBackAt: null },
              select: { amount: true, paymentIds: true, toInstallment: { select: { installmentNumber: true } } },
            },
            interestApplications: {
              where: { rolledBackAt: null },
              select: { appliedAmount: true },
            },
            rebatesReceived: {
              where: { rolledBackAt: null },
              select: { amount: true, notes: true, paymentIds: true },
            },
            rescheduledFrom: {
              select: {
                id: true,
                installmentNumber: true,
                dueDate: true,
                amountDue: true,
              },
            },
            rescheduledTo: {
              select: {
                id: true,
                installmentNumber: true,
                dueDate: true,
                amountDue: true,
                status: true,
              },
            },
          },
        },
        collectionAssigns: {
          where: { isActive: true },
          select: {
            employee: {
              select: { id: true, fullName: true, username: true },
            },
          },
        },
      },
    });

    if (!schedule) return null;

    // Reshape to the response contract expected by the web client:
    // { schedule, installments, sale, customer, product, guarantor, shop, collectionAssigns }
    const { sale, installments, collectionAssigns, ...scheduleCore } = schedule;
    const { customer, product, guarantor, shop, ...saleCore } = sale;

    // The rate actually in force, so the screen never has to guess the shop
    // default. `penaltyPerDayIsDefault` tells it whether the sale set its own.
    const tenant = await prisma.tenant.findUnique({
      where: { id: scheduleCore.tenantId },
      select: { settings: true },
    });
    const penaltyPerDayIsDefault = saleCore.penaltyPerDay === null;
    const effectivePenaltyPerDay = penaltyPerDayIsDefault
      ? mergeInstallmentSettings(tenant?.settings).defaultPenaltyPerDay
      : Number(saleCore.penaltyPerDay);

    return {
      schedule: scheduleCore,
      installments,
      sale: { ...saleCore, effectivePenaltyPerDay, penaltyPerDayIsDefault },
      customer,
      product,
      guarantor,
      shop,
      collectionAssigns,
    };
  },

  /**
   * Build a timeline view for a schedule showing chronological events:
   * - Schedule created
   * - Each installment due
   * - Payments made
   * - Rescheduling events
   */
  async getTimeline(scheduleId: string) {
    const schedule = await prisma.installmentSchedule.findUnique({
      where: { id: scheduleId },
      include: {
        installments: {
          orderBy: [{ dueDate: 'asc' }, { installmentNumber: 'asc' }, { createdAt: 'asc' }],
          include: {
            payments: {
              include: {
                collector: { select: { id: true, fullName: true } },
              },
              orderBy: { paymentDate: 'asc' },
            },
            rescheduledFrom: { select: { id: true, installmentNumber: true } },
            rescheduledTo: { select: { id: true, installmentNumber: true } },
          },
        },
      },
    });

    if (!schedule) return null;

    // Web client expects a flat list of TimelineEvent — one per installment —
    // each containing its payments[] inline. Determine the event "type" from
    // status: rescheduled installments are reschedule events; if any payments
    // exist treat it as a payment event; otherwise it's the installment due event.
    return schedule.installments.map((inst) => {
      const lastPayment = inst.payments[inst.payments.length - 1];
      const hasPayments = inst.payments.length > 0;
      const type: 'installment' | 'payment' | 'reschedule' = inst.isRescheduled
        ? 'reschedule'
        : hasPayments
          ? 'payment'
          : 'installment';

      return {
        id: inst.id,
        installmentNumber: inst.installmentNumber,
        parentInstallmentNumber: inst.parentInstallmentNumber,
        subSequence: inst.subSequence,
        isClosed: inst.isClosed,
        type,
        date: lastPayment?.paymentDate ?? inst.dueDate,
        dueDate: inst.dueDate,
        amountDue: Number(inst.amountDue),
        amountPaid: Number(inst.amountPaid),
        remainingAmount: Number(inst.remainingAmount),
        status: inst.status,
        paymentMode: lastPayment?.paymentMode,
        collectedBy: lastPayment?.collector?.fullName ?? undefined,
        isRescheduled: inst.isRescheduled,
        rescheduledFromId: inst.rescheduledFromId ?? undefined,
        rescheduledToId: inst.rescheduledTo?.[0]?.id ?? undefined,
        notes: inst.notes ?? undefined,
        payments: inst.payments.map((p) => ({
          id: p.id,
          installmentId: p.installmentId,
          amount: Number(p.amount),
          paymentMode: p.paymentMode,
          paymentDate: p.paymentDate,
          collectedBy: p.collectedBy,
          referenceNumber: p.referenceNumber,
          notes: p.notes,
          createdAt: p.createdAt,
          collectorName: p.collector?.fullName ?? undefined,
        })),
      };
    });
  },

  /**
   * Search installment schedules by ledger number, sale number, customer phone, or customer name.
   * Used for quick lookup when a customer walks in to pay.
   */
  async searchSchedules(scope: ReadScope, query: string, filterBy: string) {
    const searchTerm = query.trim();
    if (!searchTerm) return [];

    // Build sale filter based on search type
    const baseShopFilter: Prisma.SaleRecordWhereInput = saleScopeFilter(scope);
    const saleFilter: Prisma.SaleRecordWhereInput = { ...baseShopFilter };

    switch (filterBy) {
      case 'ledger_number':
        saleFilter.ledgerNumber = { contains: searchTerm, mode: 'insensitive' };
        break;
      case 'sale_number':
        saleFilter.saleNumber = { contains: searchTerm, mode: 'insensitive' };
        break;
      case 'customer_phone':
        saleFilter.customer = { phone: { contains: searchTerm } };
        break;
      case 'customer_name':
        saleFilter.customer = { name: { contains: searchTerm, mode: 'insensitive' } };
        break;
      case 'all':
      default:
        saleFilter.OR = [
          { ledgerNumber: { contains: searchTerm, mode: 'insensitive' } },
          { saleNumber: { contains: searchTerm, mode: 'insensitive' } },
          { customer: { phone: { contains: searchTerm } } },
          { customer: { name: { contains: searchTerm, mode: 'insensitive' } } },
        ];
        break;
    }

    return prisma.installmentSchedule.findMany({
      where: {
        status: 'active',
        sale: saleFilter,
      },
      take: 10,
      include: {
        sale: {
          select: {
            id: true,
            saleNumber: true,
            ledgerNumber: true,
            saleDate: true,
            sellingPrice: true,
            totalAmount: true,
            downPayment: true,
            customer: {
              select: { id: true, name: true, phone: true, customerCode: true },
            },
            product: {
              select: { id: true, brand: true, modelNumber: true },
            },
          },
        },
        installments: {
          where: { isRescheduled: false },
          orderBy: [{ installmentNumber: 'asc' }, { dueDate: 'asc' }],
          select: {
            id: true,
            installmentNumber: true,
            dueDate: true,
            amountDue: true,
            amountPaid: true,
            remainingAmount: true,
            status: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  },

  /**
   * Return the audit trail (roll log) for a schedule, newest first.
   * Includes the actor user (if any) for user-driven events.
   */
  async getRollLog(scheduleId: string) {
    const events = await prisma.installmentRollLog.findMany({
      where: { scheduleId },
      orderBy: [{ eventDate: 'desc' }, { createdAt: 'desc' }],
      include: {
        actor: { select: { id: true, fullName: true, username: true } },
      },
    });
    return events;
  },

  /**
   * Compute the suggested overdue interest for every still-overdue installment
   * on a schedule, based on the parent sale's monthly interest rate. Includes
   * any active (not-rolled-back) interest application already on each row.
   */
  async getInterestAccrual(scheduleId: string) {
    const schedule = await prisma.installmentSchedule.findUnique({
      where: { id: scheduleId },
      include: {
        sale: { select: { id: true, interestRate: true, penaltyPerDay: true } },
        tenant: { select: { settings: true } },
        installments: {
          where: { isRescheduled: false, isClosed: false },
          select: {
            id: true,
            installmentNumber: true,
            parentInstallmentNumber: true,
            subSequence: true,
            dueDate: true,
            amountDue: true,
            remainingAmount: true,
            status: true,
            interestApplications: {
              where: { rolledBackAt: null },
              orderBy: { appliedAt: 'desc' },
              select: {
                id: true,
                appliedAmount: true,
                appliedAt: true,
                appliedBy: true,
                chargedThrough: true,
                notes: true,
              },
            },
          },
          orderBy: [{ installmentNumber: 'asc' }, { subSequence: 'asc' }],
        },
      },
    });
    if (!schedule) return null;

    // Flat ₹/day per SALE while any EMI is late — the sale's own rate, else the shop default.
    // (Previously this used the loan's monthly interest rate, which is not a
    // penalty rate at all.)
    const settings = mergeInstallmentSettings(schedule.tenant.settings);
    const perDay =
      schedule.sale.penaltyPerDay !== null && schedule.sale.penaltyPerDay !== undefined
        ? Number(schedule.sale.penaltyPerDay)
        : settings.defaultPenaltyPerDay;
    const today = businessToday();

    // Penalty is per SALE: one clock for the whole schedule, starting at the
    // oldest EMI still owing and resuming after the last day already charged.
    let chargedThrough: Date | null = null;
    for (const inst of schedule.installments) {
      for (const app of inst.interestApplications) {
        const covered = app.chargedThrough ?? businessDay(app.appliedAt);
        if (!chargedThrough || covered > chargedThrough) chargedThrough = covered;
      }
    }
    const oldestUnpaid = schedule.installments
      .filter((i) => Number(i.remainingAmount) > 0 && i.parentInstallmentNumber === null)
      .sort((a, b) => a.dueDate.getTime() - b.dueDate.getTime())[0];
    const salePenalty = computeLatePenalty({
      perDay,
      oldestUnpaidDueDate: oldestUnpaid?.dueDate ?? null,
      asOf: today,
      chargedThrough,
    });

    return schedule.installments.map((inst) => {
      const appliedActive = inst.interestApplications.reduce(
        (s, a) => s + Number(a.appliedAmount),
        0,
      );
      // The sale-level figure is reported once, on the oldest unpaid row, so
      // anything that adds rows up can't count it several times.
      const carriesSalePenalty = oldestUnpaid?.id === inst.id;
      return {
        installmentId: inst.id,
        installmentNumber: inst.installmentNumber,
        parentInstallmentNumber: inst.parentInstallmentNumber,
        subSequence: inst.subSequence,
        dueDate: inst.dueDate,
        remainingAmount: Number(inst.remainingAmount),
        status: inst.status,
        daysOverdue: computeDaysOverdue(inst.dueDate, today),
        penaltyPerDay: perDay,
        uncharged: carriesSalePenalty
          ? { days: salePenalty.days, amount: salePenalty.amount }
          : { days: 0, amount: 0 },
        suggestedInterest: carriesSalePenalty ? salePenalty.amount : 0,
        appliedInterest: Math.round(appliedActive * 100) / 100,
        applications: inst.interestApplications,
      };
    });
  },

};

/**
 * Flatten nested Prisma collection data into flat objects for the frontend.
 */
function flattenCollections(collections: any[]) {
  const today = businessToday();

  return collections.map((inst: any) => {
    const sale = inst.schedule?.sale;
    const customer = sale?.customer;
    const product = sale?.product;
    return {
      id: inst.id,
      scheduleId: inst.scheduleId,
      installmentNumber: inst.installmentNumber,
      parentInstallmentNumber: inst.parentInstallmentNumber,
      subSequence: inst.subSequence,
      totalInstallments: inst.schedule?.numInstallments ?? 0,
      dueDate: inst.dueDate,
      amountDue: inst.amountDue,
      amountPaid: inst.amountPaid,
      remainingAmount: inst.remainingAmount,
      status: inst.status,
      daysOverdue: Math.max(0, Math.floor(
        (today.getTime() - new Date(inst.dueDate).getTime()) / (1000 * 60 * 60 * 24),
      )),
      customerName: customer?.name ?? '',
      customerPhone: customer?.phone ?? '',
      customerAddress: [customer?.addressLine1, customer?.city].filter(Boolean).join(', ') || undefined,
      customerZone: customer?.zone ?? null,
      productName: product?.modelNumber ?? '',
      productBrand: product?.brand ?? '',
      saleId: sale?.id ?? '',
      saleNumber: sale?.saleNumber ?? '',
      ledgerNumber: sale?.ledgerNumber ?? '',
      shop: sale?.shop ?? null,
    };
  });
}

function flattenPaidCollections(collections: any[]) {
  return collections.map((inst: any) => {
    const sale = inst.schedule?.sale;
    const customer = sale?.customer;
    const product = sale?.product;
    const payments = (inst.payments ?? []) as Array<{
      id: string;
      amount: any;
      paymentMode: string;
      paymentDate: Date | string;
    }>;
    const firstPayment = payments[0];
    const lastPayment = payments[payments.length - 1];
    const firstPaymentDate = firstPayment?.paymentDate ?? null;
    const daysFromDue = firstPaymentDate
      ? Math.floor(
          (new Date(firstPaymentDate).getTime() - new Date(inst.dueDate).getTime()) /
            (1000 * 60 * 60 * 24),
        )
      : null;
    return {
      id: inst.id,
      scheduleId: inst.scheduleId,
      installmentNumber: inst.installmentNumber,
      parentInstallmentNumber: inst.parentInstallmentNumber,
      subSequence: inst.subSequence,
      totalInstallments: inst.schedule?.numInstallments ?? 0,
      dueDate: inst.dueDate,
      amountDue: inst.amountDue,
      amountPaid: inst.amountPaid,
      remainingAmount: inst.remainingAmount,
      status: inst.status,
      firstPaymentDate,
      lastPaymentDate: lastPayment?.paymentDate ?? null,
      daysFromDue,
      paymentCount: payments.length,
      customerName: customer?.name ?? '',
      customerPhone: customer?.phone ?? '',
      customerAddress: [customer?.addressLine1, customer?.city].filter(Boolean).join(', ') || undefined,
      customerZone: customer?.zone ?? null,
      productName: product?.modelNumber ?? '',
      productBrand: product?.brand ?? '',
      saleId: sale?.id ?? '',
      saleNumber: sale?.saleNumber ?? '',
      ledgerNumber: sale?.ledgerNumber ?? '',
      shop: sale?.shop ?? null,
    };
  });
}
