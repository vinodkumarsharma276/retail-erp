import { useCallback } from 'react';
import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { apiClient } from '../lib/api-client';
import type {
  ApiResponse,
  PaginatedResponse,
  Distributor,
  DistributorListItem,
  DistributorProduct,
  DistributorPayment } from '@retailerp/shared-types';
import { PAGINATION_MAX_PAGE_SIZE } from '@retailerp/shared-utils';
import type {
  ParsedCreditor,
  DuplicateReport,
  CandidateDistributor,
} from '@retailerp/shared-utils';

// ---------------------------------------------------------------------------
// Query keys
// ---------------------------------------------------------------------------
const keys = {
  distributors: (filters: DistributorFilters) => ['distributors', filters] as const,
  distributorDetail: (id: string) => ['distributors', id] as const,
  distributorProducts: (id: string, filters: DistributorProductFilters) =>
    ['distributors', id, 'products', filters] as const,
  distributorPayments: (id: string) => ['distributors', id, 'payments'] as const,
};

// ---------------------------------------------------------------------------
// Filter types
// ---------------------------------------------------------------------------
export interface DistributorFilters {
  page?: number;
  pageSize?: number;
  search?: string;
  /** Ordered by the server, so it holds across pages rather than within one. */
  sortBy?: 'companyName' | 'pendingPayment' | 'totalPaymentPaid' | 'totalProductsPurchased';
  sortDir?: 'asc' | 'desc';
}

export interface DistributorProductFilters {
  page?: number;
  pageSize?: number;
  dateFrom?: string;
  dateTo?: string;
}

// ---------------------------------------------------------------------------
// Distributor list (paginated)
// ---------------------------------------------------------------------------
export function useDistributorsQuery(filters: DistributorFilters) {
  return useQuery({
    queryKey: keys.distributors(filters),
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filters.page) params.set('page', String(filters.page));
      if (filters.pageSize) params.set('pageSize', String(filters.pageSize));
      if (filters.search) params.set('search', filters.search);
      if (filters.sortBy) params.set('sortBy', filters.sortBy);
      if (filters.sortDir) params.set('sortDir', filters.sortDir);

      const { data } = await apiClient.get<PaginatedResponse<DistributorListItem>>(
        `/distributors?${params.toString()}`,
      );
      return data;
    },
    placeholderData: keepPreviousData,
  });
}

// ---------------------------------------------------------------------------
// Distributor detail
// ---------------------------------------------------------------------------
export function useDistributorDetailQuery(id: string | undefined) {
  return useQuery({
    queryKey: keys.distributorDetail(id ?? ''),
    queryFn: async () => {
      const { data } = await apiClient.get<ApiResponse<Distributor & {
        categories?: Array<{ id: string; name: string }>;
        /** What a payment made now would find owed: the header shop's open bills, or every shop's. */
        openBills?: { count: number; due: number };
      }>>(
        `/distributors/${id}`,
      );
      return data.data!;
    },
    enabled: !!id,
  });
}

/**
 * The supplier a purchase was started against, named in the URL by the
 * distributor pages so the wizard can open with it already chosen.
 *
 * Shaped as a list item because that is what the purchase wizards hold. A
 * detail record carries no purchase aggregates, and the wizards never read
 * them, so they start at zero exactly as they do for a supplier created from
 * inside the wizard.
 *
 * A missing or unreadable id resolves to no supplier and the wizard then just
 * asks for one — a stale link is not worth an error screen.
 */
export function usePresetDistributor(id: string | undefined) {
  const query = useDistributorDetailQuery(id);

  const distributor: DistributorListItem | null = query.data
    ? {
        ...query.data,
        totalProductsPurchased: 0,
        totalPaymentPaid: 0,
        pendingPayment: 0,
      }
    : null;

  return { distributor, isLoading: !!id && query.isLoading };
}

