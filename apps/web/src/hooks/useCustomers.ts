import { useQuery, useMutation, useQueryClient, keepPreviousData } from '@tanstack/react-query';
import { apiClient } from '../lib/api-client';
import type {
  ApiResponse,
  PaginatedResponse,
  Customer,
  ReliabilityMetrics,
} from '@retailerp/shared-types';

// ---------------------------------------------------------------------------
// Query keys
// ---------------------------------------------------------------------------
const keys = {
  customers: (filters: CustomerFilters) => ['customers', filters] as const,
  customerSearch: (query: string) => ['customers', 'search', query] as const,
  customerDetail: (id: string) => ['customers', id] as const,
  customerSales: (id: string) => ['customers', id, 'sales'] as const,
};

// ---------------------------------------------------------------------------
// Filter types
// ---------------------------------------------------------------------------
export interface CustomerFilters {
  page?: number;
  pageSize?: number;
  search?: string;
  zone?: string;
}

// ---------------------------------------------------------------------------
// Customer list (paginated, shop-scoped)
// ---------------------------------------------------------------------------
export function useCustomersQuery(filters: CustomerFilters) {
  return useQuery({
    queryKey: keys.customers(filters),
    queryFn: async () => {
      const params = new URLSearchParams();
      if (filters.page) params.set('page', String(filters.page));
      if (filters.pageSize) params.set('pageSize', String(filters.pageSize));
      if (filters.search) params.set('search', filters.search);
      if (filters.zone) params.set('zone', filters.zone);

      const { data } = await apiClient.get<PaginatedResponse<Customer>>(
        `/customers?${params.toString()}`,
      );
      return data;
    },
    placeholderData: keepPreviousData,
  });
}

// ---------------------------------------------------------------------------
// Customer quick search (across all shops, min 2 chars)
// ---------------------------------------------------------------------------
export function useCustomerSearchQuery(query: string) {
  return useQuery({
    queryKey: keys.customerSearch(query),
    queryFn: async () => {
      const { data } = await apiClient.get<ApiResponse<Customer[]>>(
        `/customers/search?query=${encodeURIComponent(query)}`,
      );
      return data.data!;
    },
    enabled: query.length >= 2,
  });
}

// ---------------------------------------------------------------------------
// Customer detail (with guarantor + sales)
// ---------------------------------------------------------------------------
export function useCustomerDetailQuery(id: string | undefined) {
  return useQuery({
    queryKey: keys.customerDetail(id ?? ''),
    queryFn: async () => {
      const { data } = await apiClient.get<ApiResponse<CustomerDetailResponse>>(
        `/customers/${id}`,
      );
      return data.data!;
    },
    enabled: !!id,
  });
}

// ---------------------------------------------------------------------------
// Customer sales
// ---------------------------------------------------------------------------
export function useCustomerSalesQuery(id: string | undefined, enabled = true) {
  return useQuery({
    queryKey: keys.customerSales(id ?? ''),
    queryFn: async () => {
      const { data } = await apiClient.get<ApiResponse<CustomerSaleItem[]>>(
        `/customers/${id}/sales`,
      );
      return data.data!;
    },
    enabled: enabled && !!id,
  });
}

// ---------------------------------------------------------------------------
// Lifetime payment score (not the risk level of useCustomerReliabilityQuery)
// ---------------------------------------------------------------------------
export interface CustomerInstallmentHistory {
  customer: { id: string; name: string; customerCode: string };
  totalSchedules: number;
  completedOnTime: number;
  completedLate: number;
  active: number;
  totalInstallments: number;
  paidOnTime: number;
  paidLate: number;
  absorbed: number;
  reschedulesCreated: number;
  averageDelayDays: number;
  longestOverdueDays: number;
  lifetimeFinancedAmount: number;
  lifetimePaid: number;
  lifetimePaymentScore: number;
  lifetimePaymentRating: 'excellent' | 'good' | 'fair' | 'poor';
}

export function useCustomerInstallmentHistoryQuery(id: string | undefined) {
  return useQuery({
    queryKey: ['customers', id, 'installment-history'],
    queryFn: async () => {
      const { data } = await apiClient.get<ApiResponse<CustomerInstallmentHistory>>(
        `/customers/${id}/installment-history`,
      );
      return data.data!;
    },
    enabled: !!id,
  });
}

/** Installment risk level: recent promises and payments, and what is owed now. */
export function useCustomerReliabilityQuery(id: string | undefined) {
  return useQuery({
    queryKey: ['customers', id, 'reliability'],
    queryFn: async () => {
      const { data } = await apiClient.get<ApiResponse<ReliabilityMetrics>>(
        `/customers/${id}/reliability`,
      );
      return data.data!;
    },
    enabled: !!id,
  });
}

// ---------------------------------------------------------------------------
// Create customer
// ---------------------------------------------------------------------------
export function useCreateCustomerMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (payload: Record<string, unknown>) => {
      const { data } = await apiClient.post<ApiResponse<Customer>>(
        '/customers',
        payload,
      );
      return data.data!;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['customers'] });
    },
  });
}

// ---------------------------------------------------------------------------
// Update customer
// ---------------------------------------------------------------------------
export function useUpdateCustomerMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      id,
      payload,
    }: {
      id: string;
      payload: Record<string, unknown>;
    }) => {
      const { data } = await apiClient.put<ApiResponse<Customer>>(
        `/customers/${id}`,
        payload,
      );
      return data.data!;
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: ['customers'] });
      queryClient.invalidateQueries({
        queryKey: keys.customerDetail(variables.id),
      });
    },
  });
}

// ---------------------------------------------------------------------------
// Extended types (API response shapes)
// ---------------------------------------------------------------------------
export interface CustomerDetailResponse extends Customer {
  guarantor?: Customer;
  guaranteedCustomers?: Customer[];
  /** May edit customers, and works in this customer's shop. */
  canEdit: boolean;
}

export interface CustomerSaleItem {
  id: string;
  saleNumber: string;
  saleDate: string;
  saleType: string;
  totalAmount: number;
  paymentMode: string;
  product: { id: string; brand: string | null; modelNumber: string | null } | null;
}
