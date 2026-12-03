/**
 * Standard pagination helper for Express / Mongoose endpoints.
 *
 * @param {Object} query - Express req.query object
 * @param {Object} [options] - Configuration overrides (defaultLimit, maxLimit)
 * @returns {{ isPaginated: boolean, page: number, limit: number, skip: number }}
 */
export const getPaginationParams = (query = {}, options = {}) => {
  const { defaultLimit = 20, maxLimit = 100, paginateByDefault = false } = options;

  // Explicit opt-out flags for internal consumers (POS catalog, dropdown pickers)
  if (
    query.paginate === 'false' ||
    query.all === 'true' ||
    query.limit === '0' ||
    query.limit === 'all'
  ) {
    return {
      isPaginated: false,
      page: 1,
      limit: 0,
      skip: 0,
    };
  }

  const hasPage = query.page !== undefined && query.page !== '';
  const hasLimit = query.limit !== undefined && query.limit !== '';
  const shouldPaginate = paginateByDefault || hasPage || hasLimit || query.paginate === 'true';

  if (!shouldPaginate) {
    return {
      isPaginated: false,
      page: 1,
      limit: 0,
      skip: 0,
    };
  }

  const rawPage = parseInt(query.page, 10);
  const rawLimit = parseInt(query.limit, 10);

  const page = Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const limit =
    Number.isInteger(rawLimit) && rawLimit > 0
      ? Math.min(rawLimit, maxLimit)
      : defaultLimit;
  const skip = (page - 1) * limit;

  return {
    isPaginated: true,
    page,
    limit,
    skip,
  };
};

/**
 * Generates standardized pagination metadata.
 *
 * @param {number} total - Total document count matching the filter
 * @param {number} page - Current 1-based page index
 * @param {number} limit - Items per page
 * @returns {{ total: number, page: number, limit: number, totalPages: number, hasNextPage: boolean, hasPrevPage: boolean }}
 */
export const formatPagination = (total, page, limit) => {
  const totalPages = limit > 0 ? Math.max(1, Math.ceil(total / limit)) : 1;
  return {
    total,
    page,
    limit,
    totalPages,
    hasNextPage: page < totalPages,
    hasPrevPage: page > 1,
  };
};
