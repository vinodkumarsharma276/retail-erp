import { useState, type ReactNode } from 'react';
import { AlertTriangle, ExternalLink, FileSearch, Loader2 } from 'lucide-react';
import type { PossibleDuplicate, PurchaseProduct, RecordedInvoice } from '@retailerp/shared-types';
import { formatDateIN, formatINR } from '@retailerp/shared-utils';
import { cn } from '../lib/utils';
import { useEscapeKey } from '../hooks/useEscapeKey';
import { usePermission } from '../hooks/usePermission';
import { usePurchaseDetailQuery } from '../hooks/usePurchases';
import { Button } from './ui/button';
import { StatusBadge } from './StatusBadge';

/**
 * A bill that is on file already, pointed out wherever one is entered: typed in, scanned, brought
 * by a sheet or renumbered. It says what is recorded and opens the recorded bill beside the new
 * one, so the person can tell whether they are the same without leaving what they were doing.
 */

/** The bill being entered, as far as it is known. */
export interface EnteredInvoice {
  /** Where it comes from: "On this sheet", "Being entered". */
  heading: string;
  supplier: string;
  invoiceNumber: string;
  invoiceDate: string;
  netAmount?: number;
  unitCount?: number;
  items?: Array<{ name: string; quantity: number; price: number }>;
}

const units = (n: number) => `${n} unit${n === 1 ? '' : 's'}`;
const showDate = (date: string) => (/^\d{4}-\d{2}-\d{2}/.test(date) ? formatDateIN(date.slice(0, 10)) : date || '—');

/** The recorded bill sent back with a refused save, if that is why it was refused. */
export function duplicateFrom(error: unknown): RecordedInvoice | null {
  return (error as { response?: { data?: { duplicate?: RecordedInvoice } } } | null)?.response?.data?.duplicate ?? null;
}

/** "dated 02/09/2026, ₹700.00, 1 unit; imported from a sheet by Asha on 05/09/2026" */
const describe = (r: RecordedInvoice) =>
  `dated ${showDate(r.invoiceDate)}, ${formatINR(r.netAmount)}, ${units(r.unitCount)}; ` +
  `${r.source === 'excel_import' ? 'imported from a sheet' : 'entered'}${r.enteredBy ? ` by ${r.enteredBy}` : ''} on ${showDate(r.enteredAt)}`;

export function RecordedInvoiceNotice({
  recorded,
  entered,
  possible,
  children,
  className,
}: {
  recorded: RecordedInvoice;
  entered: EnteredInvoice;
  /** Set when it may be a different bill, with what makes it look the same. */
  possible?: PossibleDuplicate['why'];
  /** What happens because of it. */
  children?: ReactNode;
  className?: string;
}) {
  const [reviewing, setReviewing] = useState(false);
  return (
    <div
      role="alert"
      className={cn(
        'flex flex-wrap items-start gap-3 rounded-md border px-4 py-3 text-sm',
        possible ? 'border-warning/50 bg-warning/5' : 'border-destructive/50 bg-destructive/5',
        className,
      )}
    >
      <AlertTriangle className={cn('mt-0.5 h-4 w-4 shrink-0', possible ? 'text-warning' : 'text-destructive')} />
      <div className="min-w-0 flex-1 basis-72">
        <p className="font-semibold">
          {possible === 'other_supplier'
            ? 'This may be a duplicate: the same invoice number is recorded under another supplier'
            : possible === 'other_year'
              ? 'This supplier’s invoice with the same number is recorded in another financial year'
              : 'Duplicate invoice: it is already recorded'}
        </p>
        <p className="mt-0.5">
          Invoice <span className="font-mono">{recorded.invoiceNumber}</span> from{' '}
          <span className="font-medium">{recorded.supplier}</span>, {describe(recorded)}.
        </p>
        {children && <p className="mt-0.5 text-muted-foreground">{children}</p>}
      </div>
      <Button type="button" size="sm" variant="outline" onClick={(e) => { e.stopPropagation(); setReviewing(true); }}>
        <FileSearch className="h-3.5 w-3.5" /> Review existing invoice
      </Button>
      {reviewing && <RecordedInvoiceDialog recorded={recorded} entered={entered} onClose={() => setReviewing(false)} />}
    </div>
  );
}

/** Units as lines, the way a bill lists them. */
function linesOf(products: PurchaseProduct[]) {
  const lines = new Map<string, { name: string; quantity: number; price: number; serials: string[] }>();
  for (const p of products) {
    const key = [p.brand, p.modelNumber, p.purchasePrice].join('|');
    const line = lines.get(key) ?? { name: `${p.brand} ${p.modelNumber}`.trim(), quantity: 0, price: Number(p.purchasePrice), serials: [] };
    line.quantity += 1;
    if (p.serialNumber) line.serials.push(p.serialNumber);
    lines.set(key, line);
  }
  return [...lines.values()];
}

