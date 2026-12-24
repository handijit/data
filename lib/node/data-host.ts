import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import {
  DATA_TEXTS,
  DataError,
  internalFailure,
  isServiceError,
  isThenable,
  toServiceFailure,
} from "@handijitcom/data";
import type {
  AttachmentRef,
  DataHostApi,
  DataCapacity,
  DataManifest,
  DataFailure,
  DataKey,
  DataReply,
  DataRequest,
  DataSnapshot,
  DataTexts,
} from "@handijitcom/data";
import {
  readSpreadsheetFile,
  type ReadSpreadsheetOptions,
} from "@handijitcom/data/sheet";

import { packedEntries, packJournal } from "@handijitcom/data/sqlite";

import { copyInThread } from "./copy-in-thread";
import {
  checkIntegrity,
  copyDatabaseTo,
  openDatabase,
  openReadOnlyDatabase,
  relieveMemory,
  schemaVersion,
  type Database,
  type Migration,
} from "./database";
import {
  openEncryptedCopy,
  openEncryptedDatabase,
  type EncryptedDatabase,
} from "./encrypted-database";
import {
  copyIdOf,
  JOURNAL_SUFFIX,
  newFileId,
  openSealedFile,
  resealCopy,
  sealFile,
  startJournal,
} from "./encrypted-file";
import {
  fileStamp,
  flush,
  hasNoRoom,
  PRIVATE_FILE,
  PRIVATE_FOLDER,
  restrict,
} from "./private-files";
import {
  isCorruption,
  isDiskFull,
  isOutOfMemory,
  isReadOnly,
} from "./sqlite-errors";
import { tablesAsFile } from "./tables-as-file";

/** What a program's engine gets when the data file opens. */
type EngineContext = {
  db: Database;
  /** The host's clock. */
  now: () => number;
  /** The user the request being answered runs for (an audit log names them); null if none. */
  actor: () => string | number | null;
  /**
   * Writes an encrypted file whole now, so that nothing of destroyed records is left in it: call
   * it once a disposal's transaction has ended (`afterPurge`). It has reached the disk when it
   * returns, and throws when it could not. A plain file: nothing to do.
   */
  writeCopy: () => void;
};

/** A record destroyed in the data a restore replaced, which the restored data still holds. */
type DestroyedRecord = {
  table: string;
  id: string;
  at: string;
  /** The columns emptied when the row itself stayed (anonymised); null when it was deleted. */
  anonymized: readonly string[] | null;
};

/** What a restore brought back (`onRestored`). */
type RestoredData = {
  /** When the data was restored. */
  at: number;
  /**
   * The `purge` entries of the replaced data's journal the restored one does not have. A row that
   * only let go of a destroyed one (`{"detached": …}`) was not destroyed and is not named.
   */
  destroyed: readonly DestroyedRecord[];
  /** Whether the replaced data could be read; a damaged file's destroyed records are unknown. */
  complete: boolean;
};

/** A program's engine as the host drives it: its operations by channel. */
type DataEngine = {
  /** `op` requests: `ops[channel](input)`; what it returns is the answer. */
  readonly ops: Readonly<Record<string, (input: unknown) => unknown>>;
  /** Called before the database closes. */
  close?: () => void;
};

/** The file names the host uses in the data folder (all derived from `database`). */
type DataFileNames = {
  /** The database file, such as `veri.db`. */
  database: string;
  /** Present while the database is open; left behind, the last session did not close. */
  openMarker: string;
  /**
   * Written once SQLite finds the database damaged; while it is there the file counts as
   * damaged at every start, whatever its size, until a restore or a reset replaces it.
   */
  damageMarker: string;
  /** A restore's file while it is copied in. */
  incomingPartial: string;
  /** A restore's file once whole, waiting to take the database's place. */
  incoming: string;
  /** What `onRestored` has yet to be told, kept until it has been. */
  restoredMarker: string;
  /** The word in a damaged file's new name: `veri.db.bozuk-<time>`. */
  damagedTag: string;
  /** The word in the name of a file a restore replaced without a safety backup. */
  previousTag: string;
  /** The copy taken in the backup folder before a migration changes the file. */
  migrationBackup: (from: number, to: number, stamp: string) => string;
};

