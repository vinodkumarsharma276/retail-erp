import { Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, ChevronsUpDown, ChevronUp, Download } from 'lucide-react';
import { cn } from '../lib/utils';
import { ColumnPicker } from './ColumnPicker';
import { ExportDialog } from './ExportDialog';
import { RefreshButton } from './ui/refresh-button';
import { exportCsv, exportExcel, printTable } from '../lib/table-export';
import { useTablePreferences } from '../hooks/useTablePreferences';

/**
 * Dragging across a cell to copy it ends in a click; that click shouldn't open
 * the row. (A plain click clears any selection first, so it still opens.)
 */
const selectingText = () => (window.getSelection()?.toString() ?? '').length > 0;

// ---------------------------------------------------------------------------
// Column definition
// ---------------------------------------------------------------------------
export interface Column<T> {
  /** Unique key for the column */
  key: string;
  /** Header label */
  header: string;
  /** Render function for the cell content */
  render: (row: T, index: number) => React.ReactNode;
  /** Optional header alignment */
  align?: 'left' | 'center' | 'right';
  /** Optional className for the td */
  className?: string;
  /** Hide this column in mobile card layout */
  hideOnMobile?: boolean;
  /** Lower numbers appear earlier in mobile card layout */
  mobilePriority?: number;
  /** Optional label override for mobile card layout */
  mobileLabel?: string;
  /** When true, header becomes a clickable sort toggle. */
  sortable?: boolean;
  /** Returns the value to sort by. Falls back to `(row as any)[key]`. */
  sortAccessor?: (row: T) => string | number | Date | null | undefined;
  /**
   * Keep this column on screen: it is what the row is identified by, or the
   * only way to act on it. Shown ticked and fixed in the column picker.
   */
  alwaysVisible?: boolean;
  /**
   * Start hidden: offered in the column picker, shown only once the viewer
   * turns it on. For tables with more columns than fit, such as a category's
   * full list of specifications.
   */
  defaultHidden?: boolean;
  /** Stop this column being dragged wider or narrower. */
  resizable?: boolean;
  /**
   * The cell as plain text, for export and print.
   *
   * Worth setting wherever `render` returns more than words — a badge, a
   * link, an amount in a coloured span — since otherwise the text has to be
   * dug back out of the rendered node.
   */
  exportValue?: (row: T) => string | number | null | undefined;
  /** Keep this column out of exports (row numbers, button clusters). */
  exportable?: boolean;
}

export type SortDir = 'asc' | 'desc';
interface SortState {
  key: string;
  dir: SortDir;
}

