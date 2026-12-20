import type { TableRegistry } from "@handijitcom/data";

import type { SqlConnection } from "./connection";
import { identifier } from "./connection";
import type { DataContext } from "./context";
import { bookkeepingTables, markSampleRow } from "./sample-marks";

/** The number series table: a series a sample started is sample data, with its value then. */
const SERIES = "data_sequence";
/** The journal event that keeps a sample-started series' value (`markSample`). */
const SERIES_EVENT = "data.sample_series";

/** One package's sample data: inserts through stores of the context it is given. */
export type SampleSeeder = (context: DataContext) => void;

/**
 * Fills the file with sample data (data contract §9.5): runs every seeder in order, in one
 * transaction, with a context whose stores mark each insert in `data_sample`. A count may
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

/**
 * Marks rows written outside a store (a package's own SQL) as sample data. Rows of data's own
 * bookkeeping are never marked (`isSampleable`): the journal stays whole. A number series the
 * sample started (`data_sequence`, keyed by its key) is marked with the value it stands at, kept
 * in the journal (`data.sample_series`), so the removal knows whether a number was drawn after.
 */
export const markSample = (
  context: DataContext,
  table: string,
  rowIds: readonly string[]
): void => {
  identifier(table, "table name");
  context.transaction(() => {
    const at = context.now();
    for (const id of rowIds) {
      if (table === SERIES && !isSample(context.db, SERIES, id)) {
        const series = context.db
          .prepare("SELECT value FROM data_sequence WHERE key = ?")
          .get(id) as { value: number } | undefined;
        if (series === undefined) continue;
        context.journal.event({
          type: SERIES_EVENT,
          table: SERIES,
          rowId: id,
          data: { value: series.value },
        });
      }
      markSampleRow(context.db, table, id, at);
    }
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

/** The number of sample rows, per table (an older version's marks of data's bookkeeping left out). */
export const countSamples = (db: SqlConnection): Record<string, number> =>
  Object.fromEntries(
    (
      db
        .prepare(
          `SELECT table_name, COUNT(*) AS count FROM data_sample
            WHERE table_name NOT IN (${bookkeepingTables()
              .map(() => "?")
              .join(", ")})
            GROUP BY table_name ORDER BY table_name`
        )
        .all(...bookkeepingTables()) as {
        table_name: string;
        count: number;
      }[]
    ).map((row) => [row.table_name, row.count])
  );

/**
 * A condition that leaves sample rows out of a count:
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
 * The sample-started series that start again at 1 when the sample goes: those no number was drawn
 * from since (the value `markSample` kept is still theirs). A series marked before the value was
 * kept starts again only when nothing but the sample was inserted after its mark; else it counts
 * on, so a number a real record took is never given again.
 */
const restartingSeries = (db: SqlConnection): Set<string> => {
  const restart = new Set<string>();
  const marks = db
    .prepare("SELECT row_id, created_at FROM data_sample WHERE table_name = ?")
    .all(SERIES) as { row_id: string; created_at: string }[];
  for (const { row_id: key, created_at: markedAt } of marks) {
    const series = db
      .prepare("SELECT value FROM data_sequence WHERE key = ?")
      .get(key) as { value: number } | undefined;
    if (series === undefined) continue;
    const kept = (
      db
        .prepare(
          "SELECT changes FROM data_journal WHERE table_name = ? AND row_id = ? AND op = 'event' ORDER BY seq DESC"
        )
        .all(SERIES, key) as { changes: string }[]
    )
      .map(
        (row) => JSON.parse(row.changes) as { event?: unknown; value?: unknown }
      )
      .find((facts) => facts.event === SERIES_EVENT);
    if (kept !== undefined) {
      if (kept.value === series.value) restart.add(key);
      continue;
    }
    const writtenAfter = db
      .prepare(
        `SELECT 1 AS found FROM data_journal j
          WHERE j.at > ? AND j.op = 'insert'
            AND NOT EXISTS (SELECT 1 FROM data_sample s WHERE s.table_name = j.table_name AND s.row_id = j.row_id)
          LIMIT 1`
      )
      .get(markedAt);
    if (writtenAfter === undefined) restart.add(key);
  }
  return restart;
};

/**
 * Removes every sample row (data contract §9.5: one of the three cases of physical deletion),
 * tables in the reverse of the registry's sync order so references go first, then the marks; a
 * `purge` entry per row in the journal. One transaction with foreign keys deferred. Answers the
 * number of rows removed per table. Tables the registry does not know are removed last.
 *
 * The journal stays whole: an older version's marks of data's bookkeeping (the journal entries a
 * sample load wrote) are dropped and their rows kept. A series the sample started starts again at
 * 1 only when no number was drawn from it after the sample (`restartingSeries`); else it counts on.
 */
export const removeSampleData = (
  context: DataContext,
  registry: TableRegistry
): Record<string, number> =>
  context.transaction(() => {
    const { db } = context;
    db.exec("PRAGMA defer_foreign_keys = ON");
    for (const table of bookkeepingTables())
      db.prepare("DELETE FROM data_sample WHERE table_name = ?").run(table);
    const restart = restartingSeries(db);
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
      const key =
        table === SERIES
          ? "key"
          : registry.has(table)
            ? (registry.get(table).key[0] as string)
            : "id";
      const ids = (
        db
          .prepare(
            "SELECT row_id FROM data_sample WHERE table_name = ? ORDER BY row_id"
          )
          .all(table) as { row_id: string }[]
      )
        .map((row) => row.row_id)
        .filter((id) => table !== SERIES || restart.has(id));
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