// ---------------------------------------------------------------------------
// Distributor products (paginated)
// ---------------------------------------------------------------------------
export function useDistributorProductsQuery(
  id: string | undefined,
  filters: DistributorProductFilters,
) {
  return useQuery({
    queryKey: keys.distributorProducts(id ?? '', filters),
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filters.page) params.set('page', String(filters.page));
      if (filters.pageSize) params.set('pageSize', String(filters.pageSize));
      if (filters.dateFrom) params.set('dateFrom', filters.dateFrom);
      if (filters.dateTo) params.set('dateTo', filters.dateTo);

      const { data } = await apiClient.get<PaginatedResponse<DistributorProduct>>(
        `/distributors/${id}/products?${params.toString()}`,
      );
      return data;
    },
    enabled: !!id,
    placeholderData: keepPreviousData,
  });
}

// ---------------------------------------------------------------------------
// Distributor payments
// ---------------------------------------------------------------------------
export function useDistributorPaymentsQuery(id: string | undefined) {
  return useQuery({
    queryKey: keys.distributorPayments(id ?? ''),
    queryFn: async () => {
      const { data } = await apiClient.get<ApiResponse<DistributorPayment[]>>(
        `/distributors/${id}/payments`,
      );
      return data.data!;
    },
    enabled: !!id,
  });
}

// ---------------------------------------------------------------------------
// Clear a supplier's payments (owner)
// ---------------------------------------------------------------------------
/** What "Clear payments" would do to the chosen suppliers, in every shop the user belongs to. */
export interface ClearPaymentsPreview {
  suppliers: Array<{ supplier: string; paid: number; pending: number; bills: number }>;
  /** "Total paid" that goes to ₹0: paid on bills + unused advances. */
  paid: number;
  /** "Pending" that goes to ₹0: what the open bills still owe. */
  pending: number;
  /** Bills marked settled. */
  bills: number;
  payments: number;
  advances: number;
  /** Balances in the tenant's shops the user is not a member of: clearing leaves these. */
  notCovered: {
    paid: number;
    pending: number;
    shops: Array<{ shopId: string; shopName: string; paid: number; pending: number }>;
  };
}

export function useClearPaymentsPreviewQuery(ids: string[], enabled: boolean) {
  return useQuery({
    queryKey: ['distributors', 'clear-payments', ids],
    queryFn: async () => {
      const { data } = await apiClient.post<ApiResponse<ClearPaymentsPreview>>('/distributors/clear-payments/preview', { ids });
      return data.data!;
    },
    enabled: enabled && ids.length > 0,
    staleTime: 0,
    gcTime: 0,
  });
}

export function useClearPaymentsMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (ids: string[]) => {
      const { data } = await apiClient.post<ApiResponse<{ suppliers: number; paid: number; pending: number }>>(
        '/distributors/clear-payments',
        { ids },
      );
      return data.data!;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['distributors'] });
      queryClient.invalidateQueries({ queryKey: ['purchases'] });
      queryClient.invalidateQueries({ queryKey: ['bank-transactions'] });
    },
  });
}
// ---------------------------------------------------------------------------
// Create distributor
// ---------------------------------------------------------------------------
export function useCreateDistributorMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: Record<string, unknown>) => {
      const { data } = await apiClient.post<ApiResponse<Distributor>>(
        '/distributors',
        payload,
      );
      return data.data!;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['distributors'] });
    },
  });
}

/**
 * Delete distributors. One id or many go the same way, so a single-row
 * delete and a tick-several-off delete share this.
 *
 * The API refuses the whole batch if any of them has traded, so nothing is
 * half-deleted and the error names the supplier that stopped it.
 */
export interface DeleteDistributorsResult {
  distributors: number;
  /** Only when the invoices and stock went too. */
  purchases?: number;
  units?: number;
}

export function useDeleteDistributorsMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (vars: { ids: string[]; cascade?: boolean }) => {
      const { data } = await apiClient.post<ApiResponse<DeleteDistributorsResult>>(
        '/distributors/delete',
        vars,
      );
      return data.data!;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['distributors'] });
      queryClient.invalidateQueries({ queryKey: ['purchases'] });
      queryClient.invalidateQueries({ queryKey: ['products'] });
      queryClient.invalidateQueries({ queryKey: ['bank-transactions'] });
    },
  });
}

