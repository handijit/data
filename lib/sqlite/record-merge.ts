import { DATA_TABLES } from "@handijitcom/data";
import type { ColumnSpec, TableDefinition } from "@handijitcom/data";

import { identifier } from "./connection";
import type { DataContext } from "./context";
import { createStore } from "./store";

/** A column that points at the merged table's records. */
export type MergeReference =
  /** A foreign key or plain id column: `{ table: "party_account", column: "contact_id" }`. */
  | { table: string; column: string }
  /** A polymorphic reference (data contract §3.2): rows whose `typeColumn` is `type`. */
  | { table: string; column: string; typeColumn: string; type: string };

/** Options of `mergeRecords`. */
export type MergeRecordsOptions = {
  table: TableDefinition;
  /** The record that goes. */
  fromId: string;
  /** The record that stays. */
  toId: string;
  /** Every column that may point at the table's records; each is moved to `toId`. */
  references: readonly MergeReference[];
  reason?: string | null;
};

/**
 * Merges two records into one (data contract §11.5: two nodes made the same customer): every
 * reference moves from `fromId` to `toId`, the old record is soft-deleted, and `data_merge_map`
 * records (old, new) so the sync spreads the merge. One transaction; the moves are journaled
 * per row. Answers how many references moved, per `table.column`. Owners write their own
 * references only (data contract §3.2): the caller lists the columns its package owns and asks
 * other owners through their services.
 */
export const mergeRecords = (
  context: DataContext,
  options: MergeRecordsOptions
): Record<string, number> =>
  context.transaction(() => {
    const { table, fromId, toId, references } = options;
    if (fromId === toId)
      throw new TypeError(
        "mergeRecords: a record cannot be merged into itself"
      );
    const records = createStore(context, table);
    const from = records.require(fromId);
    records.require(toId);
    const moved: Record<string, number> = {};
    for (const reference of references) {
      const name = identifier(reference.table, "table name");
      const column = identifier(reference.column, "column name");
      const typed = "typeColumn" in reference;
      const where = typed
        ? ` AND ${identifier(reference.typeColumn, "column name")} = ?`
        : "";
      const params = typed ? [fromId, reference.type] : [fromId];
      const rows = context.db
        .prepare(`SELECT id FROM ${name} WHERE ${column} = ?${where}`)
        .all(...params) as {
        id: string;
      }[];
      for (const row of rows) {
        context.db
          .prepare(`UPDATE ${name} SET ${column} = ? WHERE id = ?`)
          .run(toId, row.id);
        context.journal.append({
          table: reference.table,
          rowId: row.id,
          op: "update",
          version: null,
          changes: { [reference.column]: [fromId, toId] },
          reason: options.reason ?? null,
        });
      }
      moved[`${reference.table}.${reference.column}`] = rows.length;
    }
    records.remove(fromId, from.version as number, {
      reason: options.reason ?? null,
    });
    createStore(context, DATA_TABLES.mergeMap).insert({
      table_name: table.name,
      old_id: fromId,
      new_id: toId,
    });
    return moved;
  });

/**
 * The id a merged record lives on as (following merges of merges), or the id itself when it
 * was never merged: a sync or an old export that names `fromId` finds `toId`.
 */
export const mergedId = (
  context: DataContext,
  table: string,
  id: string
): string => {
  let current = id;
  const seen = new Set<string>();
  for (;;) {
    if (seen.has(current)) return current;
    seen.add(current);
    const row = context.db
      .prepare(
        "SELECT new_id FROM data_merge_map WHERE table_name = ? AND old_id = ? AND deleted_at IS NULL"
      )
      .get(table, current) as { new_id: string } | undefined;
    if (row === undefined) return current;
    current = row.new_id;
  }
};

/** The cipher a purge of a sensitive placeholder needs; a context without one cannot seal it. */
const cipherOf = (
  context: DataContext,
  table: TableDefinition,
  column: string
): NonNullable<DataContext["cipher"]> => {
  if (context.cipher === null)
    throw new TypeError(
      `purgeRecord: ${table.name}.${column} is sensitive; the context needs a field cipher to seal its placeholder`
    );
  return context.cipher;
};

