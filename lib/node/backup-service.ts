import {
  access,
  copyFile,
  mkdir,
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
  DataManifest,
  DataRequest,
  DataSnapshot,
  DataTexts,
} from "@handijitcom/data";
import type { ZipEntry } from "@handijitcom/data/sheet";

import {
  ArchiveTooLargeError,
  extractArchiveEntry,
  readArchiveEntries,
  readArchiveEntry,
  writeArchive,
  type ArchiveInput,
} from "./archive";
import { isSafeAttachmentName } from "./data-host";
import { openReadOnlyDatabase, schemaVersion } from "./database";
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
  /** Attachment files (product photos) that go into the backup beside the database. */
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
  /** Reads and checks a backup file; throws a `BackupError` with a sentence for the user. */
  inspect: (path: string) => Promise<{
    manifest: BackupManifest<S>;
    entries: Map<string, ZipEntry>;
    /**
     * A backup of a 1.x program (data contract §12.2): its manifest names no `schemas` and its
     * `schemaVersion` is at most 21 (`legacyUpTo`). `restore` brings it up through `upgrade`.
     */
    legacy: boolean;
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

/** A temporary name beside the final one, which nothing lists as a backup. */
const PARTIAL = ".yaziliyor";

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

  const listIn = async (folder: string): Promise<BackupEntry[]> => {
    let names: string[];
    try {
      names = await readdir(folder);
    } catch {
      return [];
    }
    const entries: BackupEntry[] = [];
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
    return entries.sort(
      (a, b) =>
        b.createdAt - a.createdAt || b.fileName.localeCompare(a.fileName)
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

  const createNow = async (
    kind: BackupKind,
    targetPath?: string
  ): Promise<BackupEntry> => {
    await mkdir(backupDirectory, { recursive: true, mode: PRIVATE_FOLDER });
    const createdAt = now();
    const temporary = scratch("kopya", createdAt, ".db");
    try {
      // One snapshot: the database copy, and its manifest and attachments read from that copy.
      const snapshot = await data.request<DataSnapshot<S>>({
        type: "copy-to",
        path: temporary,
      });
      const files: ArchiveInput[] = [{ name: databaseName, path: temporary }];
      const present: string[] = [];
      if (attachments !== undefined) {
        for (const name of snapshot.attachments) {
          if (!isSafe(name)) continue;
          let bytes: Uint8Array;
          try {
            bytes = await readFile(join(attachments.directory, name));
          } catch {
            // A missing attachment is not worth losing a backup over.
            continue;
          }
          files.push({ name: `${prefix}${name}`, data: bytes });
          present.push(name);
        }
      }
      const manifest = {
        ...snapshot.manifest,
        program: program.slug,
        productName: program.productName,
        version: program.version,
        createdAt,
        kind: kindNames[kind],
        [listKey]: present,
      };
      files.unshift({
        name: manifestName,
        data: new TextEncoder().encode(JSON.stringify(manifest, null, 2)),
      });
      const fileName =
        targetPath === undefined
          ? await freeName(createdAt, kind)
          : basename(targetPath);
      const path = targetPath ?? join(backupDirectory, fileName);
      await writeWhole(path, files, new Date(createdAt));
      if (targetPath === undefined)
        await copyToExtraFolder(path, fileName, kind);
      if (kind === "automatic") await rotate(backupDirectory, fileName);
      const info = await stat(path);
      return {
        path,
        fileName: basename(path),
        kind,
        size: info.size,
        createdAt,
      };
    } finally {
      await rm(temporary, { force: true });
    }
  };

  const notABackup = (): BackupError =>
    new BackupError(texts.notABackup, "NOT_A_BACKUP");

  const inspect = async (
    path: string,
    legacyUpTo = LEGACY_UP_TO
  ): Promise<{
    manifest: BackupManifest<S>;
    entries: Map<string, ZipEntry>;
    legacy: boolean;
  }> => {
    let entries: Map<string, ZipEntry>;
    let manifest: BackupManifest<S>;
    try {
      entries = await readArchiveEntries(path);
      const manifestEntry = entries.get(manifestName);
      if (manifestEntry === undefined || !entries.has(databaseName))
        throw notABackup();
      const parsed = JSON.parse(
        (await readArchiveEntry(path, manifestEntry, 1024 * 1024)).toString(
          "utf8"
        )
      ) as BackupManifest<S> & Record<string, unknown>;
      if (typeof parsed !== "object" || parsed === null) throw notABackup();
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
      throw notABackup();
    }
    if (!accept(manifest))
      throw new BackupError(
        texts.wrongProgram(
          typeof manifest.productName === "string" &&
            manifest.productName !== ""
            ? manifest.productName
            : String(manifest.program)
        ),
        "WRONG_PROGRAM"
      );
    return {
      manifest,
      entries,
      legacy: isLegacyManifest(manifest, legacyUpTo),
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
    { entry }: { entry: ZipEntry }
  ): Promise<Buffer> => {
    try {
      return await readArchiveEntry(path, entry);
    } catch {
      throw new BackupError(texts.damagedBackup, "DAMAGED_BACKUP");
    }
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
      await writeFile(file, await readAttachment(path, attachment), {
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
    { verify, upgrade, legacyUpTo = LEGACY_UP_TO }: RestoreOptions<S> = {}
  ): Promise<DataManifest<S>> => {
    const { manifest, entries } = await inspect(path, legacyUpTo);
    const database = entries.get(databaseName) as ZipEntry;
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
    try {
      if (folder !== null)
        await mkdir(folder, { recursive: true, mode: PRIVATE_FOLDER });
      try {
        await extractArchiveEntry(path, database, temporary, PRIVATE_FILE);
      } catch (error) {
        if (errorCode(error) === "ENOSPC")
          throw new BackupError(texts.diskFull, "DISK_FULL");
        throw new BackupError(texts.damagedBackup, "DAMAGED_BACKUP");
      }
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
      // Every attachment is read whole before anything changes: a
      // damaged one found after the data was replaced would leave the restore half done.
      if (attachments !== undefined && !legacy)
        for (const attachment of attachmentParts(manifest, entries))
          await readAttachment(path, attachment);
      await verify?.(temporary);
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
      const result = await data.request<DataManifest<S>>({
        type: "replace-with",
        path: temporary,
        keepPrevious,
      });
      // A 1.x backup's attachments went where the upgrade put them (the document store).
      if (attachments !== undefined && !legacy) {
        await mkdir(attachments.directory, { recursive: true });
        for (const attachment of attachmentParts(manifest, entries))
          await writeFile(
            join(attachments.directory, attachment.name),
            await readAttachment(path, attachment)
          );
      }
      return result;
    } catch (error) {
      if (error instanceof DataError && error.code === "SCHEMA_TOO_NEW")
        throw new BackupError(texts.newerBackup, "NEWER_BACKUP");
      if (
        error instanceof DataError &&
        !(error instanceof BackupError) &&
        error.code === "DAMAGED_BACKUP"
      )
        throw new BackupError(texts.damagedBackup, "DAMAGED_BACKUP");
      throw error;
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
