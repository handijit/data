import { Buffer } from "node:buffer";

import { DataError } from "@handijitcom/data";
import type { JsonValue, TableDefinition } from "@handijitcom/data";

import type { SqlValue } from "./connection";
import type { DataContext } from "./context";
import type { JournalEntry } from "./journal";
import type { Store } from "./store";
import { createStore } from "./store";

/** One user action the stack can take back: a label and the journal entries it wrote. */
export type UndoStep = {
  /** What the user did, as the "Geri al" menu names it ("Cari kart düzenlendi"). */
  label: string;
  /** The last journal seq before the action. */
  from: number;
  /** The action's last journal seq. */
  to: number;
};

/** Options of `createUndoStack`. */
export type UndoStackOptions = {
  /** The declarations of the tables the tracked actions write (a list, or a registry). */
  tables:
    | readonly TableDefinition[]
    | {
        get: (name: string) => TableDefinition;
        has: (name: string) => boolean;
      };
  /** The most steps kept; the oldest go first. Default 50. */
  limit?: number;
};

/** The undo stack of one open file (`createUndoStack`). */
export type UndoStack = {
  /**
   * Runs `work` in one transaction and keeps what it wrote as one step. `work` must finish
   * synchronously (the data process writes in order); a step that wrote nothing is not kept.
   * A `track` inside another one belongs to the outer step. A step whose outer transaction is
   * undone leaves the stack with its writes.
   */
  track: <T>(label: string, work: () => T) => T;
  /**
   * Takes the newest step back in one transaction, newest write first, under the optimistic
   * lock (data contract §9.3): when someone else wrote one of its records in between (since the
   * stack's last write to it, or between this step and a newer one already taken back; a local
   * column's write counts too), the undo stops with `VERSION_CONFLICT` and writes nothing. A ledger
   * row, a disposed record or a final document cannot be taken back (`UNDO_NOT_POSSIBLE`,
   * `DOCUMENT_FINAL`). A failed undo empties the stack: every older step rests on the newer
   * ones being taken back first. Answers the step, or null when the stack is empty. The
   * reverse writes are journaled with the reason "Geri alındı: <label>".
   */
  undo: () => UndoStep | null;
  /** The step `undo` would take back. */
  peek: () => UndoStep | null;
  /** Every step kept, oldest first. */
  steps: () => readonly UndoStep[];
  clear: () => void;
};

/** A row's state after the stack's last write to it (see `marks`). */
type Mark = { version: number; seq: number } | "changed";

/** What the stack knows of a step. */
type StepFacts = {
  /** The hash of its last journal entry: gone or another's once its transaction is undone. */
  readonly hash: string | undefined;
  /** The rows someone else wrote between the stack's previous write and the step. */
  readonly changed: readonly string[];
  /** The marks its writes replaced (undefined: none), put back when it leaves with them. */
  readonly replaced: ReadonlyMap<string, Mark | undefined>;
};

/**
 * A journal value as the store takes it again: the journal keeps what the store wrote (text,
 * numbers, null), bytes as `{ "$bytes": base64 }`.
 */
const sqlOf = (value: JsonValue | undefined): SqlValue => {
  if (value === undefined || value === null) return null;
  const bytes = (value as { $bytes?: unknown }).$bytes;
  if (typeof bytes === "string")
    return new Uint8Array(Buffer.from(bytes, "base64"));
  return value as SqlValue;
};

/**
 * The undo stack (data contract §9.3): it works from the change journal, so what it takes back
 * is exactly what was written, field by field, with each field's value before the action. An
 * insert is taken back by a soft delete, a soft delete by a restore and the other way round,
 * a field change by writing the old values back, a local column (§2.6) without moving the
 * version, a bond column by clearing it. Audit events stay: an undo never rewrites the trail.
 * The stack lives as long as the context (the open file); the journal keeps every step either
 * way.
 */
