import { createUtcClock, DATA_TEXTS } from "@handijitcom/data";
import type { DataTexts, Row, TableDefinition } from "@handijitcom/data";

import type { SqlConnection, Transaction } from "./connection";
import { savepointTransaction } from "./connection";
import type { Journal } from "./journal";
import { createJournal } from "./journal";
import { relinkSampleRemoval } from "./journal-relink";
import { ensureNode } from "./node-record";

/** What a write is about to do; a hook may refuse it by throwing (a closed period, §9.4). */
export type WriteEvent = {
  table: TableDefinition;
  op: "insert" | "update" | "delete" | "restore" | "link" | "local";
  /** The row as it will be. */
  row: Row;
  /** The row as it was; null for an insert. */
  previous: Row | null;
};

/** Options of `createDataContext`. */
export type DataContextOptions = {
  /** The signed-in user the journal names (a local user id); null for the system. */
  actor?: () => string | null;
  /** The host's transaction helper (`openDatabase`'s `transaction`); default savepoints. */
  transaction?: Transaction;
  /** The clock in milliseconds; default `Date.now()`. */
  now?: () => number;
  /** Called before every store write, inside its transaction; throw to refuse it. */
  beforeWrite?: (event: WriteEvent) => void;
  /** Replaces any of `DATA_TEXTS.store`. */
  texts?: Partial<DataTexts["store"]>;
};

/** What every store, sequence, merge and sample helper of one file shares. */
export type DataContext = {
  readonly db: SqlConnection;
  readonly transaction: Transaction;
  /** The file's clock: each instant after the last one the file holds (data contract §5.3). */
  readonly now: () => string;
  readonly nodeId: string;
  readonly actor: () => string | null;
  readonly journal: Journal;
  readonly beforeWrite: (event: WriteEvent) => void;
  readonly texts: DataTexts["store"];
  /** Whether inserts are marked as sample data (`seedSampleData`). */
  readonly sample: boolean;
  /** The same context with inserts marked as sample data. */
  readonly asSample: () => DataContext;
};

/**
 * The data context of one open file, for the data process: reads (or makes) the file's node,
 * seeds the clock from the journal's last instant so time never goes back in the file, relinks a
 * chain an earlier sample removal broke (`relinkSampleRemoval`) and builds the journal.
 * `migrateDataTables` must have run.
 */
export const createDataContext = (
  db: SqlConnection,
  options: DataContextOptions = {}
): DataContext => {
  const transaction = options.transaction ?? savepointTransaction(db);
  const lastAt = db
    .prepare("SELECT at FROM data_journal ORDER BY seq DESC LIMIT 1")
    .get() as { at: string } | undefined;
  const now = createUtcClock({
    ...(options.now === undefined ? {} : { now: options.now }),
    after: lastAt?.at ?? null,
  });
  const node = transaction(() => ensureNode(db, now));
  // A chain an earlier sample removal broke is relinked once, the relink recorded.
  relinkSampleRemoval(
    db,
    () => createJournal(db, { now, nodeId: node.nodeId, actor: () => null }),
    transaction
  );
  const actor = options.actor ?? (() => null);
  const make = (sample: boolean): DataContext => {
    const context: DataContext = {
      db,
      transaction,
      now,
      nodeId: node.nodeId,
      actor,
      journal: createJournal(db, { now, nodeId: node.nodeId, actor }),
      beforeWrite: options.beforeWrite ?? (() => undefined),
      texts: { ...DATA_TEXTS.store, ...options.texts },
      sample,
      asSample: () => (sample ? context : make(true)),
    };
    return context;
  };
  return make(false);
};