function Lines({ lines }: { lines: Array<{ name: string; quantity: number; price: number; serials?: string[] }> }) {
  return (
    <ul className="divide-y rounded-md border">
      {lines.map((line, i) => (
        <li key={i} className="flex items-baseline justify-between gap-3 px-3 py-1.5">
          <span className="min-w-0">
            {line.name}
            {line.serials && line.serials.length > 0 && (
              <span className="block break-words font-mono text-xs text-muted-foreground">{line.serials.join(', ')}</span>
            )}
          </span>
          <span className="shrink-0 text-muted-foreground">{line.quantity} × {formatINR(line.price)}</span>
        </li>
      ))}
    </ul>
  );
}

/** The recorded bill beside the one being entered. Only shows: nothing can be changed from here. */
function RecordedInvoiceDialog({
  recorded,
  entered,
  onClose,
}: {
  recorded: RecordedInvoice;
  entered: EnteredInvoice;
  onClose: () => void;
}) {
  useEscapeKey(true, onClose);
  const canOpen = usePermission('purchases.detail');
  const detail = usePurchaseDetailQuery(canOpen ? recorded.purchaseId : undefined);
  const bill = detail.data;

  const rows: Array<[label: string, entered: string | null, recorded: string, differs: boolean]> = [
    ['Supplier', entered.supplier || null, recorded.supplier, entered.supplier.trim().toLowerCase() !== recorded.supplier.trim().toLowerCase()],
    ['Invoice number', entered.invoiceNumber || null, recorded.invoiceNumber, entered.invoiceNumber.trim() !== recorded.invoiceNumber],
    ['Date', entered.invoiceDate ? showDate(entered.invoiceDate) : null, showDate(recorded.invoiceDate), entered.invoiceDate !== recorded.invoiceDate],
    [
      'Total', entered.netAmount == null ? null : formatINR(entered.netAmount), formatINR(recorded.netAmount),
      Math.abs((entered.netAmount ?? recorded.netAmount) - recorded.netAmount) > 1,
    ],
    ['Units', entered.unitCount == null ? null : String(entered.unitCount), String(recorded.unitCount), entered.unitCount !== recorded.unitCount],
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" onClick={(e) => e.stopPropagation()}>
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="recorded-invoice-title"
        className="relative flex max-h-[90vh] w-full max-w-3xl flex-col rounded-lg border bg-card text-sm shadow-xl"
      >
        <div className="border-b px-5 py-4">
          <h2 id="recorded-invoice-title" className="text-lg font-semibold">Compare with the recorded invoice</h2>
          <p className="text-muted-foreground">Differences are highlighted. Looking changes nothing.</p>
        </div>

        <div className="space-y-5 overflow-y-auto px-5 py-4">
          <table className="w-full">
            <thead>
              <tr className="border-b text-left text-xs text-muted-foreground">
                <th className="w-32 py-2 pr-3 font-medium" />
                <th className="py-2 pr-3 font-medium">{entered.heading}</th>
                <th className="py-2 font-medium">Already recorded</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(([label, mine, theirs, differs]) => (
                <tr key={label} className={cn('border-b last:border-0', mine !== null && differs && 'bg-warning/10 font-medium')}>
                  <td className="py-2 pl-2 pr-3 font-normal text-muted-foreground">{label}</td>
                  <td className="py-2 pr-3">{mine ?? <span className="font-normal text-muted-foreground">not entered yet</span>}</td>
                  <td className="py-2">{theirs}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className={cn('grid gap-5', entered.items && 'md:grid-cols-2')}>
            {entered.items && (
              <section>
                <h3 className="mb-1.5 font-medium">{entered.heading}</h3>
                <Lines lines={entered.items} />
              </section>
            )}
            <section>
              <h3 className="mb-1.5 flex items-center gap-2 font-medium">
                Already recorded {bill && <StatusBadge status={bill.paymentStatus} />}
              </h3>
              {!canOpen ? (
                <p className="text-muted-foreground">You don’t have permission to open purchases. Ask someone who can to check its products.</p>
              ) : detail.isError ? (
                <p className="text-destructive">Could not load its products.</p>
              ) : !bill ? (
                <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading its products…</p>
              ) : (
                <>
                  <Lines lines={linesOf(bill.products ?? [])} />
                  <p className="mt-2 text-muted-foreground">
                    Paid {formatINR(Number(bill.amountPaid))} of {formatINR(Number(bill.netAmount))}
                    {bill.notes ? ` · Notes: ${bill.notes}` : ''}
                  </p>
                </>
              )}
            </section>
          </div>
        </div>

        <div className="flex justify-end gap-2 border-t px-5 py-3">
          {canOpen && (
            // A new tab: what is being entered here is not saved yet.
            <a href={`/purchases/${recorded.purchaseId}`} target="_blank" rel="noreferrer">
              <Button type="button" variant="outline" tabIndex={-1}><ExternalLink className="h-3.5 w-3.5" /> Open in a new tab</Button>
            </a>
          )}
          <Button type="button" onClick={onClose}>Close</Button>
        </div>
      </div>
    </div>
  );
}
