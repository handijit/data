/** A journal past this size is written into a new copy at once; it is replayed at every start. */
export const JOURNAL_MAX_BYTES = 256 * 1024 * 1024;
/** At rest a journal past this size, and past a tenth of the database, is. */
export const JOURNAL_REST_BYTES = 16 * 1024 * 1024;

/**
 * One request that changes more rows, or adds more bytes, goes into a new copy: its changeset
 * would be one block of memory, and Electron ends the process at a block of 2 GiB.
 */
export const RECORD_MAX_ROWS = 100_000;
export const RECORD_MAX_BYTES = JOURNAL_MAX_BYTES;
/** The largest database: it is whole in the computer's memory, and read whole at every start. */
export const MAX_BYTES = 1900 * 1024 * 1024;
