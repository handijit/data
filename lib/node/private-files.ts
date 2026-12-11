import {
  chmodSync,
  closeSync,
  fsyncSync,
  openSync,
  statfsSync,
  statSync,
} from "node:fs";

/** Owner-only modes for the data and backup files and folders (ignored on Windows). */
export const PRIVATE_FILE = 0o600;
export const PRIVATE_FOLDER = 0o700;

/**
 * Takes from a file or folder every permission `mode` does not grant (the group's and
 * others'), and never adds one: a folder the user made read-only stays read-only, so the data
 * host reports it instead of writing into it. A file system without modes (FAT, Windows) is
 * left be.
 */
export const restrict = (path: string, mode: number): void => {
  try {
    chmodSync(path, statSync(path).mode & mode & 0o777);
  } catch {
    // A file system without modes (FAT on a USB drive, Windows): nothing to restrict.
  }
};

const syncHandle = (path: string, flags: string): void => {
  const handle = openSync(path, flags);
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
};

/**
 * Writes a file's bytes to the disk before the caller goes on; a failure throws. The file is
 * opened for writing: Windows flushes only a handle with write access (`FlushFileBuffers`
 * needs `GENERIC_WRITE`, https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-flushfilebuffers),
 * and Node's `fsync` on a read-only handle fails there. A folder is synced on a best-effort
 * basis: Windows cannot open one for it, and a rename is atomic there anyway.
 */
export const flush = (path: string): void => {
  if (!statSync(path).isDirectory()) {
    syncHandle(path, "r+");
    return;
  }
  try {
    syncHandle(path, "r");
  } catch {
    // A folder cannot be opened for syncing on Windows; a rename is still atomic there.
  }
};

/** True when the folder's volume has less free space than `needed` bytes (unknown: false). */
export const hasNoRoom = (folder: string, needed: number): boolean => {
  try {
    const volume = statfsSync(folder);
    return volume.bavail * volume.bsize < needed;
  } catch {
    return false;
  }
};

/** A time as a file name may carry it: `2026-11-10T09-00-00` (UTC). */
export const fileStamp = (time: number): string =>
  new Date(time).toISOString().replaceAll(":", "-").slice(0, 19);
