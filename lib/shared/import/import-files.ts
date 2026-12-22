import type { CellValue, Sheet, SheetInfo, WireCell } from "../../types/cell";
import { DATA_TEXTS, type DataTexts } from "../texts/data.texts";

/**
 * A cell as a wizard's sample shows it: a date as `gg.aa.yyyy` (its UTC day, as spreadsheet
 * dates are read), a number with a decimal comma, a boolean in words.
 */
export const displayCell = (
  cell: CellValue,
  texts: DataTexts["cells"] = DATA_TEXTS.cells
): string => {
  if (cell === null) return "";
  if (cell instanceof Date) {
    if (Number.isNaN(cell.getTime())) return "";
    const day = String(cell.getUTCDate()).padStart(2, "0");
    const month = String(cell.getUTCMonth() + 1).padStart(2, "0");
    return `${day}.${month}.${String(cell.getUTCFullYear())}`;
  }
  if (typeof cell === "boolean") return cell ? texts.true : texts.false;
  if (typeof cell === "number") return String(cell).replace(".", ",");
  return cell;
};

/** A cell as it crosses to the data process: a date as its ISO day, the rest as it is. */
export const wireCell = (cell: CellValue): WireCell =>
  cell instanceof Date
    ? Number.isNaN(cell.getTime())
      ? null
      : cell.toISOString().slice(0, 10)
    : cell;

/** A time alone: a sheet counts it from the day its serials begin (1899-12-30). */
const FIRST_DAY = Date.UTC(1899, 11, 31);
const DAY_MS = 86_400_000;
/**
 * A date cell to its second: a sheet's fraction of a day is a hair off the time it stands for. The
 * last second of a day stays in its day.
 */
const secondOf = (cell: Date): number => {
  const time = cell.getTime();
  const dayEnd = (Math.floor(time / DAY_MS) + 1) * DAY_MS;
  return Math.min(Math.round(time / 1000) * 1000, dayEnd - 1000);
};
/** Whether a cell says a time: midnight alone says nothing, a day without one looks the same. */
const hasTime = (cell: CellValue): boolean =>
  cell instanceof Date && Math.abs(secondOf(cell) % DAY_MS) > 0;
const wireMoment = (cell: CellValue): WireCell => {
  if (!(cell instanceof Date) || Number.isNaN(cell.getTime()))
    return wireCell(cell);
  const moment = new Date(secondOf(cell)).toISOString().slice(0, 19);
  return secondOf(cell) < FIRST_DAY ? moment.slice(11) : moment;
};

/** Options of `wireRows`. */
type WireRowsOptions = {
  /** Whether a column of moments keeps its times. Default false: every date is its day. */
  withTime?: boolean;
};

/**
 * A sheet's rows as they cross to the data process, each cell by `wireCell`. With `withTime` a
 * column that has a time in any of its cells keeps it in all of them, midnight too, as the wall
 * clock the file shows (`2026-03-05T14:30:00`), and a column of times alone gives `14:30:00`; a
 * column of days stays days. Ask for it only where the importer reads such a text.
 */
export const wireRows = (
  rows: readonly (readonly CellValue[])[],
  { withTime = false }: WireRowsOptions = {}
): WireCell[][] => {
  const timed = new Set<number>();
  if (withTime)
    for (const row of rows)
      row.forEach((cell, column) => {
        if (hasTime(cell)) timed.add(column);
      });
  return rows.map((row) =>
    row.map((cell, column) =>
      timed.has(column) ? wireMoment(cell) : wireCell(cell)
    )
  );
};

/** Options of `createImportFileStore`. */
type ImportFileStoreOptions = {
  /** How many picked files stay in memory; the oldest goes first. Default 3. */
  keep?: number;
  /** How many rows a sheet's sample shows. Default 30. */
  sampleRows?: number;
  /** A new token; `crypto.randomUUID()` by default. */
  newToken?: () => string;
  texts?: Partial<DataTexts["cells"]>;
};

/** A picked file as a wizard gets it: a token for later calls and each sheet's sample. */
type PickedFile = { token: string; fileName: string; sheets: SheetInfo[] };

/** Picked import files, kept between a wizard's preview and its commit. */
type ImportFileStore = {
  /** Keeps a read file and answers with its token and samples. */
  add: (fileName: string, sheets: readonly Sheet[]) => PickedFile;
  /** The rows under the header row, as wire cells; null when the token or sheet is gone. */
  rows: (
    token: string,
    sheetIndex: number,
    headerRow: number,
    options?: WireRowsOptions
  ) => { fileName: string; rows: WireCell[][] } | null;
  /** Forgets a file (after its commit). */
  drop: (token: string) => void;
};

/**
 * Keeps the files a wizard picked, by token, so the window never holds a path or the rows
 * themselves: it shows the samples and sends the token back with its choices.
 */
export const createImportFileStore = ({
  keep = 3,
  sampleRows = 30,
  newToken = () => globalThis.crypto.randomUUID(),
  texts: customTexts = {},
}: ImportFileStoreOptions = {}): ImportFileStore => {
  const texts = { ...DATA_TEXTS.cells, ...customTexts };
  const files = new Map<
    string,
    { fileName: string; sheets: readonly Sheet[] }
  >();
  const limit = Math.max(1, Math.floor(keep));

  return {
    add: (fileName, sheets) => {
      const token = newToken();
      files.set(token, { fileName, sheets });
      for (const oldest of [...files.keys()].slice(
        0,
        Math.max(0, files.size - limit)
      ))
        files.delete(oldest);
      return {
        token,
        fileName,
        sheets: sheets.map((sheet) => ({
          name: sheet.name,
          rowCount: sheet.rows.length,
          sample: sheet.rows
            .slice(0, sampleRows)
            .map((row) => row.map((cell) => displayCell(cell, texts))),
        })),
      };
    },
    rows: (token, sheetIndex, headerRow, options) => {
      const file = files.get(token);
      const sheet = file?.sheets[sheetIndex];
      if (file === undefined || sheet === undefined) return null;
      return {
        fileName: file.fileName,
        rows: wireRows(sheet.rows.slice(headerRow + 1), options),
      };
    },
    drop: (token) => {
      files.delete(token);
    },
  };
};

export type {
  ImportFileStore,
  ImportFileStoreOptions,
  PickedFile,
  WireRowsOptions,
};
