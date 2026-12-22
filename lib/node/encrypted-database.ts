import { randomBytes } from "node:crypto";
import { existsSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { DATA_TEXTS, DataError } from "@handijitcom/data";
import type { DataKey, RecoveryEnvelope } from "@handijitcom/data";

import {
  assertMigrationsOrdered,
  migrate,
  wrap,
  type Database,
  type OpenOptions,
} from "./database";
import {
  assertNoOrphan,
  continueJournal,
  DamagedFileError,
  JOURNAL_SUFFIX,
  newFileId,
  PARTIAL_SUFFIX,
  readCopy,
  replaceCopy,
  startJournal,
  writeCopy,
  type Journal,
} from "./encrypted-file";
import {
  JOURNAL_MAX_BYTES,
  JOURNAL_REST_BYTES,
  MAX_BYTES,
  RECORD_MAX_BYTES,
  RECORD_MAX_ROWS,
} from "./encrypted-limits";
import { flush } from "./private-files";

/**
 * An encrypted database: SQLite works in memory, and the disk only ever sees the sealed copy and
 * the sealed journal (`encrypted-file.ts`). What a request wrote is recorded by a SQLite session
 * and `save` appends it to the journal, synced, before the request is answered.
 */
type EncryptedDatabase = Database & {
  /** The id of the copy on the disk. */
  readonly copyId: () => string;
  /**
   * Makes everything committed since the last call durable. When it throws, memory is ahead of
   * the disk: `discard` this database and open the file again.
   */
  readonly save: () => void;
  /**
   * Writes the whole database again now, without anything destroyed records left behind; outside
   * a transaction. When it throws, `save` throws the same, and the file is opened again.
   */
  readonly writeCopy: () => void;
  /** Writes the whole database again once the journal has grown large (at rest). */
  readonly compact: () => void;
  /** Writes one encrypted file that opens on its own (a backup's copy). */
  readonly exportTo: (path: string) => void;
  /** Closes without saving. */
  readonly discard: () => void;
};

const PRAGMAS = [
  "PRAGMA foreign_keys = ON",
  // A large sort would otherwise spill plain rows into a temporary file.
  "PRAGMA temp_store = MEMORY",
  // A destroyed record's bytes are overwritten, so the next copy does not carry them.
  "PRAGMA secure_delete = ON",
];

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Gives an image's memory back now instead of at the next collection. */
const release = (image: Uint8Array): void => {
  // ES2024, newer than the types this package compiles against.
  (
    image.buffer as unknown as { transfer: (length: number) => unknown }
  ).transfer(0);
};

/**
 * A database in memory holding `image`. `deserialize` alone would cap it at 1 GiB
 * (`SQLITE_CONFIG_MEMDB_MAXSIZE`), after which every write fails as if the disk were full; so
 * its pages move into an ordinary in-memory database, which a shared-cache name lets `VACUUM
 * INTO` reach.
 */
const loadImage = (image: Uint8Array): DatabaseSync => {
  const name = `file:handijit-${randomBytes(16).toString("hex")}?mode=memory&cache=shared`;
  const raw = new DatabaseSync(name);
  const loaded = new DatabaseSync(":memory:");
  try {
    loaded.deserialize(image);
    release(image);
    loaded.exec("PRAGMA temp_store = MEMORY");
    loaded.exec(`VACUUM INTO '${name}'`);
  } catch (error) {
    raw.close();
    throw error;
  } finally {
    loaded.close();
  }
  return raw;
};

/**
 * Applies the journal. Foreign keys and triggers are off meanwhile: what they did is in the
 * journal already. The tables behind a search index (FTS5) replay like any other once SQLite's
 * defensive mode lets them be written, so the index is the same, not rebuilt.
 */
const replay = (raw: DatabaseSync, changes: readonly Uint8Array[]): void => {
  if (changes.length === 0) return;
  const triggers = raw
    .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'")
    .all() as { name: string; sql: string }[];
  raw.exec("PRAGMA foreign_keys = OFF");
  raw.enableDefensive(false);
  for (const { name } of triggers) raw.exec(`DROP TRIGGER ${quoted(name)}`);
  for (const [index, change] of changes.entries())
    // The default answer to a conflict is to stop: a change that does not fit is damage.
    if (!raw.applyChangeset(change))
      throw new DamagedFileError(`change ${String(index + 1)} does not fit`);
  for (const { sql } of triggers) raw.exec(sql);
  raw.enableDefensive(true);
};

const tablesToWatch = (
  raw: DatabaseSync
): { name: string; condition: (row: "OLD" | "NEW") => string }[] => {
  const tables = raw
    .prepare(
      "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'"
    )
    .all() as { name: string }[];
  const columns = raw.prepare(
    'SELECT name, type, "notnull" AS required FROM pragma_table_info(?) WHERE pk > 0'
  );
  return tables.flatMap(({ name }) => {
    const key = columns.all(name) as {
      name: string;
      type: string;
      required: number;
    }[];
    if (key.length === 0) return [{ name, condition: () => "" }];
    if (key.length === 1 && key[0]?.type.toUpperCase() === "INTEGER") return [];
    // SQLite lets a key column be NULL unless told otherwise, and a session skips such a row.
    const open = key.filter((column) => column.required === 0);
    if (open.length === 0) return [];
    return [
      {
        name,
        condition: (row: "OLD" | "NEW") =>
          `WHEN ${open.map((column) => `${row}.${quoted(column.name)} IS NULL`).join(" OR ")} `,
      },
    ];
  });
};

/**
 * Notices the writes a session does not record (a table without a key, a key left NULL) and a
 * destroyed record: temporary triggers, which live in this connection only.
 */
const createWatch = (raw: DatabaseSync) => {
  const seen = { unrecorded: false, purge: false };
  raw.function("handijit_unrecorded", () => {
    seen.unrecorded = true;
    return null;
  });
  raw.function("handijit_purge", () => {
    seen.purge = true;
    return null;
  });
  const start = (): void => {
    const old = raw
      .prepare("SELECT name FROM temp.sqlite_schema WHERE type = 'trigger'")
      .all() as { name: string }[];
    for (const { name } of old) raw.exec(`DROP TRIGGER temp.${quoted(name)}`);
    for (const { name, condition } of tablesToWatch(raw))
      for (const [event, row] of [
        ["INSERT", "NEW"],
        ["UPDATE", "NEW"],
        ["DELETE", "OLD"],
      ] as const)
        raw.exec(
          `CREATE TEMP TRIGGER ${quoted(`handijit_${event}_${name}`)} AFTER ${event} ON main.${quoted(name)} ${condition(row)}BEGIN SELECT handijit_unrecorded(); END`
        );
    const journal = raw
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'data_journal'"
      )
      .get();
    if (journal !== undefined)
      raw.exec(
        "CREATE TEMP TRIGGER handijit_purged AFTER INSERT ON main.data_journal WHEN NEW.op = 'purge' BEGIN SELECT handijit_purge(); END"
      );
  };
  return {
    seen,
    start,
    clear: () => {
      seen.unrecorded = false;
      seen.purge = false;
    },
  };
};

