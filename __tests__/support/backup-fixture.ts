import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { vi } from "vitest";

import { createDataClient } from "../../lib/electron";
import {
  createBackupService,
  type BackupServiceOptions,
  type BackupSettings,
  type DataRequester,
} from "../../lib/node";
import { listZip } from "../../lib/sheet";
import {
  createFixtureHost,
  inProcessPort,
  type FixtureHost,
  type Summary,
} from "./fixture-engine";

export const PROGRAM = {
  slug: "deneme-programi",
  productName: "Deneme Programı",
  version: "2.0.0",
};

/** A temporary root with the data, backup and attachment folders of one test. */
export const backupFolders = () => {
  const root = mkdtempSync(join(tmpdir(), "data-backup-b-"));
  const dataDirectory = join(root, "veri");
  return {
    root,
    dataDirectory,
    backupDirectory: join(root, "yedekler"),
    filesDirectory: join(dataDirectory, "files"),
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
};

export type BackupFolders = ReturnType<typeof backupFolders>;

/** A data client over the fixture program, run in this process. */
export const fixtureClient = (
  folders: BackupFolders,
  host: () => FixtureHost = () =>
    // A damaged file gives the restore hooks nothing to carry over.
    createFixtureHost(undefined, {
      restore: { capture: () => [], apply: () => undefined },
    })
) =>
  createDataClient({
    spawn: () => inProcessPort(host()),
    init: {
      type: "init",
      dataDirectory: folders.dataDirectory,
      backupDirectory: folders.backupDirectory,
    },
    logger: { warn: vi.fn(), error: vi.fn() },
    timeoutMs: 10_000,
  });

/** Settings kept in memory, as a program's settings store keeps them. */
export const memorySettings = (initial: Partial<BackupSettings> = {}) => {
  let value: BackupSettings = {
    autoEnabled: true,
    keepAuto: 2,
    extraFolder: null,
    lastAutoAt: null,
    extraFolderError: null,
    ...initial,
  };
  return {
    get: () => value,
    set: (patch: Partial<BackupSettings>) => {
      value = { ...value, ...patch };
      return Promise.resolve(value);
    },
  };
};

export const backupService = (
  folders: BackupFolders,
  data: DataRequester,
  options: Partial<BackupServiceOptions<Summary>> = {}
) => {
  let time = Date.UTC(2026, 10, 12, 9);
  return createBackupService<Summary>({
    data,
    backupDirectory: folders.backupDirectory,
    program: PROGRAM,
    extension: "yedek",
    settings: memorySettings(),
    attachments: { directory: folders.filesDirectory },
    // Each backup a second apart: their file names carry the second.
    now: () => (time += 1000),
    ...options,
  });
};

/**
 * Flips one byte in the middle of a part's data, in place: its CRC no longer matches, while the
 * zip's directory still reads.
 */
export const damagePart = (path: string, name: string): void => {
  const bytes = readFileSync(path);
  const entry = listZip(bytes).get(name);
  if (entry === undefined) throw new Error(`no part ${name}`);
  const start =
    entry.localOffset +
    30 +
    bytes.readUInt16LE(entry.localOffset + 26) +
    bytes.readUInt16LE(entry.localOffset + 28);
  const at = start + Math.floor(entry.compressedSize / 2);
  bytes[at] = (bytes[at] as number) ^ 0xff;
  writeFileSync(path, bytes);
};
