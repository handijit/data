/** A cell as a spreadsheet reader gives it; type inference beyond this is the importer's job. */
type CellValue = string | number | boolean | Date | null;
/**
 * A cell as it crosses a process boundary: a date as its ISO day (`YYYY-MM-DD`), or its moment
 * where the reader asked for times (`wireRows`).
 */
type WireCell = string | number | boolean | null;
/** One sheet of a read file: rectangular, `rows[0]` usually the header. */
type Sheet = {
  name: string;
  rows: CellValue[][];
};
/** A sheet as an import wizard first shows it: its size and its first rows as text. */
type SheetInfo = {
  name: string;
  rowCount: number;
  /** The first rows, every cell as display text, for picking the header and the columns. */
  sample: string[][];
};
/** Why a spreadsheet could not be read. */
type SheetErrorCode =
  "UNSUPPORTED_FORMAT" | "CORRUPT_FILE" | "ENCRYPTED" | "TOO_LARGE";
/** A read never throws: a wizard shows `message` and branches on `code`. */
type ReadResult =
  | {
      ok: true;
      sheets: Sheet[];
    }
  | {
      ok: false;
      code: SheetErrorCode;
      message: string;
    };
/** How a column's values are shown; drives the number format and the CSV rendering. */
type ColumnKind =
  "text" | "number" | "integer" | "money" | "date" | "datetime" | "percent";
/** A column of an exported list. */
type WriteColumn = {
  header: string;
  width?: number;
  kind?: ColumnKind;
};
/** A list as plain values: one Excel sheet, or one CSV file. */
type DataTable = {
  name: string;
  columns: WriteColumn[];
  rows: CellValue[][];
};

export type {
  CellValue,
  ColumnKind,
  DataTable,
  ReadResult,
  Sheet,
  SheetErrorCode,
  SheetInfo,
  WireCell,
  WriteColumn,
};
