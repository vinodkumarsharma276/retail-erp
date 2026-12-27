import type { Prisma } from '@prisma/client';
import type { InvoiceCheck, PossibleDuplicate, RecordedInvoice } from '@retailerp/shared-types';
import { formatDateIN, formatINR, getFinancialYearForDate, invoiceNumberKey } from '@retailerp/shared-utils';

/**
 * Is this invoice on file already?
 *
 * The one rule for a bill typed in, scanned, imported or renumbered. A supplier numbers its bills
 * once in a financial year, so the same supplier, number and year is the same bill and is refused.
 * Two things only look like it, and are pointed out instead: the same number from the supplier in
 * another year (many start again each April), and the same number and date under another supplier
 * (often one business on file twice).
 */

/** The invoice is recorded already. Nothing was saved, and the recorded one is untouched. */
export class DuplicateInvoiceError extends Error {
  constructor(readonly existing: RecordedInvoice) {
    super(
      `Invoice ${existing.invoiceNumber} from ${existing.supplier} is already recorded: dated ${formatDateIN(existing.invoiceDate)}, ` +
        `${formatINR(existing.netAmount)}, ${existing.unitCount} unit${existing.unitCount === 1 ? '' : 's'}. ` +
        'Nothing was saved, and the recorded invoice was not changed.',
    );
  }
}

export interface InvoiceToCheck {
  /** Null when its supplier is not on file. */
  distributorId: string | null;
  invoiceNumber: string;
  /** YYYY-MM-DD. Left blank or unreadable, the supplier's bills of every year count as the same. */
  invoiceDate: string;
  /** Without a bill, the number comes from the shop's own book, so it is one book for every supplier. */
  billed: boolean;
}

const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const yearOf = (date: string) => (/^\d{4}-\d{2}-\d{2}$/.test(date) ? getFinancialYearForDate(date) : null);

/** Check invoices against the bills of these shops. The answers are in the order asked. */
export async function checkInvoices(
  db: Prisma.TransactionClient,
  shopIds: string[],
  invoices: InvoiceToCheck[],
  options: { except?: string } = {},
): Promise<InvoiceCheck[]> {
  const suppliers = [...new Set(invoices.flatMap((i) => (i.distributorId ? [i.distributorId] : [])))];
  const dates = [...new Set(invoices.map((i) => i.invoiceDate).filter((d) => yearOf(d) !== null))];
  const onFile = await db.purchase.findMany({
    where: {
      shopId: { in: shopIds },
      ...(options.except ? { id: { not: options.except } } : {}),
      OR: [
        { distributorId: { in: suppliers } },
        { invoiceDate: { in: dates.map((d) => new Date(`${d}T00:00:00.000Z`)) } },
        ...(invoices.some((i) => !i.billed) ? [{ billed: false }] : []),
      ],
    },
    select: { id: true, distributorId: true, invoiceNumber: true, invoiceDate: true, billed: true },
    orderBy: { createdAt: 'desc' },
  });
  const byNumber = new Map<string, Array<{ id: string; distributorId: string; date: string; billed: boolean }>>();
  for (const bill of onFile) {
    const key = invoiceNumberKey(bill.invoiceNumber);
    byNumber.set(key, [...(byNumber.get(key) ?? []), { ...bill, date: isoDay(bill.invoiceDate) }]);
  }

  const found = invoices.map((inv) => {
    const key = invoiceNumberKey(inv.invoiceNumber);
    // The bill of the same date first: it is the likelier match.
    const sameNumber = (key ? byNumber.get(key) ?? [] : [])
      .slice()
      .sort((a, b) => Number(b.date === inv.invoiceDate) - Number(a.date === inv.invoiceDate));
    const year = yearOf(inv.invoiceDate);
    const own = sameNumber.filter((b) => b.distributorId === inv.distributorId);
    const duplicate = own.find((b) => year === null || yearOf(b.date) === year);
    if (duplicate) return { duplicate: duplicate.id };
    const other = sameNumber.find((b) => b.distributorId !== inv.distributorId && (b.date === inv.invoiceDate || (!inv.billed && !b.billed)));
    if (other) return { possible: other.id, why: 'other_supplier' as const };
    return own.length > 0 ? { possible: own[0].id, why: 'other_year' as const } : {};
  });

  const ids = [...new Set(found.flatMap((f) => [f.duplicate, f.possible].filter((id): id is string => Boolean(id))))];
  const details = new Map<string, RecordedInvoice>();
  if (ids.length > 0) {
    const bills = await db.purchase.findMany({
      where: { id: { in: ids } },
      select: {
        id: true, invoiceNumber: true, invoiceDate: true, netAmount: true, source: true, createdAt: true,
        distributor: { select: { companyName: true } },
        creator: { select: { fullName: true } },
        _count: { select: { products: true } },
      },
    });
    for (const bill of bills) {
      details.set(bill.id, {
        purchaseId: bill.id,
        invoiceNumber: bill.invoiceNumber,
        invoiceDate: isoDay(bill.invoiceDate),
        supplier: bill.distributor.companyName,
        netAmount: Number(bill.netAmount),
        unitCount: bill._count.products,
        source: bill.source,
        enteredBy: bill.creator?.fullName ?? null,
        enteredAt: bill.createdAt.toISOString(),
      });
    }
  }
  return found.map((f) => ({
    duplicate: (f.duplicate && details.get(f.duplicate)) || null,
    possible: f.possible && details.has(f.possible) ? ({ ...details.get(f.possible)!, why: f.why } as PossibleDuplicate) : null,
  }));
}

/** Refuse an invoice that is on file already. */
export async function refuseIfRecorded(
  db: Prisma.TransactionClient,
  shopId: string,
  invoice: InvoiceToCheck,
  options: { except?: string } = {},
): Promise<void> {
  const [{ duplicate }] = await checkInvoices(db, [shopId], [invoice], options);
  if (duplicate) throw new DuplicateInvoiceError(duplicate);
}
