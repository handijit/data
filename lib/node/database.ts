import {
  DatabaseSync,
  type SQLInputValue,
  type StatementResultingChanges,
  type StatementSync,
} from "node:sqlite";

import { SchemaTooNewError } from "@handijitcom/data";
import type {
  SqlConnection,
  SqlStatement,
  SqlValue,
} from "@handijitcom/data/sqlite";

/** One forward-only schema step. `version` starts at 1 and grows by one per step. */
type Migration = {
  version: number;
  name: string;
  up: (db: DatabaseSync) => void;
};

/** An open database file with prepared-statement caching and nesting transactions. */
type Database = {
  /** The raw connection, for the few places that need a statement the helpers do not cover. */
  readonly raw: DatabaseSync;
  /**
   * The connection for a data context (`createDataContext`) and the packages' services: every
   * text is prepared once and reused, the most lately used ones kept.
   */
  readonly connection: SqlConnection;
  readonly path: string;
  /** Prepared once per SQL text and reused: preparing is the costly part of a small query. */
  prepare: (sql: string) => StatementSync;
  all: <T>(sql: string, ...params: SQLInputValue[]) => T[];
  get: <T>(sql: string, ...params: SQLInputValue[]) => T | undefined;
  run: (
    sql: string,
    ...params: SQLInputValue[]
  ) => { changes: number; lastId: number };
  /**
   * Runs `work` in one write transaction. Nested calls join the outer one through a savepoint,
   * so a service can call another service that opens its own transaction; a nested call that
   * throws undoes only its own part.
   */
  transaction: <T>(work: () => T) => T;
  close: () => void;
};

/** Options of `openDatabase`. */
type OpenOptions = {
  path: string;
  migrations: readonly Migration[];
  /**
   * Called before a migration changes a database that already has data, with the open
   * connection (copy it with `copyDatabaseTo`: the file alone may miss what is in its WAL).
   */
  beforeMigrate?: (
    fromVersion: number,
    toVersion: number,
    db: Database
  ) => void;
};

const PRAGMAS = [
  // WAL lets the reader screens query while an import writes. FULL syncs the log at every
  // commit, so a saved record survives a power cut too, not only a crash of the program
  // (NORMAL may lose the last commits then); a commit costs one fsync.
  "PRAGMA journal_mode = WAL",
  "PRAGMA synchronous = FULL",
  "PRAGMA foreign_keys = ON",
  "PRAGMA busy_timeout = 5000",
  // Memory: an 8 MB page cache, given back when the data process rests (`relieveMemory`);
  // temporary sorts too big for it go to a temporary file instead of staying in memory; no
  // memory map (its pages would count as the program's own memory, and a damaged disk read
  // would crash the process instead of failing the query).
  "PRAGMA cache_size = -8192",
  "PRAGMA temp_store = FILE",
  "PRAGMA mmap_size = 0",
];

/** How many statements stay prepared: a list's `IN (…)` makes a new text for every length. */
const MAX_STATEMENTS = 500;

/** Prepared once per key; past the limit the one unused the longest goes. */
const createStatementCache = () => {
  const kept = new Map<string, StatementSync>();
  return {
    take: (key: string, prepare: () => StatementSync): StatementSync => {
      const statement = kept.get(key) ?? prepare();
      kept.delete(key);
      kept.set(key, statement);
      if (kept.size > MAX_STATEMENTS)
        kept.delete(kept.keys().next().value as string);
      return statement;
    },
    clear: () => {
      kept.clear();
    },
  };
};

