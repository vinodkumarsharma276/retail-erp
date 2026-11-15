import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, FileSpreadsheet, Search, Trash2 } from 'lucide-react';
import type { ImportDraftSummary, PendingImportInvoice } from '@retailerp/shared-types';
import { formatDateIN, formatINR } from '@retailerp/shared-utils';
import { usePendingImportsQuery, useDiscardImportDraftMutation } from '../../hooks/usePurchases';
import { Badge } from '../../components/ui/badge';
import { Button } from '../../components/ui/button';
import { ConfirmDialog } from '../../components/ConfirmDialog';
import { useToast } from '../../stores/toast-store';

const PAGE_SIZE = 50;

const isoDay = (iso: string) => iso.slice(0, 10);
const showDate = (d: string) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? formatDateIN(d) : d || '—');

/** Where the invoice's review opens: the saved import, on this one invoice. */
const reviewLink = (inv: PendingImportInvoice) =>
  `/purchases/import/${inv.draftId}?${new URLSearchParams({ supplier: inv.supplier, invoice: inv.invoiceNumber })}`;

/**
 * Invoices read from uploaded sheets and not yet approved.
 *
 * A sheet is saved the moment it is read, so the review can be done over
 * days. Each invoice here opens its review; importing it there moves it to
 * the purchases list. Nothing on this list is stock or money owed yet.
 */