/** Changes with the schema or the migration step: a session records neither. */
const shapeOf = (raw: DatabaseSync): string =>
  ["schema_version", "user_version"]
    .map((name) =>
      Object.values(raw.prepare(`PRAGMA main.${name}`).get() as object).join()
    )
    .join(":");

/**
 * Takes what destroyed records left: their words in the search indexes, which go when an index's
 * segments are merged into one, then the copies SQLite leaves in a page's free space when it
 * splits one, which `secure_delete` does not reach and only writing the pages anew removes.
 */
const eraseTraces = (raw: DatabaseSync): void => {
  const tables = raw
    .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'table'")
    .all() as { name: string; sql: string }[];
  for (const { name, sql } of tables)
    if (/^\s*CREATE\s+VIRTUAL\s+TABLE\s.*\sUSING\s+fts5\b/is.test(sql))
      raw.exec(
        `INSERT INTO ${quoted(name)} (${quoted(name)}) VALUES ('optimize')`
      );
  raw.exec("VACUUM");
};

/** The database's size and how many rows this connection has changed so far. */
const measure = (raw: DatabaseSync): { bytes: number; changed: number } =>
  raw
    .prepare(
      "SELECT page_count * page_size AS bytes, total_changes() AS changed FROM pragma_page_count, pragma_page_size"
    )
    .get() as { bytes: number; changed: number };

const sameRecovery = (a: RecoveryEnvelope, b: RecoveryEnvelope): boolean =>
  a.keyId === b.keyId && a.data === b.data && a.tag === b.tag;

