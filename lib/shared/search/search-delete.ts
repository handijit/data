/**
 * Takes rows out of an FTS5 table made with `contentless_delete` (`DELETE FROM x_fts ...`): every
 * package that keeps such a table deletes through this. Such a delete may leave the connection's
 * last insert rowid at an id of FTS5's own past 2^53. node:sqlite reports that rowid for every
 * `run`, and from Node 26 on it throws ("Value is too large to be represented as a JavaScript
 * number") for the delete and for the next write that inserts nothing, whoever makes it.
 *
 * `all` reads a statement's rows and reports no rowid, so the delete goes through it, and a row of
 * a temporary table puts a small number back (made each time: an undone transaction takes the
 * table with it).
 */
export const deleteFromSearchIndex = (
  all: (sql: string, ...params: (string | number)[]) => unknown,
  sql: string,
  ...params: (string | number)[]
): void => {
  all(sql, ...params);
  all(
    "CREATE TEMP TABLE IF NOT EXISTS handijit_rowid (id INTEGER PRIMARY KEY)"
  );
  all("INSERT OR REPLACE INTO temp.handijit_rowid VALUES (1)");
};
