/** How an import field reads its cells; a program may add its own kinds. */
type ImportFieldType = string;
/** A field an import fills from a column: what the column-mapping helpers match headers to. */
type ImportField = {
  key: string;
  label: string;
  type: ImportFieldType;
  required: boolean;
  /** Other header texts that mean this field ("stok kodu", "sku"); folded before comparing. */
  aliases: readonly string[];
  hint?: string;
};
/** field key → column index, or null for "do not use". */
type ColumnMapping = Record<string, number | null>;
/** field key → the normalised header text of its column, to carry a mapping to another file. */
type HeaderMapping = Record<string, string | null>;
/** What every import report has: the pipeline refuses a commit while `errorCount` > 0. */
type ImportReportBase = {
  createCount: number;
  updateCount: number;
  errorCount: number;
};
/** What an import request names: its kind and the file it came from (both go in the batch). */
type ImportRequestBase = {
  kind: string;
  fileName: string;
};
/**
 * The id of a record an undo step names: a 1.x program's integer key or a record's UUIDv7
 * (`@handijitcom/data`'s ids are text).
 */
type ImportRecordId = number | string;
/** One step an undo takes back. The program's own shape; the pipeline needs only the id. */
type ImportUndoEntry = {
  table: string;
  id: ImportRecordId;
  previous?: Record<string, unknown>;
};
/** A record (or a batch) an undo could not take back, and why (shown to the user). */
type ImportSkip = {
  id: ImportRecordId;
  reason: string;
};
/** What taking one entry (or a whole batch) back did. */
type UndoOutcome = {
  done: number;
  skipped: ImportSkip[];
};
/** A committed import as the batch list shows it. */
type ImportBatch = {
  id: number;
  kind: string;
  fileName: string;
  at: number;
  createdCount: number;
  updatedCount: number;
  undoneAt: number | null;
};
/** Where committed batches and their undo steps are kept (`createImportBatchStore` in /node). */
type ImportBatchStore<
  U extends {
    id: ImportRecordId;
  } = ImportUndoEntry,
> = {
  insert: (batch: {
    kind: string;
    fileName: string;
    at: number;
    createdCount: number;
    updatedCount: number;
    undo: readonly U[];
  }) => number;
  get: (id: number) =>
    | {
        kind: string;
        undo: U[];
        undoneAt: number | null;
      }
    | undefined;
  markUndone: (id: number, at: number) => void;
  /**
   * Keeps only the steps a partial undo could not take back, so that a retry runs those and no
   * step twice (a step taken back is gone from the batch).
   */
  keepUndo: (id: number, undo: readonly U[]) => void;
  list: (limit?: number) => ImportBatch[];
};
/**
 * The row keys each committed batch read under its source (`createImportSnapshotStore` in
 * /node): what a snapshot import compares with the batch before it (bookkeeping engine,
 * "anlık görüntü eşitleme kipi"). A source key names one recurring list (the open items of
 * one counterparty file, one bank account's statement); a row key names one row in it.
 */
type ImportSnapshotStore = {
  /** Keeps a batch's row keys under its source (repeated keys once). Keys are non-empty texts. */
  record: (batchId: number, sourceKey: string, keys: readonly string[]) => void;
  /**
   * The latest batch of the source that is not undone, with its row keys in the order they
   * were recorded; undefined when the source has none. A batch partly undone still counts.
   */
  previous: (sourceKey: string) =>
    | {
        batchId: number;
        keys: string[];
      }
    | undefined;
  /**
   * The keys the previous batch of the source had and `keys` does not: the rows a snapshot
   * import closes. Empty when the source has no previous batch.
   */
  missing: (sourceKey: string, keys: readonly string[]) => string[];
};
/** A commit's answer: the batch, or the refusal of a file that still has errors. */
type ImportCommitResult<R extends ImportReportBase> =
  | {
      ok: true;
      batchId: number;
      report: R;
    }
  | {
      ok: false;
      code: "HAS_ERRORS";
      message: string;
      report: R;
    };
/** A delimiter a text file's columns are split by. */
type ImportDelimiter = ";" | "," | "\t" | "|";
/**
 * A column of a fixed-width file (bank and payroll exports of older systems): where it starts
 * (0-based, in characters) and how many characters wide it is; `name` heads it in the sheet.
 */
type FixedWidthColumn = {
  start: number;
  width: number;
  name?: string;
  /**
   * False keeps the cell's spaces, where a place in the text has a meaning: an optical form's
   * answers, a blank first question included. Default true.
   */
  trim?: boolean;
};
/** How a fixed-width file is cut into cells (`parseFixedWidth`, `readSpreadsheet`'s `fixedWidth`). */
type FixedWidthLayout = {
  columns: readonly FixedWidthColumn[];
  /** Lines to skip at the top (a banner, a title). Default 0. */
  skipLines?: number;
};
/**
 * A saved import format (catalog §6 data row, "kayıtlı biçim profili"): how a recurring file is
 * read and mapped, so the next file of the same bank or supplier imports without the wizard's
 * questions. The mapping is kept by header names, so moved columns still find their field.
 */
type ImportProfileSettings = {
  /** `sheet` reads an xlsx or a CSV; `fixed-width` cuts text lines by `fixedWidth`. */
  format: "sheet" | "fixed-width";
  /** The sheet by name; null for the first one (a CSV or a fixed-width file has one). */
  sheet: string | null;
  /** The header row (0-based); null to find it again in each file. */
  headerRow: number | null;
  /** A CSV's delimiter; null to detect it in each file. */
  delimiter: ImportDelimiter | null;
  /** The columns of a fixed-width file; null for `sheet`. */
  fixedWidth: FixedWidthLayout | null;
  /** field key → the normalised header of its column (`toHeaderMapping`). */
  mapping: HeaderMapping;
  /**
   * The fields whose values find the record a row updates (update by key, `applyKeyedRows`:
   * an optical file's student number, a meter file's meter and period); each one is a field
   * of `mapping`. Absent or null for a profile that only adds rows.
   */
  keyFields?: readonly string[] | null;
};

export type {
  ColumnMapping,
  FixedWidthColumn,
  FixedWidthLayout,
  HeaderMapping,
  ImportBatch,
  ImportBatchStore,
  ImportCommitResult,
  ImportDelimiter,
  ImportField,
  ImportFieldType,
  ImportProfileSettings,
  ImportReportBase,
  ImportRequestBase,
  ImportRecordId,
  ImportSkip,
  ImportSnapshotStore,
  ImportUndoEntry,
  UndoOutcome,
};
