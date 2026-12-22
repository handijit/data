import {
  columnsOf,
  DataError,
  isId,
  newId,
  searchText,
} from "@handijitcom/data";
import type { Row, TableDefinition } from "@handijitcom/data";

import type { SqlValue } from "./connection";
import { identifier } from "./connection";
import type { DataContext, WriteEvent } from "./context";
import { markSampleRow } from "./sample-marks";

/** The `search` column's text of a row: its search fields, folded. */
export const searchTextOf = (
  table: TableDefinition,
  row: Readonly<Record<string, unknown>>
): string =>
  searchText(
    ...table.search.map((column) =>
      row[column] === null || row[column] === undefined
        ? null
        : String(row[column])
    )
  );

/** Which rows a read returns: live ones (the default), all, or only soft-deleted ones (the bin). */
export type DeletedFilter = "exclude" | "include" | "only";

/** Options of a list read. */
export type ListOptions = {
  /** A condition in SQL over the table's columns, with `?` for `params`. */
  where?: string;
  params?: readonly SqlValue[];
  /** An `ORDER BY` clause's content; default `created_at, id`. */
  orderBy?: string;
  limit?: number;
  offset?: number;
  deleted?: DeletedFilter;
};

/** Options of a write: the user's reason, kept in the journal. */
export type WriteOptions = { reason?: string | null };

/** The record store of one table (`createStore`). */
export type Store<R extends Row = Row> = {
  readonly table: TableDefinition;
  /**
   * Adds a row: a new UUIDv7 (or the `id` given, as a sync or an import keeps it), version 1,
   * `created_at` = `updated_at` = now, `search` folded from the search fields. Journaled;
   * marked as sample data in a sample context.
   */
  insert: (
    values: Readonly<Record<string, unknown>>,
    options?: WriteOptions
  ) => R;
  /** The row, or undefined; soft-deleted rows only with `{ deleted: true }`. */
  get: (id: string, options?: { deleted?: boolean }) => R | undefined;
  /** The row; throws `DataError` (`NOT_FOUND`) when there is none. */
  require: (id: string, options?: { deleted?: boolean }) => R;
  list: (options?: ListOptions) => R[];
  count: (
    options?: Omit<ListOptions, "orderBy" | "limit" | "offset">
  ) => number;
  /**
   * Changes fields under the optimistic lock (data contract §2.4): `version` must be the row's
   * current one, else `VERSION_CONFLICT` (with `details.currentVersion`); a deleted row is
   * `DELETED`, a final document `DOCUMENT_FINAL`, a missing one `NOT_FOUND`. A patch that
   * changes nothing writes nothing.
   */
  update: (
    id: string,
    version: number,
    patch: Readonly<Record<string, unknown>>,
    options?: WriteOptions
  ) => R;
  /** Soft delete (`deleted_at`, `version + 1`); `main` and draft `document` rows only. */
  remove: (id: string, version: number, options?: WriteOptions) => R;
  /** Brings a soft-deleted row back (`deleted_at = NULL`, `version + 1`). */
  restore: (id: string, version: number, options?: WriteOptions) => R;
  /** Writes local columns only: no `version`, no `updated_at` (data contract §2.6). */
  setLocal: (id: string, patch: Readonly<Record<string, unknown>>) => R;
  /**
   * Writes a bond column of a ledger row or final document (`reversed_by`, data contract §2.1):
   * `version + 1`, `updated_at` = now.
   */
  link: (
    id: string,
    column: string,
    value: SqlValue,
    options?: WriteOptions
  ) => R;
};

const OWN = new Set([
  "id",
  "version",
  "created_at",
  "updated_at",
  "deleted_at",
  "search",
]);

/**
 * Why a value has no JSON form (data contract §4), or `null` when JSON keeps it as it is; a
 * `toJSON` counts only on the value as given (`JSON.stringify` calls it once).
 */
const noJsonForm = (value: unknown, given = true): string | null => {
  if (typeof value === "number")
    return Number.isFinite(value)
      ? null
      : `${String(value)} has no JSON form (a finite number is needed)`;
  if (typeof value === "bigint") return "a bigint has no JSON form";
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer)
    return "a byte array has no JSON form";
  if (value instanceof Date && Number.isNaN(value.getTime()))
    return "an invalid Date has no JSON form";
  if (typeof value === "function" || typeof value === "symbol")
    return `a ${typeof value} has no JSON form`;
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return null;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (
    prototype === Object.prototype ||
    prototype === null ||
    (given && typeof (value as { toJSON?: unknown }).toJSON === "function")
  )
    return null;
  const kind = (value as { constructor?: { name: string } }).constructor?.name;
  return `${kind === undefined ? "an object that is not plain" : `a ${kind}`} has no JSON form`;
};