/** Options of `createDataHost`. */
type DataHostOptions<S extends object> = {
  /** The database file's name in the data folder (`veri.db`). */
  databaseFile: string;
  migrations: readonly Migration[];
  /** Makes the program's engine over an open database. */
  createEngine: (context: EngineContext) => DataEngine;
  /** What the manifest says about the data (counts, last activity); read from any copy too. */
  summarize: (db: Database) => S;
  /** The summary of a damaged file (it cannot be read). */
  emptySummary: S;
  /**
   * The attachment files the data refers to, by name or with the name the user knows
   * (`AttachmentRef`). A name that is not safe is never read; a backup says that it is missing.
   */
  attachments?: (db: Database) => readonly (string | AttachmentRef)[];
  /** Which attachment names are safe to read and write. Default `isSafeAttachmentName`. */
  isSafeAttachment?: (name: string) => boolean;
  /**
   * Checks run on a candidate database (a backup being restored), each opened and migrated on
   * its own connection: `probe` requests call them by name.
   */
  probes?: Readonly<
    Record<string, (db: Database, input: unknown, now: () => number) => unknown>
  >;
  /**
   * What `createEngine` refuses a file for, asked of a backup's database before it replaces the
   * data (tables of a newer program that `migrations` do not see): it throws the reason. The file is
   * a copy, opened and migrated. Without it such a backup is refused only after the data is gone.
   */
  checkCandidate?: (db: Database) => void;
  /** Once the file opened sound (lots past their date to quarantine, say). */
  onOpen?: (engine: DataEngine, db: Database) => void;
  /**
   * Around a restore: `capture` reads what must survive it from the data being replaced (what
   * already went out to a provider), `apply` writes it into the restored data. `captured` is
   * undefined when the replaced data could not be read (a damaged file).
   */
  restore?: {
    capture: (db: Database) => unknown;
    apply: (db: Database, captured: unknown, at: number) => void;
  };
  /**
   * The data was restored from a backup: destroy again what `destroyed` names, for a backup taken
   * before a disposal brings the person back. Called after `restore.apply`; kept on the disk, so
   * a program that stopped before it returned is told at its next start, after `onOpen`.
   */
  onRestored?: (engine: DataEngine, restored: RestoredData) => void;
  files?: Partial<Omit<DataFileNames, "database">>;
  /** A file up to this size is checked at every start. Default 128 MB. */
  quickCheckMaxBytes?: number;
  /** After a session that did not close, files up to this size are checked. Default 1 GB. */
  crashCheckMaxBytes?: number;
  /**
   * The data file is encrypted (a health program): the database runs in memory, the disk holds
   * only an AES-256-GCM copy and a journal of what each request wrote, and every copy the host
   * hands out is encrypted too. `init` must then carry a `dataKey`. Default false: a plain
   * SQLite file.
   */
  encrypted?: boolean;
  /**
   * The channels whose writes are taken though an encrypted file has reached its largest size
   * (`capacity`): what a program needs to start its day and what destroys records to make room.
   * Any other write that would grow it is refused (`DATA_TOO_LARGE`).
   */
  takenWhenFull?: readonly string[];
  /** Limits and texts of `read-sheet`. */
  readSheet?: ReadSpreadsheetOptions;
  /** The clock; `Date.now()` by default. */
  now?: () => number;
  texts?: Partial<DataTexts["host"]>;
};

/** The data process's state and its answer to each request. */
type DataHost = DataHostApi & {
  /** Whether the database is open (sound and initialised). */
  isOpen: () => boolean;
  /** The engine's channels. */
  channels: () => string[];
  /** The file names in use. */
  files: DataFileNames;
};

/**
 * A file up to this size is checked (`PRAGMA quick_check`) at every start; a larger one only
 * after a session that did not close, so that a large database still opens in time. Damage the
 * check does not reach is caught when a query meets it.
 */
export const QUICK_CHECK_MAX_BYTES = 128 * 1024 * 1024;
/**
 * After a session that did not close, files up to this size are checked too. A larger one is
 * not (the check reads every page: ~12 s at 2 GB); its committed work is safe in the WAL, and
 * damage is caught when a query meets it.
 */
export const CRASH_CHECK_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * An attachment's file name as a program writes it: a content hash and the extension of any
 * type. Anything else (a path, `..`) is never read or written: a crafted database or backup must
 * not reach files outside the attachments folder.
 */
export const SAFE_ATTACHMENT_NAME = /^[a-z0-9-]+\.[a-z0-9]{1,8}$/;
export const isSafeAttachmentName = (name: string): boolean =>
  SAFE_ATTACHMENT_NAME.test(name);

/** The default file names: Turkish, as the program that the host came from wrote them. */
export const dataFileNames = (
  database: string,
  overrides: Partial<Omit<DataFileNames, "database">> = {}
): DataFileNames => ({
  database,
  openMarker: `${database}.acik`,
  damageMarker: `${database}.hasarli`,
  incomingPartial: `${database}.gelen-yarim`,
  incoming: `${database}.gelen`,
  restoredMarker: `${database}.geri-yuklendi`,
  damagedTag: "bozuk",
  previousTag: "onceki",
  migrationBackup: (from, to, stamp) =>
    `surum-${String(from)}-${String(to)}-oncesi-${stamp}.db`,
  ...overrides,
});

/**
 * A manifest with `schemaVersion` first, the summary's keys in their order, and `health` last:
 * the key order a program's 1.x backups wrote into their `manifest.json` before the package,
 * so a backup's manifest stays the same text. The version and health always win over
 * a summary key of the same name.
 */
/**
 * How long a journal entry stays a row of an encrypted file; then it is packed. Such a file is
 * whole in memory, so its size is what a program can hold.
 */
const JOURNAL_ROWS_MS = 90 * 24 * 60 * 60 * 1000;
/** Blocks of 1,000 entries packed at one rest: about a tenth of a second each. */
const PACKS_PER_REST = 5;