/** The helpers over a raw connection. */
export const wrap = (raw: DatabaseSync, path: string): Database => {
  const cache = createStatementCache();
  const prepare = (sql: string): StatementSync =>
    cache.take(sql, () => raw.prepare(sql));

  // Its statements are shared by whoever writes the same text: one that asks for big integers
  // gets a statement of its own kind, so the others go on reading numbers.
  const shared = createStatementCache();
  const connection: SqlConnection = {
    exec: (sql) => {
      raw.exec(sql);
    },
    prepare: (sql) => {
      let statement = shared.take(sql, () => raw.prepare(sql));
      return {
        run: (...params: SqlValue[]) => statement.run(...params),
        get: (...params: SqlValue[]) => statement.get(...params),
        all: (...params: SqlValue[]) => statement.all(...params),
        setReadBigInts: (isOn: boolean) => {
          statement = shared.take(isOn ? `big ${sql}` : sql, () => {
            const own = raw.prepare(sql);
            own.setReadBigInts(isOn);
            return own;
          });
        },
      } as SqlStatement;
    },
  };

  let depth = 0;
  const transaction = <T>(work: () => T): T => {
    const level = depth;
    const savepoint = `sp${String(level)}`;
    raw.exec(level === 0 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${savepoint}`);
    depth = level + 1;
    try {
      const result = work();
      // A failing COMMIT (a full disk) lands in the catch below with the level still known.
      raw.exec(level === 0 ? "COMMIT" : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      // SQLite rolls the whole transaction back by itself after some errors (a full disk, an
      // I/O error); undoing it again would fail and hide the error that matters.
      if (raw.isTransaction) {
        try {
          raw.exec(
            level === 0
              ? "ROLLBACK"
              : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`
          );
        } catch {
          // Already undone; the original error is the one to report.
        }
      }
      throw error;
    } finally {
      // Set, never counted down: however the work ended, the next transaction starts here.
      depth = level;
    }
  };

  return {
    raw,
    connection,
    path,
    prepare,
    all: <T>(sql: string, ...params: SQLInputValue[]) =>
      prepare(sql).all(...params) as T[],
    get: <T>(sql: string, ...params: SQLInputValue[]) =>
      prepare(sql).get(...params) as T | undefined,
    run: (sql, ...params) => {
      const statement = prepare(sql);
      // FTS5 may leave the connection's last rowid at an id of its own past 2^53, which
      // node:sqlite refuses to report as a number.
      statement.setReadBigInts(true);
      let result: StatementResultingChanges;
      try {
        result = statement.run(...params);
      } finally {
        statement.setReadBigInts(false);
      }
      return {
        changes: Number(result.changes),
        lastId: Number(result.lastInsertRowid),
      };
    },
    transaction,
    close: () => {
      cache.clear();
      shared.clear();
      if (raw.isOpen) raw.close();
    },
  };
};

export const assertMigrationsOrdered = (
  migrations: readonly Migration[]
): void => {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new Error(
        `Migration ${migration.name} has version ${String(migration.version)}, expected ${String(index + 1)}`
      );
    }
  });
};

/** The schema version SQLite keeps in the file (`PRAGMA user_version`). */
export const schemaVersion = (db: Database): number =>
  (
    db.get<{ user_version: number }>("PRAGMA user_version") as {
      user_version: number;
    }
  ).user_version;

export const migrate = (
  db: Database,
  migrations: readonly Migration[],
  beforeMigrate: OpenOptions["beforeMigrate"]
): void => {
  const current = schemaVersion(db);
  const target = migrations.length;
  if (current > target) throw new SchemaTooNewError(current, target);
  if (current === target) return;
  if (current > 0) beforeMigrate?.(current, target, db);
  for (const migration of migrations.slice(current)) {
    db.transaction(() => {
      migration.up(db.raw);
      // user_version cannot be bound as a parameter; the value is our own integer.
      db.raw.exec(`PRAGMA user_version = ${String(migration.version)}`);
    });
  }
};

/**
 * Opens (and creates or migrates) a database file: WAL, full sync, foreign keys on, each
 * migration in its own transaction with `user_version` moved with it. A file newer than the
 * migrations is refused with `SchemaTooNewError` and left as it is.
 */
export const openDatabase = ({
  path,
  migrations,
  beforeMigrate,
}: OpenOptions): Database => {
  assertMigrationsOrdered(migrations);
  const raw = new DatabaseSync(path);
  const db = wrap(raw, path);
  try {
    for (const pragma of PRAGMAS) raw.exec(pragma);
    migrate(db, migrations, beforeMigrate);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
};

/** Opens a file for reading only, as it is: no pragmas, no migrations (a backup's copy). */
export const openReadOnlyDatabase = (path: string): Database =>
  wrap(new DatabaseSync(path, { readOnly: true }), path);

/** Gives the page cache and other freeable memory back (the data process at rest). */
export const relieveMemory = (db: Database): void => {
  if (db.raw.isOpen) db.raw.exec("PRAGMA shrink_memory");
};

/** A full, consistent copy of the open database into a new file (works while in use). */
export const copyDatabaseTo = (db: Database, targetPath: string): void => {
  db.raw.exec(`VACUUM INTO '${targetPath.replaceAll("'", "''")}'`);
};

/** No problems, or the first ones SQLite reports; quick_check skips the slow index check. */
export const checkIntegrity = (db: Database, thorough = false): string[] => {
  const rows = db.all<Record<string, string>>(
    thorough ? "PRAGMA integrity_check" : "PRAGMA quick_check"
  );
  const messages = rows.map((row) => Object.values(row)[0] as string);
  return messages.length === 1 && messages[0] === "ok" ? [] : messages;
};

export { SchemaTooNewError };
export type { Database, Migration, OpenOptions };
