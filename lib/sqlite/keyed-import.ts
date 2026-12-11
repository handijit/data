import { DATA_TEXTS } from "@handijitcom/data";
import type {
  ColumnSpec,
  DataTexts,
  ImportReportBase,
  ImportSkip,
  Row,
  UndoOutcome,
} from "@handijitcom/data";

import type { SqlValue } from "./connection";
import type { Store } from "./store";
import { same, sealerOf } from "./store";

/** What one row of a keyed import did (or, in a preview, would do). */
export type KeyedRowOutcome = {
  /** The row's place in `rows`, from 0. */
  index: number;
  /** The key's values as the user reads them, joined with " / ". */
  key: string;
  action: "create" | "update" | "unchanged" | "skip" | "error";
  /** The matched or added record; null when none. */
  id: string | null;
  /** Why a row is an error (shown to the user). */
  reason?: string;
};

/** A keyed import's report: the pipeline's counts and each row's outcome. */
export type KeyedImportReport = ImportReportBase & {
  unchangedCount: number;
  skipCount: number;
  rows: KeyedRowOutcome[];
};

/** One step that takes a keyed import's write back (`undoKeyedEntry`); plain JSON. */
export type KeyedUndoEntry = {
  /** The file's row number (index + 1): what a skipped step is named by. */
  id: number;
  table: string;
  recordId: string;
  action: "create" | "update";
  /** The record's version the import left; an undo runs only while it is still that one. */
  version: number;
  /**
   * For an update: the changed fields' values before it. A sensitive column's value is kept
   * sealed (`enc:v1`, data contract §13), so the batch's undo JSON and the backups that carry
   * it never hold it in plain; `sealed` names those columns.
   */
  previous?: Record<string, unknown>;
  /** The columns of `previous` whose values are sealed; absent when none is. */
  sealed?: string[];
};

/** Options of `applyKeyedRows`. */
export type KeyedImportOptions = {
  /** The column or columns that find a record: a member number, a meter and a period. */
  key: string | readonly string[];
  /** Each row's values by column; the key columns among them. */
  rows: readonly Readonly<Record<string, unknown>>[];
  /** A row that finds a live record updates it (the default) or is skipped. */
  existing?: "update" | "skip";
  /** A row that finds none adds a record (the default), is skipped, or is an error. */
  missing?: "create" | "skip" | "error";
  /** Writes when true; otherwise only reports what it would do. */
  apply: boolean;
  /** The user's reason, kept in the journal with each write. */
  reason?: string | null;
  texts?: Partial<DataTexts["importer"]>;
};

/** A stored record as the store answers it. */
type Keyed = Row & { readonly id: string; readonly version: number };

const OWN = new Set([
  "id",
  "version",
  "created_at",
  "updated_at",
  "deleted_at",
  "search",
]);

const isBlank = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  (typeof value === "string" && value.trim() === "");

/** A value as the store keeps it, for comparing with a stored one (`toSql` in the store). */
const stored = (value: unknown, type: string): unknown => {
  // Never undefined: a key is checked for blanks first, and a row's undefined field is skipped.
  if (value === null) return null;
  if (type === "json" && typeof value !== "string")
    return JSON.stringify(value);
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
};

/**
 * Update by key (catalog §6 data row, "anahtarla güncelleme"; membership engine G5): each row
 * finds the live record whose key columns hold its values (an optical file's student number,
 * a deduction file's member number, a meter file's meter and period) and updates the fields
 * that differ, or adds a record when none is found. A row whose key is empty, repeats an
 * earlier row's key, or finds more than one record is an error, and so is a row that finds
 * none under `missing: "error"`; nothing is written for it, and the pipeline refuses to commit
 * a file with errors. Without `apply` nothing is written at all; with it every write goes
 * through the store (common columns, optimistic lock, journal) and answers the steps that take
 * it back (`undoKeyedEntry`). The report and the steps are what `createImportPipeline`'s
 * `process` returns. A key column must be a declared column that is not encrypted (a sensitive
 * column cannot be compared); rows may name declared columns only, and no blob column. A
 * sensitive column a row updates keeps its previous value in the undo step sealed, never in
 * plain (data contract §13); `undoKeyedEntry` opens it again.
 */