type StoredPurge = {
  table_name: string;
  row_id: string;
  at: string;
  changes: string;
};

/** Younger data says nothing of its pace. */
const MIN_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MONTH_MS = (365.25 / 12) * 24 * 60 * 60 * 1000;

/**
 * How long the room left lasts: the data grows with its journal, so the entries of the last 90
 * days at the data's mean size an entry are its pace.
 */
const capacityOf = (
  db: Database,
  size: { bytes: number; maxBytes: number },
  now: number
): DataCapacity => {
  const has = (table: string): boolean =>
    db.get(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?",
      table
    ) !== undefined;
  if (!has("data_tombstone")) return { ...size, monthsLeft: null };
  const since = now - JOURNAL_ROWS_MS;
  const { first, last, recent } = db.get<{
    first: string | null;
    last: number | null;
    recent: number;
  }>(
    `SELECT (SELECT ${has("data_journal_pack") ? "first_at FROM data_journal_pack ORDER BY from_seq" : "at FROM data_journal ORDER BY seq"} LIMIT 1) AS first,
            (SELECT MAX(seq) FROM data_journal) AS last,
            (SELECT COUNT(*) FROM data_journal WHERE at >= ?) AS recent`,
    new Date(since).toISOString()
  ) as { first: string | null; last: number | null; recent: number };
  const start = Date.parse(first ?? "");
  if (!(now - start >= MIN_AGE_MS) || last === null || recent === 0)
    return { ...size, monthsLeft: null };
  const pace = ((size.bytes / last) * recent) / (now - Math.max(start, since));
  const left = Math.max(0, size.maxBytes - size.bytes) / pace / MONTH_MS;
  return { ...size, monthsLeft: Math.floor(left) };
};

const manifestWith = <S extends object>(
  summary: S,
  version: number,
  health: "ok" | "corrupt"
): DataManifest<S> =>
  Object.assign({ schemaVersion: version }, summary, {
    schemaVersion: version,
    health,
  });

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The data process's state and its answer to each request, apart from the process entry (see
 * `serveDataProcess` in "@handijitcom/data/electron") so that tests drive it without Electron.
 * The program supplies its migrations and engine; the host owns the file: opening and checking
 * it, the open marker, copies for backups, a restore that a crash at any moment leaves either
 * old or new, setting a damaged file aside, and answers that carry no path or SQL.
 */