/**
 * A value as JSON text. What JSON would change without a word is refused anywhere in the value,
 * with the column named: a bigint (`JSON.stringify` throws its own sentence), bytes (an object
 * of indexes, a `Buffer` its `toJSON` form), an invalid `Date` (`null`), an object that is not
 * plain and has no `toJSON` (a `Map`, `Set`, `RegExp`, `WeakMap` or class instance: `{}` or its
 * own fields), a function or symbol (left out), `undefined` in an array (`null`), `NaN` and
 * `±Infinity` (`null`). Each value is checked as the caller gave it and again as its `toJSON`
 * returned it. An `undefined` field of an object is left out, which reads back the same.
 */
const jsonText = (value: unknown, column: string): string =>
  JSON.stringify(value, function (this: unknown, key: string, item: unknown) {
    const given = (this as Record<string, unknown>)[key];
    const reason =
      noJsonForm(given) ??
      (item === given ? null : noJsonForm(item, false)) ??
      (item === undefined && (Array.isArray(this) || key === "")
        ? "undefined has no JSON form (JSON writes null or nothing)"
        : null);
    if (reason !== null) throw new TypeError(`column ${column}: ${reason}`);
    return item;
  });

/**
 * A value as SQLite keeps it. A `json` column holds JSON text: an object, an array, a boolean
 * or a finite number is written as JSON (`true`, `12.5`), a text is taken as JSON text already;
 * what has no JSON form, at the top, nested or from a `toJSON` (a bigint, bytes, an invalid
 * `Date`, an object that is not plain and has no `toJSON`, a function or symbol, `undefined` in
 * an array, `NaN` and `±Infinity`), is refused (`TypeError` naming the column), never stored
 * changed, as `null` or as a raw number or blob. Any other column refuses an object (a `Date`
 * too): JSON text is a json column's form only.
 */
const toSql = (value: unknown, column: string, type: string): SqlValue => {
  if (value === undefined || value === null) return null;
  if (type === "json" && typeof value !== "string")
    return jsonText(value, column);
  if (typeof value === "boolean") return value ? 1 : 0;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    value instanceof Uint8Array
  )
    return value;
  if (typeof value === "object")
    throw new TypeError(
      `column ${column}: an object is stored only in a json column`
    );
  throw new TypeError(`column ${column}: a ${typeof value} cannot be stored`);
};

/** A whole number as a bigint, to compare with one; null for anything else. */
const asBigInt = (value: unknown): bigint | null =>
  typeof value === "bigint"
    ? value
    : typeof value === "number" && Number.isInteger(value)
      ? BigInt(value)
      : null;

/**
 * Whether a stored value and a value about to be stored are the same to SQLite: equal bytes, a
 * bigint and the whole number SQLite reads it back as, or the same value. Not part of the
 * public API.
 */
export const same = (a: unknown, b: unknown): boolean => {
  if (a instanceof Uint8Array && b instanceof Uint8Array)
    return a.length === b.length && a.every((byte, index) => byte === b[index]);
  if (typeof a === "bigint" || typeof b === "bigint") {
    const left = asBigInt(a);
    return left !== null && left === asBigInt(b);
  }
  // Both sides come from SQLite or toSql: NULL is null, never undefined.
  return Object.is(a, b);
};

/**
 * The record store of a `main`, `ledger`, `document` or `package` table (data contract §2, §9):
 * common columns, the optimistic lock, soft delete, local and bond columns, the `search` text
 * and the journal, in one place, so no package writes them by hand. Each write runs in the
 * context's transaction and calls its `beforeWrite` hook first. Rows come back as stored. A
 * table of another class throws `TypeError`.
 */
