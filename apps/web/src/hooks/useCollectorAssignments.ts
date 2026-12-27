import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ApiResponse, AssignableAccount, AssignmentSummary, PaginatedResponse } from '@retailerp/shared-types';
import { apiClient } from '../lib/api-client';
import { useShopStore } from '../stores/shop-store';

export interface AssignmentFilters {
  /** A user ID, 'none' for accounts nobody has, or empty for all. */
  collector: string;
  zone: string;
  q: string;
}

async function fetchPage(filters: AssignmentFilters, page: number, pageSize: number) {
  const { data } = await apiClient.get<PaginatedResponse<AssignableAccount>>('/installments/assignments', {
    params: { page, pageSize, collector: filters.collector || undefined, zone: filters.zone || undefined, q: filters.q || undefined },
  });
  return data;
}

export function useAssignmentsQuery(filters: AssignmentFilters, page: number, pageSize: number) {
  return useQuery({
    queryKey: ['installments', 'assignments', filters, page, pageSize],
    queryFn: () => fetchPage(filters, page, pageSize),
    placeholderData: keepPreviousData,
  });
}

/** The API assigns at most this many accounts in one go. */
export const MAX_ASSIGN = 500;

/** IDs of every account matching the filters, up to what one request can assign. */
export async function fetchMatchingIds(filters: AssignmentFilters): Promise<string[]> {
  const ids: string[] = [];
  for (let page = 1; ids.length < MAX_ASSIGN; page++) {
    const { data, pagination } = await fetchPage(filters, page, 100);
    ids.push(...data.map((row) => row.scheduleId));
    if (page >= pagination.totalPages) break;
  }
  return ids;
}

export function useAssignmentSummaryQuery(enabled = true) {
  return useQuery({
    queryKey: ['installments', 'assignments', 'summary'],
    queryFn: async () => (await apiClient.get<ApiResponse<AssignmentSummary>>('/installments/assignments/summary')).data.data!,
    enabled,
  });
}

/** Whether the viewer sees only accounts assigned to them, and how many they have. */
export function useOwnAccountsQuery() {
  const shopId = useShopStore((s) => s.currentShopId);
  return useQuery({
    queryKey: ['installments', 'my-accounts', shopId],
    queryFn: async () =>
      (await apiClient.get<ApiResponse<{ onlyAssigned: boolean; here: number; otherShops: number }>>('/installments/my-accounts')).data.data!,
  });
}

export function useAssignAccountsMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { scheduleIds: string[]; collectorId: string | null }) =>
      (await apiClient.post<ApiResponse<{ changed: number }>>('/installments/assignments', input)).data.data!,
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['installments'] }),
  });
}
