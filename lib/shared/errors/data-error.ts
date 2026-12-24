import type { ServiceErrorOptions } from "./service-error";
import { ServiceError } from "./service-error";

/**
 * A failure of the data layer a program can show: `message` is a sentence for the user (no
 * paths, no SQL), `code` says what happened. One class for every entry: the other entries
 * import it from "@handijitcom/data", so `instanceof` holds whichever entry threw. A
 * `ServiceError`, so it crosses a service bridge with its code.
 *
 * Codes the package uses: `TIMEOUT`, `PROCESS_EXIT`, `PROCESS_START` (the client);
 * `DATA_CORRUPT`, `DISK_FULL`, `READ_ONLY`, `DAMAGED_BACKUP`, `SCHEMA_TOO_NEW`,
 * `NOT_INITIALISED` (the host); `ENCRYPTION_KEY_MISSING`, `ENCRYPTION_KEY_WRONG`,
 * `ENCRYPTION_KEY_NOT_STORED`, `DATA_TOO_LARGE`, `OUT_OF_MEMORY`, `NOT_ENCRYPTED`, `RECOVERY_CODE_MISTYPED`, `RECOVERY_CODE_WRONG`
 * (an encrypted data file); `NOT_FOUND`, `VERSION_CONFLICT`, `DELETED`, `DOCUMENT_FINAL`,
 * `TREE_CYCLE`, `UNDO_NOT_POSSIBLE` (the store, the tree and the undo stack);
 * `ARCHIVE_INVALID`, `ARCHIVE_LEDGER_CHANGED`, `ARCHIVE_REFERENCE` (the open archive);
 * `DATA_ERROR` when none was given. The program's own codes pass through unchanged.
 */
export class DataError extends ServiceError {
  constructor(message: string, code?: string, options?: ServiceErrorOptions) {
    super(message, code ?? "DATA_ERROR", options);
    this.name = "DataError";
  }
}

/** Why a backup could not be taken, read or restored. */
export type BackupErrorCode =
  | "NOT_A_BACKUP"
  | "WRONG_PROGRAM"
  | "NEWER_BACKUP"
  | "OLDER_BACKUP"
  | "DAMAGED_BACKUP"
  /** The file could not be read: a USB drive taken out, no permission. */
  | "UNREADABLE_BACKUP"
  | "DISK_FULL"
  | "TOO_LARGE"
  | "REFUSED"
  | "UPGRADE_FAILED"
  /** An encrypted backup of another key: ask for its recovery code. */
  | "RECOVERY_CODE_NEEDED"
  | "RECOVERY_CODE_MISTYPED"
  | "RECOVERY_CODE_WRONG";

/** A backup failure with a sentence for the user (`message`) and its reason (`code`). */
export class BackupError extends DataError {
  declare readonly code: BackupErrorCode;

  constructor(
    message: string,
    code: BackupErrorCode,
    options?: { cause?: unknown }
  ) {
    super(message, code, options);
    this.name = "BackupError";
  }
}

/**
 * Tables written by a newer program: their schema is past the steps this program knows. The
 * file is left as it is (data contract §10.1); the host answers `SCHEMA_TOO_NEW` with
 * `DATA_TEXTS.host.schemaTooNew`.
 */
export class SchemaTooNewError extends DataError {
  readonly fileVersion: number;
  readonly knownVersion: number;

  constructor(fileVersion: number, knownVersion: number, what = "data file") {
    super(
      `The ${what} is version ${String(fileVersion)}; this program knows up to ${String(knownVersion)}`,
      "SCHEMA_TOO_NEW",
      { details: { fileVersion, knownVersion } }
    );
    this.name = "SchemaTooNewError";
    this.fileVersion = fileVersion;
    this.knownVersion = knownVersion;
  }
}
