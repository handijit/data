const DEFAULT_PAGE_SIZE = 500;

/**
 * Reads a paged list to the end: an export takes every row its filter matches. `fetch` gets
 * the offset and the page size; reading stops at a short page or once `total` rows are in. A
 * page size below 1 reads one row at a time; one that is not a number reads 500.
 */
export const readAllPages = <Row>(
  fetch: (offset: number, limit: number) => { rows: Row[]; total: number },
  pageSize = DEFAULT_PAGE_SIZE
): Row[] => {
  // NaN would make every offset NaN: the same empty page forever.
  const size = Number.isNaN(pageSize)
    ? DEFAULT_PAGE_SIZE
    : Math.max(1, Math.floor(pageSize));
  const all: Row[] = [];
  for (let offset = 0; ; offset += size) {
    const page = fetch(offset, size);
    all.push(...page.rows);
    if (page.rows.length < size || all.length >= page.total) return all;
  }
};
