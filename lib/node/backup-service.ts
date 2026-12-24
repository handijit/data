import {
  access,
  copyFile,
  mkdir,
  open as openFile,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";

import { BackupError, DATA_TEXTS, DataError } from "@handijitcom/data";
import type {
  AttachmentRef,
  BackupErrorCode,
  DataKey,
  DataManifest,
  DataRequest,
  DataSnapshot,
  DataTexts,
  RecoveryEnvelope,
} from "@handijitcom/data";
import { ZIP } from "@handijitcom/data/sheet";
import type { ZipEntry } from "@handijitcom/data/sheet";

import {
  ArchiveTooLargeError,
  extractArchiveEntry,
  isSystemError,
  readArchiveEntries,
  readArchiveEntry,
  writeArchive,
  type ArchiveInput,
} from "./archive";
import { isSafeAttachmentName } from "./data-host";
import { isRecoveryEnvelope, keyIdOf, unwrapDataKey } from "./data-key";
import { openReadOnlyDatabase, schemaVersion } from "./database";
import {
  isSealed,
  newFileId,
  openSealedFile,
  readRecoveryEnvelope,
  resealCopy,
  sealFile,
} from "./encrypted-file";
import { PRIVATE_FILE, PRIVATE_FOLDER } from "./private-files";

/** Why a backup was taken. */
type BackupKind = "automatic" | "manual" | "before-restore" | "before-reset";

/** A backup file in a folder. */
type BackupEntry = {
  path: string;
  fileName: string;
  kind: BackupKind;
  size: number;
  createdAt: number;
  /**
   * Only of a backup just taken: the files the data refers to that did not get in, by the name the
   * user knows. Absent when the backup is whole.
   */
  missing?: readonly string[];
};

/** The backup settings a program keeps (in its settings store). */
type BackupSettings = {
  autoEnabled: boolean;
  /** How many automatic backups stay; the oldest go. */
  keepAuto: number;
  /** A second folder (a USB drive, a cloud folder) every backup is copied to; null for none. */
  extraFolder: string | null;
  lastAutoAt: number | null;
  /** Why the last copy to the second folder failed; null after a copy that worked. */
  extraFolderError: string | null;
  /** The files the last backup in the backup folder lacks (`BackupEntry.missing`); none: empty. */
  missing?: readonly string[];
};

/** What a backup's manifest says: the data's manifest and where the backup came from. */
type BackupManifest<S extends object = Record<string, unknown>> =
  DataManifest<S> & {
    program: string;
    productName: string;
    version: string;
    createdAt: number;
    /** The kind's word in the file name (`otomatik`). */
    kind: string;
    attachments: string[];
    /** The files that did not get in when it was taken, by the name the user knows. */
    missingAttachments?: string[];
  };

/** What the backup service needs of the data client. */
type DataRequester = {
  request: <T>(request: DataRequest) => Promise<T>;
};

/** Options of `createBackupService`. */
type BackupServiceOptions<S extends object> = {
  data: DataRequester;
  backupDirectory: string;
  /** Who takes the backups; a backup of another program is refused (see `accept`). */
  program: { slug: string; productName: string; version: string };
  /** The backup file's extension without the dot (`yedek`). */
  extension: string;
  settings: {
    get: () => BackupSettings;
    set: (patch: Partial<BackupSettings>) => Promise<unknown>;
  };
  /**
   * Attachment files (photos, documents) that go into the backup beside the database. Without it
   * the files the data refers to are named as missing from every backup.
   */
  attachments?: {
    directory: string;
    /** Their folder in the archive. Default `gorseller/`. */
    archivePrefix?: string;
    /** Which names are read and written. Default `isSafeAttachmentName`. */
    isSafe?: (name: string) => boolean;
    /**
     * The manifest key the attachment list is written under. Default `attachments`; a
     * program whose backups listed them as `images` before it used this package passes
     * `images`, so that a backup stays readable by its older builds. `inspect` reads this key, then
     * `attachments`, then `images`, and always answers with `attachments`.
     */
    manifestKey?: string;
  };
  /**
   * The key of an encrypted data file (`createDataHost`'s `encrypted`), given each time so that a
   * renewed recovery code counts at once. Every part of a backup is then encrypted: the database,
   * the manifest and each attachment (one that lies plain on the disk is encrypted on its way
   * in). A backup of another computer opens with the recovery code printed there, and a restore
   * brings it under this computer's key. `upgrade` does not go with it.
   *
   * Null while this computer has no key (a damaged data file and an emptied key store): every
   * backup then asks for its code, `inspect` answers the key the code gave, and no backup is taken.
   */
  dataKey?: () => DataKey | null | Promise<DataKey | null>;
  /** Part names in the archive. Defaults `veri.db` and `manifest.json`. */
  archiveNames?: { database?: string; manifest?: string };
  /** The kinds' words in file names. Defaults `otomatik`, `elle`, `geri-yukleme-oncesi`, `sifirlama-oncesi`. */
  kindNames?: Partial<Record<BackupKind, string>>;
  /** Whether a backup of this program's manifest may be opened. Default: the same slug. */
  accept?: (manifest: BackupManifest<S>) => boolean;
  /** Whether there is anything to back up automatically. Default: always. */
  shouldBackUp?: (manifest: DataManifest<S>) => boolean;
  /** How long after the last automatic backup the next one is due. Default 20 hours. */
  autoIntervalMs?: number;
  /** The clock; `Date.now()` by default. */
  now?: () => number;
  texts?: Partial<DataTexts["backup"]>;
};

/** One-file backups: take, list, inspect, restore, and the daily automatic one. */
type BackupService<S extends object> = {
  /** Takes a backup into the backup folder, or to `targetPath` (a save dialog's choice). */
  create: (kind: BackupKind, targetPath?: string) => Promise<BackupEntry>;
  /** The backups in the backup folder, newest first. */
  list: () => Promise<BackupEntry[]>;
  /**
   * The newest backups that would restore, read whole one by one, in the backup folder and in the
   * second one (a copy is named once): what to offer in place of a damaged file. Default 5. While
   * this computer has no key, those that ask for their code: more is not known without it.
   */
  listSound: (limit?: number) => Promise<BackupEntry[]>;
  /**
   * Reads and checks a backup file; throws a `BackupError` with a sentence for the user:
   * `RECOVERY_CODE_NEEDED` for an encrypted backup of another key, until `recoveryCode` opens it.
   */
  inspect: (
    path: string,
    options?: { recoveryCode?: string }
  ) => Promise<{
    manifest: BackupManifest<S>;
    entries: Map<string, ZipEntry>;
    /**
     * A backup of a 1.x program (data contract §12.2): its manifest names no `schemas` and its
     * `schemaVersion` is at most 21 (`legacyUpTo`). `restore` brings it up through `upgrade`.
     */
    legacy: boolean;
    /** The files the data refers to that this backup does not hold, by the name the user knows. */
    missing: readonly string[];
    /** The key an encrypted backup opened with: this computer's, or the one its code gave. */
    dataKey?: DataKey;
  }>;
  /**
   * Replaces the data with a backup. `verify` sees
   * the backup's database (a temporary copy) before anything changes and may refuse it by
   * throwing a `BackupError`. A 1.x backup is brought up by `upgrade` first.
   */
  restore: (
    path: string,
    options?: RestoreOptions<S>
  ) => Promise<DataManifest<S>>;
  /**
   * Starts over with empty data. Sound data is backed up first (`before-reset`), and a backup
   * that fails stops the reset; a damaged file cannot be copied, so the data host keeps it
   * aside (renamed) instead, and the reset goes on: the way out when no backup exists.
   */
  reset: () => Promise<DataManifest<S>>;
  /** One automatic backup a day when enabled; null when none was due. */
  runAutomatic: () => Promise<BackupEntry | null>;
  readonly directory: string;
};

/** A 1.x backup's attachment, taken out into the restore's folder. */
type LegacyAttachment = {
  /** Its name in the 1.x backup (under `gorseller/`). */
  name: string;
  /** Where it lies now, until the restore ends. */
  path: string;
};

/** Options of `restore`. */
type RestoreOptions<S extends object = Record<string, unknown>> = {
  /** The code printed where an encrypted backup of another key was taken. */
  recoveryCode?: string;
  verify?: (databasePath: string) => Promise<void>;
  /**
   * Brings a 1.x backup's database up to this program's schema: the program's frozen 1.x
   * steps, then the contract migration, and the attachments into the program's
   * document store. It works on a temporary copy in a folder of its own, beside the 1.x
   * attachments taken out of the backup, and closes the database before it resolves; the data
   * is replaced only when it resolves. Its failure leaves the data as it was: a `BackupError`
   * is passed on, any other failure becomes `UPGRADE_FAILED`. Without it a 1.x backup is
   * restored as it is, as before 0.9.0.
   */
  upgrade?: (
    databasePath: string,
    context: {
      legacyAttachments: readonly LegacyAttachment[];
      manifest: BackupManifest<S>;
    }
  ) => Promise<void>;
  /** The last 1.x schema version (`user_version`). Default 21. */
  legacyUpTo?: number;
};

const isSameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((item, index) => item === b[index]);

const KINDS: readonly BackupKind[] = [
  "automatic",
  "manual",
  "before-restore",
  "before-reset",
];

const DEFAULT_KIND_NAMES: Record<BackupKind, string> = {
  automatic: "otomatik",
  manual: "elle",
  "before-restore": "geri-yukleme-oncesi",
  "before-reset": "sifirlama-oncesi",
};

const pad = (value: number): string => String(value).padStart(2, "0");
/** The time in a backup's name, in the computer's own time zone (what the user reads). */
const stamp = (time: number): string => {
  const date = new Date(time);
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
};

/** The time a backup was taken: from its name (the service writes it), else the file's. */
const takenAt = (name: string, modified: number): number => {
  const match = /_(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})_/.exec(name);
  if (match === null) return modified;
  const [y, mo, d, h, mi, se] = match.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  return new Date(y, mo - 1, d, h, mi, se).getTime();
};

