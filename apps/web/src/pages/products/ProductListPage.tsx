import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useCanCheck } from '../../hooks/usePermission';
import {
  ShoppingCart,
  ArrowRightLeft,
  FolderInput,
  Loader2 } from 'lucide-react';
import { RefileModelDialog } from '../../components/RefileModelDialog';
import { useDebounce } from '../../hooks/useDebounce';
import { DataTable } from '../../components/DataTable';
import type { Column } from '../../components/DataTable';
import {
  useProductsQuery,
  useProductsGroupedQuery,
  useCategoryTreeQuery,
  useProductCategoryCountsQuery,
  useCategoryFamilyAttributesQuery,
  type ProductGroupRow,
} from '../../hooks/useProducts';
import { useShopStore, isAllShops } from '../../stores/shop-store';
import { DateInput } from '../../components/DateInput';
import { PageHeader } from '../../components/PageHeader';
import { FilterBar, FilterField } from '../../components/FilterBar';
import { Button } from '../../components/ui/button';
import { useSavedFilters } from '../../hooks/useSavedFilters';
import { Select } from '../../components/ui/select';
import { Tabs } from '../../components/ui/tabs';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuIconTrigger,
  DropdownMenuItem,
} from '../../components/ui/dropdown-menu';
import { StatusBadge } from '../../components/StatusBadge';
import { IncompleteProductBadge } from '../../components/IncompleteProductBadge';
import { SerialPickerDialog } from '../../components/SerialPickerDialog';
import {
  formatINR,
  formatDateIN,
  getCurrentFinancialYearRange,
  getLastFinancialYearRange,
} from '@retailerp/shared-utils';
import { ProductStatus } from '@retailerp/shared-types';
import type { Product, ProductCategory } from '@retailerp/shared-types';

const PAGE_SIZE = 20;

/** Specification columns shown before the rest wait in the column picker. */
const SPEC_COLUMNS_SHOWN = 4;

/** Category details that are not a column: the brand has its own, IMEIs are per unit. */
const NOT_SPEC_COLUMNS = new Set(['brand', 'imeiNumbers']);
const NOT_SPEC_TYPES = new Set(['file', 'hidden']);