// ---------------------------------------------------------------------------
// Pagination state
// ---------------------------------------------------------------------------
export interface PaginationState {
  page: number;
  totalPages: number;
  totalItems: number;
  pageSize: number;
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------
interface DataTableProps<T> {
  columns: Column<T>[];
  data: T[];
  pagination?: PaginationState;
  onPageChange?: (page: number) => void;
  isLoading?: boolean;
  emptyMessage?: string;
  /** Unique key extractor, defaults to index */
  rowKey?: (row: T, index: number) => string;
  /** Optional row click handler. When set, rows show a pointer cursor. */
  onRowClick?: (row: T, index: number) => void;
  /** Initial sort to apply to the table. Column must be `sortable`. */
  defaultSort?: { key: string; dir: SortDir };
  /**
   * Tick rows off to act on several at once. Needs `rowKey`, since the
   * selection is kept by key and has to survive sorting and paging.
   */
  selection?: {
    selected: Set<string>;
    onChange: (next: Set<string>) => void;
    /** Rows that cannot be picked, with the reason, shown on hover. */
    disabledReason?: (row: T) => string | null;
  };
  /**
   * Hand sorting to whoever supplies the rows.
   *
   * Sorting in here can only ever order the page it was given, which on a
   * paginated list is the wrong answer: "most owed first" has to consider
   * every row, not the twenty on screen. When this is set the headers
   * report the click instead of reordering anything themselves.
   */
  serverSort?: {
    key: string | null;
    dir: SortDir;
    onChange: (key: string, dir: SortDir) => void;
  };
  /**
   * Names this table so the viewer's column choices and dragged widths can
   * be remembered between visits. Without it the table behaves as it always
   * did: every column, no picker, no drag handles.
   */
  tableId?: string;
  /**
   * Let a row open to show more underneath it.
   *
   * The row gains a chevron at the left and opens on click. Needs `rowKey`,
   * since which row is open has to survive a sort or a re-render. Returning
   * null for a row means that row does not open.
   */
  expandable?: {
    render: (row: T, index: number) => React.ReactNode;
    /** Open by default; omit for all closed. */
    defaultOpenKey?: string;
  };
  /**
   * Let this table be exported and printed.
   *
   * `fetchAll` is how the screen offers more than the page on show: without
   * it the dialog can only honestly offer the rows it has.
   */
  exportConfig?: {
    /** Used for the file name and the printed heading. */
    title: string;
    /** What the printed sheet says under the heading — the filters, usually. */
    subtitle?: string;
    totalCount?: number;
    fetchAll?: () => Promise<T[]>;
  };
  /**
   * Show a Refresh button above the table (default true). It reloads every query on screen
   * unless `onRefresh` says what to reload instead.
   */
  refreshable?: boolean;
  onRefresh?: () => Promise<unknown> | void;
}

/** Narrower than this and a column is unreadable rather than compact. */
const MIN_COLUMN_WIDTH = 60;
/** The tickbox column, which is `w-10` and never dragged. */
const SELECT_COLUMN_WIDTH = 40;
/** The chevron column on a table whose rows open. */
const EXPANDER_COLUMN_WIDTH = 32;

/**
 * Scale widths to add up to `available`, keeping their proportions, with no
 * column below the minimum. Columns that would be squeezed under it are held
 * at the minimum and the rest share what remains; if even that cannot fit,
 * every column sits at its minimum and the table scrolls.
 */
function fitWidths(widths: Record<string, number>, available: number): Record<string, number> {
  const keys = Object.keys(widths);
  if (available <= 0 || keys.length === 0) return widths;
  const floored = new Set<string>();
  let out: Record<string, number> = {};
  for (let pass = 0; pass <= keys.length; pass++) {
    const free = keys.filter((k) => !floored.has(k));
    const room = available - floored.size * MIN_COLUMN_WIDTH;
    const total = free.reduce((sum, k) => sum + widths[k], 0);
    if (free.length === 0 || room <= 0 || total <= 0) {
      return Object.fromEntries(keys.map((k) => [k, MIN_COLUMN_WIDTH]));
    }
    out = Object.fromEntries(keys.map((k) => [k, floored.has(k) ? MIN_COLUMN_WIDTH : (widths[k] * room) / total]));
    const under = free.filter((k) => out[k] < MIN_COLUMN_WIDTH);
    if (under.length === 0) break;
    for (const k of under) floored.add(k);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------
export function DataTable<T>({
  columns,
  data,
  pagination,
  onPageChange,
  isLoading = false,
  emptyMessage = 'No data found.',
  rowKey,
  onRowClick,
  defaultSort,
  selection,
  serverSort,
  tableId,
  exportConfig,
  expandable,
  refreshable = true,
  onRefresh,
}: DataTableProps<T>) {
  /** Which row is open. One at a time: two open rows push the rest off. */
  const [openKey, setOpenKey] = useState<string | null>(expandable?.defaultOpenKey ?? null);
  // Only on the desktop table: a row of tickboxes is no way to work on a phone.
  const picking = Boolean(selection && rowKey);
  /** Rows open to reveal more underneath. Needs a stable key per row. */
  const expanding = Boolean(expandable && rowKey);
  const keyOf = (row: T, idx: number) => (rowKey ? rowKey(row, idx) : String(idx));

  // ------ What this viewer wants to see, and how wide ------
  const { prefs, toggleColumn, setWidths, clearWidths, reset } = useTablePreferences(tableId);
  const tableRef = useRef<HTMLTableElement>(null);
  /**
   * How much room the table has.
   *
   * Needed because `min-width` on a cell is ignored under
   * `table-layout: fixed` — only `width` counts there — so the elastic
   * column's width has to be worked out rather than left to the browser,
   * or taking space off the others squeezes it to nothing and the column
   * vanishes from the table.
   *
   * Measured through a callback ref rather than an effect: the scrolling
   * box belongs to whichever branch is on screen, so it arrives after the
   * loading skeleton goes and an effect that ran once on mount would have
   * measured nothing.
   */
  const [viewportWidth, setViewportWidth] = useState(0);
  const observerRef = useRef<ResizeObserver | null>(null);
  const scrollRef = useCallback((node: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!node || typeof ResizeObserver === 'undefined') return;
    setViewportWidth(Math.round(node.getBoundingClientRect().width));
    const observer = new ResizeObserver(([entry]) => {
      setViewportWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(node);
    observerRef.current = observer;
  }, []);

  const canCustomise = Boolean(tableId);
  const hidden = useMemo(() => new Set(canCustomise ? prefs.hidden : []), [canCustomise, prefs.hidden]);
  const shown = useMemo(() => new Set(canCustomise ? prefs.shown : []), [canCustomise, prefs.shown]);
  const isVisible = useCallback(
    (col: Column<T>) =>
      Boolean(col.alwaysVisible) || (col.defaultHidden ? shown.has(col.key) : !hidden.has(col.key)),
    [hidden, shown],
  );

  /** Columns actually rendered, here and in the phone cards alike. */
  const visibleColumns = useMemo(() => columns.filter(isVisible), [columns, isVisible]);

  const mobileColumns = visibleColumns
    .filter((column) => !column.hideOnMobile)
    .sort((a, b) => (a.mobilePriority ?? 50) - (b.mobilePriority ?? 50));
  const [mobileTitleColumn, ...mobileDetailColumns] = mobileColumns;

  // ------ Sorting (client-side over current data slice) ------
  const [sort, setSort] = useState<SortState | null>(defaultSort ?? null);

  const sortedData = useMemo(() => {
    // Already ordered by whoever fetched it.
    if (serverSort) return data;
    if (!sort) return data;
    const col = columns.find((c) => c.key === sort.key);
    if (!col || !col.sortable) return data;
    const accessor =
      col.sortAccessor ?? ((row: T) => (row as Record<string, unknown>)[sort.key] as string | number | Date | null | undefined);
    const factor = sort.dir === 'asc' ? 1 : -1;
    const arr = [...data];
    arr.sort((a, b) => {
      const av = accessor(a);
      const bv = accessor(b);
      if (av == null && bv == null) return 0;
      if (av == null) return 1; // nulls last
      if (bv == null) return -1;
      if (av instanceof Date || bv instanceof Date) {
        const an = av instanceof Date ? av.getTime() : new Date(av as string).getTime();
        const bn = bv instanceof Date ? bv.getTime() : new Date(bv as string).getTime();
        return (an - bn) * factor;
      }
      if (typeof av === 'number' && typeof bv === 'number') {
        return (av - bv) * factor;
      }
      const as = String(av).toLowerCase();
      const bs = String(bv).toLowerCase();
      if (as < bs) return -1 * factor;
      if (as > bs) return 1 * factor;
      return 0;
    });
    return arr;
  }, [data, sort, columns, serverSort]);

  /** Rows on this page the user may actually pick. */
  const pickableKeys = useMemo(
    () =>
      picking
        ? sortedData
            .map((row, idx) => ({ key: keyOf(row, idx), why: selection!.disabledReason?.(row) ?? null }))
            .filter((r) => !r.why)
            .map((r) => r.key)
        : [],
    [picking, sortedData, selection],
  );

  const toggleSort = (key: string) => {
    if (serverSort) {
      // A fresh column starts on the order that column is usually read in:
      // names A to Z, amounts and counts biggest first.
      const col = columns.find((c) => c.key === key);
      const firstDir: SortDir = col?.align === 'right' ? 'desc' : 'asc';
      const next: SortDir =
        serverSort.key === key ? (serverSort.dir === 'asc' ? 'desc' : 'asc') : firstDir;
      serverSort.onChange(key, next);
      return;
    }
    setSort((prev) => {
      if (!prev || prev.key !== key) return { key, dir: 'asc' };
      if (prev.dir === 'asc') return { key, dir: 'desc' };
      return null; // third click clears
    });
  };

  /** What the header arrows should show. */
  const activeSort = serverSort ? { key: serverSort.key, dir: serverSort.dir } : sort;

  // ------ Column widths: always exactly the width of the page ------
  /**
   * Saved widths are proportions, not promises. On screen the columns are
   * always scaled to fill the room the table has — no dead band at the right
   * when they add up to less, and no last column pushed off the edge when
   * they add up to more. Before anyone has dragged anything, the starting
   * proportions are each column's natural width (measured once, from the
   * content, the moment there are rows to measure).
   *
   * Dragging keeps that true: the dragged edge follows the pointer and the
   * other columns give or take the difference in proportion, so the table
   * still ends at the right-hand edge. Only when every column is down to
   * its minimum does the table outgrow the page and scroll.
   */
  const extrasWidth = (picking ? SELECT_COLUMN_WIDTH : 0) + (expanding ? EXPANDER_COLUMN_WIDTH : 0);
  const availableWidth = viewportWidth > 0 ? viewportWidth - extrasWidth : 0;
  const visibleSignature = visibleColumns.map((col) => col.key).join('|');

  /** Natural widths, measured from the content for the columns now on show. */
  const [natural, setNatural] = useState<{ signature: string; widths: Record<string, number> } | null>(null);
  /** The drag in progress: every column's width, shown live before it is written down. */
  const [dragging, setDragging] = useState<{ key: string; widths: Record<string, number> } | null>(null);

  const baseWidths = useMemo(() => {
    const measured = natural?.signature === visibleSignature ? natural.widths : null;
    const known = visibleColumns.map((col) => prefs.widths[col.key] ?? measured?.[col.key]);
    const given = known.filter((w): w is number => w != null && w > 0);
    if (!given.length) return null;
    // A column shown since the widths were saved starts at the average.
    const fallback = given.reduce((a, b) => a + b, 0) / given.length;
    return Object.fromEntries(visibleColumns.map((col, i) => [col.key, known[i] ?? fallback]));
  }, [visibleColumns, visibleSignature, prefs.widths, natural]);

  const displayWidths = dragging?.widths ?? (baseWidths ? fitWidths(baseWidths, availableWidth) : null);
  const fixedLayout = displayWidths != null;
  const tableWidth = displayWidths
    ? Object.values(displayWidths).reduce((a, b) => a + b, 0) + extrasWidth
    : null;

  // First time there are rows to look at, take each column's natural width as
  // its starting proportion. Done before paint, so the page never shows the
  // unfitted layout.
  useLayoutEffect(() => {
    if (baseWidths || !tableRef.current || sortedData.length === 0) return;
    const widths: Record<string, number> = {};
    for (const cell of tableRef.current.querySelectorAll<HTMLTableCellElement>('thead th[data-col]')) {
      if (cell.dataset.col) widths[cell.dataset.col] = cell.getBoundingClientRect().width;
    }
    if (Object.keys(widths).length) setNatural({ signature: visibleSignature, widths });
  }, [baseWidths, visibleSignature, sortedData.length]);

  const startResize = (event: React.PointerEvent<HTMLSpanElement>, key: string) => {
    event.preventDefault();
    // The handle sits in the header; the header sorts. Not this click.
    event.stopPropagation();
    if (!tableRef.current) return;

    // What every column measures now: the fitted widths, or the browser's if
    // nothing has been measured yet.
    let current = displayWidths;
    if (!current) {
      current = {};
      for (const cell of tableRef.current.querySelectorAll<HTMLTableCellElement>('thead th[data-col]')) {
        if (cell.dataset.col) current[cell.dataset.col] = cell.getBoundingClientRect().width;
      }
    }
    const start = current;
    const startWidth = start[key] ?? MIN_COLUMN_WIDTH;
    const others = Object.keys(start).filter((k) => k !== key);
    const startX = event.clientX;

    /** Dragged column at the pointer; the others share what is left, in proportion. */
    const widthsAt = (dx: number): Record<string, number> => {
      if (availableWidth <= 0) return { ...start, [key]: Math.max(MIN_COLUMN_WIDTH, startWidth + dx) };
      const widest = Math.max(MIN_COLUMN_WIDTH, availableWidth - MIN_COLUMN_WIDTH * others.length);
      const width = Math.min(widest, Math.max(MIN_COLUMN_WIDTH, startWidth + dx));
      const rest = fitWidths(Object.fromEntries(others.map((k) => [k, start[k]])), availableWidth - width);
      return { ...rest, [key]: width };
    };

    // No pointer capture: the move and up listeners are on the window, which
    // already follows the pointer off the handle, and capture throws on a
    // synthetic event — taking the whole drag down with it.
    setDragging({ key, widths: widthsAt(0) });
    const onMove = (move: PointerEvent) => setDragging({ key, widths: widthsAt(move.clientX - startX) });
    const onUp = (up: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setWidths(widthsAt(up.clientX - startX));
      setDragging(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };
  const columnPickerItems = columns.map((col) => ({
    key: col.key,
    label: col.header || col.key,
    visible: isVisible(col),
    locked: col.alwaysVisible,
  }));
  const customised =
    prefs.hidden.length > 0 || prefs.shown.length > 0 || Object.keys(prefs.widths).length > 0;

  // ------ Getting the table out as a file or on paper ------
  const [exporting, setExporting] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);

  /** Columns worth offering: a row number or a button cluster is not data. */
  const exportableColumns = columns.filter((col) => col.exportable !== false && col.key !== 'sno');

  const runExport = async (choice: {
    columns: string[];
    scope: 'page' | 'all';
    format: 'csv' | 'excel' | 'print';
  }) => {
    if (!exportConfig) return;
    setExportBusy(true);
    try {
      const chosen = choice.columns
        .map((key) => exportableColumns.find((c) => c.key === key))
        .filter((c): c is Column<T> => c != null);

      const rows =
        choice.scope === 'all' && exportConfig.fetchAll
          ? await exportConfig.fetchAll()
          : sortedData;

      const fileName = exportConfig.title.replace(/[^\w.-]+/g, '-').toLowerCase();
      if (choice.format === 'csv') exportCsv(chosen, rows, fileName);
      else if (choice.format === 'excel') exportExcel(chosen, rows, fileName);
      else printTable(chosen, rows, exportConfig.title, exportConfig.subtitle);

      setExporting(false);
    } finally {
      setExportBusy(false);
    }
  };

  /**
   * Offered above the table whether or not there are rows: a filter that
   * matches nothing must not be the thing that traps a hidden column.
   */
  const toolbar =
    refreshable || canCustomise || exportConfig ? (
      <div className="hidden items-center justify-end gap-2 border-b border-border/60 px-3 py-1.5 md:flex">
        {refreshable && <RefreshButton onRefresh={onRefresh} className="mr-auto" />}
        {exportConfig && (
          <button
            type="button"
            onClick={() => setExporting(true)}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium',
              'text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
            )}
          >
            <Download className="h-3.5 w-3.5" />
            Export
          </button>
        )}
        {canCustomise && (
          <ColumnPicker
            items={columnPickerItems}
            onToggle={toggleColumn}
            onReset={reset}
            customised={customised}
          />
        )}
      </div>
    ) : null;

  const exportDialog =
    exporting && exportConfig ? (
      <ExportDialog
        title={exportConfig.title}
        columns={exportableColumns.map((col) => ({
          key: col.key,
          label: col.header || col.key,
          // Start from what is on screen: the usual want is this, as shown.
          selected: isVisible(col),
        }))}
        pageCount={sortedData.length}
        totalCount={exportConfig.totalCount}
        canExportAll={Boolean(exportConfig.fetchAll)}
        busy={exportBusy}
        onCancel={() => setExporting(false)}
        onConfirm={(choice) => void runExport(choice)}
      />
    ) : null;

  // Skeleton rows when loading
  if (isLoading) {
    return (
      <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
        {toolbar}
      {exportDialog}
        <div className="divide-y md:hidden">
          {Array.from({ length: 4 }).map((_, rowIdx) => (
            <div key={rowIdx} className="p-3">
              <div className="mb-3 h-4 w-2/3 skeleton rounded" />
              <div className="space-y-2">
                <div className="h-3 w-full skeleton rounded" />
                <div className="h-3 w-3/4 skeleton rounded" />
              </div>
            </div>
          ))}
        </div>
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/40">
                {visibleColumns.map((col) => (
                  <th
                    key={col.key}
                    className={cn(
                      'h-9 whitespace-nowrap px-3 text-left align-middle text-overline',
                      col.align === 'center' && 'text-center',
                      col.align === 'right' && 'text-right',
                    )}
                  >
                    {col.header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="stagger">
              {Array.from({ length: 5 }).map((_, rowIdx) => (
                <tr key={rowIdx} className="border-b last:border-0">
                  {visibleColumns.map((col) => (
                    <td key={col.key} className="px-3 py-2">
                      <div className="h-4 w-3/4 skeleton rounded" />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  // Empty state
  if (data.length === 0) {
    return (
      <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
        {toolbar}
      {exportDialog}
        <div className="hidden overflow-x-auto md:block">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/40">
                {visibleColumns.map((col) => (
                  <th
                    key={col.key}
                    className={cn(
                      'h-9 whitespace-nowrap px-3 text-left align-middle text-overline',
                      col.align === 'center' && 'text-center',
                      col.align === 'right' && 'text-right',
                    )}
                  >
                    {col.header}
                  </th>
                ))}
              </tr>
            </thead>
          </table>
        </div>
        <div className="flex flex-col items-center justify-center py-12 text-muted-foreground">
          <p className="text-sm">{emptyMessage}</p>
        </div>
      </div>
    );
  }

  // Determine visible page numbers (max 5 around current)
  const pageNumbers: number[] = [];
  if (pagination) {
    const { page, totalPages } = pagination;
    let start = Math.max(1, page - 2);
    const end = Math.min(totalPages, start + 4);
    start = Math.max(1, end - 4);
    for (let i = start; i <= end; i++) {
      pageNumbers.push(i);
    }
  }

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card shadow-sm">
      <div className="stagger divide-y md:hidden">
        {sortedData.map((row, idx) => (
          <div
            key={rowKey ? rowKey(row, idx) : idx}
            onClick={onRowClick ? () => !selectingText() && onRowClick(row, idx) : undefined}
            role={onRowClick ? 'button' : undefined}
            tabIndex={onRowClick ? 0 : undefined}
            onKeyDown={onRowClick ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onRowClick(row, idx);
              }
            } : undefined}
            className={cn(
              'block w-full p-3 text-left transition-colors',
              onRowClick ? 'cursor-pointer hover:bg-subtle' : 'cursor-default',
            )}
          >
            {mobileTitleColumn && (
              <div className="mb-2 flex items-start justify-between gap-3 text-sm font-semibold">
                <span className="min-w-0 flex-1 break-words">{mobileTitleColumn.render(row, idx)}</span>
              </div>
            )}
            <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
              {mobileDetailColumns.slice(0, 6).map((col) => (
                <div key={col.key} className="min-w-0">
                  <dt className="text-muted-foreground">{col.mobileLabel ?? col.header}</dt>
                  <dd className="mt-0.5 break-words text-foreground">{col.render(row, idx)}</dd>
                </div>
              ))}
            </dl>
          </div>
        ))}
      </div>

      {toolbar}
      {exportDialog}

      <div ref={scrollRef} className="hidden overflow-x-auto md:block">
        <table
          ref={tableRef}
          className={cn('text-sm', fixedLayout ? 'table-fixed' : 'w-full')}
          // Fixed layout honours column widths only on a table whose own
          // width is stated, so it is the sum of the fitted columns.
          style={tableWidth != null ? { width: tableWidth } : undefined}
        >
          <thead>
            <tr className="border-b border-border bg-muted/40">
              {expanding && <th className="h-9 w-8 px-2" aria-label="Open row" />}
              {picking && (
                <th className="h-9 w-10 px-3 text-left align-middle">
                  <input
                    type="checkbox"
                    aria-label="Select every row on this page"
                    className="h-4 w-4"
                    checked={pickableKeys.length > 0 && pickableKeys.every((k) => selection!.selected.has(k))}
                    ref={(el) => {
                      if (el) {
                        const picked = pickableKeys.filter((k) => selection!.selected.has(k)).length;
                        el.indeterminate = picked > 0 && picked < pickableKeys.length;
                      }
                    }}
                    onChange={(event) => {
                      const next = new Set(selection!.selected);
                      for (const k of pickableKeys) {
                        if (event.target.checked) next.add(k);
                        else next.delete(k);
                      }
                      selection!.onChange(next);
                    }}
                  />
                </th>
              )}
              {visibleColumns.map((col) => {
                const isActive = activeSort?.key === col.key;
                const Icon = !isActive ? ChevronsUpDown : activeSort?.dir === 'asc' ? ChevronUp : ChevronDown;
                const width = displayWidths?.[col.key];
                const canResize = canCustomise && col.resizable !== false;
                return (
                  <th
                    key={col.key}
                    data-col={col.key}
                    style={width ? { width, minWidth: width, maxWidth: width } : undefined}
                    className={cn(
                      'group/th relative h-9 px-3 text-left align-middle text-overline',
                      // Fixed layout has to be allowed to clip, or a long
                      // header keeps the column wider than it was given.
                      fixedLayout ? 'truncate' : 'whitespace-nowrap',
                      col.align === 'center' && 'text-center',
                      col.align === 'right' && 'text-right',
                    )}
                  >
                    {canResize && (
                      <span
                        role="separator"
                        aria-orientation="vertical"
                        aria-label={`Resize ${col.header || col.key} column`}
                        onPointerDown={(e) => startResize(e, col.key)}
                        // Back to the columns' natural proportions. All of them:
                        // the widths are one set of proportions, not separate.
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          clearWidths();
                        }}
                        className={cn(
                          'absolute right-0 top-0 z-10 h-full w-2 translate-x-1/2 cursor-col-resize select-none',
                          'after:absolute after:inset-y-1 after:left-1/2 after:w-px after:-translate-x-1/2',
                          'after:bg-border after:opacity-0 after:transition-opacity',
                          'hover:after:opacity-100 group-hover/th:after:opacity-60',
                          dragging?.key === col.key && 'after:bg-primary after:opacity-100',
                        )}
                      />
                    )}
                    {col.sortable ? (
                      <button
                        type="button"
                        onClick={() => toggleSort(col.key)}
                        className={cn(
                          'group inline-flex max-w-full items-center gap-1 select-none hover:text-foreground transition-colors',
                          col.align === 'right' && 'flex-row-reverse',
                          isActive && 'text-foreground',
                        )}
                      >
                        <span className="truncate">{col.header}</span>
                        <Icon
                          className={cn(
                            'h-3.5 w-3.5 transition-opacity',
                            isActive ? 'opacity-100' : 'opacity-40 group-hover:opacity-80',
                          )}
                        />
                      </button>
                    ) : (
                      col.header
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="stagger">
            {sortedData.map((row, idx) => {
              const rowId = keyOf(row, idx);
              const expandedContent = expanding ? expandable!.render(row, idx) : null;
              const canOpen = expandedContent != null;
              const isOpen = canOpen && openKey === rowId;
              return (
              <Fragment key={rowId}>
              <tr
                onClick={
                  canOpen
                    ? () => !selectingText() && setOpenKey(isOpen ? null : rowId)
                    : onRowClick
                      ? () => !selectingText() && onRowClick(row, idx)
                      : undefined
                }
                className={cn(
                  'border-b border-border/60 transition-colors last:border-0 hover:bg-subtle',
                  (onRowClick || canOpen) && 'cursor-pointer',
                  picking && selection!.selected.has(rowId) && 'bg-primary/5',
                  isOpen && 'bg-subtle',
                )}
              >
                {expanding && (
                  <td className="w-8 px-2 py-2 align-middle text-muted-foreground">
                    {canOpen &&
                      (isOpen ? (
                        <ChevronDown className="h-4 w-4" />
                      ) : (
                        <ChevronRight className="h-4 w-4" />
                      ))}
                  </td>
                )}
                {picking && (() => {
                  const key = keyOf(row, idx);
                  const why = selection!.disabledReason?.(row) ?? null;
                  return (
                    <td
                      // The reason sits on the cell, not the box: a disabled
                      // input fires no hover, so a tooltip on it never shows.
                      className={cn('w-10 px-3 py-2 align-middle', why && 'cursor-not-allowed')}
                      title={why ?? undefined}
                      // The row itself may open the record; ticking it must not.
                      onClick={(event) => event.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        className="h-4 w-4 disabled:cursor-not-allowed disabled:opacity-40"
                        aria-label={why ? `Cannot select this row: ${why}` : 'Select this row'}
                        checked={selection!.selected.has(key)}
                        disabled={Boolean(why)}
                        onChange={(event) => {
                          const next = new Set(selection!.selected);
                          if (event.target.checked) next.add(key);
                          else next.delete(key);
                          selection!.onChange(next);
                        }}
                      />
                    </td>
                  );
                })()}
                {visibleColumns.map((col) => (
                  <td
                    key={col.key}
                    className={cn(
                      'px-3 py-2 align-middle',
                      // Under fixed layout a cell has to clip, or its
                      // contents hold the column open against the drag.
                      fixedLayout && 'truncate',
                      col.align === 'center' && 'text-center',
                      col.align === 'right' && 'text-right',
                      col.className,
                    )}
                  >
                    {col.render(row, idx)}
                  </td>
                ))}
              </tr>
              {isOpen && (
                <tr className="bg-muted/20">
                  <td
                    colSpan={visibleColumns.length + (picking ? 1 : 0) + 1}
                    className="px-6 py-3"
                  >
                    {expandedContent}
                  </td>
                </tr>
              )}
              </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {pagination && pagination.totalPages > 1 && onPageChange && (
        <div className="flex flex-col gap-3 border-t px-3 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-4">
          <p className="text-sm text-muted-foreground">
            Showing{' '}
            {(pagination.page - 1) * pagination.pageSize + 1}
            {' - '}
            {Math.min(pagination.page * pagination.pageSize, pagination.totalItems)}
            {' of '}
            {pagination.totalItems} items
          </p>

          <div className="flex items-center gap-1">
            {/* First */}
            <button
              onClick={() => onPageChange(1)}
              disabled={pagination.page === 1}
              className="rounded-md p-1.5 text-muted-foreground hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              title="First page"
            >
              <ChevronsLeft className="h-4 w-4" />
            </button>

            {/* Previous */}
            <button
              onClick={() => onPageChange(pagination.page - 1)}
              disabled={pagination.page === 1}
              className="rounded-md p-1.5 text-muted-foreground hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              title="Previous page"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>

            {/* Page numbers */}
            {pageNumbers.map((num) => (
              <button
                key={num}
                onClick={() => onPageChange(num)}
                className={cn(
                  'min-w-[32px] rounded-md px-2 py-1 text-sm font-medium transition-colors',
                  num === pagination.page
                    ? 'bg-primary text-primary-foreground'
                    : 'text-muted-foreground hover:bg-muted',
                )}
              >
                {num}
              </button>
            ))}

            {/* Next */}
            <button
              onClick={() => onPageChange(pagination.page + 1)}
              disabled={pagination.page === pagination.totalPages}
              className="rounded-md p-1.5 text-muted-foreground hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              title="Next page"
            >
              <ChevronRight className="h-4 w-4" />
            </button>

            {/* Last */}
            <button
              onClick={() => onPageChange(pagination.totalPages)}
              disabled={pagination.page === pagination.totalPages}
              className="rounded-md p-1.5 text-muted-foreground hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              title="Last page"
            >
              <ChevronsRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