export const applyKeyedRows = (
  store: Store<Keyed>,
  {
    key,
    rows,
    existing = "update",
    missing = "create",
    apply,
    reason = null,
    texts: customTexts = {},
  }: KeyedImportOptions
): { report: KeyedImportReport; undo: KeyedUndoEntry[] } => {
  const texts = { ...DATA_TEXTS.importer, ...customTexts };
  const { columns, name: table } = store.table;
  const keys = typeof key === "string" ? [key] : [...key];
  if (keys.length === 0)
    throw new TypeError("applyKeyedRows: name the key column");
  // Own columns only: an index would take "constructor" from the object's prototype.
  const specOf = (column: string): ColumnSpec | undefined =>
    Object.hasOwn(columns, column) ? columns[column] : undefined;
  for (const column of keys) {
    const spec = specOf(column);
    if (spec === undefined || OWN.has(column))
      throw new TypeError(
        `applyKeyedRows: ${column} is not a column of ${table}`
      );
    if (spec.sensitive === true)
      throw new TypeError(
        `applyKeyedRows: ${column} is encrypted and cannot find a record`
      );
  }
  for (const row of rows)
    for (const column of Object.keys(row)) {
      const spec = specOf(column);
      if (spec === undefined || OWN.has(column))
        throw new TypeError(
          `applyKeyedRows: ${column} is not a column of ${table}`
        );
      if (spec.type === "blob")
        throw new TypeError(
          `applyKeyedRows: ${column} is a blob column; a keyed import does not write it`
        );
      // The store refuses these on an update (and a digest on an insert too): refused before
      // the preview, so a preview never promises a write the commit cannot make.
      const kind =
        spec.digestOf !== undefined
          ? "digest"
          : spec.local === true
            ? "local"
            : spec.link === true
              ? "bond"
              : null;
      if (kind !== null)
        throw new TypeError(
          `applyKeyedRows: ${column} is a ${kind} column; a keyed import does not write it`
        );
    }
  const where = keys.map((column) => `${column} = ?`).join(" AND ");
  const sealer = sealerOf(store);
  if (
    sealer === undefined &&
    rows.some((row) =>
      Object.keys(row).some(
        (column) => (specOf(column) as ColumnSpec).sensitive === true
      )
    )
  )
    throw new TypeError(
      `applyKeyedRows: ${table} has sensitive columns and the store cannot keep their previous values sealed; use a store createStore made`
    );

  const outcomes: KeyedRowOutcome[] = [];
  const undo: KeyedUndoEntry[] = [];
  const seen = new Set<string>();
  const matched = new Set<string>();
  rows.forEach((row, index) => {
    const values = keys.map((column) => row[column]);
    const shown = values
      .map((value) => (isBlank(value) ? "" : String(value as SqlValue)))
      .join(" / ");
    const outcome = (
      action: KeyedRowOutcome["action"],
      id: string | null,
      why?: string
    ): void => {
      outcomes.push({
        index,
        key: shown,
        action,
        id,
        ...(why === undefined ? {} : { reason: why }),
      });
    };
    if (values.some(isBlank)) {
      outcome("error", null, texts.keyMissing);
      return;
    }
    const params = values.map((value, at) => {
      if (typeof value === "object" || typeof value === "function")
        throw new TypeError(
          `applyKeyedRows: the key column ${keys[at] as string} holds an object`
        );
      return stored(value, "") as SqlValue;
    });
    const identity = JSON.stringify(
      params.map((value) =>
        typeof value === "bigint" ? `${String(value)}n` : value
      )
    );
    if (seen.has(identity)) {
      outcome("error", null, texts.keyRepeated);
      return;
    }
    seen.add(identity);
    const found = store.list({ where, params, limit: 2 });
    if (found.length > 1) {
      outcome("error", null, texts.keyAmbiguous);
      return;
    }
    const current = found[0];
    // Two keys written differently (5 and 5n) that find one record are one key too.
    if (current !== undefined && matched.has(current.id)) {
      outcome("error", null, texts.keyRepeated);
      return;
    }
    if (current !== undefined) matched.add(current.id);
    if (current === undefined) {
      if (missing === "skip") outcome("skip", null);
      else if (missing === "error") outcome("error", null, texts.keyNotFound);
      else if (!apply) outcome("create", null);
      else {
        const added = store.insert(row, { reason });
        undo.push({
          id: index + 1,
          table,
          recordId: added.id,
          action: "create",
          version: added.version,
        });
        outcome("create", added.id);
      }
      return;
    }
    if (existing === "skip") {
      outcome("skip", current.id);
      return;
    }
    const patch: Record<string, unknown> = {};
    const previous: Record<string, unknown> = {};
    const sealed: string[] = [];
    for (const [column, value] of Object.entries(row)) {
      if (value === undefined) continue;
      const before = current[column];
      const spec = specOf(column) as ColumnSpec;
      const after = stored(value, spec.type);
      if (same(before, after)) continue;
      patch[column] = value;
      if (spec.sensitive === true) {
        previous[column] = (sealer as NonNullable<typeof sealer>).seal(
          column,
          before as SqlValue
        );
        sealed.push(column);
      } else previous[column] = before;
    }
    if (Object.keys(patch).length === 0) {
      outcome("unchanged", current.id);
      return;
    }
    if (apply) {
      const updated = store.update(current.id, current.version, patch, {
        reason,
      });
      undo.push({
        id: index + 1,
        table,
        recordId: current.id,
        action: "update",
        version: updated.version,
        previous,
        ...(sealed.length === 0 ? {} : { sealed }),
      });
    }
    outcome("update", current.id);
  });

  const count = (action: KeyedRowOutcome["action"]): number =>
    outcomes.filter((row) => row.action === action).length;
  return {
    report: {
      createCount: count("create"),
      updateCount: count("update"),
      errorCount: count("error"),
      unchangedCount: count("unchanged"),
      skipCount: count("skip"),
      rows: outcomes,
    },
    undo,
  };
};

