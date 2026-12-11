import type { SqlConnection } from "./connection";

/** Marks one row as sample data (`data_sample`). */
export const markSampleRow = (
  db: SqlConnection,
  table: string,
  rowId: string,
  at: string
): void => {
  db.prepare(
    "INSERT INTO data_sample (table_name, row_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING"
  ).run(table, rowId, at);
};
