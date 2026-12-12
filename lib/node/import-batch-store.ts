import type {
  ImportBatch,
  ImportBatchStore,
  ImportRecordId,
  ImportSnapshotStore,
  ImportUndoEntry,
} from "@handijitcom/data";

import type { Database } from "./database";
import { sqlName } from "./sql-name";

/**
 * The batch table's schema, for a program's migration. A program's 1.x `import_batch` table
 * has these columns already, so its existing batches stay undoable.
 */
export const importBatchTableSql = (table = "import_batch"): string =>
  `CREATE TABLE ${sqlName(table)} (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  file_name TEXT NOT NULL,
  at INTEGER NOT NULL,
  created_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  undo TEXT NOT NULL DEFAULT '[]',
  undone_at INTEGER
)`;

type BatchRow = {
  id: number;
  kind: string;
  file_name: string;
  at: number;
  created_count: number;
  updated_count: number;
  undone_at: number | null;
};

/** The import pipeline's batches in a table of the database (undo steps as JSON). */
export const createImportBatchStore = <
  U extends { id: ImportRecordId } = ImportUndoEntry,
>(
  db: Pick<Database, "all" | "get" | "run">,
  { table = "import_batch" }: { table?: string } = {}
): ImportBatchStore<U> => {
  const name = sqlName(table);
  return {
    insert: (batch) =>
      db.run(
        `INSERT INTO ${name} (kind, file_name, at, created_count, updated_count, undo) VALUES (?, ?, ?, ?, ?, ?)`,
        batch.kind,
        batch.fileName,
        batch.at,
        batch.createdCount,
        batch.updatedCount,
        JSON.stringify(batch.undo)
      ).lastId,
    get: (id) => {
      const row = db.get<{
        kind: string;
        undo: string;
        undone_at: number | null;
      }>(`SELECT kind, undo, undone_at FROM ${name} WHERE id = ?`, id);
      if (row === undefined) return undefined;
      return {
        kind: row.kind,
        undo: JSON.parse(row.undo) as U[],
        undoneAt: row.undone_at,
      };
    },
    markUndone: (id, at) => {
      db.run(`UPDATE ${name} SET undone_at = ? WHERE id = ?`, at, id);
    },
    keepUndo: (id, undo) => {
      db.run(
        `UPDATE ${name} SET undo = ? WHERE id = ?`,
        JSON.stringify(undo),
        id
      );
    },
    list: (limit = 50): ImportBatch[] =>
      db
        .all<BatchRow>(
          `SELECT id, kind, file_name, at, created_count, updated_count, undone_at FROM ${name} ORDER BY at DESC, id DESC LIMIT ?`,
          limit
        )
        .map((row) => ({
          id: row.id,
          kind: row.kind,
          fileName: row.file_name,
          at: row.at,
          createdCount: row.created_count,
          updatedCount: row.updated_count,
          undoneAt: row.undone_at,
        })),
  };
};

/**
 * The snapshot keys' table, for a program's migration, next to its batch table: one row per
 * key a batch read under its source, and one row with the empty key that marks the batch as
 * a snapshot of that source (so an empty list still counts as the latest one). Rows go with
 * their batch.
 */
export const importSnapshotTableSql = (
  table = "import_batch_key",
  batchTable = "import_batch"
): string =>
  `CREATE TABLE ${sqlName(table)} (
  batch_id INTEGER NOT NULL REFERENCES ${sqlName(batchTable)} (id) ON DELETE CASCADE,
  source_key TEXT NOT NULL,
  row_key TEXT NOT NULL,
  PRIMARY KEY (batch_id, row_key)
);
CREATE INDEX ${sqlName(`${table}_source_idx`)} ON ${sqlName(table)} (source_key, batch_id)`;

/** The empty key: marks a batch as a snapshot of its source, whatever keys it read. */
const MARK = "";

/**
 * The row keys of committed batches by source, in the table `importSnapshotTableSql` made
 * (bookkeeping engine `imports.apply` in `snapshot` mode, K43): the latest batch of the same
 * source that is not undone is the one a new list is compared with, so a row that was in it
 * and is not in the new list is closed by its owner's hook. Give it to `createImportPipeline`
 * as `snapshot.store` and the commit records each batch's keys in its own transaction; call
 * `missing` in `process`, before the new batch is recorded.
 */
export const createImportSnapshotStore = (
  db: Pick<Database, "all" | "get" | "run">,
  {
    table = "import_batch_key",
    batchTable = "import_batch",
  }: { table?: string; batchTable?: string } = {}
): ImportSnapshotStore => {
  const name = sqlName(table);
  const batches = sqlName(batchTable);
  const checkSource = (sourceKey: string): void => {
    if (typeof sourceKey !== "string" || sourceKey === "")
      throw new TypeError("import snapshot: name the source (a non-empty key)");
  };
  const checkKeys = (keys: readonly string[]): void => {
    if (
      !Array.isArray(keys) ||
      keys.some((key) => typeof key !== "string" || key === "")
    )
      throw new TypeError("import snapshot: a row key is a non-empty text");
  };
  const previous: ImportSnapshotStore["previous"] = (sourceKey) => {
    checkSource(sourceKey);
    const latest = db.get<{ batch_id: number }>(
      `SELECT k.batch_id FROM ${name} k JOIN ${batches} b ON b.id = k.batch_id WHERE k.source_key = ? AND k.row_key = ? AND b.undone_at IS NULL ORDER BY b.at DESC, b.id DESC LIMIT 1`,
      sourceKey,
      MARK
    );
    if (latest === undefined) return undefined;
    return {
      batchId: latest.batch_id,
      keys: db
        .all<{ row_key: string }>(
          `SELECT row_key FROM ${name} WHERE batch_id = ? AND row_key <> ? ORDER BY rowid`,
          latest.batch_id,
          MARK
        )
        .map((row) => row.row_key),
    };
  };
  return {
    record: (batchId, sourceKey, keys) => {
      checkSource(sourceKey);
      checkKeys(keys);
      if (!Number.isInteger(batchId))
        throw new TypeError("import snapshot: a batch id is an integer");
      for (const key of [MARK, ...keys])
        db.run(
          `INSERT INTO ${name} (batch_id, source_key, row_key) VALUES (?, ?, ?) ON CONFLICT (batch_id, row_key) DO NOTHING`,
          batchId,
          sourceKey,
          key
        );
    },
    previous,
    missing: (sourceKey, keys) => {
      checkKeys(keys);
      const before = previous(sourceKey);
      if (before === undefined) return [];
      const present = new Set(keys);
      return before.keys.filter((key) => !present.has(key));
    },
  };
};