export function ProductListPage() {
  const navigate = useNavigate();
  const can = useCanCheck();
  const canSell = ['sales.create_full_payment', 'sales.create_partial_with_promise', 'sales.create_self_finance', 'sales.create_company_finance'].some(can);
  const canTransfer = can('transfers.initiate');
  const canSeeCost = can('products.view_dp');
  const canEdit = can('products.edit');
  const [searchParams, setSearchParams] = useSearchParams();
  /** The model line whose category is being changed. */
  const [refiling, setRefiling] = useState<ProductGroupRow | null>(null);

  // ------ Filters state (URL search params) ------
  // Opened plainly, the list comes back on the category last chosen here; an address with filters
  // of its own (a link to one invoice's products) is taken as it is.
  const { saved: savedCategory, save: saveCategory } = useSavedFilters('products');
  const filtersIn = (address: URLSearchParams) =>
    new URLSearchParams(address.toString() === '' ? savedCategory : address);
  const filters = filtersIn(searchParams);

  const { data: categoryTree } = useCategoryTreeQuery();
  const rootCategories = categoryTree ?? [];
  // No category = every category, and so is one that is no longer on the list (moved or switched
  // off since it was saved). Older links say "all".
  const rootCategoryParam = filters.get('rootCategoryId') || '';
  const chosenRoot = rootCategories.find((c) => c.id === rootCategoryParam);
  const rootCategoryId =
    rootCategoryParam !== 'all' && (!categoryTree || chosenRoot) ? rootCategoryParam : '';
  const subCategoryParam = filters.get('subCategoryId') || '';
  const subCategoryId =
    rootCategoryId && (!categoryTree || chosenRoot?.children?.some((c) => c.id === subCategoryParam)) ? subCategoryParam : '';

  const page = Number(filters.get('page')) || 1;
  const statusFilter = filters.get('statusFilter') || '';
  const searchText = filters.get('searchText') || '';
  const dateFrom = filters.get('dateFrom') || '';
  const dateTo = filters.get('dateTo') || '';
  const debouncedSearch = useDebounce(searchText, 300);

  const updateFilters = (updates: Record<string, string>) => {
    setSearchParams((prev) => {
      const next = filtersIn(prev);
      for (const [key, value] of Object.entries(updates)) {
        if (value) {
          next.set(key, value);
        } else {
          next.delete(key);
        }
      }
      return next;
    }, { replace: true });
  };

  // ------ Categories ------
  // "All Shops" mode is read-only — we hide write actions (Sell, Transfer)
  // because they would silently use the user's primary shop, which is
  // confusing. The user must pick a specific shop first.
  const currentShopId = useShopStore((s) => s.currentShopId);
  const allShopsMode = isAllShops(currentShopId);

  // Another shop chosen in the header while here: show the category last chosen in that shop.
  const shownShopId = useRef(currentShopId);
  useEffect(() => {
    if (shownShopId.current === currentShopId) return;
    shownShopId.current = currentShopId;
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      const hadCategory = next.has('rootCategoryId');
      for (const name of ['rootCategoryId', 'subCategoryId', 'page']) next.delete(name);
      // A search across every category stays one. An address left empty takes the saved category itself.
      if (next.toString() !== '' && (hadCategory || !next.has('searchText'))) {
        for (const [name, value] of Object.entries(savedCategory)) next.set(name, value);
      }
      return next;
    }, { replace: true });
  }, [currentShopId, savedCategory, setSearchParams]);

  // How many units sit in each category, counting everything under it.
  const countsQuery = useProductCategoryCountsQuery(statusFilter || undefined);
  const unitsUnder = useMemo(() => {
    const counts = countsQuery.data ?? {};
    const totals = new Map<string, number>();
    const walk = (node: ProductCategory): number => {
      const total =
        (counts[node.id] ?? 0) + (node.children ?? []).reduce((sum, child) => sum + walk(child), 0);
      totals.set(node.id, total);
      return total;
    };
    for (const root of categoryTree ?? []) walk(root);
    return totals;
  }, [countsQuery.data, categoryTree]);
  const searching = debouncedSearch.trim().length >= 3;

  /** "TV › LED TV": a sub-type on its own reads like a family of its own. */
  const categoryPaths = useMemo(() => {
    const paths = new Map<string, string>();
    const walk = (nodes: ProductCategory[], prefix: string) => {
      for (const node of nodes) {
        const path = prefix ? `${prefix} › ${node.name}` : node.name;
        paths.set(node.id, path);
        walk(node.children ?? [], path);
      }
    };
    walk(categoryTree ?? [], '');
    return paths;
  }, [categoryTree]);
  const withCount = (category: ProductCategory) => {
    const units = unitsUnder.get(category.id) ?? 0;
    return units > 0 ? `${category.name} (${units})` : category.name;
  };

  const subCategories: ProductCategory[] = useMemo(() => {
    if (!rootCategoryId || !categoryTree) return [];
    const root = categoryTree.find((c) => c.id === rootCategoryId);
    return root?.children ?? [];
  }, [rootCategoryId, categoryTree]);

  // Active filter category: subcategory if selected, else root category
  const activeCategoryId = subCategoryId || rootCategoryId || undefined;

  // Grouped products query — one row per (shop, category, brand, model, status).
  // The chosen category's own details become columns: the first few on
  // screen, the rest in the column picker.
  const familyAttributesQuery = useCategoryFamilyAttributesQuery(activeCategoryId);
  const specColumns: Column<ProductGroupRow>[] = (familyAttributesQuery.data ?? [])
    .filter((a) => !NOT_SPEC_COLUMNS.has(a.attributeName) && !NOT_SPEC_TYPES.has(a.attributeType))
    .map((attribute, index) => ({
      key: `spec:${attribute.attributeName}`,
      header: attribute.attributeLabel,
      defaultHidden: index >= SPEC_COLUMNS_SHOWN,
      hideOnMobile: true,
      sortable: true,
      sortAccessor: (g: ProductGroupRow) => g.specs?.[attribute.attributeName] ?? '',
      render: (g: ProductGroupRow) => {
        const value = g.specs?.[attribute.attributeName];
        return value ? value : <span className="text-muted-foreground">-</span>;
      },
      exportValue: (g: ProductGroupRow) => g.specs?.[attribute.attributeName] ?? '',
    }));

  const groupedQuery = useProductsGroupedQuery({
    page,
    pageSize: PAGE_SIZE,
    categoryId: activeCategoryId,
    status: statusFilter || undefined,
    search: searching ? debouncedSearch.trim() : undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
  });

  // Nothing in the chosen category: is there something under another one?
  const nothingHere = !!activeCategoryId && groupedQuery.data?.pagination.totalItems === 0;
  const elsewhereQuery = useProductsGroupedQuery({
    page: 1,
    pageSize: 1,
    status: statusFilter || undefined,
    search: searching ? debouncedSearch.trim() : undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
  }, nothingHere);
  const elsewhere = nothingHere ? elsewhereQuery.data?.pagination.totalItems ?? 0 : 0;

  const groups = groupedQuery.data?.data ?? [];
  const pagination = groupedQuery.data?.pagination;

  // Serial-picker dialog state — used by the top-level Sell / Transfer
  // actions on a grouped row (the user must pick which physical unit).
  const [pickerState, setPickerState] = useState<
    | {
        action: 'sell' | 'transfer';
        brand: string;
        modelNumber: string;
        categoryId: string;
        shopId?: string;
      }
    | null
  >(null);

  // ------ Clear filters ------
  const hasFilters =
    rootCategoryId || statusFilter || searchText || dateFrom || dateTo;
  const clearFilters = () => {
    saveCategory({});
    setSearchParams({}, { replace: true });
  };

  // Financial-year preset backing the segmented control. Unlike Sales, this
  // page has no default range, so an empty range is also "custom".
  const currentFyRange = getCurrentFinancialYearRange();
  const lastFyRange = getLastFinancialYearRange();
  const fyPreset: 'current' | 'last' | 'custom' =
    dateFrom === currentFyRange.dateFrom && dateTo === currentFyRange.dateTo
      ? 'current'
      : dateFrom === lastFyRange.dateFrom && dateTo === lastFyRange.dateTo
        ? 'last'
        : 'custom';

  const activeFilterCount = [
    !!rootCategoryId || !!subCategoryId,
    !!statusFilter,
    !!dateFrom || !!dateTo,
  ].filter(Boolean).length;

  // ------ Handlers ------
  const handleRootCategoryChange = (id: string) => {
    saveCategory({ rootCategoryId: id });
    updateFilters({ rootCategoryId: id, subCategoryId: '', page: '1' });
  };

  const handleSubCategoryChange = (id: string) => {
    saveCategory({ rootCategoryId, subCategoryId: id });
    updateFilters({ subCategoryId: id, page: '1' });
  };

  const handleStatusChange = (status: string) => {
    updateFilters({ statusFilter: status, page: '1' });
  };

  // ------ Group row helpers ------
  const groupKey = (g: ProductGroupRow) =>
    `${g.shopId}|${g.categoryId}|${g.brand}|${g.modelNumber}|${g.status}`;

  /**
   * The stock list on the shared table, like every other list in the app.
   *
   * It was hand-rolled, which is why it looked nothing like Distributors or
   * Purchases and got none of the column picking, dragging, exporting or
   * whole-list sorting the others have.
   */
  const columns: Column<ProductGroupRow>[] = [
    ...(allShopsMode
      ? [
          {
            key: 'shop',
            header: 'Shop',
            render: (g: ProductGroupRow) =>
              g.shop ? (
                <span className="inline-flex items-center rounded-md bg-muted px-2 py-0.5 text-xs font-medium">
                  {g.shop.code}
                </span>
              ) : (
                <span className="text-muted-foreground">-</span>
              ),
            exportValue: (g: ProductGroupRow) => g.shop?.code ?? '',
          },
        ]
      : []),
    {
      key: 'brand',
      header: 'Brand',
      sortable: true,
      sortAccessor: (g) => g.brand,
      className: 'font-medium',
      render: (g) => g.brand,
    },
    {
      key: 'modelNumber',
      header: 'Model',
      sortable: true,
      sortAccessor: (g) => g.modelNumber,
      render: (g) => (
        <span className="inline-flex items-center gap-1.5">
          {g.modelNumber}
          <IncompleteProductBadge counts={g.needsAttention} quantity={g.quantity} />
        </span>
      ),
      exportValue: (g) => g.modelNumber,
    },
    {
      key: 'category',
      header: 'Category',
      className: 'text-muted-foreground',
      render: (g) =>
        categoryPaths.get(g.categoryId)
        ?? g.category?.name
        ?? findCategoryName(categoryTree ?? [], g.categoryId)
        ?? '-',
      exportValue: (g) =>
        categoryPaths.get(g.categoryId)
        ?? g.category?.name
        ?? findCategoryName(categoryTree ?? [], g.categoryId)
        ?? '',
    },
    ...specColumns,
    {
      key: 'quantity',
      header: 'Quantity',
      align: 'right',
      sortable: true,
      sortAccessor: (g) => g.quantity,
      render: (g) => (
        <span className="inline-flex items-center justify-center rounded-md bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">
          {g.quantity}
        </span>
      ),
      exportValue: (g) => g.quantity,
    },
    {
      key: 'mrp',
      header: 'MRP',
      align: 'right',
      sortable: true,
      sortAccessor: (g) => Number(g.mrpMin) || 0,
      render: (g) => priceRange(g.mrpMin, g.mrpMax),
      exportValue: (g) => priceRange(g.mrpMin, g.mrpMax),
    },
    ...(canSeeCost
      ? [
          {
            key: 'dp',
            header: 'DP',
            align: 'right' as const,
            sortable: true,
            sortAccessor: (g: ProductGroupRow) => Number(g.purchasePriceMin) || 0,
            render: (g: ProductGroupRow) => priceRange(g.purchasePriceMin, g.purchasePriceMax),
            exportValue: (g: ProductGroupRow) =>
              priceRange(g.purchasePriceMin, g.purchasePriceMax),
          },
        ]
      : []),
    {
      key: 'status',
      header: 'Status',
      render: (g) => <StatusBadge status={g.status} />,
      exportValue: (g) => g.status,
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      // The only way to act on a row; hiding it would strand the row.
      alwaysVisible: true,
      exportable: false,
      resizable: false,
      render: (g) =>
        (g.status === ProductStatus.IN_STOCK && (canSell || canTransfer)) || canEdit ? (
          <span onClick={(e) => e.stopPropagation()}>
            <DropdownMenu>
              <DropdownMenuIconTrigger label="Product actions" />
              <DropdownMenuContent>
                {canEdit && (
                  <DropdownMenuItem
                    icon={<FolderInput className="h-3.5 w-3.5" />}
                    onClick={() => setRefiling(g)}
                  >
                    Change category
                  </DropdownMenuItem>
                )}
                {g.status === ProductStatus.IN_STOCK && canSell && (
                  <DropdownMenuItem
                    icon={<ShoppingCart className="h-3.5 w-3.5" />}
                    disabled={allShopsMode}
                    title={allShopsMode ? 'Switch to a single shop to record a sale' : undefined}
                    onClick={() =>
                      setPickerState({
                        action: 'sell',
                        brand: g.brand,
                        modelNumber: g.modelNumber,
                        categoryId: g.categoryId,
                        shopId: g.shopId,
                      })
                    }
                  >
                    Sell this model
                  </DropdownMenuItem>
                )}
                {g.status === ProductStatus.IN_STOCK && canTransfer && (
                  <DropdownMenuItem
                    icon={<ArrowRightLeft className="h-3.5 w-3.5" />}
                    disabled={allShopsMode}
                    title={
                      allShopsMode ? 'Switch to a single shop to transfer stock' : undefined
                    }
                    onClick={() =>
                      setPickerState({
                        action: 'transfer',
                        brand: g.brand,
                        modelNumber: g.modelNumber,
                        categoryId: g.categoryId,
                        shopId: g.shopId,
                      })
                    }
                  >
                    Transfer to shop
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        ) : null,
    },
  ];

  const onSerialPick = (productId: string) => {
    if (!pickerState) return;
    const path = pickerState.action === 'sell'
      ? `/sales/new?productId=${productId}`
      : `/transfers/new?productId=${productId}`;
    setPickerState(null);
    navigate(path);
  };

  // ------ Table columns ------
  // Note: this page now renders a custom grouped table inline (one row per
  // brand+model+shop+status) with expandable rows that lazy-load the
  // individual units. We no longer use the generic DataTable here because
  // it doesn't support expandable rows.

  return (
    <div>
      <PageHeader
        title="Products"
        description="Stock on hand across every category, with purchase and margin detail."
      />

      <FilterBar
        search={searchText}
        onSearchChange={(value) => updateFilters({ searchText: value, page: '1' })}
        searchPlaceholder="Brand, model, serial, IMEI or invoice (min 3 chars)…"
        activeCount={activeFilterCount}
        onClear={hasFilters ? clearFilters : undefined}
        trailing={
          <Tabs
            aria-label="Purchase date preset"
            value={fyPreset}
            onChange={(value) => {
              if (value === 'custom') return;
              const range =
                value === 'current'
                  ? getCurrentFinancialYearRange()
                  : getLastFinancialYearRange();
              updateFilters({ dateFrom: range.dateFrom, dateTo: range.dateTo, page: '1' });
            }}
            items={[
              { value: 'current', label: 'This FY' },
              { value: 'last', label: 'Last FY' },
              ...(fyPreset === 'custom' ? [{ value: 'custom' as const, label: 'Custom' }] : []),
            ]}
          />
        }
        advanced={
          <>
            <FilterField label="Purchased from">
              <DateInput
                value={dateFrom}
                onChange={(v) => updateFilters({ dateFrom: v, page: '1' })}
              />
            </FilterField>
            <FilterField label="Purchased to">
              <DateInput
                value={dateTo}
                onChange={(v) => updateFilters({ dateTo: v, page: '1' })}
              />
            </FilterField>
          </>
        }
      >
        <FilterField label="Category">
          <Select
            value={rootCategoryId}
            onChange={(e) => handleRootCategoryChange(e.target.value)}
          >
            <option value="">All categories</option>
            {rootCategories.map((cat) => (
              <option key={cat.id} value={cat.id}>
                {withCount(cat)}
              </option>
            ))}
          </Select>
        </FilterField>

        {rootCategoryId && subCategories.length > 0 && (
          <FilterField label="Subcategory">
            <Select
              value={subCategoryId}
              onChange={(e) => handleSubCategoryChange(e.target.value)}
            >
              <option value="">All subcategories</option>
              {subCategories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {withCount(cat)}
                </option>
              ))}
            </Select>
          </FilterField>
        )}

        <FilterField label="Status" width="sm">
          <Select value={statusFilter} onChange={(e) => handleStatusChange(e.target.value)}>
            <option value="">All</option>
            <option value={ProductStatus.IN_STOCK}>In Stock</option>
            <option value={ProductStatus.SOLD}>Sold</option>
            <option value={ProductStatus.TRANSFERRED}>Transferred</option>
            <option value={ProductStatus.RETURNED}>Returned</option>
          </Select>
        </FilterField>
      </FilterBar>

      {/* Error state */}
      {groupedQuery.isError && (
        <div className="rounded-lg border border-destructive/50 bg-destructive/10 p-4 mb-6 text-sm text-destructive">
          Failed to load products. Please try again.
        </div>
      )}

      {elsewhere > 0 && (
        <div role="status" className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-warning/50 bg-warning/5 px-4 py-3 text-sm">
          <span className="mr-auto">
            Nothing in {categoryPaths.get(activeCategoryId!) ?? 'this category'}
            {searching ? ` matches “${debouncedSearch.trim()}”` : ''}, but there {elsewhere === 1 ? 'is 1 model' : `are ${elsewhere} models`} in
            other categories.
          </span>
          <Button size="sm" variant="outline" onClick={() => handleRootCategoryChange('')}>
            Show all categories
          </Button>
        </div>
      )}

      {/* Grouped products table */}
      <DataTable<ProductGroupRow>
        tableId="products"
        exportConfig={{ title: 'Products' }}
        columns={columns}
        data={groups}
        isLoading={groupedQuery.isLoading}
        emptyMessage="No products found matching your filters."
        rowKey={groupKey}
        pagination={
          pagination
            ? {
                page: pagination.page,
                totalPages: pagination.totalPages,
                totalItems: pagination.totalItems,
                pageSize: pagination.pageSize,
              }
            : undefined
        }
        onPageChange={(p) => updateFilters({ page: String(p) })}
        // A model row opens to show the individual units behind it.
        expandable={{
          render: (g) => (
            <ExpandedGroupUnits
              brand={g.brand}
              modelNumber={g.modelNumber}
              categoryId={g.categoryId}
              status={g.status}
              allShopsMode={allShopsMode}
              shopIdFilter={g.shopId}
            />
          ),
        }}
      />

      {refiling && (
        <RefileModelDialog
          brand={refiling.brand}
          modelNumber={refiling.modelNumber}
          categoryId={refiling.categoryId}
          categoryLabel={categoryPaths.get(refiling.categoryId) ?? refiling.category?.name ?? 'its category'}
          onClose={() => setRefiling(null)}
        />
      )}

      {/* Serial picker dialog (Sell / Transfer from a grouped row) */}
      {pickerState && (
        <SerialPickerDialog
          open={true}
          title={pickerState.action === 'sell' ? 'Pick a unit to sell' : 'Pick a unit to transfer'}
          actionLabel={pickerState.action === 'sell' ? 'Sell' : 'Transfer'}
          brand={pickerState.brand}
          modelNumber={pickerState.modelNumber}
          categoryId={pickerState.categoryId}
          shopId={pickerState.shopId}
          onPick={onSerialPick}
          onClose={() => setPickerState(null)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
/**
 * What tells this unit apart from the next one of the same model.
 *
 * A handset carries IMEI numbers, one per SIM slot, kept in the category's
 * own attributes; everything else carries a serial number, if it carries
 * anything at all. A wardrobe has neither.
 */
function unitIdentifiers(unit: Product): string[] {
  const attributes = (unit.dynamicAttributes ?? {}) as Record<string, unknown>;
  const imeis = attributes.imeiNumbers;
  if (Array.isArray(imeis)) {
    const marks = imeis.map((value) => String(value ?? '').trim()).filter(Boolean);
    if (marks.length > 0) return marks;
  }
  const serial = String(unit.serialNumber ?? '').trim();
  return serial ? [serial] : [];
}

// Expanded-row content: lazy-loads in-stock units for a (brand, model,
// category) tuple and lists per-unit details with row-level Sell/Transfer.
// ---------------------------------------------------------------------------
function ExpandedGroupUnits({
  brand,
  modelNumber,
  categoryId,
  status,
  allShopsMode,
  shopIdFilter,
}: {
  brand: string;
  modelNumber: string;
  categoryId: string;
  status: string;
  allShopsMode: boolean;
  shopIdFilter: string;
}) {
  const navigate = useNavigate();
  const can = useCanCheck();
  const canSell = ['sales.create_full_payment', 'sales.create_partial_with_promise', 'sales.create_self_finance', 'sales.create_company_finance'].some(can);
  const canTransfer = can('transfers.initiate');
  const canSeeCost = can('products.view_dp');
  const canSeeSupplier = can('products.view_distributor');
  const canEdit = can('products.edit');
  const q = useProductsQuery({
    page: 1,
    pageSize: 200,
    categoryId,
    status,
    search: modelNumber,
  });

  if (q.isLoading) {
    return (
      <div className="flex items-center justify-center py-4 text-muted-foreground">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading units…
      </div>
    );
  }

  const units = (q.data?.data ?? []).filter(
    (p: Product) =>
      p.brand?.toLowerCase() === brand.toLowerCase()
      && p.modelNumber?.toLowerCase() === modelNumber.toLowerCase()
      && (allShopsMode ? p.shopId === shopIdFilter : true),
  );

  if (units.length === 0) {
    return <p className="py-3 text-muted-foreground">No units to display.</p>;
  }

  const inStock = status === ProductStatus.IN_STOCK;

  return (
    <table className="w-full text-xs">
      <thead className="text-muted-foreground">
        <tr>
          <th className="px-2 py-1.5 text-left">Serial / IMEI</th>
          {canSeeSupplier && <th className="px-2 py-1.5 text-left">Distributor</th>}
          <th className="px-2 py-1.5 text-left">Date of Purchase</th>
          <th className="px-2 py-1.5 text-right">MRP</th>
          {canSeeCost && <th className="px-2 py-1.5 text-right">DP</th>}
          <th className="px-2 py-1.5 text-right">Actions</th>
        </tr>
      </thead>
      <tbody>
        {units.map((u: Product) => {
          const distributor = (u as any).distributor as { id: string; companyName: string } | null;
          const purchase = (u as any).purchase as { invoiceDate?: string } | null;
          return (
            <tr key={u.id} className="border-t border-border/40">
              <td className="px-2 py-1.5 font-mono">
                {(() => {
                  const marks = unitIdentifiers(u);
                  if (marks.length === 0) return '-';
                  return (
                    <span className="flex flex-col gap-0.5">
                      {marks.map((mark) => (
                        <span key={mark}>{mark}</span>
                      ))}
                    </span>
                  );
                })()}
              </td>
              {canSeeSupplier && <td className="px-2 py-1.5">{distributor?.companyName ?? '-'}</td>}
              <td className="px-2 py-1.5">
                {purchase?.invoiceDate ? formatDateIN(purchase.invoiceDate) : '-'}
              </td>
              <td className="px-2 py-1.5 text-right">{formatINR(u.mrp)}</td>
              {canSeeCost && <td className="px-2 py-1.5 text-right">{formatINR(u.purchasePrice)}</td>}
              <td className="px-2 py-1.5 text-right">
                <div className="flex items-center justify-end gap-1.5">
                  {can('products.detail') && (
                  <button
                    onClick={() => navigate(`/products/${u.id}`)}
                    className="rounded-md border px-2 py-0.5 text-xs hover:bg-accent"
                  >
                    View
                  </button>
                  )}
                  {canEdit && (
                  <button
                    onClick={() => navigate(`/products/${u.id}/edit`)}
                    className="rounded-md border px-2 py-0.5 text-xs hover:bg-accent"
                  >
                    Edit
                  </button>
                  )}
                  {inStock && (
                    <>
                      {canSell && (
                      <button
                        onClick={() => navigate(`/sales/new?productId=${u.id}`)}
                        disabled={allShopsMode}
                        className="rounded-md bg-green-100 dark:bg-green-900/30 px-2 py-0.5 text-xs font-medium text-green-700 dark:text-green-400 hover:bg-green-200 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        Sell
                      </button>
                      )}
                      {canTransfer && (
                      <button
                        onClick={() => navigate(`/transfers/new?productId=${u.id}`)}
                        disabled={allShopsMode}
                        className="rounded-md bg-blue-100 dark:bg-blue-900/30 px-2 py-0.5 text-xs font-medium text-blue-700 dark:text-blue-400 hover:bg-blue-200 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        Transfer
                      </button>
                      )}
                    </>
                  )}
                </div>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

// ---------------------------------------------------------------------------
// Helper: format min–max as a price range, collapsing to a single value
// when both ends match (common when there's only one unit in the group).
// ---------------------------------------------------------------------------
function priceRange(min: string | null, max: string | null): string {
  if (min == null && max == null) return '-';
  if (min == null || max == null) return formatINR(Number(min ?? max ?? 0));
  if (Number(min) === Number(max)) return formatINR(Number(min));
  return `${formatINR(Number(min))} – ${formatINR(Number(max))}`;
}

// ---------------------------------------------------------------------------
// Helper: recursively find category name in tree
// ---------------------------------------------------------------------------
function findCategoryName(
  nodes: ProductCategory[],
  targetId: string,
): string | null {
  for (const node of nodes) {
    if (node.id === targetId) return node.name;
    if (node.children?.length) {
      const found = findCategoryName(node.children, targetId);
      if (found) return found;
    }
  }
  return null;
}