/**
 * Takes one keyed import step back (the pipeline's `undo`): an added record is soft-deleted, an
 * updated one gets its previous values again, each through the store and only while the record
 * is still the version the import left (a sealed value opened first). A record changed or
 * deleted since is skipped with the reason, never overwritten.
 */
export const undoKeyedEntry = (
  store: Store<Keyed>,
  entry: KeyedUndoEntry,
  {
    reason = null,
    texts: customTexts = {},
  }: {
    reason?: string | null;
    texts?: Partial<DataTexts["importer"]>;
  } = {}
): UndoOutcome => {
  if (entry.table !== store.table.name)
    throw new TypeError(
      `undoKeyedEntry: the step is for ${entry.table}, not ${store.table.name}`
    );
  const texts = { ...DATA_TEXTS.importer, ...customTexts };
  const current = store.get(entry.recordId);
  if (current?.version !== entry.version) {
    const skipped: ImportSkip = { id: entry.id, reason: texts.changedSince };
    return { done: 0, skipped: [skipped] };
  }
  if (entry.action === "create")
    store.remove(entry.recordId, entry.version, { reason });
  else {
    const previous: Record<string, unknown> = { ...entry.previous };
    if (entry.sealed !== undefined && entry.sealed.length > 0) {
      const sealer = sealerOf(store);
      if (sealer === undefined)
        throw new TypeError(
          `undoKeyedEntry: the step holds sealed values and the store cannot open them; use a store createStore made`
        );
      for (const column of entry.sealed)
        previous[column] = sealer.open(
          column,
          previous[column] as string | null
        );
    }
    store.update(entry.recordId, entry.version, previous, { reason });
  }
  return { done: 1, skipped: [] };
};
