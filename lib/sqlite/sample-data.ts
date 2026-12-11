import type { TableRegistry } from "@handijitcom/data";

import type { SqlConnection } from "./connection";
import { identifier } from "./connection";
import type { DataContext } from "./context";
import { markSampleRow } from "./sample-marks";

/** One package's sample data: inserts through stores of the context it is given. */
export type SampleSeeder = (context: DataContext) => void;

/**
 * Fills the file with sample data (data contract §9.5): runs every seeder in order, in one
 * transaction, with a context whose stores mark each insert in `data_sample`. Trial counters
 * skip marked rows (`notSampleSql`); `removeSampleData` takes them out again. The hook packages
 * register their seeders with (the engine collects them).
 */
export const seedSampleData = (
  context: DataContext,
  seeders: readonly SampleSeeder[]
): void => {
  const sample = context.asSample();
  context.transaction(() => {
    for (const seed of seeders) seed(sample);
  });
};

/** Marks rows written outside a store (a package's own SQL) as sample data. */
export const markSample = (
  context: DataContext,
  table: string,
  rowIds: readonly string[]
): void => {
  identifier(table, "table name");
  context.transaction(() => {
    const at = context.now();
    for (const id of rowIds) markSampleRow(context.db, table, id, at);
  });
};

/** Whether a row is sample data. */
export const isSample = (
  db: SqlConnection,
  table: string,
  rowId: string
): boolean =>
  db
    .prepare(
      "SELECT 1 AS found FROM data_sample WHERE table_name = ? AND row_id = ?"
    )
    .get(table, rowId) !== undefined;

/** The number of sample rows, per table. */
export const countSamples = (db: SqlConnection): Record<string, number> =>
  Object.fromEntries(
    (
      db
        .prepare(
          "SELECT table_name, COUNT(*) AS count FROM data_sample GROUP BY table_name ORDER BY table_name"
        )
        .all() as {
        table_name: string;
        count: number;
      }[]
    ).map((row) => [row.table_name, row.count])
  );

/**
 * A condition that leaves sample rows out of a count (the engine's trial counter):
 * `SELECT COUNT(*) FROM party_contact c WHERE c.deleted_at IS NULL AND
 * ${notSampleSql("party_contact", "c.id")}`.
 */
export const notSampleSql = (table: string, idColumn = "id"): string => {
  identifier(table, "table name");
  if (!/^(?:[a-z_][a-z0-9_]*\.)?[a-z_][a-z0-9_]*$/.test(idColumn))
    throw new TypeError(
      `notSampleSql: ${JSON.stringify(idColumn)} is not a column`
    );
  return `NOT EXISTS (SELECT 1 FROM data_sample s WHERE s.table_name = '${table}' AND s.row_id = ${idColumn})`;
};

/**
 * Removes every sample row (data contract §9.5: one of the three cases of physical deletion),
 * tables in the reverse of the registry's sync order so references go first, then the marks; a
 * `purge` entry per row in the journal. One transaction with foreign keys deferred. Answers the
 * number of rows removed per table. Tables the registry does not know are removed last.
 */
export const removeSampleData = (
  context: DataContext,
  registry: TableRegistry
): Record<string, number> =>
  context.transaction(() => {
    const { db } = context;
    db.exec("PRAGMA defer_foreign_keys = ON");
    const marked = (
      db.prepare("SELECT DISTINCT table_name FROM data_sample").all() as {
        table_name: string;
      }[]
    ).map((row) => row.table_name);
    const ordered = [...registry.syncOrder()]
      .reverse()
      .map((table) => table.name);
    const tables = [
      ...ordered.filter((name) => marked.includes(name)),
      ...marked.filter((name) => !ordered.includes(name)).sort(),
    ];
    const removed: Record<string, number> = {};
    for (const table of tables) {
      const name = identifier(table, "table name");
      const key = registry.has(table)
        ? (registry.get(table).key[0] as string)
        : "id";
      const ids = (
        db
          .prepare(
            "SELECT row_id FROM data_sample WHERE table_name = ? ORDER BY row_id"
          )
          .all(table) as { row_id: string }[]
      ).map((row) => row.row_id);
      let count = 0;
      for (const id of ids) {
        count += Number(
          db
            .prepare(
              `DELETE FROM ${name} WHERE ${identifier(key, "column name")} = ?`
            )
            .run(id).changes
        );
        context.journal.append({
          table,
          rowId: id,
          op: "purge",
          version: null,
          changes: { sample: true },
        });
      }
      db.prepare("DELETE FROM data_sample WHERE table_name = ?").run(table);
      removed[table] = count;
    }
    return removed;
  });