const errorCode = (error: unknown): unknown =>
  error instanceof Error && "code" in error ? error.code : undefined;

/** Whether version `a` ("1.4.0") comes before `b`; false when either is not one. */
const isEarlier = (a: string | undefined, b: string): boolean => {
  const parts = (version: string | undefined): number[] | null => {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version));
    return match === null ? null : match.slice(1).map(Number);
  };
  const [left, right] = [parts(a), parts(b)];
  if (left === null || right === null) return false;
  const at = left.findIndex((part, index) => part !== right[index]);
  return at !== -1 && (left[at] as number) < (right[at] as number);
};

/** A temporary name beside the final one, which nothing lists as a backup. */
const PARTIAL = ".yaziliyor";

/**
 * A copy of the database a backup or a check works on (`scratch`), with what SQLite and an encrypted
 * file write beside it: `.kopya-<time>-<uuid>.db`, `….db-journal`.
 */
const WORKING_COPY =
  /^\.(?:kopya|denetim)-\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.db(?:-journal|-wal|-shm|\.yeni)?$/;

/** How long a half copy must have stood untouched before it is taken for abandoned. */
const ABANDONED_AFTER_MS = 60_000;

/** The default last 1.x schema version: a backup at or below it is a 1.x backup. */
const LEGACY_UP_TO = 21;