/** A placeholder for a sensitive column, sealed as the store seals it (`<table>.<column>`). */
const sealedPlaceholder = (
  context: DataContext,
  table: TableDefinition,
  column: string,
  value: string | number
): string => {
  if (typeof value !== "string")
    throw new TypeError(
      `purgeRecord: ${table.name}.${column} is sensitive and takes text or null`
    );
  return cipherOf(context, table, column).encrypt(
    value,
    `${table.name}.${column}`
  );
};

/** The digest of a sensitive placeholder, as the store makes it. */
const placeholderDigest = (
  context: DataContext,
  table: TableDefinition,
  column: string,
  value: string
): string => {
  const cipher = cipherOf(context, table, column);
  if (typeof cipher.digest !== "function")
    throw new TypeError(
      `purgeRecord: ${table.name} has digest columns; the context's field cipher needs digest`
    );
  return cipher.digest(value, `${table.name}.${column}`);
};

/** Options of `purgeRecord`. */
export type PurgeOptions = {
  table: TableDefinition;
  id: string;
  /**
   * Instead of deleting the row, sets these columns (personal fields) to these values: a
   * ledger row other rows rely on stays, anonymised. Default: the row is deleted.
   */
  anonymize?: Readonly<Record<string, string | number | null>>;
  reason?: string | null;
};

/**
 * Destroys a record (data contract §9.5: KVKK disposal, with the authorised user's approval in
 * the privacy package): the row is deleted (or its personal columns emptied with `anonymize`, a
 * digest column of an emptied column emptied with it, data contract §13), its
 * earlier journal entries lose their values (`journal.redact`; the chain still verifies), the
 * journal gets a `purge` entry without personal data, and `data_tombstone` a row the sync
 * carries so every node destroys it too. One transaction.
 */
export const purgeRecord = (
  context: DataContext,
  options: PurgeOptions
): void =>
  context.transaction(() => {
    const { table, id, anonymize } = options;
    const name = identifier(table.name, "table name");
    const key = identifier(table.key[0] as string, "column name");
    // A digest column (`digestOf`) of an emptied column goes with it: it is that value's too.
    const emptied: Record<string, string | number | null> | undefined =
      anonymize === undefined ? undefined : { ...anonymize };
    if (emptied !== undefined)
      for (const [column, spec] of Object.entries(table.columns))
        if (
          spec.digestOf !== undefined &&
          Object.hasOwn(emptied, spec.digestOf) &&
          !Object.hasOwn(emptied, column)
        )
          emptied[column] = null;
    if (emptied === undefined)
      context.db.prepare(`DELETE FROM ${name} WHERE ${key} = ?`).run(id);
    else {
      const columns = Object.keys(emptied).map((column) => {
        if (!Object.hasOwn(table.columns, column))
          throw new TypeError(
            `purgeRecord: ${table.name} has no column ${column}`
          );
        return `${identifier(column, "column name")} = ?`;
      });
      if (columns.length === 0)
        throw new TypeError("purgeRecord: anonymize names no column");
      // A sensitive column never holds plain text (data contract §13): a placeholder is sealed
      // as the store seals it, and a digest column emptied with it is made from it instead.
      const values = Object.entries(emptied).map(([column, value]) => {
        const spec = table.columns[column] as ColumnSpec;
        if (spec.sensitive === true && value !== null)
          return sealedPlaceholder(context, table, column, value);
        const source = spec.digestOf;
        const placeholder = source === undefined ? null : emptied[source];
        return typeof placeholder === "string" &&
          !Object.hasOwn(anonymize as object, column)
          ? placeholderDigest(context, table, source as string, placeholder)
          : value;
      });
      context.db
        .prepare(`UPDATE ${name} SET ${columns.join(", ")} WHERE ${key} = ?`)
        .run(...values, id);
    }
    const at = context.now();
    context.journal.redact(table.name, id);
    context.journal.append({
      table: table.name,
      rowId: id,
      op: "purge",
      version: null,
      changes:
        emptied === undefined ? {} : { anonymized: Object.keys(emptied) },
      reason: options.reason ?? null,
    });
    if (table.syncable)
      createStore(context, DATA_TABLES.tombstone).insert({
        table_name: table.name,
        row_id: id,
        purged_at: at,
      });
  });