export function ImportsUnderReview({ allShopsMode }: { allShopsMode: boolean }) {
  const query = usePendingImportsQuery();
  const discard = useDiscardImportDraftMutation();
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [discarding, setDiscarding] = useState<ImportDraftSummary | null>(null);

  const invoices = query.data?.invoices ?? [];
  const drafts = (query.data?.drafts ?? []).filter(
    (d) => d.counts.identify + d.counts.ready + d.counts.problems > 0,
  );
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return invoices;
    return invoices.filter(
      (inv) =>
        inv.supplier.toLowerCase().includes(q) ||
        inv.invoiceNumber.toLowerCase().includes(q) ||
        inv.fileName.toLowerCase().includes(q),
    );
  }, [invoices, search]);
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const shown = filtered.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);

  if (query.isLoading) return <p className="py-8 text-center text-sm text-muted-foreground">Loading imports under review…</p>;
  if (query.isError) {
    return <p className="py-8 text-center text-sm text-destructive">Could not load the imports under review.</p>;
  }
  if (invoices.length === 0) {
    return (
      <div className="rounded-lg border bg-card px-6 py-10 text-center text-sm text-muted-foreground">
        <FileSpreadsheet className="mx-auto mb-2 h-6 w-6" />
        Nothing is waiting for review. Sheets you upload with <span className="font-medium">Import from Excel</span> stay
        here until every invoice on them is imported or discarded.
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* One card per uploaded sheet: carry on with it, or throw it away. */}
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
        {drafts.map((d) => {
          const left = d.counts.identify + d.counts.ready + d.counts.problems;
          return (
            <div key={d.id} className="rounded-lg border bg-card p-4 text-sm">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="flex items-center gap-1.5 truncate font-medium">
                    <FileSpreadsheet className="h-4 w-4 shrink-0 text-primary" />
                    <span className="truncate">{d.fileName}</span>
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Uploaded {formatDateIN(isoDay(d.createdAt))}
                    {d.createdByName ? ` by ${d.createdByName}` : ''}
                    {allShopsMode && d.shop ? ` · ${d.shop.code}` : ''}
                  </p>
                </div>
                <button
                  type="button"
                  className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-destructive"
                  title="Discard this import"
                  aria-label={`Discard the import ${d.fileName}`}
                  onClick={() => setDiscarding(d)}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5 text-xs">
                {d.stage === 'identify' && <Badge tone="warning">Items to identify: {d.counts.identify}</Badge>}
                {d.counts.ready > 0 && <Badge tone="success">Ready: {d.counts.ready}</Badge>}
                {d.counts.problems > 0 && <Badge tone="danger">With problems: {d.counts.problems}</Badge>}
                {d.counts.imported > 0 && <Badge tone="neutral">Imported: {d.counts.imported}</Badge>}
                {d.counts.discarded > 0 && <Badge tone="neutral">Discarded: {d.counts.discarded}</Badge>}
              </div>
              <Link to={`/purchases/import/${d.id}`} className="mt-3 inline-block">
                <Button size="xs">
                  {d.stage === 'identify' ? 'Continue identifying' : `Review ${left} invoice${left === 1 ? '' : 's'}`}
                  <ArrowRight className="ml-1 h-3 w-3" />
                </Button>
              </Link>
            </div>
          );
        })}
      </div>

      <div className="rounded-lg border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-2.5">
          <p className="text-sm text-muted-foreground">
            {filtered.length} invoice{filtered.length === 1 ? '' : 's'} waiting for approval
          </p>
          <div className="relative w-64">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(0);
              }}
              placeholder="Supplier, invoice or file…"
              className="w-full rounded-md border bg-field py-1.5 pl-8 pr-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
            />
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] text-sm">
            <thead>
              <tr className="border-b bg-subtle text-left text-xs text-muted-foreground">
                <th className="px-3 py-2 font-medium">Date</th>
                <th className="px-3 py-2 font-medium">Invoice</th>
                <th className="px-3 py-2 font-medium">Supplier</th>
                <th className="px-3 py-2 text-right font-medium">Units</th>
                <th className="px-3 py-2 text-right font-medium">Amount</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">From</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {shown.map((inv) => (
                <tr key={`${inv.draftId}|${inv.key}`} className="border-b last:border-0 hover:bg-subtle">
                  <td className="whitespace-nowrap px-3 py-2">{showDate(inv.invoiceDate)}</td>
                  <td className="px-3 py-2 font-mono text-xs">{inv.invoiceNumber || '—'}</td>
                  <td className="px-3 py-2 font-medium">{inv.supplier || '—'}</td>
                  <td className="px-3 py-2 text-right font-mono">{inv.units}</td>
                  <td className="px-3 py-2 text-right font-mono">{formatINR(inv.netAmount)}</td>
                  <td className="px-3 py-2">
                    {inv.status === 'identify' ? (
                      <Badge tone="warning">Items to identify</Badge>
                    ) : inv.status === 'problems' ? (
                      <Badge tone="danger" dot>{inv.problems} problem{inv.problems === 1 ? '' : 's'}</Badge>
                    ) : (
                      <Badge tone="success" dot>Ready</Badge>
                    )}
                  </td>
                  <td className="max-w-[16rem] px-3 py-2 text-xs text-muted-foreground">
                    <span className="block truncate" title={inv.fileName}>{inv.fileName}</span>
                    <span>
                      {formatDateIN(isoDay(inv.uploadedAt))}
                      {allShopsMode && inv.shop ? ` · ${inv.shop.code}` : ''}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-right">
                    <Link to={inv.stage === 'identify' ? `/purchases/import/${inv.draftId}` : reviewLink(inv)}>
                      <Button size="xs" variant={inv.status === 'ready' ? 'default' : 'outline'} className="whitespace-nowrap">
                        {inv.status === 'ready' ? 'Review & approve' : 'Review'}
                      </Button>
                    </Link>
                  </td>
                </tr>
              ))}
              {shown.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-3 py-8 text-center text-muted-foreground">Nothing matches.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {pages > 1 && (
          <div className="flex items-center justify-end gap-2 border-t px-4 py-2 text-sm">
            <Button variant="outline" size="sm" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</Button>
            <span className="text-muted-foreground">Page {page + 1} of {pages}</span>
            <Button variant="outline" size="sm" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>Next</Button>
          </div>
        )}
      </div>

      <ConfirmDialog
        isOpen={discarding !== null}
        title="Discard this import?"
        message={
          discarding
            ? `The ${discarding.counts.identify + discarding.counts.ready + discarding.counts.problems} invoice(s) of "${discarding.fileName}" still waiting are dropped. ` +
              'Invoices already imported from it stay in your purchases.'
            : ''
        }
        confirmText="Discard"
        variant="danger"
        loading={discard.isPending}
        onCancel={() => setDiscarding(null)}
        onConfirm={() => {
          if (!discarding) return;
          discard.mutate(discarding.id, {
            onSuccess: () => {
              toast.success(`Discarded "${discarding.fileName}".`);
              setDiscarding(null);
            },
            onError: (error) => {
              const e = error as { response?: { data?: { error?: string } }; message?: string };
              toast.error(e?.response?.data?.error ?? e?.message ?? 'Could not discard the import.');
              setDiscarding(null);
            },
          });
        }}
      />
    </div>
  );
}
