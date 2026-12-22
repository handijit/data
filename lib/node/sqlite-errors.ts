// SQLite's primary result codes (node:sqlite reports them as `errcode`); an extended code
// keeps its primary code in the low byte. https://www.sqlite.org/rescode.html
const SQLITE_NOMEM = 7;
const SQLITE_READONLY = 8;
const SQLITE_CORRUPT = 11;
const SQLITE_FULL = 13;
const SQLITE_NOTADB = 26;

/**
 * The file system's codes for a place the program may not write: no permission (`EACCES`),
 * an operation the owner may not do (`EPERM`, also what Windows reports for a read-only
 * file), a read-only volume (`EROFS`). https://nodejs.org/api/errors.html#common-system-errors
 */
const READ_ONLY_CODES: ReadonlySet<unknown> = new Set([
  "EACCES",
  "EPERM",
  "EROFS",
]);

const sqliteCode = (error: unknown): number | null =>
  error instanceof Error &&
  "errcode" in error &&
  typeof error.errcode === "number"
    ? error.errcode & 0xff
    : null;

const systemCode = (error: unknown): unknown =>
  error instanceof Error && "code" in error ? error.code : undefined;

/** Whether SQLite found the file damaged (or not a database at all). */
export const isCorruption = (error: unknown): boolean => {
  const code = sqliteCode(error);
  return code === SQLITE_CORRUPT || code === SQLITE_NOTADB;
};

/** Whether the disk is full: SQLite's own code, or the file system's `ENOSPC`. */
export const isDiskFull = (error: unknown): boolean =>
  sqliteCode(error) === SQLITE_FULL || systemCode(error) === "ENOSPC";

/**
 * Whether a folder or file may not be written: SQLite's `SQLITE_READONLY` (with any extended
 * code), or the file system's `EACCES`, `EPERM` or `EROFS`.
 */
export const isReadOnly = (error: unknown): boolean =>
  sqliteCode(error) === SQLITE_READONLY ||
  READ_ONLY_CODES.has(systemCode(error));

/**
 * Whether the computer's memory did not suffice: SQLite's own code, Node's, or V8's refusal of a
 * large block.
 */
export const isOutOfMemory = (error: unknown): boolean =>
  sqliteCode(error) === SQLITE_NOMEM ||
  systemCode(error) === "ERR_MEMORY_ALLOCATION_FAILED" ||
  (error instanceof RangeError && /allocation failed/i.test(error.message));