/**
 * Every distributor id the current search matches, across all pages.
 *
 * Needed so "select all" can mean all of them rather than the twenty on
 * screen. Ids only — the rows themselves would be a lot of JSON for
 * something the user is about to delete.
 */
/** Every distributor matching the current search, across all pages. */
export function useAllDistributors() {
  return useCallback(async (filters: DistributorFilters) => {
    const rows: DistributorListItem[] = [];
    let page = 1;
    let totalPages = 1;
    do {
      const params = new URLSearchParams();
      params.set('page', String(page));
      params.set('pageSize', String(PAGINATION_MAX_PAGE_SIZE));
      if (filters.search) params.set('search', filters.search);
      if (filters.sortBy) params.set('sortBy', filters.sortBy);
      if (filters.sortDir) params.set('sortDir', filters.sortDir);

      const { data } = await apiClient.get<PaginatedResponse<DistributorListItem>>(
        `/distributors?${params.toString()}`,
      );
      rows.push(...(data.data ?? []));
      totalPages = data.pagination?.totalPages ?? 1;
      page += 1;
    } while (page <= totalPages && page <= 50);

    return rows;
  }, []);
}

export function useAllDistributorIds() {
  return useCallback(async (filters: Pick<DistributorFilters, 'search'>) => {
    const ids: string[] = [];

    // Paged through rather than asked for in one go: the API caps pageSize
    // at PAGINATION_MAX_PAGE_SIZE and says nothing when it does, so a single
    // large request comes back quietly short — and a "select all" that is
    // quietly short is how you delete 100 of 135 and think it failed.
    let page = 1;
    let totalPages = 1;
    do {
      const params = new URLSearchParams();
      params.set('page', String(page));
      params.set('pageSize', String(PAGINATION_MAX_PAGE_SIZE));
      if (filters.search) params.set('search', filters.search);

      const { data } = await apiClient.get<PaginatedResponse<DistributorListItem>>(
        `/distributors?${params.toString()}`,
      );
      for (const d of data.data ?? []) ids.push(d.id);
      totalPages = data.pagination?.totalPages ?? 1;
      page += 1;
      // A list that keeps growing under us must not loop for ever.
    } while (page <= totalPages && page <= 50);

    return ids;
  }, []);
}

export interface DistributorImportPlanRow {
  rowNumber: number;
  companyName: string;
  action: 'create' | 'fill' | 'unchanged';
  matchedId?: string;
  matchedName?: string;
  matchedBy?: 'gst' | 'name';
  fills?: string[];
  gstNumber: string | null;
  city: string;
  phone: string;
}

export interface DistributorImportPreview {
  rows: DistributorImportPlanRow[];
  counts: { create: number; fill: number; unchanged: number };
  duplicates: DuplicateReport[];
}

/**
 * Who among these suppliers the books already have.
 *
 * Used by the add form; the import screen gets the same answer back with
 * its preview, so the two cannot disagree about what counts as a duplicate.
 */
export function useCheckDistributorDuplicates() {
  return useMutation({
    mutationFn: async (candidates: CandidateDistributor[]) => {
      const { data } = await apiClient.post<ApiResponse<DuplicateReport[]>>(
        '/distributors/check-duplicates',
        { candidates },
      );
      return data.data!;
    },
  });
}

/** What a creditors sheet would do. Writes nothing. */
export function useDistributorImportPreview() {
  return useMutation({
    mutationFn: async (rows: ParsedCreditor[]) => {
      const { data } = await apiClient.post<ApiResponse<DistributorImportPreview>>(
        '/distributors/import/preview',
        { rows },
      );
      return data.data!;
    },
  });
}

export interface DistributorImportResult {
  created: number;
  filled: number;
  unchanged: number;
}