/**
 * Whether a manifest is a 1.x backup's (data contract §12.2): no per-package `schemas`, and a
 * schema version at or below the last 1.x one.
 */
const isLegacyManifest = (manifest: object, upTo: number): boolean => {
  const version = (manifest as { schemaVersion?: unknown }).schemaVersion;
  return (
    !("schemas" in manifest) &&
    typeof version === "number" &&
    Number.isInteger(version) &&
    version <= upTo
  );
};

/** A database file's `user_version`; null when SQLite cannot read the file. */
const userVersionOf = (path: string): number | null => {
  try {
    const db = openReadOnlyDatabase(path);
    try {
      return schemaVersion(db);
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
};

/** The sealed manifest beside the plain one, which then only says whose backup it is. */
const SEALED_MANIFEST = "manifest.sifreli";

/**
 * One file holds everything: the database (a consistent copy taken while in use), the
 * attachments and a manifest, as a zip any unzip tool opens. Automatic backups rotate; the
 * others are never deleted by the service. A backup is written beside its place and renamed
 * once whole, in the backup folder and in the second folder alike, so a backup cut short never
 * lies in a folder looking whole.
 */
export const createBackupService = <S extends object>({
  data,
  backupDirectory,
  program,
  extension,
  settings,
  attachments,
  dataKey,
  archiveNames = {},
  kindNames: customKindNames = {},
  accept = (manifest) => manifest.program === program.slug,
  shouldBackUp = () => true,
  autoIntervalMs = 20 * 3_600_000,
  now = () => Date.now(),
  texts: customTexts = {},
}: BackupServiceOptions<S>): BackupService<S> => {
  const texts = { ...DATA_TEXTS.backup, ...customTexts };
  const kindNames = { ...DEFAULT_KIND_NAMES, ...customKindNames };
  const databaseName = archiveNames.database ?? "veri.db";
  const manifestName = archiveNames.manifest ?? "manifest.json";
  const prefix = attachments?.archivePrefix ?? "gorseller/";
  const isSafe = attachments?.isSafe ?? isSafeAttachmentName;
  const listKey = attachments?.manifestKey ?? "attachments";
  const suffix = `.${extension}`;
  // The files' own clock, not `now`: what is older was not written by this process.
  const startedAt = Date.now();

  const writeWhole = async (
    path: string,
    inputs: ArchiveInput[],
    when: Date
  ): Promise<void> => {
    const partial = `${path}${PARTIAL}`;
    try {
      const written = await writeArchive(partial, inputs, {
        when,
        mode: PRIVATE_FILE,
      });
      if ((await stat(partial)).size !== written)
        throw new BackupError(texts.backupDiskFull, "DISK_FULL");
      await rename(partial, path);
    } catch (error) {
      await rm(partial, { force: true });
      if (errorCode(error) === "ENOSPC")
        throw new BackupError(texts.backupDiskFull, "DISK_FULL");
      if (error instanceof ArchiveTooLargeError)
        throw new BackupError(texts.backupTooLarge, "TOO_LARGE");
      throw error;
    }
  };

  /**
   * Removes what a program that ended in the middle of a backup left in the backup folder: its working
   * copy (as large as the data) and its half archive. Only files with this module's own names,
   * from before this process and untouched for a minute; a failure costs nothing but the room.
   */
  const removeAbandoned = async (): Promise<void> => {
    const isOwn = (name: string): boolean =>
      WORKING_COPY.test(name) ||
      (name.startsWith(`${program.slug}_`) &&
        name.endsWith(`${suffix}${PARTIAL}`));
    const before = Math.min(startedAt, Date.now() - ABANDONED_AFTER_MS);
    const names = await readdir(backupDirectory).catch((): string[] => []);
    for (const name of names.filter(isOwn)) {
      const path = join(backupDirectory, name);
      try {
        const info = await stat(path);
        if (info.isFile() && info.mtimeMs < before) await rm(path);
      } catch {
        // Gone meanwhile, or held by another program: it goes next time.
      }
    }
  };

  const listIn = async (folder: string): Promise<BackupEntry[]> => {
    let names: string[];
    try {
      names = await readdir(folder);
    } catch {
      return [];
    }
    const entries: BackupEntry[] = [];
    const written = new Map<string, number>();
    for (const name of names) {
      if (!name.endsWith(suffix)) continue;
      const kind =
        KINDS.find((candidate) =>
          name.endsWith(`_${kindNames[candidate]}${suffix}`)
        ) ?? "manual";
      try {
        const info = await stat(join(folder, name));
        // An empty file is not a backup (a disk that filled before it was renamed).
        if (info.size === 0) continue;
        written.set(name, info.mtimeMs);
        entries.push({
          path: join(folder, name),
          fileName: name,
          kind,
          size: info.size,
          createdAt: takenAt(name, info.mtimeMs),
        });
      } catch {
        // Removed between readdir and stat.
      }
    }
    // The names tell seconds: of two taken in the same one, the file written last is the newer.
    const writtenAt = ({ fileName }: BackupEntry): number =>
      written.get(fileName) as number;
    return entries.sort(
      (a, b) =>
        b.createdAt - a.createdAt ||
        writtenAt(b) - writtenAt(a) ||
        b.fileName.localeCompare(a.fileName)
    );
  };

  /**
   * Keeps the newest automatic backups. The one just taken is always kept, whatever the clock
   * said when the others were named; one dated in the future (a clock that ran ahead) is never
   * deleted, so a wrong clock can never cost the good backup.
   */
  const rotate = async (folder: string, justTaken: string): Promise<void> => {
    const keep = Math.max(1, settings.get().keepAuto);
    const horizon = now() + 86_400_000;
    const automatic = (await listIn(folder)).filter(
      (entry) =>
        entry.kind === "automatic" &&
        entry.fileName !== justTaken &&
        entry.createdAt <= horizon
    );
    for (const entry of automatic.slice(keep - 1))
      await rm(entry.path, { force: true });
  };

  /** The second copy (a USB drive, a cloud folder): its failure is shown, never fatal. */
  const copyToExtraFolder = async (
    path: string,
    fileName: string,
    kind: BackupKind
  ): Promise<void> => {
    const extra = settings.get().extraFolder;
    if (extra === null) return;
    const target = join(extra, fileName);
    try {
      await mkdir(extra, { recursive: true });
      // Copied beside its place and renamed: a drive pulled out mid-copy leaves no file that
      // looks like a whole backup (and rotation never keeps a broken one over a good one).
      await copyFile(path, `${target}${PARTIAL}`);
      await rename(`${target}${PARTIAL}`, target);
      if (kind === "automatic") await rotate(extra, fileName);
      if (settings.get().extraFolderError !== null)
        await settings.set({ extraFolderError: null });
    } catch (error) {
      await rm(`${target}${PARTIAL}`, { force: true }).catch(() => undefined);
      const code = errorCode(error);
      await settings.set({
        extraFolderError: texts.extraFolderFailed(
          typeof code === "string" ? code : "hata"
        ),
      });
    }
  };

  /** A name in the backup folder no other backup or restore under way can have. */
  const scratch = (name: string, time: number, extension = ""): string =>
    join(
      backupDirectory,
      `.${name}-${String(time)}-${randomUUID()}${extension}`
    );

  const exists = (path: string): Promise<boolean> =>
    access(path).then(
      () => true,
      () => false
    );

  /** The backup's file name: the second it was taken, numbered when that name is taken. */
  const freeName = async (
    createdAt: number,
    kind: BackupKind
  ): Promise<string> => {
    const base = `${program.slug}_${stamp(createdAt)}`;
    let name = `${base}_${kindNames[kind]}${suffix}`;
    for (let n = 2; await exists(join(backupDirectory, name)); n += 1)
      name = `${base}_${String(n)}_${kindNames[kind]}${suffix}`;
    return name;
  };

  /** Backups run one at a time: two started together each get a whole file of their own. */
  let queue: Promise<unknown> = Promise.resolve();

  const create = (
    kind: BackupKind,
    targetPath?: string
  ): Promise<BackupEntry> => {
    const run = queue.then(() => createNow(kind, targetPath));
    queue = run.catch(() => undefined);
    return run;
  };

  /** What the snapshot refers to; a data process that names no references gives its names. */
  const referencesOf = ({
    attachments: names,
    references,
  }: DataSnapshot<S>): readonly AttachmentRef[] =>
    references ?? names.map((name) => ({ name }));

  /**
   * An attachment's bytes as a backup carries them; null when it is not there, may not be read or,
   * encrypted, does not open: one such part would make the whole backup unusable.
   */
  const readOwn = async (
    name: string,
    key: DataKey | undefined
  ): Promise<Uint8Array | null> => {
    if (attachments === undefined || !isSafe(name)) return null;
    try {
      const bytes = await readFile(join(attachments.directory, name));
      if (key === undefined) return bytes;
      if (!isSealed(bytes)) return sealFile(key, name, bytes);
      openSealedFile(key, name, bytes);
      return bytes;
    } catch {
      return null;
    }
  };

  const createNow = async (
    kind: BackupKind,
    targetPath?: string
  ): Promise<BackupEntry> => {
    await mkdir(backupDirectory, { recursive: true, mode: PRIVATE_FOLDER });
    await removeAbandoned();
    const createdAt = now();
    const temporary = scratch("kopya", createdAt, ".db");
    try {
      // One snapshot: the database copy, and its manifest and attachments read from that copy.
      const snapshot = await data.request<DataSnapshot<S>>({
        type: "copy-to",
        path: temporary,
      });
      const key = await dataKey?.();
      if (key === null)
        throw new DataError(
          DATA_TEXTS.encryption.keyMissing,
          "ENCRYPTION_KEY_MISSING"
        );
      const files: ArchiveInput[] = [
        // Encrypted bytes do not deflate.
        { name: databaseName, path: temporary, stored: key !== undefined },
      ];
      const present: string[] = [];
      const missing: string[] = [];
      for (const { name, label = name, isDerived = false } of referencesOf(
        snapshot
      )) {
        // A missing attachment is not worth losing a backup over, but the backup says so.
        const bytes = await readOwn(name, key);
        if (bytes === null) {
          if (!isDerived) missing.push(label);
          continue;
        }
        files.push({
          name: `${prefix}${name}`,
          data: bytes,
          stored: key !== undefined,
        });
        present.push(name);
      }
      const origin = {
        program: program.slug,
        productName: program.productName,
        version: program.version,
        createdAt,
        kind: kindNames[kind],
      };
      const manifest = {
        ...snapshot.manifest,
        ...origin,
        [listKey]: present,
        ...(missing.length === 0 ? {} : { missingAttachments: missing }),
      };
      const encode = (value: object): Uint8Array =>
        new TextEncoder().encode(JSON.stringify(value, null, 2));
      if (key === undefined)
        files.unshift({ name: manifestName, data: encode(manifest) });
      else
        files.unshift(
          {
            name: manifestName,
            // The envelope of the copy itself: its code is the one that opens this backup.
            data: encode({
              ...origin,
              recovery: readRecoveryEnvelope(temporary),
            }),
          },
          {
            name: SEALED_MANIFEST,
            data: sealFile(key, SEALED_MANIFEST, encode(manifest)),
            stored: true,
          }
        );
      const fileName =
        targetPath === undefined
          ? await freeName(createdAt, kind)
          : basename(targetPath);
      const path = targetPath ?? join(backupDirectory, fileName);
      await writeWhole(path, files, new Date(createdAt));
      if (targetPath === undefined) {
        await copyToExtraFolder(path, fileName, kind);
        if (!isSameList(settings.get().missing ?? [], missing))
          await settings.set({ missing });
      }
      if (kind === "automatic") await rotate(backupDirectory, fileName);
      const info = await stat(path);
      return {
        path,
        fileName: basename(path),
        kind,
        size: info.size,
        createdAt,
        ...(missing.length === 0 ? {} : { missing }),
      };
    } finally {
      await rm(temporary, { force: true });
    }
  };

  const notABackup = (): BackupError =>
    new BackupError(texts.notABackup, "NOT_A_BACKUP");
  const damaged = (): BackupError =>
    new BackupError(texts.damagedBackup, "DAMAGED_BACKUP");
  /** Reading or unpacking a backup failed: the disk's or the drive's fault, or the file's own. */
  const readFailure = (error: unknown): BackupError => {
    if (errorCode(error) === "ENOSPC")
      return new BackupError(texts.diskFull, "DISK_FULL");
    return isSystemError(error)
      ? new BackupError(texts.unreadableBackup, "UNREADABLE_BACKUP")
      : damaged();
  };

  /** Whether a file that does not open as a zip was one: a copy cut short, not another file. */
  const wasArchive = async (path: string): Promise<boolean> => {
    const handle = await openFile(path, "r");
    try {
      const { buffer } = await handle.read(Buffer.alloc(4), 0, 4, 0);
      return buffer.readUInt32LE(0) === ZIP.SIG_LOCAL;
    } finally {
      await handle.close();
    }
  };

  const entriesOf = async (path: string): Promise<Map<string, ZipEntry>> => {
    try {
      return await readArchiveEntries(path);
    } catch (error) {
      if (!isSystemError(error) && (await wasArchive(path)))
        throw new BackupError(texts.cutShortBackup, "DAMAGED_BACKUP");
      throw error;
    }
  };

  /** The key of an encrypted backup: this computer's, or the one its recovery code gives. */
  const backupKey = (
    own: DataKey | null,
    recovery: RecoveryEnvelope,
    recoveryCode: string | undefined
  ): DataKey => {
    if (own !== null && recovery.keyId === keyIdOf(own.key)) return own;
    if (recoveryCode === undefined)
      throw new BackupError(
        DATA_TEXTS.encryption.codeNeeded,
        "RECOVERY_CODE_NEEDED"
      );
    try {
      return unwrapDataKey(recovery, recoveryCode);
    } catch (error) {
      const { message, code } = error as DataError;
      throw new BackupError(message, code as BackupErrorCode);
    }
  };

  type ReadManifest = BackupManifest<S> & Record<string, unknown>;

  const assertAccepted = (manifest: BackupManifest<S>): void => {
    if (accept(manifest)) return;
    throw new BackupError(
      texts.wrongProgram(
        typeof manifest.productName === "string" && manifest.productName !== ""
          ? manifest.productName
          : String(manifest.program)
      ),
      "WRONG_PROGRAM"
    );
  };

  const open = async (
    path: string,
    { recoveryCode }: { recoveryCode?: string },
    legacyUpTo = LEGACY_UP_TO
  ): Promise<{
    manifest: BackupManifest<S>;
    entries: Map<string, ZipEntry>;
    legacy: boolean;
    /** The key the parts are encrypted with, and this computer's; null for a plain backup. */
    keys: { from: DataKey; to: DataKey } | null;
  }> => {
    let entries: Map<string, ZipEntry>;
    let manifest: BackupManifest<S>;
    let keys: { from: DataKey; to: DataKey } | null = null;
    // Outside the reading below: a key store that fails is not a bad backup.
    const own = await dataKey?.();
    try {
      entries = await entriesOf(path);
      const readPart = async (name: string): Promise<Buffer> => {
        const entry = entries.get(name);
        if (entry === undefined || !entries.has(databaseName))
          throw notABackup();
        return readArchiveEntry(path, entry, 1024 * 1024);
      };
      let parsed = JSON.parse(
        (await readPart(manifestName)).toString("utf8")
      ) as ReadManifest | null;
      if (typeof parsed !== "object" || parsed === null) throw notABackup();
      if (own !== undefined) {
        // A plain backup is not this program's: it never writes one.
        if (!isRecoveryEnvelope(parsed.recovery)) throw notABackup();
        assertAccepted(parsed);
        const from = backupKey(own, parsed.recovery, recoveryCode);
        keys = { from, to: own ?? from };
        parsed = JSON.parse(
          Buffer.from(
            openSealedFile(
              from,
              SEALED_MANIFEST,
              await readPart(SEALED_MANIFEST)
            )
          ).toString("utf8")
        ) as ReadManifest;
      }
      // Backups taken before this package listed their attachments as `images`.
      const listed =
        [parsed[listKey], parsed.attachments, parsed.images].find(
          (candidate): candidate is unknown[] => Array.isArray(candidate)
        ) ?? [];
      manifest = {
        ...parsed,
        attachments: listed.filter(
          (name): name is string => typeof name === "string"
        ),
      };
    } catch (error) {
      if (error instanceof BackupError) throw error;
      throw isSystemError(error) ? readFailure(error) : notABackup();
    }
    assertAccepted(manifest);
    return {
      manifest,
      entries,
      legacy: keys === null && isLegacyManifest(manifest, legacyUpTo),
      keys,
    };
  };

  const inspect: BackupService<S>["inspect"] = async (path, options = {}) => {
    const { manifest, entries, legacy, keys } = await open(path, options);
    const held = new Set(
      attachmentParts(manifest, entries).map(({ name }) => name)
    );
    return {
      manifest,
      entries,
      legacy,
      missing: [
        ...(Array.isArray(manifest.missingAttachments)
          ? manifest.missingAttachments.map(String)
          : []),
        ...manifest.attachments.filter((name) => !held.has(name)),
      ],
      ...(keys === null ? {} : { dataKey: keys.from }),
    };
  };

  /** The attachments a backup lists and holds, under a safe name. */
  const attachmentParts = (
    manifest: BackupManifest<S>,
    entries: Map<string, ZipEntry>
  ): { name: string; part: string; entry: ZipEntry }[] =>
    manifest.attachments.flatMap((name) => {
      if (!isSafe(name)) return [];
      const part = `${prefix}${name}`;
      const entry = entries.get(part);
      return entry === undefined ? [] : [{ name, part, entry }];
    });

  /**
   * An attachment's bytes; a part that does not read whole (its CRC, its size) is a damaged
   * backup.
   */
  const readAttachment = async (
    path: string,
    { entry, name }: { entry: ZipEntry; name: string },
    keys: { from: DataKey; to: DataKey } | null
  ): Promise<Uint8Array> => {
    try {
      const bytes = await readArchiveEntry(path, entry);
      if (keys === null) return bytes;
      // Opened even when the key stays the same: a damaged one is found before anything changes.
      const content = openSealedFile(keys.from, name, bytes);
      return keys.from === keys.to ? bytes : sealFile(keys.to, name, content);
    } catch (error) {
      throw readFailure(error);
    }
  };

  /** Takes a backup's database out, under this computer's key. */
  const takeOutDatabase = async (
    path: string,
    entries: Map<string, ZipEntry>,
    keys: { from: DataKey; to: DataKey } | null,
    target: string
  ): Promise<void> => {
    const resealed = `${target}${PARTIAL}`;
    try {
      await extractArchiveEntry(
        path,
        entries.get(databaseName) as ZipEntry,
        target,
        PRIVATE_FILE
      );
      if (keys !== null && keys.from !== keys.to) {
        // From here on the backup is this computer's: its probes and the host use one key.
        resealCopy(target, keys.from, resealed, keys.to, {
          id: newFileId(),
          previous: null,
        });
        await rename(resealed, target);
      }
    } catch (error) {
      await rm(resealed, { force: true });
      throw readFailure(error);
    }
  };

  /**
   * The data process's refusal of a backup's database, in the backup's words. A schema number past
   * this program's is a newer program's, unless an earlier version took the backup: a major version
   * that starts its schema over counts from one again.
   */
  const candidateFailure = (
    error: unknown,
    takenWith: string | undefined
  ): unknown => {
    if (!(error instanceof DataError) || error instanceof BackupError)
      return error;
    if (error.code === "SCHEMA_TOO_NEW")
      return isEarlier(takenWith, program.version)
        ? new BackupError(texts.olderBackup, "OLDER_BACKUP")
        : new BackupError(texts.newerBackup, "NEWER_BACKUP");
    return error.code === "DAMAGED_BACKUP" ? damaged() : error;
  };

  /** Whether a listed backup would restore: every part is read, its database checked whole. */
  const isSound = async ({ path }: BackupEntry): Promise<boolean> => {
    const temporary = scratch("denetim", now(), ".db");
    try {
      const { manifest, entries, keys } = await open(path, {});
      await mkdir(backupDirectory, { recursive: true, mode: PRIVATE_FOLDER });
      await takeOutDatabase(path, entries, keys, temporary);
      await data.request({ type: "check-copy", path: temporary });
      for (const attachment of attachmentParts(manifest, entries))
        await readAttachment(path, attachment, keys);
      return true;
    } catch (error) {
      return (
        error instanceof BackupError &&
        error.code === "RECOVERY_CODE_NEEDED" &&
        (await dataKey?.()) === null
      );
    } finally {
      await rm(temporary, { force: true });
    }
  };

  const listSound = async (limit = 5): Promise<BackupEntry[]> => {
    const extra = settings.get().extraFolder;
    const own = await listIn(backupDirectory);
    const copies = extra === null ? [] : await listIn(extra);
    const sound: BackupEntry[] = [];
    const candidates = [...own, ...copies].sort(
      (a, b) => b.createdAt - a.createdAt
    );
    for (const entry of candidates) {
      if (sound.length >= limit) break;
      if (sound.some(({ fileName }) => fileName === entry.fileName)) continue;
      if (await isSound(entry)) sound.push(entry);
    }
    return sound;
  };

  /**
   * Puts a backup's attachments beside the data before the data is replaced, so that a full disk
   * or a damaged part stops the restore while nothing has changed. A file that is there with other
   * bytes keeps them until `finish`; `undo` leaves the folder as it was, `drop` only the files that
   * were there: the data may name the new ones already.
   */
  const placeAttachments = async (
    path: string,
    parts: readonly { name: string; entry: ZipEntry }[],
    keys: { from: DataKey; to: DataKey } | null
  ): Promise<{
    finish: () => Promise<void>;
    undo: () => Promise<void>;
    drop: () => Promise<void>;
  }> => {
    const added: string[] = [];
    const waiting: string[] = [];
    const drop = async (): Promise<void> => {
      for (const target of waiting)
        await rm(`${target}${PARTIAL}`, { force: true });
    };
    const undo = async (): Promise<void> => {
      for (const target of added) await rm(target, { force: true });
      await drop();
    };
    try {
      // Without a folder nothing can be put back; `inspect` names what is missing.
      for (const part of attachments === undefined ? [] : parts) {
        const { directory } = attachments as { directory: string };
        await mkdir(directory, { recursive: true });
        const bytes = await readAttachment(path, part, keys);
        const target = join(directory, part.name);
        const current = await readFile(target).catch(() => null);
        if (current?.equals(bytes) === true) continue;
        const isThere = await exists(target);
        waiting.push(target);
        await writeFile(`${target}${PARTIAL}`, bytes);
        if (isThere) continue;
        await rename(`${target}${PARTIAL}`, target);
        waiting.pop();
        added.push(target);
      }
    } catch (error) {
      await undo();
      throw errorCode(error) === "ENOSPC" ? readFailure(error) : error;
    }
    return {
      finish: async () => {
        for (const target of waiting)
          await rename(`${target}${PARTIAL}`, target);
      },
      undo,
      drop,
    };
  };

  /** Takes a 1.x backup's attachments out into the restore's folder. */
  const takeOutAttachments = async (
    path: string,
    manifest: BackupManifest<S>,
    entries: Map<string, ZipEntry>,
    folder: string
  ): Promise<LegacyAttachment[]> => {
    const taken: LegacyAttachment[] = [];
    const target = join(folder, "attachments");
    await mkdir(target, { recursive: true, mode: PRIVATE_FOLDER });
    for (const attachment of attachmentParts(manifest, entries)) {
      const file = join(target, attachment.name);
      await writeFile(file, await readAttachment(path, attachment, null), {
        mode: PRIVATE_FILE,
      });
      taken.push({ name: attachment.name, path: file });
    }
    return taken;
  };

  /**
   * The current data is backed up first when it can be (a damaged file cannot be copied, a
   * full disk cannot take the copy): without that copy the data host keeps the replaced file
   * aside instead, and the restore goes on. A 1.x backup, when `upgrade` is given, is opened
   * into a folder of its own and brought up there; the data is replaced only after the whole
   * upgrade worked.
   */
  const restore = async (
    path: string,
    {
      verify,
      upgrade,
      legacyUpTo = LEGACY_UP_TO,
      recoveryCode,
    }: RestoreOptions<S> = {}
  ): Promise<DataManifest<S>> => {
    if (dataKey !== undefined && upgrade !== undefined)
      throw new TypeError(
        "restore: upgrade reads a plain 1.x database; an encrypted program has none"
      );
    const { manifest, entries, keys } = await open(
      path,
      recoveryCode === undefined ? {} : { recoveryCode },
      legacyUpTo
    );
    await mkdir(backupDirectory, { recursive: true, mode: PRIVATE_FOLDER });
    // A backup without `schemas` may be a 1.x one: it is opened in a folder of its own, where its
    // database's own user_version decides (an old manifest can be wrong about it).
    const folder =
      upgrade !== undefined && !("schemas" in manifest)
        ? scratch("geri-yukleme", now())
        : null;
    const temporary =
      folder === null
        ? scratch("geri-yukleme", now(), ".db")
        : join(folder, databaseName);
    let giveUp = (): Promise<void> => Promise.resolve();
    try {
      if (folder !== null)
        await mkdir(folder, { recursive: true, mode: PRIVATE_FOLDER });
      await takeOutDatabase(path, entries, keys, temporary);
      let legacy = false;
      if (folder !== null) {
        const version = userVersionOf(temporary);
        if (version === null)
          throw new BackupError(texts.damagedBackup, "DAMAGED_BACKUP");
        legacy = version <= legacyUpTo;
        if (legacy) {
          const legacyAttachments = await takeOutAttachments(
            path,
            manifest,
            entries,
            folder
          );
          try {
            await (upgrade as NonNullable<typeof upgrade>)(temporary, {
              legacyAttachments,
              manifest,
            });
          } catch (error) {
            if (error instanceof BackupError) throw error;
            throw new BackupError(texts.upgradeFailed, "UPGRADE_FAILED", {
              cause: error,
            });
          }
        }
      }
      // Everything that can refuse the backup comes before the safety copy and the replacement.
      await data.request({ type: "check-copy", path: temporary });
      await verify?.(temporary);
      // A 1.x backup's attachments went where the upgrade put them (the document store).
      const placed = await placeAttachments(
        path,
        legacy ? [] : attachmentParts(manifest, entries),
        keys
      );
      giveUp = placed.undo;
      // A file that cannot be read (damaged, or a host that failed to open it) needs no
      // manifest: without it no safety copy is taken, and the replaced file stays aside.
      const current = await data
        .request<DataManifest<S>>({ type: "manifest" })
        .catch(() => null);
      let keepPrevious = current === null;
      if (current?.health === "ok") {
        try {
          await create("before-restore");
        } catch {
          keepPrevious = true;
        }
      }
      // From here on the data may be the backup's, whatever the answer says (a process that ended).
      giveUp = placed.drop;
      const result = await data.request<DataManifest<S>>({
        type: "replace-with",
        path: temporary,
        keepPrevious,
        isChecked: true,
      });
      await placed.finish();
      return result;
    } catch (error) {
      await giveUp();
      throw candidateFailure(error, manifest.version);
    } finally {
      if (folder === null) await rm(temporary, { force: true });
      else await rm(folder, { recursive: true, force: true });
    }
  };

  /**
   * Called at start and every few hours: one automatic backup a day when enabled. A last time
   * in the future (a clock that ran ahead and came back) does not stop the backups.
   */
  const runAutomatic = async (): Promise<BackupEntry | null> => {
    await removeAbandoned();
    const current = settings.get();
    if (!current.autoEnabled) return null;
    const last = current.lastAutoAt;
    const time = now();
    if (last !== null && last <= time && time - last < autoIntervalMs)
      return null;
    const manifest = await data.request<DataManifest<S>>({ type: "manifest" });
    if (manifest.health !== "ok" || !shouldBackUp(manifest)) return null;
    const entry = await create("automatic");
    await settings.set({ lastAutoAt: entry.createdAt });
    return entry;
  };

  const reset = async (): Promise<DataManifest<S>> => {
    const current = await data.request<DataManifest<S>>({ type: "manifest" });
    if (current.health === "ok") await create("before-reset");
    return data.request<DataManifest<S>>({ type: "reset" });
  };

  return {
    create,
    list: () => listIn(backupDirectory),
    listSound,
    inspect,
    restore,
    runAutomatic,
    reset,
    directory: backupDirectory,
  };
};

export type {
  LegacyAttachment,
  BackupEntry,
  BackupKind,
  BackupManifest,
  BackupService,
  BackupServiceOptions,
  BackupSettings,
  DataRequester,
  RestoreOptions,
};
