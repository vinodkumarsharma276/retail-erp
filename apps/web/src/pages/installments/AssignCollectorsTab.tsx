import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Info, Search, UserCheck } from 'lucide-react';
import type { AssignableAccount } from '@retailerp/shared-types';
import { formatDateIN, formatINR } from '@retailerp/shared-utils';
import { DataTable, type Column } from '../../components/DataTable';
import { Button } from '../../components/ui/button';
import { Input } from '../../components/ui/input';
import { Label } from '../../components/ui/label';
import { Select } from '../../components/ui/select';
import { useDebounce } from '../../hooks/useDebounce';
import { usePermission } from '../../hooks/usePermission';
import {
  MAX_ASSIGN,
  fetchMatchingIds,
  useAssignAccountsMutation,
  useAssignmentsQuery,
  useAssignmentSummaryQuery,
  type AssignmentFilters,
} from '../../hooks/useCollectorAssignments';
import { apiErrorText } from '../../lib/api-error';
import { isAllShops, useShopStore } from '../../stores/shop-store';
import { useToast } from '../../stores/toast-store';
import { CollectorOptions } from './CollectorOptions';

const PAGE_SIZE = 50;
const accounts = (n: number) => `${n} account${n === 1 ? '' : 's'}`;

/** Hands installment accounts to collectors, who see only the ones assigned to them. */
export function AssignCollectorsTab({ zones }: { zones: readonly string[] }) {
  const navigate = useNavigate();
  const toast = useToast();
  const shopId = useShopStore((s) => s.currentShopId);
  const canSeeZone = usePermission('view.customer.address.zone');

  const [collector, setCollector] = useState('');
  const [zone, setZone] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [giveTo, setGiveTo] = useState('');
  const [selectingAll, setSelectingAll] = useState(false);

  const q = useDebounce(search.trim(), 300);
  const filters: AssignmentFilters = { collector, zone, q };
  const { data, isLoading, isError } = useAssignmentsQuery(filters, page, PAGE_SIZE);
  const { data: summary } = useAssignmentSummaryQuery();
  const assign = useAssignAccountsMutation();

  const rows = data?.data ?? [];
  const totalItems = data?.pagination.totalItems ?? 0;
  const people = summary?.collectors ?? [];
  const person = people.find((c) => c.id === giveTo);

  /** A new filter shows other accounts, so ticks from before would be assigned unseen. */
  const filterBy = (apply: () => void) => {
    apply();
    setPage(1);
    setPicked(new Set());
  };

  const save = (collectorId: string | null) => {
    const scheduleIds = [...picked];
    assign.mutate(
      { scheduleIds, collectorId },
      {
        onSuccess: ({ changed }) => {
          const kept = scheduleIds.length - changed;
          const already = kept === 0 ? '' : ` ${accounts(kept)} already ${collectorId ? 'theirs' : 'not assigned'}.`;
          toast.success(
            (collectorId ? `${accounts(changed)} assigned to ${person?.name}.` : `${accounts(changed)} no longer assigned to anyone.`) + already,
          );
          setPicked(new Set());
          setPage(1);
        },
        onError: (error) => toast.error(apiErrorText(error, 'Could not assign the accounts.')),
      },
    );
  };

  const pickAll = async () => {
    setSelectingAll(true);
    try {
      setPicked(new Set(await fetchMatchingIds(filters)));
    } catch (error) {
      toast.error(apiErrorText(error, 'Could not select the accounts.'));
    } finally {
      setSelectingAll(false);
    }
  };

  const columns = useMemo<Column<AssignableAccount>[]>(
    () => [
      ...(isAllShops(shopId)
        ? [{ key: 'shop', header: 'Shop', render: (row: AssignableAccount) => row.shopCode, className: 'w-20' }]
        : []),
      {
        key: 'customer',
        header: 'Customer',
        alwaysVisible: true,
        mobilePriority: 1,
        exportValue: (row) => `${row.customer.name} ${row.customer.phone}`,
        render: (row) => (
          <div>
            <p className="font-medium">{row.customer.name}</p>
            <p className="text-xs text-muted-foreground">{row.customer.phone}</p>
          </div>
        ),
      },
      {
        key: 'ledger',
        header: 'Ledger / sale',
        exportValue: (row) => `${row.ledgerNumber} ${row.saleNumber}`,
        render: (row) => (
          <div className="font-mono text-xs">
            <p>{row.ledgerNumber || '-'}</p>
            <p className="text-muted-foreground">{row.saleNumber}</p>
          </div>
        ),
      },
      {
        key: 'area',
        header: 'Area',
        exportValue: (row) => [canSeeZone && row.customer.zone, row.customer.area].filter(Boolean).join(', '),
        render: (row) => (
          <div className="text-sm">
            {canSeeZone && row.customer.zone && <p className="font-medium">{row.customer.zone}</p>}
            <p className="text-muted-foreground">{row.customer.area || '-'}</p>
          </div>
        ),
      },
      { key: 'owed', header: 'Owed', align: 'right', exportValue: (row) => row.owed, render: (row) => formatINR(row.owed) },
      {
        key: 'overdue',
        header: 'Overdue',
        align: 'right',
        exportValue: (row) => row.overdue,
        render: (row) =>
          row.overdue > 0 ? (
            <span className="font-semibold text-destructive">{formatINR(row.overdue)}</span>
          ) : (
            <span className="text-muted-foreground">-</span>
          ),
      },
      {
        key: 'nextDue',
        header: 'Oldest unpaid EMI',
        exportValue: (row) => (row.nextDue ? formatDateIN(row.nextDue) : ''),
        render: (row) => (row.nextDue ? formatDateIN(row.nextDue) : '-'),
      },
      {
        key: 'collector',
        header: 'Collector',
        alwaysVisible: true,
        mobilePriority: 2,
        exportValue: (row) => row.collector?.name ?? 'Not assigned',
        render: (row) =>
          row.collector ? (
            <span className="font-medium">{row.collector.name}</span>
          ) : (
            <div>
              <span className="rounded-full bg-warning-muted px-2 py-0.5 text-xs font-semibold text-warning">Not assigned</span>
              {row.formerCollector && (
                <p className="mt-1 text-xs text-muted-foreground">{row.formerCollector} can no longer collect here</p>
              )}
            </div>
          ),
      },
    ],
    [shopId, canSeeZone],
  );

  return (
    <div className="space-y-4">
      {summary && (
        <div className="grid grid-cols-2 gap-3 sm:max-w-md">
          <button
            type="button"
            onClick={() => filterBy(() => setCollector('none'))}
            className="rounded-lg border bg-card px-3 py-2 text-left hover:bg-muted/50"
            title="Show the accounts nobody is working on"
          >
            <p className="text-caption">Not assigned</p>
            <p className={`font-mono text-xl font-semibold ${summary.unassigned > 0 ? 'text-warning' : ''}`}>{summary.unassigned}</p>
          </button>
          <button
            type="button"
            onClick={() => filterBy(() => setCollector(''))}
            className="rounded-lg border bg-card px-3 py-2 text-left hover:bg-muted/50"
            title="Show every open account"
          >
            <p className="text-caption">Open accounts</p>
            <p className="font-mono text-xl font-semibold">{summary.total}</p>
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-end gap-3">
        <div className="relative min-w-[14rem] max-w-md flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label="Search accounts"
            value={search}
            onChange={(e) => filterBy(() => setSearch(e.target.value))}
            placeholder="Name, phone, ledger number or area"
            className="pl-9"
          />
        </div>
        <div>
          <Label htmlFor="filter-collector">Collector</Label>
          <Select id="filter-collector" value={collector} onChange={(e) => filterBy(() => setCollector(e.target.value))}>
            <option value="">Everyone</option>
            <option value="none">Not assigned{summary ? ` (${summary.unassigned})` : ''}</option>
            <CollectorOptions collectors={people} counts />
          </Select>
        </div>
        {canSeeZone && (
          <div>
            <Label htmlFor="filter-zone">Zone</Label>
            <Select id="filter-zone" value={zone} onChange={(e) => filterBy(() => setZone(e.target.value))}>
              <option value="">All zones</option>
              {zones.map((z) => (
                <option key={z} value={z}>{z}</option>
              ))}
            </Select>
          </div>
        )}
      </div>

      {summary && people.length === 0 && (
        <p className="flex items-start gap-2 rounded-md border bg-muted/40 px-3 py-2 text-sm">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          Nobody can collect in this shop yet. Under Settings, Roles &amp; Users, give someone this shop and a role that can record installment payments.
        </p>
      )}

      {picked.size > 0 ? (
        <div className="rounded-lg border border-primary/40 bg-primary/5 px-4 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="text-sm font-medium">{accounts(picked.size)} selected</span>
            <Select aria-label="Assign to" value={giveTo} onChange={(e) => setGiveTo(e.target.value)}>
              <option value="">Choose a collector</option>
              <CollectorOptions collectors={people} />
            </Select>
            <Button
              size="sm"
              icon={<UserCheck className="h-3.5 w-3.5" />}
              disabled={!person || assign.isPending || picked.size > MAX_ASSIGN}
              onClick={() => save(giveTo)}
            >
              Assign
            </Button>
            <Button variant="outline" size="sm" disabled={assign.isPending || picked.size > MAX_ASSIGN} onClick={() => save(null)}>
              Remove collector
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setPicked(new Set())}>
              Clear selection
            </Button>
          </div>
          {picked.size > MAX_ASSIGN ? (
            <p className="mt-2 text-xs text-destructive">At most {MAX_ASSIGN} accounts can be assigned at a time.</p>
          ) : (
            totalItems > rows.length &&
            rows.every((row) => picked.has(row.scheduleId)) &&
            picked.size < Math.min(totalItems, MAX_ASSIGN) && (
              <button
                type="button"
                onClick={() => void pickAll()}
                disabled={selectingAll}
                className="mt-2 text-xs font-medium text-primary underline-offset-4 hover:underline disabled:opacity-60"
              >
                {selectingAll ? 'Selecting...' : `Select ${totalItems > MAX_ASSIGN ? `the first ${MAX_ASSIGN} of ${totalItems}` : `all ${totalItems}`}`}
              </button>
            )
          )}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          <span className="hidden md:inline">Tick accounts to assign them. </span>
          <span className="md:hidden">Open an account to change its collector; assigning many at once needs a wider screen. </span>
          A collector sees only the accounts assigned to them.
        </p>
      )}

      {isError ? (
        <div className="rounded-md border border-destructive/30 bg-destructive-muted px-3 py-2 text-sm text-destructive">
          Could not load the accounts.
        </div>
      ) : (
        <DataTable<AssignableAccount>
          tableId="installments-assign"
          columns={columns}
          data={rows}
          isLoading={isLoading}
          rowKey={(row) => row.scheduleId}
          selection={{ selected: picked, onChange: setPicked }}
          pagination={data && { ...data.pagination, pageSize: PAGE_SIZE }}
          onPageChange={setPage}
          onRowClick={(row) => navigate(`/installments/${row.scheduleId}`)}
          emptyMessage={summary?.total === 0 ? 'There are no open installment accounts in this shop.' : 'No accounts match these filters.'}
        />
      )}
    </div>
  );
}