export const createStore = <R extends Row = Row>(
  context: DataContext,
  table: TableDefinition
): Store<R> => {
  if (table.behaviour === "other")
    throw new TypeError(
      `createStore: ${table.name} is a ${table.class} table; it has no common columns`
    );
  const { db, texts } = context;
  const name = identifier(table.name, "table name");
  const columns = columnsOf(table);
  const local = new Set(table.localColumns);
  const links = new Set(table.linkColumns);
  const hasSearch = table.search.length > 0;
  /** A checked column's value as SQLite keeps it (`toSql`, by the column's type). */
  const sqlOf = (value: unknown, column: string): SqlValue =>
    toSql(value, column, (columns[column] as { type: string }).type);
  const searchOf = (row: Readonly<Record<string, unknown>>): string =>
    searchTextOf(table, row);

  const readRaw = (id: string): Record<string, unknown> | undefined =>
    db.prepare(`SELECT * FROM ${name} WHERE id = ?`).get(id) as
      Record<string, unknown> | undefined;

  const checkColumns = (
    values: Readonly<Record<string, unknown>>,
    allowed: (column: string) => boolean,
    what: string
  ): void => {
    for (const column of Object.keys(values)) {
      // Own columns only: `in` would take "constructor" or "__proto__" from the prototype.
      if (!Object.hasOwn(columns, column) || !allowed(column))
        throw new TypeError(`${table.name}: ${column} cannot be ${what}`);
    }
  };

  const fire = (event: Omit<WriteEvent, "table">): void => {
    context.beforeWrite({ table, ...event });
  };

  const isFinal = (row: Readonly<Record<string, unknown>>): boolean =>
    table.final !== undefined &&
    row[table.final] !== null &&
    row[table.final] !== undefined;

  /** The current row for a versioned write, or the refusal. */
  const current = (
    id: string,
    version: number,
    deleted: boolean
  ): Record<string, unknown> => {
    if (!Number.isInteger(version) || version < 1)
      throw new TypeError(
        `${table.name}: version must be a whole number from 1`
      );
    const row = readRaw(id);
    if (row === undefined) throw new DataError(texts.notFound, "NOT_FOUND");
    if (row.version !== version)
      throw new DataError(texts.versionConflict, "VERSION_CONFLICT", {
        details: { currentVersion: row.version as number },
      });
    if (deleted && row.deleted_at === null)
      throw new DataError(texts.notDeleted, "NOT_DELETED");
    if (!deleted && row.deleted_at !== null)
      throw new DataError(texts.deleted, "DELETED");
    return row;
  };

  const assertChangeable = (row: Readonly<Record<string, unknown>>): void => {
    if (table.behaviour === "ledger")
      throw new TypeError(
        `${table.name} is a ledger: its rows never change; write a reversing row`
      );
    if (isFinal(row))
      throw new DataError(texts.documentFinal, "DOCUMENT_FINAL");
  };

  /** Writes the changed columns of a row and journals them. */
  const write = (
    before: Record<string, unknown>,
    changes: Record<string, SqlValue>,
    op: "update" | "delete" | "restore" | "link" | "local",
    reason: string | null | undefined,
    at?: string
  ): R => {
    const versioned = op !== "local";
    const after: Record<string, unknown> = { ...before, ...changes };
    if (versioned) {
      after.version = (before.version as number) + 1;
      after.updated_at = at ?? context.now();
    }
    const assignments = Object.keys(changes).map((column) => `${column} = ?`);
    const params: SqlValue[] = Object.values(changes);
    if (versioned) {
      assignments.push("version = ?", "updated_at = ?");
      params.push(after.version as number, after.updated_at as string);
    }
    db.prepare(
      `UPDATE ${name} SET ${assignments.join(", ")} WHERE id = ? AND version = ?`
    ).run(...params, before.id as string, before.version as number);
    const journaled: Record<string, [unknown, unknown]> = {};
    for (const column of Object.keys(changes))
      if (column !== "search")
        journaled[column] = [before[column] ?? null, changes[column]];
    context.journal.append({
      table: table.name,
      rowId: before.id as string,
      op: op === "link" || op === "local" ? "update" : op,
      version: after.version as number,
      changes: journaled,
      reason: reason ?? null,
      ...(versioned ? { at: after.updated_at as string } : {}),
    });
    return after as R;
  };

  const store: Store<R> = {
    table,
    insert: (values, options = {}) =>
      context.transaction(() => {
        checkColumns(
          values,
          (column) => !OWN.has(column) || column === "id",
          "given on insert"
        );
        const id = values.id === undefined ? newId() : values.id;
        if (!isId(id))
          throw new TypeError(`${table.name}: id must be a UUIDv7`);
        const at = context.now();
        const row: Record<string, SqlValue> = {
          id,
          version: 1,
          created_at: at,
          updated_at: at,
          deleted_at: null,
        };
        for (const [column, value] of Object.entries(values)) {
          if (column === "id") continue;
          row[column] = sqlOf(value, column);
        }
        if (hasSearch) row.search = searchOf(row);
        fire({ op: "insert", row: { ...row }, previous: null });
        const names = Object.keys(row);
        db.prepare(
          `INSERT INTO ${name} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`
        ).run(...Object.values(row));
        const journaled: Record<string, [null, unknown]> = {};
        for (const column of names)
          if (column !== "search" && column !== "id" && row[column] !== null)
            journaled[column] = [null, row[column]];
        context.journal.append({
          table: table.name,
          rowId: id,
          op: "insert",
          version: 1,
          changes: journaled,
          reason: options.reason ?? null,
          at,
        });
        if (context.sample) markSampleRow(db, table.name, id, at);
        return readRaw(id) as R;
      }),

    get: (id, { deleted = false } = {}) => {
      const row = readRaw(id);
      if (row === undefined || (row.deleted_at !== null && !deleted))
        return undefined;
      return row as R;
    },

    require: (id, options) => {
      const row = store.get(id, options);
      if (row === undefined) throw new DataError(texts.notFound, "NOT_FOUND");
      return row;
    },

    list: ({
      where,
      params = [],
      orderBy = "created_at, id",
      limit,
      offset,
      deleted = "exclude",
    } = {}) => {
      const conditions = [
        deleted === "exclude"
          ? "deleted_at IS NULL"
          : deleted === "only"
            ? "deleted_at IS NOT NULL"
            : "1 = 1",
      ];
      if (where !== undefined) conditions.push(`(${where})`);
      const page: SqlValue[] = [];
      let tail = "";
      if (limit !== undefined) {
        tail = " LIMIT ? OFFSET ?";
        page.push(limit, offset ?? 0);
      }
      return db
        .prepare(
          `SELECT * FROM ${name} WHERE ${conditions.join(" AND ")} ORDER BY ${orderBy}${tail}`
        )
        .all(...params, ...page) as R[];
    },

    count: ({ where, params = [], deleted = "exclude" } = {}) => {
      const conditions = [
        deleted === "exclude"
          ? "deleted_at IS NULL"
          : deleted === "only"
            ? "deleted_at IS NOT NULL"
            : "1 = 1",
      ];
      if (where !== undefined) conditions.push(`(${where})`);
      return (
        db
          .prepare(
            `SELECT COUNT(*) AS count FROM ${name} WHERE ${conditions.join(" AND ")}`
          )
          .get(...params) as {
          count: number;
        }
      ).count;
    },

    update: (id, version, patch, options = {}) =>
      context.transaction(() => {
        checkColumns(
          patch,
          (column) =>
            !OWN.has(column) && !local.has(column) && !links.has(column),
          "updated"
        );
        const before = current(id, version, false);
        assertChangeable(before);
        const changes: Record<string, SqlValue> = {};
        for (const [column, value] of Object.entries(patch)) {
          const sqlValue = sqlOf(value, column);
          if (!same(before[column], sqlValue)) changes[column] = sqlValue;
        }
        if (Object.keys(changes).length === 0) return before as R;
        const after: Record<string, unknown> = { ...before, ...changes };
        if (hasSearch && table.search.some((column) => column in changes)) {
          const text = searchOf(after);
          if (text !== before.search) changes.search = after.search = text;
        }
        fire({ op: "update", row: after, previous: { ...before } });
        return write(before, changes, "update", options.reason);
      }),

    remove: (id, version, options = {}) =>
      context.transaction(() => {
        const before = current(id, version, false);
        assertChangeable(before);
        const at = context.now();
        fire({
          op: "delete",
          row: { ...before, deleted_at: at },
          previous: { ...before },
        });
        // One write instant (data contract §9.1): deleted_at and updated_at are the same.
        return write(before, { deleted_at: at }, "delete", options.reason, at);
      }),

    restore: (id, version, options = {}) =>
      context.transaction(() => {
        const before = current(id, version, true);
        assertChangeable(before);
        fire({
          op: "restore",
          row: { ...before, deleted_at: null },
          previous: { ...before },
        });
        return write(before, { deleted_at: null }, "restore", options.reason);
      }),

    setLocal: (id, patch) =>
      context.transaction(() => {
        checkColumns(
          patch,
          (column) => local.has(column),
          "set as a local column"
        );
        const before = readRaw(id);
        if (before === undefined)
          throw new DataError(texts.notFound, "NOT_FOUND");
        const changes: Record<string, SqlValue> = {};
        for (const [column, value] of Object.entries(patch)) {
          const sqlValue = sqlOf(value, column);
          if (!same(before[column], sqlValue)) changes[column] = sqlValue;
        }
        if (Object.keys(changes).length === 0) return before as R;
        fire({
          op: "local",
          row: { ...before, ...patch },
          previous: { ...before },
        });
        return write(before, changes, "local", null);
      }),

    link: (id, column, value, options = {}) =>
      context.transaction(() => {
        if (!links.has(column))
          throw new TypeError(`${table.name}: ${column} is not a bond column`);
        const before = readRaw(id);
        if (before === undefined)
          throw new DataError(texts.notFound, "NOT_FOUND");
        const sqlValue = sqlOf(value, column);
        if (same(before[column], sqlValue)) return before as R;
        fire({
          op: "link",
          row: { ...before, [column]: sqlValue },
          previous: { ...before },
        });
        return write(before, { [column]: sqlValue }, "link", options.reason);
      }),
  };
  return store;
};
