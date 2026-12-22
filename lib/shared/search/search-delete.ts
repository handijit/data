/**
 * Takes rows out of an FTS5 table made with `contentless_delete`. The delete may leave the
 * connection's last rowid past 2^53, which node:sqlite refuses to report (Node 26 throws, also for
 * the next write that inserts nothing). `all` reports no rowid, and a temporary row puts a small
 * one back; its table is made each time, as an undone transaction takes it away.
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
