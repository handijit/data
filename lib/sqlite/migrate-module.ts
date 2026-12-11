import { SchemaTooNewError } from "@handijitcom/data";

import type { SqlConnection, Transaction } from "./connection";
import { hasTable, savepointTransaction } from "./connection";

/** One step of a module's schema: SQL to run, or a function for a step that also moves data. */
export type ModuleStep = string | ((db: SqlConnection) => void);

/**
 * Tables that exist before their package does (a program's own migration made them): when
 * `table` is there and the version table is not, the tables are taken as `version` as they are,
 * provided `table` has every one of `columns`.
 */
export type ModuleAdoption = {
  /** The version those tables are (1 … the number of steps). */
  version: number;
  /** The table whose presence says the tables exist. */
  table: string;
  /** The columns it must have to be adopted. Default: none checked. */
  columns?: readonly string[];
};

/** A package's tables and how they change (`migrateModule`). */
export type ModuleMigration = {
  /**
   * The package's short name (catalog §2.6: `party`, `cmessaging`, `data`): the version lives in
   * `<name>_schema`. Lower-case letters, digits and `_`, starting with a letter, at most 40.
   */
  name: string;
  /** The steps, in order: step `n` takes the tables from version `n - 1` to `n`. At least one. */
  steps: readonly ModuleStep[];
  /** Tables made before the package existed, adopted as a version. */
  adopt?: ModuleAdoption;
  /** The host's transaction helper; default savepoints, which nest in the host's transaction. */
  transaction?: Transaction;
};

const NAME = /^[a-z][a-z0-9_]{0,39}$/;

const assertName = (caller: string, what: string, value: string): void => {
  if (typeof value !== "string" || !NAME.test(value))
    throw new TypeError(
      `${caller}: ${what} must be lower-case letters, digits and _ (starting with a letter, at most 40), received ${JSON.stringify(value)}`
    );
};

const readVersion = (
  db: SqlConnection,
  name: string,
  adopt: ModuleAdoption | undefined
): number => {
  const table = `${name}_schema`;
  if (hasTable(db, table)) {
    const row = db
      .prepare(`SELECT version FROM ${table} WHERE id = 1`)
      .get() as { version: number } | undefined;
    return row?.version ?? 0;
  }
  return adopt !== undefined && hasTable(db, adopt.table) ? adopt.version : 0;
};

/**
 * The version of a package's tables: what `migrateModule` recorded in `<name>_schema`, else
 * `adopt.version` when `adopt.table` exists, else 0. Reads only.
 */
export const moduleSchemaVersion = (
  db: SqlConnection,
  name: string,
  adopt?: ModuleAdoption
): number => {
  assertName("moduleSchemaVersion", "name", name);
  if (adopt !== undefined)
    assertName("moduleSchemaVersion", "adopt.table", adopt.table);
  return readVersion(db, name, adopt);
};

/**
 * Brings a package's tables to their latest version (the number of steps) inside one
 * transaction and records it in `<name>_schema (id, version)` (data contract §10.1); the one
 * module migration every package uses. Idempotent: on an up-to-date database it changes
 * nothing. With `adopt`, tables a program's own migration made are taken as that version
 * without touching their rows (or it throws when the table lacks a listed column).
 *
 * Tables newer than the steps (a later program wrote them) throw `SchemaTooNewError` and stay as
 * they are; a malformed migration throws `TypeError` or `RangeError` before anything runs; a
 * failing step undoes every step of the call. Call it from a step of the host's migration chain
 * (after the host's backup), in dependency order (data, then infrastructure, domain, connector,
 * engine, sector package).
 */
export const migrateModule = (
  db: SqlConnection,
  {
    name,
    steps,
    adopt,
    transaction = savepointTransaction(db, "data_migrate"),
  }: ModuleMigration
): { from: number; to: number } => {
  const caller = "migrateModule";
  assertName(caller, "name", name);
  if (!Array.isArray(steps) || steps.length === 0)
    throw new TypeError(`${caller}: ${name} needs at least one step`);
  for (const [index, step] of steps.entries())
    if (typeof step !== "string" && typeof step !== "function")
      throw new TypeError(
        `${caller}: step ${String(index + 1)} of ${name} is neither SQL nor a function`
      );
  if (adopt !== undefined) {
    assertName(caller, "adopt.table", adopt.table);
    if (
      !Number.isInteger(adopt.version) ||
      adopt.version < 1 ||
      adopt.version > steps.length
    )
      throw new RangeError(
        `${caller}: adopt.version must be a step of ${name} (1 to ${String(steps.length)}), received ${String(adopt.version)}`
      );
  }
  const to = steps.length;
  const table = `${name}_schema`;
  return transaction(() => {
    const from = readVersion(db, name, adopt);
    if (from > to) throw new SchemaTooNewError(from, to, `${name} tables`);
    if (adopt !== undefined && from === adopt.version && !hasTable(db, table)) {
      const columns = (
        db.prepare(`PRAGMA table_info(${adopt.table})`).all() as {
          name: string;
        }[]
      ).map((column) => column.name);
      const missing = (adopt.columns ?? []).filter(
        (column) => !columns.includes(column)
      );
      if (missing.length > 0)
        throw new Error(
          `${caller}: ${adopt.table} exists but lacks ${missing.join(", ")}; it was not made by the ${name} migration`
        );
    }
    for (const step of steps.slice(from)) {
      if (typeof step === "string") db.exec(step);
      else step(db);
    }
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${table} (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)`
    );
    db.prepare(
      `INSERT INTO ${table} (id, version) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version`
    ).run(to);
    return { from, to };
  });
};