/** Opens a file that stands on its own (a backup's copy) in memory; the file is never written. */
export const openEncryptedCopy = (
  path: string,
  key: DataKey,
  migrations: OpenOptions["migrations"] | null = null
): Database => {
  const raw = loadImage(readCopy(path, key).image);
  const db = wrap(raw, path);
  try {
    for (const pragma of PRAGMAS) raw.exec(pragma);
    if (migrations !== null) migrate(db, migrations, undefined);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
};

/** What the disk holds: the copy, whose key it was written for, and the journal behind it. */
type Files = { id: string; recovery: RecoveryEnvelope; journal: Journal };

/** Writes the first copy. Its (empty) journal goes first: a copy is never without one. */
const createFiles = (
  path: string,
  dataKey: DataKey,
  image: Uint8Array
): Files => {
  const id = newFileId();
  const partial = `${path}${PARTIAL_SUFFIX}`;
  writeCopy(partial, dataKey, image, { id, previous: null });
  const journal = startJournal(`${path}${JOURNAL_SUFFIX}`, dataKey, id);
  renameSync(partial, path);
  flush(dirname(path));
  return { id, recovery: dataKey.recovery, journal };
};

/** Reads the copy and applies its journal. */
const loadFiles = (
  path: string,
  dataKey: DataKey
): { raw: DatabaseSync; files: Files } => {
  const { image, ...copy } = readCopy(path, dataKey);
  const saved = continueJournal(path, dataKey, copy);
  const raw = loadImage(image);
  try {
    replay(raw, saved.changes);
    const { id, recovery } = copy;
    return {
      raw,
      files: { id, recovery, journal: saved.open() },
    };
  } catch (error) {
    raw.close();
    throw error;
  }
};

/** Opens, creates or migrates the encrypted database at `path` with its journal. */
export const openEncryptedDatabase = ({
  path,
  dataKey,
  migrations,
  beforeMigrate,
  maxBytes = MAX_BYTES,
}: Omit<OpenOptions, "beforeMigrate"> & {
  dataKey: DataKey;
  /** Called before a migration changes a file with data; `exportTo` copies it. */
  beforeMigrate: (
    from: number,
    to: number,
    db: Database,
    exportTo: (path: string) => void
  ) => void;
  /** The largest size a request may grow the database to. */
  maxBytes?: number;
}): EncryptedDatabase => {
  assertMigrationsOrdered(migrations);
  // What a stop left half written.
  for (const file of [path, `${path}${JOURNAL_SUFFIX}`])
    rmSync(`${file}${PARTIAL_SUFFIX}`, { force: true });

  let loaded: ReturnType<typeof loadFiles> | null = null;
  if (existsSync(path)) loaded = loadFiles(path, dataKey);
  else assertNoOrphan(path, dataKey);
  const raw = loaded?.raw ?? new DatabaseSync(":memory:");
  const base = wrap(raw, path);

  const withImage = <T>(work: (image: Uint8Array) => T): T => {
    const image = raw.serialize();
    try {
      return work(image);
    } finally {
      release(image);
    }
  };
  const exportTo = (target: string): void =>
    withImage((image) =>
      writeCopy(target, dataKey, image, { id: newFileId(), previous: null })
    );
  const replaceFiles = ({ id: previous, journal }: Files): Files =>
    withImage((image) => ({
      ...replaceCopy(path, dataKey, image, { previous, journal }),
      recovery: dataKey.recovery,
    }));

  let shape = shapeOf(raw);
  let files: Files;
  try {
    for (const pragma of PRAGMAS) raw.exec(pragma);
    migrate(base, migrations, (from, to) =>
      beforeMigrate(from, to, base, exportTo)
    );
    if (loaded === null)
      files = withImage((image) => createFiles(path, dataKey, image));
    else if (
      shapeOf(raw) !== shape ||
      !sameRecovery(loaded.files.recovery, dataKey.recovery)
    )
      files = replaceFiles(loaded.files);
    else ({ files } = loaded);
  } catch (error) {
    loaded?.files.journal.abandon();
    base.close();
    throw error;
  }
  shape = shapeOf(raw);
  const watch = createWatch(raw);
  watch.start();
  let session = raw.createSession();
  let saved = measure(raw);
  const recordAgain = (): void => {
    session.close();
    session = raw.createSession();
    saved = measure(raw);
  };

  const writeWhole = (): void => {
    files = replaceFiles(files);
    const current = shapeOf(raw);
    if (current !== shape) watch.start();
    shape = current;
    watch.clear();
    recordAgain();
  };

  let failure: { error: unknown } | null = null;
  const writeCopyNow = (): void => {
    if (raw.isTransaction)
      throw new TypeError("writeCopy: call it outside a transaction");
    try {
      eraseTraces(raw);
      writeWhole();
    } catch (error) {
      failure = { error };
      throw error;
    }
  };

  const save = (): void => {
    // A copy that failed half way leaves the files behind memory.
    if (failure !== null) throw failure.error;
    // An open transaction is not committed: nothing to keep yet.
    if (raw.isTransaction) return;
    const { purge, unrecorded } = watch.seen;
    if (purge) eraseTraces(raw);
    const { bytes, changed } = measure(raw);
    // Only growth is refused, so a full program can still read, export and delete.
    if (bytes > maxBytes && bytes > saved.bytes)
      throw new DataError(DATA_TEXTS.encryption.tooLarge, "DATA_TOO_LARGE");
    if (
      purge ||
      unrecorded ||
      shapeOf(raw) !== shape ||
      changed - saved.changed > RECORD_MAX_ROWS ||
      bytes - saved.bytes > RECORD_MAX_BYTES
    ) {
      writeWhole();
      return;
    }
    const changes = session.changeset();
    if (changes.length === 0) return;
    if (changes.length + files.journal.size() > JOURNAL_MAX_BYTES) {
      writeWhole();
      return;
    }
    files.journal.append(changes);
    recordAgain();
  };

  const discard = (): void => {
    session.close();
    files.journal.abandon();
    base.close();
  };

  return {
    ...base,
    copyId: () => files.id,
    save,
    writeCopy: writeCopyNow,
    compact: () => {
      const size = files.journal.size();
      if (size <= JOURNAL_REST_BYTES) return;
      if (size > measure(raw).bytes / 10) writeWhole();
    },
    exportTo,
    close: () => {
      try {
        save();
        files.journal.close();
      } finally {
        discard();
      }
    },
    discard,
  };
};

export type { EncryptedDatabase };
