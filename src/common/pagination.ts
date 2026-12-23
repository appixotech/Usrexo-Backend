export interface PaginationParams {
  page: number;
  limit: number;
  skip: number;
}

export function parsePagination(page?: string, limit?: string, defaultLimit = 25): PaginationParams {
  const p = Math.max(1, Number(page) || 1);
  const l = Math.min(100, Math.max(1, Number(limit) || defaultLimit));
  return { page: p, limit: l, skip: (p - 1) * l };
}

export function paginateResult<T>(items: T[], total: number, params: PaginationParams) {
  return {
    items,
    total,
    page: params.page,
    limit: params.limit,
    totalPages: Math.max(1, Math.ceil(total / params.limit)),
  };
}
