import type { SqlConnection } from "./connection";

/**
 * `@handijitcom/data`'s own bookkeeping, never sample data: the journal (the audit trail: an
 * entry removed breaks the chain), the marks themselves, the schema version, the node, a 1.x
 * file's maps and the company's logo. A number series (`data_sequence`) a sample started is
 * sample data (`markSample` keeps the value it stood at).
 */
const BOOKKEEPING: ReadonlySet<string> = new Set([
  "data_journal",
  "data_journal_pack",
  "data_sample",
  "data_schema",
  "data_node",
  "data_legacy_map",
  "data_legacy_origin",
  "data_company_logo",
]);

/** Whether rows of `table` can be sample data: every table's but data's own bookkeeping. */
export const isSampleable = (table: string): boolean => !BOOKKEEPING.has(table);

/** The bookkeeping tables, for a statement that leaves their old marks out. */
export const bookkeepingTables = (): string[] => [...BOOKKEEPING];

/** Marks one row as sample data (`data_sample`); a row of data's own bookkeeping never is. */
export const markSampleRow = (
  db: SqlConnection,
  table: string,
  rowId: string,
  at: string
): void => {
  if (!isSampleable(table)) return;
  db.prepare(
    "INSERT INTO data_sample (table_name, row_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING"
  ).run(table, rowId, at);
};