export const createDataHost = <S extends object>({
  databaseFile,
  migrations,
  createEngine,
  summarize,
  emptySummary,
  checkCandidate,
  attachments = () => [],
  isSafeAttachment = isSafeAttachmentName,
  probes = {},
  onOpen,
  restore,
  onRestored,
  files: fileOverrides,
  quickCheckMaxBytes = QUICK_CHECK_MAX_BYTES,
  crashCheckMaxBytes = CRASH_CHECK_MAX_BYTES,
  encrypted = false,
  takenWhenFull = [],
  readSheet = {},
  now = () => Date.now(),
  texts: customTexts = {},
}: DataHostOptions<S>): DataHost => {
  const texts = { ...DATA_TEXTS.host, ...customTexts };
  const names = dataFileNames(databaseFile, fileOverrides);
  let db: Database | null = null;
  /** The same database as `db` when the file is encrypted: what saves it. */
  let vault: EncryptedDatabase | null = null;
  let dataKey: DataKey | null = null;
  let engine: DataEngine | null = null;
  let dataDirectory = "";
  let backupDirectory = "";
  /** Why the data file cannot be used, once SQLite found it damaged; null while it is sound. */
  let corruption: string | null = null;
  /**
   * Why the last open failed for another reason (a file from a newer program, a folder that
   * may not be written): every request that needs the data answers it again, so a screen asked
   * later learns the same typed reason instead of "not initialised".
   */
  let openFailure: { message: string; code?: string } | null = null;
  /** The user the request being answered runs for. */
  let actor: string | number | null = null;

  const file = (name: string): string => join(dataDirectory, name);
  const notInitialised = (): DataError =>
    openFailure === null
      ? new DataError(texts.notInitialised, "NOT_INITIALISED")
      : new DataError(openFailure.message, openFailure.code);
  const damagedBackup = (): DataError =>
    new DataError(texts.damagedBackup, "DAMAGED_BACKUP");

  /** The files the data refers to, each name once. */
  const referencesOf = (source: Database): AttachmentRef[] => {
    const found = new Map<string, AttachmentRef>();
    for (const given of attachments(source)) {
      const reference = typeof given === "string" ? { name: given } : given;
      if (!found.has(reference.name)) found.set(reference.name, reference);
    }
    return [...found.values()];
  };
  const safeNames = (references: readonly AttachmentRef[]): string[] =>
    references.map(({ name }) => name).filter(isSafeAttachment);

  const requireKey = (): DataKey => {
    if (dataKey === null)
      throw new DataError(
        DATA_TEXTS.encryption.keyMissing,
        "ENCRYPTION_KEY_MISSING"
      );
    return dataKey;
  };

  /** Moves a restore's whole file into the database's empty place. */
  const install = (): void => {
    // An encrypted copy is never in place without the journal that follows it.
    if (encrypted)
      startJournal(
        file(`${names.database}${JOURNAL_SUFFIX}`),
        requireKey(),
        copyIdOf(file(names.incoming))
      ).abandon();
    renameSync(file(names.incoming), file(names.database));
  };

  /** A restore that a crash interrupted: finished if its file was whole, else dropped. */
  const settleRestore = (): void => {
    rmSync(file(names.incomingPartial), { force: true });
    if (!existsSync(file(names.incoming))) return;
    if (existsSync(file(names.database)))
      rmSync(file(names.incoming), { force: true });
    else install();
  };

  /**
   * The file is damaged: nothing more is written to it, and the damage marker keeps it known as
   * damaged across starts (a file too large for the start-up check would otherwise open again
   * until a query met the damage). The marker is best effort: a folder that cannot take it
   * still answers as damaged in this session.
   */
  const markCorrupt = (reason: string): void => {
    corruption = reason;
    if (vault === null) db?.close();
    else vault.discard();
    db = null;
    vault = null;
    engine = null;
    try {
      writeFileSync(file(names.damageMarker), reason);
    } catch {
      // A folder that may not be written: the damage is still known for this session.
    }
  };

  /**
   * The data folder and the file must be writable before SQLite opens them: SQLite opens a
   * read-only file read-only without a word, and the first write would fail much later.
   */
  const assertWritable = (path: string): void => {
    accessSync(dataDirectory, constants.W_OK);
    for (const own of encrypted ? [path, `${path}${JOURNAL_SUFFIX}`] : [path])
      if (existsSync(own)) accessSync(own, constants.R_OK | constants.W_OK);
  };

  /** The copy before a migration; a copy cut short leaves nothing of itself behind. */
  const backUpBeforeMigrate = (
    from: number,
    to: number,
    current: Database,
    copyTo: (path: string) => void = (path) => copyDatabaseTo(current, path)
  ): void => {
    mkdirSync(backupDirectory, { recursive: true, mode: PRIVATE_FOLDER });
    const copy = join(
      backupDirectory,
      names.migrationBackup(from, to, fileStamp(now()))
    );
    const leftovers = [copy, `${copy}-journal`];
    // A copy an earlier start left with the same name would make VACUUM INTO refuse.
    for (const leftover of leftovers) rmSync(leftover, { force: true });
    try {
      copyTo(copy);
    } catch (error) {
      for (const leftover of leftovers) rmSync(leftover, { force: true });
      if (
        isDiskFull(error) ||
        hasNoRoom(backupDirectory, statSync(current.path).size)
      )
        throw new DataError(texts.migrationDiskFull, "DISK_FULL");
      throw error;
    }
    restrict(copy, PRIVATE_FILE);
  };

  /**
   * A file of no bytes would open as a new, empty database. With backups beside it there was data
   * in it (a power cut can leave a file so); without any it is a first start cut short.
   */
  const wasEmptied = (path: string): boolean => {
    const isEmpty = (own: string): boolean =>
      !existsSync(own) || statSync(own).size === 0;
    return (
      !encrypted &&
      existsSync(path) &&
      isEmpty(path) &&
      isEmpty(`${path}-wal`) &&
      existsSync(backupDirectory) &&
      readdirSync(backupDirectory).length > 0
    );
  };

  const open = (): void => {
    // The data is the business's own: only this user of the computer may read the folder.
    mkdirSync(dataDirectory, { recursive: true, mode: PRIVATE_FOLDER });
    restrict(dataDirectory, PRIVATE_FOLDER);
    const path = file(names.database);
    assertWritable(path);
    settleRestore();
    if (existsSync(file(names.damageMarker))) {
      if (existsSync(path)) {
        corruption = texts.corrupt;
        return;
      }
      // The damaged file is gone (moved away by hand): a new one starts sound.
      rmSync(file(names.damageMarker), { force: true });
    }
    if (wasEmptied(path)) {
      markCorrupt("the file is empty");
      return;
    }
    const wasLeftOpen = existsSync(file(names.openMarker));
    let opened: Database;
    let openedVault: EncryptedDatabase | null = null;
    try {
      // A schema change is the riskiest write a program makes: keep the data it starts
      // from, as one consistent copy (what sits in the WAL included).
      if (encrypted) {
        openedVault = openEncryptedDatabase({
          path,
          dataKey: requireKey(),
          migrations,
          beforeMigrate: backUpBeforeMigrate,
        });
        opened = openedVault;
      } else
        opened = openDatabase({
          path,
          migrations,
          beforeMigrate: backUpBeforeMigrate,
        });
      const size = statSync(path).size;
      if (
        size <= quickCheckMaxBytes ||
        (wasLeftOpen && size <= crashCheckMaxBytes)
      ) {
        const problems = checkIntegrity(opened);
        if (problems.length > 0) {
          opened.close();
          markCorrupt(problems.slice(0, 3).join("; "));
          return;
        }
      }
    } catch (error) {
      if (!isCorruption(error)) throw error;
      markCorrupt(messageOf(error));
      return;
    }
    db = opened;
    vault = openedVault;
    corruption = null;
    try {
      engine = createEngine({
        db: opened,
        now,
        actor: () => actor,
        writeCopy: () => vault?.writeCopy(),
      });
      onOpen?.(engine, opened);
    } catch (error) {
      // Damage the program's first queries meet (a file too large to be checked at start).
      if (isCorruption(error)) {
        markCorrupt(messageOf(error));
        return;
      }
      // Any other failure of the program's start: the file is not left open behind an answer
      // that says the start failed.
      close();
      throw error;
    }
    restrict(path, PRIVATE_FILE);
    try {
      writeFileSync(file(names.openMarker), String(process.pid));
    } catch (error) {
      // Without it only the check after a crash is skipped; the records open on a full disk.
      if (!isDiskFull(error)) throw error;
    }
  };

  /** Opens the file and remembers why an open failed, for the requests that come after. */
  const openOrRemember = (): void => {
    openFailure = null;
    try {
      open();
    } catch (error) {
      openFailure = failureOf(error);
      throw error;
    }
  };

  const close = (): void => {
    const current = db;
    if (current === null) return;
    try {
      engine?.close?.();
      current.close();
    } finally {
      // An encrypted file whose last save failed is closed all the same.
      if (!current.raw.isOpen) {
        db = null;
        vault = null;
        engine = null;
      }
    }
    rmSync(file(names.openMarker), { force: true });
  };

  /**
   * Makes what a request wrote durable before it is answered (an encrypted file; SQLite does it
   * itself for a plain one). When the disk refuses, memory holds work the user is told was not
   * saved: the file is opened again as the disk has it.
   */
  const persist = (write: (current: EncryptedDatabase) => void): void => {
    const current = vault;
    if (current === null) return;
    try {
      write(current);
    } catch (error) {
      current.discard();
      db = null;
      vault = null;
      engine = null;
      try {
        openOrRemember();
      } catch {
        // The next request answers why (`openFailure`).
      }
      throw error;
    }
  };

  const requireDb = (): { db: Database; engine: DataEngine } => {
    if (corruption !== null) throw new DataError(texts.corrupt, "DATA_CORRUPT");
    if (db === null || engine === null) throw notInitialised();
    return { db, engine };
  };

  /** What lies beside the database file and belongs to it. */
  const companions = encrypted ? [JOURNAL_SUFFIX] : ["-wal", "-shm"];

  const removeDatabaseFiles = (): void => {
    for (const suffix of ["", ...companions])
      rmSync(file(`${names.database}${suffix}`), { force: true });
  };

  /** Keeps a damaged file (renamed) instead of deleting it: a specialist may still read it. */
  const setAsideDamaged = (): void => {
    const stamp = fileStamp(now());
    for (const suffix of ["", ...companions]) {
      const name = `${names.database}${suffix}`;
      if (existsSync(file(name)))
        renameSync(file(name), file(`${name}.${names.damagedTag}-${stamp}`));
    }
    rmSync(file(names.openMarker), { force: true });
    rmSync(file(names.damageMarker), { force: true });
  };

  const removeCompanions = (): void => {
    for (const suffix of companions)
      rmSync(file(`${names.database}${suffix}`), { force: true });
  };

  /** What an earlier restore left untold, if any. */
  const readRestored = (): RestoredData | null => {
    if (!existsSync(file(names.restoredMarker))) return null;
    try {
      const bytes = readFileSync(file(names.restoredMarker));
      return JSON.parse(
        Buffer.from(
          encrypted
            ? openSealedFile(requireKey(), names.restoredMarker, bytes)
            : bytes
        ).toString()
      ) as RestoredData;
    } catch {
      return { at: now(), destroyed: [], complete: false };
    }
  };

  const purgesOf = (source: Database): DestroyedRecord[] =>
    source.get(
      "SELECT 1 AS found FROM sqlite_schema WHERE type = 'table' AND name = 'data_tombstone'"
    ) === undefined
      ? []
      : [
          ...packedEntries(source.raw, { op: "purge" }),
          ...source.all<StoredPurge>(
            "SELECT table_name, row_id, at, changes FROM data_journal WHERE op = 'purge' ORDER BY seq"
          ),
        ].flatMap(({ table_name: table, row_id: id, at, changes }) => {
          const { anonymized, detached, sample } = JSON.parse(changes) as {
            anonymized?: string[];
            detached?: unknown;
            sample?: boolean;
          };
          return table === "data_journal" ||
            sample === true ||
            detached !== undefined
            ? []
            : [{ table, id, at, anonymized: anonymized ?? null }];
        });

  /** Notes, before a restore replaces the data, what was destroyed in it. */
  const noteRestore = (destroyed: readonly DestroyedRecord[]): void => {
    if (onRestored === undefined) return;
    const earlier = readRestored();
    const restored: RestoredData = {
      at: now(),
      destroyed: [...(earlier?.destroyed ?? []), ...destroyed],
      complete: db !== null && earlier?.complete !== false,
    };
    const bytes = Buffer.from(JSON.stringify(restored));
    const partial = file(`${names.restoredMarker}-yarim`);
    writeFileSync(
      partial,
      encrypted ? sealFile(requireKey(), names.restoredMarker, bytes) : bytes,
      { mode: PRIVATE_FILE }
    );
    flush(partial);
    renameSync(partial, file(names.restoredMarker));
  };

  /** Tells the program of a restore; the note goes once what it wrote is on the disk. */
  const tellRestored = (): void => {
    if (onRestored === undefined || db === null || engine === null) return;
    const restored = readRestored();
    if (restored === null) return;
    const known = new Set(
      purgesOf(db).map(({ table, id, at }) => `${table}/${id}/${at}`)
    );
    onRestored(engine, {
      ...restored,
      destroyed: restored.destroyed.filter(({ table, id, at }) => {
        const key = `${table}/${id}/${at}`;
        // Once each, though two restores in a row noted it.
        return !known.has(key) && known.add(key);
      }),
    });
    persist((current) => current.save({ isAlwaysTaken: true }));
    rmSync(file(names.restoredMarker), { force: true });
  };

  /** Renames the sound file a restore replaces; an encrypted one keeps its journal's name. */
  const setAsidePrevious = (): void => {
    const previous = `${names.database}.${names.previousTag}-${fileStamp(now())}`;
    const journal = file(`${names.database}${JOURNAL_SUFFIX}`);
    if (encrypted && existsSync(journal)) {
      // Copied, not moved: until the restore ends, the file still needs it where it is.
      const kept = file(`${previous}${JOURNAL_SUFFIX}`);
      try {
        linkSync(journal, kept);
      } catch {
        // A file system without links (FAT).
        copyFileSync(journal, kept);
      }
    }
    renameSync(file(names.database), file(previous));
  };

  /**
   * Opens a candidate file (a backup's database) on its own connection. Its damage is the
   * backup's, never the data file's, so it is reported as such.
   */
  const probeCandidate = <T>(path: string, work: (probe: Database) => T): T => {
    let probe: Database;
    try {
      probe = encrypted
        ? openEncryptedCopy(path, requireKey(), migrations)
        : openDatabase({ path, migrations });
    } catch (error) {
      if (isCorruption(error)) throw damagedBackup();
      throw error;
    }
    try {
      return work(probe);
    } catch (error) {
      if (isCorruption(error)) throw damagedBackup();
      throw error;
    } finally {
      probe.close();
    }
  };

  /**
   * Reads a candidate whole (every page and index) on its own before it replaces anything: a
   * backup with damaged pages opens fine and would replace sound data.
   */
  const checkCopy = (path: string): void =>
    probeCandidate(path, (probe) => {
      if (checkIntegrity(probe, true).length > 0) throw damagedBackup();
      checkCandidate?.(probe);
    });

  /**
   * Puts the database at `source` in place of the data file so that a crash at any moment
   * leaves either the old file or the new one: the copy is made beside it, synced, and renamed
   * over.
   */
  const replaceWith = (
    source: string,
    keepPrevious: boolean,
    isChecked: boolean
  ): void => {
    if (!isChecked) checkCopy(source);
    let captured: unknown;
    let destroyed: DestroyedRecord[] = [];
    try {
      if (db !== null && onRestored !== undefined) destroyed = purgesOf(db);
      captured =
        db === null || restore === undefined ? undefined : restore.capture(db);
    } catch (error) {
      // The data being replaced is damaged where the capture reads: it is set aside below.
      if (!isCorruption(error)) throw error;
      markCorrupt(messageOf(error));
    }
    noteRestore(destroyed);
    rmSync(file(names.incomingPartial), { force: true });
    const replaced = vault?.copyId() ?? null;
    if (encrypted) {
      const key = requireKey();
      // Naming the copy it replaces lets the old journal be known as such after a crash.
      resealCopy(source, key, file(names.incomingPartial), key, {
        id: newFileId(),
        previous: replaced,
      });
    } else {
      copyFileSync(source, file(names.incomingPartial));
      flush(file(names.incomingPartial));
    }
    renameSync(file(names.incomingPartial), file(names.incoming));
    const wasDamaged = corruption !== null;
    // Closing checkpoints the write-ahead log into the file and removes it.
    close();
    if (wasDamaged) setAsideDamaged();
    else {
      if (!encrypted) removeCompanions();
      // No safety copy could be taken before the restore: the replaced file stays beside it (so
      // does an encrypted one this key does not open).
      if (
        existsSync(file(names.database)) &&
        (keepPrevious ||
          (encrypted && copyIdOf(file(names.database)) !== replaced))
      )
        setAsidePrevious();
    }
    if (existsSync(file(names.database)))
      renameSync(file(names.incoming), file(names.database));
    else install();
    flush(dataDirectory);
    corruption = null;
    openOrRemember();
    if (db !== null && restore !== undefined)
      restore.apply(db, captured, now());
    tellRestored();
  };

  const manifestOf = (source: Database): DataManifest<S> =>
    manifestWith(summarize(source), schemaVersion(source), "ok");

  const corruptManifest = (): DataManifest<S> =>
    manifestWith(emptySummary, 0, "corrupt");

  /** The data's manifest; damage the summary meets makes it the damaged file's manifest. */
  const manifest = (): DataManifest<S> => {
    if (corruption !== null) return corruptManifest();
    if (db === null) throw notInitialised();
    try {
      return manifestOf(db);
    } catch (error) {
      if (!isCorruption(error)) throw error;
      markCorrupt(messageOf(error));
      return corruptManifest();
    }
  };

  const snapshotFrom = (source: Database): DataSnapshot<S> => {
    const references = referencesOf(source);
    return {
      manifest: manifestOf(source),
      attachments: safeNames(references),
      // Named only when they say more than the names do.
      ...(references.every(
        ({ name, label, isDerived }) =>
          label === undefined &&
          isDerived === undefined &&
          isSafeAttachment(name)
      )
        ? {}
        : { references }),
    };
  };

  /** The manifest and the attachments of a database file, read from that file (a copy). */
  const snapshotOf = (path: string): DataSnapshot<S> => {
    const copy = openReadOnlyDatabase(path);
    try {
      return snapshotFrom(copy);
    } finally {
      copy.close();
    }
  };

  /**
   * A copy's target folder that may not be written is named as such: SQLite would only say it
   * is "unable to open" the file. Anything else (a folder that is gone) is left to SQLite.
   */
  const assertCanWriteIn = (folder: string): void => {
    try {
      accessSync(folder, constants.W_OK);
    } catch (error) {
      if (isReadOnly(error)) throw error;
    }
  };

  /** Why a backup's copy failed: the target's disk is full or its folder may not be written. */
  const copyFailure = (
    error: unknown,
    target: string,
    source: string
  ): unknown => {
    if (isDiskFull(error) || hasNoRoom(dirname(target), statSync(source).size))
      return new DataError(texts.backupDiskFull, "DISK_FULL");
    if (isReadOnly(error))
      return new DataError(texts.backupReadOnly, "READ_ONLY");
    return error;
  };

  const handle = (request: DataRequest): unknown => {
    switch (request.type) {
      case "init":
        close();
        corruption = null;
        dataKey = request.dataKey ?? null;
        dataDirectory = request.dataDirectory;
        backupDirectory = request.backupDirectory;
        openOrRemember();
        try {
          tellRestored();
        } catch (error) {
          close();
          openFailure = failureOf(error);
          throw error;
        }
        return manifest();
      case "op": {
        const { engine: current } = requireDb();
        // Own channels only: "constructor" or "toString" must not reach the prototype.
        if (!Object.hasOwn(current.ops, request.channel))
          throw new DataError(
            `Unknown channel ${request.channel}`,
            "UNKNOWN_CHANNEL"
          );
        const result = (
          current.ops[request.channel] as (input: unknown) => unknown
        )(request.input);
        return request.sheet === undefined
          ? result
          : tablesAsFile(result, request.sheet, new Date(now()));
      }
      case "probe": {
        if (!Object.hasOwn(probes, request.name))
          throw new DataError(`Unknown probe ${request.name}`, "UNKNOWN_PROBE");
        const probe = probes[request.name] as NonNullable<
          DataHostOptions<S>["probes"]
        >[string];
        // The candidate is a copy of the backup's database: opening it may bring it up to date.
        return probeCandidate(request.path, (candidate) =>
          probe(candidate, request.input, now)
        );
      }
      case "copy-to": {
        const { db: current } = requireDb();
        rmSync(request.path, { force: true });
        try {
          assertCanWriteIn(dirname(request.path));
          if (vault === null) copyDatabaseTo(current, request.path);
          else vault.exportTo(request.path);
        } catch (error) {
          // A copy cut short (a full disk) is not a backup: nothing of it stays.
          rmSync(request.path, { force: true });
          throw copyFailure(error, request.path, current.path);
        }
        restrict(request.path, PRIVATE_FILE);
        // An encrypted copy was taken in this very request, so the open database is its snapshot.
        if (vault !== null) return snapshotFrom(current);
        // The manifest and the attachment list are read from the copy itself: one snapshot.
        return snapshotOf(request.path);
      }
      case "check-copy":
        checkCopy(request.path);
        return true;
      case "replace-with":
        replaceWith(
          request.path,
          request.keepPrevious === true,
          request.isChecked === true
        );
        return manifest();
      case "reset":
        // An encrypted file this key did not open may open with another: it is never deleted.
        if (encrypted && vault === null && corruption === null)
          corruption = texts.corrupt;
        close();
        if (corruption !== null) setAsideDamaged();
        else removeDatabaseFiles();
        rmSync(file(names.restoredMarker), { force: true });
        corruption = null;
        openOrRemember();
        return manifest();
      case "read-sheet":
        return readSpreadsheetFile(request.path, {
          ...readSheet,
          ...(request.maxBytes === undefined
            ? {}
            : { maxBytes: request.maxBytes }),
          ...(request.maxRows === undefined
            ? {}
            : { maxRows: request.maxRows }),
        });
      case "attachments":
        return db === null ? [] : safeNames(referencesOf(db));
      case "manifest":
        return manifest();
      case "capacity":
        return db === null || vault === null
          ? null
          : capacityOf(db, vault.capacity(), now());
      case "close":
        close();
        return true;
    }
  };

  /**
   * A failure as the program may show it: a sentence for the user and a code, never a path or
   * SQL. Damage met in use also closes the file (see `markCorrupt`).
   */
  const failureOf = (error: unknown): DataFailure => {
    if (isDiskFull(error))
      return { message: texts.diskFull, code: "DISK_FULL" };
    if (isCorruption(error)) {
      // Damage met in use: nothing more is written to the file.
      markCorrupt(messageOf(error));
      return { message: texts.corrupt, code: "DATA_CORRUPT" };
    }
    if (isReadOnly(error))
      return { message: texts.readOnly, code: "READ_ONLY" };
    // Only an encrypted file is held in memory whole.
    if (encrypted && isOutOfMemory(error))
      return {
        message: DATA_TEXTS.encryption.outOfMemory,
        code: "OUT_OF_MEMORY",
      };
    const code =
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string"
        ? error.code
        : undefined;
    // The schema error's own message is for developers (it names versions).
    if (code === "SCHEMA_TOO_NEW") return { message: texts.schemaTooNew, code };
    const message = messageOf(error);
    if (isServiceError(error)) {
      // A package's refusal keeps its class name, fields and details across the port; the
      // host's own DataErrors stay a sentence and a code, as before.
      const failure = toServiceFailure(error);
      return {
        message,
        code: failure.code,
        ...(failure.name === "DataError" ? {} : { name: failure.name }),
        ...(failure.fields.length === 0 ? {} : { fields: failure.fields }),
        ...(Object.keys(failure.details).length === 0
          ? {}
          : { details: failure.details }),
      };
    }
    return code === undefined ? { message } : { message, code };
  };

  const failed = (id: number, error: unknown): DataReply => ({
    id,
    ok: false,
    error: failureOf(error),
  });

  const answer = (id: number, request: DataRequest): DataReply => {
    try {
      actor = request.type === "op" ? (request.actorId ?? null) : null;
      let result: unknown;
      try {
        result = handle(request);
      } finally {
        // What a failed op had committed before it failed stays, as in a plain file.
        // The file is opened, and room is made in it, though it is full.
        const isAlwaysTaken =
          request.type !== "op" || takenWhenFull.includes(request.channel);
        persist((current) => current.save({ isAlwaysTaken }));
      }
      // An op answers at once; a promise cannot cross the port (it would end the process) and
      // its rejection must not either. Main logs the INTERNAL answer's details.
      if (isThenable(result)) {
        result.then(undefined, () => undefined);
        return {
          id,
          ok: false,
          error: internalFailure(texts.internal, request, "async-answer"),
        };
      }
      return { id, ok: true, result };
    } catch (error) {
      return failed(id, error);
    } finally {
      actor = null;
    }
  };

  const answerCopy = async (
    id: number,
    request: Extract<DataRequest, { type: "copy-to" }>
  ): Promise<DataReply> => {
    const current = db;
    // Not open (a damaged file is closed too): the plain answer says why.
    // An encrypted database is in this process's memory; no other thread could copy it.
    if (current === null || vault !== null) return answer(id, request);
    rmSync(request.path, { force: true });
    try {
      assertCanWriteIn(dirname(request.path));
      await copyInThread(current.path, request.path);
    } catch (error) {
      // A copy cut short (a full disk) is not a backup: nothing of it stays.
      rmSync(request.path, { force: true });
      return failed(id, copyFailure(error, request.path, current.path));
    }
    try {
      restrict(request.path, PRIVATE_FILE);
      // The manifest and the attachment list are read from the copy itself: one snapshot.
      return { id, ok: true, result: snapshotOf(request.path) };
    } catch (error) {
      return failed(id, error);
    }
  };

  return {
    answer,
    answerCopy,
    close,
    rest: () => {
      try {
        persist((current) => {
          // What an engine wrote after its answer (a step it awaited).
          current.save({ isAlwaysTaken: true });
          packJournal(current.raw, current.transaction, {
            before: new Date(now() - JOURNAL_ROWS_MS).toISOString(),
            limit: PACKS_PER_REST,
          });
          current.save({ isAlwaysTaken: true });
          current.compact();
        });
      } catch {
        // Every answered change is in the journal already; the next rest tries again.
      }
      if (db !== null) relieveMemory(db);
      // A full collection that also gives the heap's free pages back (`--expose-gc`).
      (
        globalThis as {
          gc?: (options: {
            type: "major";
            execution: "sync";
            flavor: "last-resort";
          }) => void;
        }
      ).gc?.({ type: "major", execution: "sync", flavor: "last-resort" });
    },
    isOpen: () => db !== null,
    channels: () => Object.keys(requireDb().engine.ops),
    files: names,
  };
};

export type {
  DataEngine,
  DataFileNames,
  DataHost,
  DataHostOptions,
  DestroyedRecord,
  EngineContext,
  RestoredData,
};