export const createUndoStack = (
  context: DataContext,
  { tables, limit = 50 }: UndoStackOptions
): UndoStack => {
  if (!Number.isInteger(limit) || limit < 1)
    throw new TypeError("createUndoStack: limit must be a whole number from 1");
  const list = Array.isArray(tables)
    ? new Map(
        (tables as readonly TableDefinition[]).map((table) => [
          table.name,
          table,
        ])
      )
    : null;
  const registry = tables as Exclude<
    UndoStackOptions["tables"],
    readonly TableDefinition[]
  >;
  const declared = (name: string): TableDefinition | undefined =>
    list === null
      ? registry.has(name)
        ? registry.get(name)
        : undefined
      : list.get(name);
  const find = (name: string): TableDefinition => {
    const table = declared(name);
    if (table === undefined)
      throw new TypeError(
        `createUndoStack: ${name} is written but not declared in tables`
      );
    return table;
  };
  const stores = new Map<string, Store>();
  const storeOf = (name: string): Store => {
    let store = stores.get(name);
    if (store === undefined) {
      store = createStore(context, find(name));
      stores.set(name, store);
    }
    return store;
  };

  const stack: UndoStep[] = [];
  /**
   * Each row's state after the stack's own last write to it (its version and journal seq), or
   * "changed": someone else wrote it between two of the stack's steps, so a step older than the
   * newest one taken back can no longer be (data contract §9.3).
   */
  const marks = new Map<string, Mark>();
  /** What the stack knows of each step beside its label and range. */
  const facts = new Map<UndoStep, StepFacts>();
  const keyOf = (entry: JournalEntry): string =>
    `${entry.table}\u0000${entry.rowId}`;
  let depth = 0;
  const { texts } = context;

  /**
   * What (`from`, `to`] wrote and an undo answers for. Content (a print's look, a logo) is keyed by
   * its own hash, never changes and may be shared with other records: it stays where it is.
   */
  const entriesOf = (from: number, to: number): JournalEntry[] =>
    to <= from
      ? []
      : context.journal
          .read({ after: from, limit: to - from })
          .filter(
            (entry) =>
              entry.seq <= to && declared(entry.table)?.class !== "content"
          );
  /** Whether a write other than an audit event reached the row in (`after`, `upTo`]. */
  const writtenBetween = (
    entry: JournalEntry,
    after: number,
    upTo: number
  ): boolean =>
    context.db
      .prepare(
        "SELECT 1 FROM data_journal WHERE table_name = ? AND row_id = ? AND seq > ? AND seq <= ? AND op <> 'event' LIMIT 1"
      )
      .get(entry.table, entry.rowId, after, upTo) !== undefined;
  /**
   * Keeps the marks of the rows written in (`from`, `to`]; answers the rows someone else had
   * written since the stack's previous write to them, and the marks these replace.
   */
  const remember = (
    from: number,
    to: number
  ): Pick<StepFacts, "changed" | "replaced"> => {
    const latest = new Map<string, JournalEntry>();
    for (const entry of entriesOf(from, to))
      if (entry.op !== "event") latest.set(keyOf(entry), entry);
    const changed: string[] = [];
    const replaced = new Map<string, Mark | undefined>();
    for (const [key, entry] of latest) {
      const mark = marks.get(key);
      if (
        mark !== undefined &&
        (mark === "changed" || writtenBetween(entry, mark.seq, from))
      )
        changed.push(key);
      replaced.set(key, mark);
      marks.set(key, { version: entry.version as number, seq: entry.seq });
    }
    return { changed, replaced };
  };
  const hashAt = (seq: number): string | undefined =>
    (
      context.db
        .prepare("SELECT hash FROM data_journal WHERE seq = ?")
        .get(seq) as { hash: string } | undefined
    )?.hash;
  /**
   * Drops the newest steps whose outer transaction was undone after them: their writes are gone
   * and later ones may hold their journal numbers, so an undo would take back someone else's.
   */
  const dropUndone = (): void => {
    for (;;) {
      const step = stack.at(-1);
      if (step === undefined) return;
      const { hash, replaced } = facts.get(step) as StepFacts;
      if (hashAt(step.to) === hash) return;
      for (const [key, mark] of replaced)
        if (mark === undefined) marks.delete(key);
        else marks.set(key, mark);
      facts.delete(step);
      stack.pop();
    }
  };
  const forget = (): void => {
    stack.length = 0;
    marks.clear();
    facts.clear();
  };

  const refuse = (): never => {
    throw new DataError(texts.undoNotPossible, "UNDO_NOT_POSSIBLE");
  };

  /** The row's version now: the step's rows were checked first, so the live one is safe. */
  const liveVersion = (store: Store, id: string): number =>
    store.require(id, { deleted: true }).version as number;

  /**
   * Refuses the undo when someone else changed a row of the step: after the stack's last write
   * to it (its version moved, or the journal holds another write, a local column's included),
   * or between this step and a newer one already taken back.
   */
  const check = (entries: readonly JournalEntry[]): void => {
    for (const entry of entries) {
      if (entry.op === "event") continue;
      // A disposed record's entries have lost their values (data contract §9.5).
      if (entry.op === "purge" || "$redacted" in entry.changes) refuse();
      const current = storeOf(entry.table).get(entry.rowId, { deleted: true });
      if (current === undefined)
        throw new DataError(texts.notFound, "NOT_FOUND");
      // Every row a kept step wrote has its mark: `forget` empties both together.
      const mark = marks.get(keyOf(entry)) as
        { version: number; seq: number } | "changed";
      if (
        mark === "changed" ||
        current.version !== mark.version ||
        writtenBetween(entry, mark.seq, Number.MAX_SAFE_INTEGER)
      )
        throw new DataError(texts.versionConflict, "VERSION_CONFLICT", {
          details: { currentVersion: current.version as number },
        });
    }
  };

  const reverse = (entry: JournalEntry, reason: string): void => {
    if (entry.op === "event") return;
    const store = storeOf(entry.table);
    const { table } = store;
    const id = entry.rowId;
    if (entry.op === "insert") {
      if (table.behaviour === "ledger") refuse();
      store.remove(id, liveVersion(store, id), { reason });
      return;
    }
    if (entry.op === "delete") {
      store.restore(id, liveVersion(store, id), { reason });
      return;
    }
    if (entry.op === "restore") {
      store.remove(id, liveVersion(store, id), { reason });
      return;
    }
    const columns = Object.keys(entry.changes);
    const before = (column: string): SqlValue =>
      sqlOf((entry.changes[column] as JsonValue[])[0]);
    if (columns.every((column) => table.localColumns.includes(column))) {
      store.setLocal(
        id,
        Object.fromEntries(columns.map((column) => [column, before(column)]))
      );
      return;
    }
    const link = columns.find((column) => table.linkColumns.includes(column));
    if (link !== undefined) {
      store.link(id, link, before(link), { reason });
      return;
    }
    store.update(
      id,
      liveVersion(store, id),
      Object.fromEntries(columns.map((column) => [column, before(column)])),
      { reason }
    );
  };

  return {
    track: (label, work) => {
      if (typeof label !== "string" || label.trim() === "")
        throw new TypeError("UndoStack.track: name the action");
      if (depth > 0) return work();
      dropUndone();
      const from = context.journal.lastSeq();
      depth += 1;
      let result: ReturnType<typeof work>;
      try {
        result = context.transaction(() => {
          const value = work();
          if (typeof (value as { then?: unknown } | null)?.then === "function")
            throw new TypeError(
              "UndoStack.track: the work must finish synchronously"
            );
          return value;
        });
      } finally {
        depth -= 1;
      }
      const to = context.journal.lastSeq();
      if (to > from) {
        const step: UndoStep = { label, from, to };
        facts.set(step, { hash: hashAt(to), ...remember(from, to) });
        stack.push(step);
        if (stack.length > limit) facts.delete(stack.shift() as UndoStep);
      }
      return result;
    },
    undo: () => {
      dropUndone();
      const step = stack.at(-1);
      if (step === undefined) return null;
      const reason = `${texts.undone}: ${step.label}`;
      try {
        context.transaction(() => {
          const entries = entriesOf(step.from, step.to);
          check(entries);
          const from = context.journal.lastSeq();
          for (const entry of entries.reverse()) reverse(entry, reason);
          remember(from, context.journal.lastSeq());
          // The row is back where someone else left it, not where an older step did.
          for (const key of (facts.get(step) as StepFacts).changed)
            marks.set(key, "changed");
        });
      } catch (error) {
        // The older steps rest on this one being taken back first: none of them can be now.
        forget();
        throw error;
      }
      facts.delete(stack.pop() as UndoStep);
      return step;
    },
    peek: () => {
      dropUndone();
      return stack.at(-1) ?? null;
    },
    steps: () => {
      dropUndone();
      return [...stack];
    },
    clear: forget,
  };
};
