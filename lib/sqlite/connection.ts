/** A value SQLite binds or returns. */
export type SqlValue = null | number | bigint | string | Uint8Array;

/** The part of a prepared statement the package uses (node:sqlite's `StatementSync` fits). */
export type SqlStatement = {
  run(...params: SqlValue[]): {
    changes: number | bigint;
    lastInsertRowid: number | bigint;
  };
  get(...params: SqlValue[]): unknown;
  all(...params: SqlValue[]): unknown[];
};

/**
 * The part of a connection the package uses: node:sqlite's `DatabaseSync` fits as it is, and
 * so does the `raw` of `openDatabase`. A package's tables live in the program's one database
 * file; the host owns the connection, its pragmas and its migration chain.
 */
export type SqlConnection = {
  prepare(sql: string): SqlStatement;
  exec(sql: string): void;
};

/** Runs `work` in one transaction (the host's own helper, or savepoints). */
export type Transaction = <T>(work: () => T) => T;

const SAVEPOINT = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * A transaction made of a savepoint: it works on its own (SQLite opens a transaction for the
 * outermost savepoint) and inside a transaction the host already opened. One name serves every
 * level: SQLite releases and rolls back to the most recent savepoint of a name. On a throw the
 * work is undone and the work's error is rethrown, even when SQLite already rolled back by
 * itself (a full disk) and undoing again fails. A release that fails (a deferred foreign key is
 * checked there) undoes the work too: SQLite would leave the transaction open, and every write
 * after it would wait in it, unsaved.
 */
export const savepointTransaction = (
  db: SqlConnection,
  name = "data_sp"
): Transaction => {
  if (!SAVEPOINT.test(name))
    throw new TypeError(
      `savepointTransaction: ${JSON.stringify(name)} is not a plain savepoint name`
    );
  return <T>(work: () => T): T => {
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = work();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      } catch {
        // Already undone; the work's error is the one to report.
      }
      throw error;
    }
  };
};

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** A table or column name the package writes into SQL itself; throws `TypeError` otherwise. */
export const identifier = (name: string, what = "name"): string => {
  if (typeof name !== "string" || !IDENTIFIER.test(name))
    throw new TypeError(
      `${JSON.stringify(name)} is not a plain lower-case SQL ${what}`
    );
  return name;
};

/** Whether a table of that name exists. */
export const hasTable = (db: SqlConnection, name: string): boolean =>
  db
    .prepare(
      "SELECT 1 AS found FROM sqlite_schema WHERE type = 'table' AND name = ?"
    )
    .get(name) !== undefined;