export function useDistributorImportMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (rows: ParsedCreditor[]) => {
      const { data } = await apiClient.post<ApiResponse<DistributorImportResult>>(
        '/distributors/import',
        { rows },
      );
      return data.data!;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['distributors'] });
    },
  });
}

export interface DistributorDeletionImpact {
  id: string;
  companyName: string;
  purchases: number;
  products: number;
  /** Bank entries naming it: they stay, but no longer say who was paid. */
  bankRows: number;
}

/**
 * What deleting these suppliers would destroy, asked before confirming.
 *
 * A count the browser already has would be a guess — the list only knows
 * products, not invoices, and both move. This comes from the same rows the
 * delete will act on.
 */
export function useDistributorDeletionImpact() {
  return useMutation({
    mutationFn: async (ids: string[]) => {
      const { data } = await apiClient.post<ApiResponse<DistributorDeletionImpact[]>>(
        '/distributors/deletion-impact',
        { ids },
      );
      return data.data!;
    },
  });
}

export interface MergeDistributorsResult {
  keptName: string;
  merged: number;
  purchases: number;
  products: number;
  categories: number;
}

/**
 * Fold duplicate suppliers into the one being kept, moving their purchases
 * and stock across first.
 *
 * Purchases and products change hands, so anything that counts them is now
 * wrong until refetched — hence the wider invalidation than a plain delete.
 */
export function useMergeDistributorsMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (vars: { sourceIds: string[]; targetId: string }) => {
      const { data } = await apiClient.post<ApiResponse<MergeDistributorsResult>>(
        '/distributors/merge',
        vars,
      );
      return data.data!;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['distributors'] });
      queryClient.invalidateQueries({ queryKey: ['purchases'] });
      queryClient.invalidateQueries({ queryKey: ['products'] });
    },
  });
}

// ---------------------------------------------------------------------------
// Record lumpsum payment to distributor
// ---------------------------------------------------------------------------
/** One part of a payment: what was handed over, and how. */
export interface PaymentTenderPayload {
  amount: number;
  paymentMode: string;
  referenceNumber?: string | null;
  notes?: string | null;
}

/**
 * A payment to a supplier, in one or more tenders.
 *
 * Half in cash and the rest by cheque is one payment, not two, and the
 * cheque has a number that belongs against its own part of it.
 */
export interface LumpsumPaymentPayload {
  tenders: PaymentTenderPayload[];
  paymentDate: string;
  notes?: string;
}

export interface LumpsumPaymentResult {
  totalDistributed: number;
  invoicesPaidFull: number;
  invoicesPaidPartial: number;
  /** Kept as an advance for the header shop (the supplier's own in "All Shops"), used up by its next bills there. */
  advanceAmount: number;
  /** Neither used on a bill nor kept: always 0 from the supplier page. */
  remainingAmount: number;
}

export function useRecordDistributorPaymentMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      id,
      payload,
    }: {
      id: string;
      payload: LumpsumPaymentPayload;
    }) => {
      const { data } = await apiClient.post<ApiResponse<LumpsumPaymentResult>>(
        `/distributors/${id}/payments`,
        payload,
      );
      return data.data!;
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['distributors'] });
      queryClient.invalidateQueries({
        queryKey: keys.distributorDetail(variables.id),
      });
      queryClient.invalidateQueries({
        queryKey: keys.distributorPayments(variables.id),
      });
      // Also invalidate purchases since payment statuses change
      queryClient.invalidateQueries({ queryKey: ['purchases'] });
    },
  });
}

// ---------------------------------------------------------------------------
// Update distributor
// ---------------------------------------------------------------------------
export function useUpdateDistributorMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      id,
      payload,
    }: {
      id: string;
      payload: Record<string, unknown>;
    }) => {
      const { data } = await apiClient.put<ApiResponse<Distributor>>(
        `/distributors/${id}`,
        payload,
      );
      return data.data!;
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['distributors'] });
      queryClient.invalidateQueries({
        queryKey: keys.distributorDetail(variables.id),
      });
    },
  });
}
