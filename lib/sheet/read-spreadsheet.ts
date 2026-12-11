import { Buffer } from "node:buffer";

import { checkFixedWidthLayout, DATA_TEXTS } from "@handijitcom/data";
import type {
  CellValue,
  DataTexts,
  FixedWidthLayout,
  ImportDelimiter,
  ReadResult,
  Sheet,
  SheetErrorCode,
} from "@handijitcom/data";

import { decodeCsvBytes, detectDelimiter, parseCsv } from "./csv";
import { parseFixedWidth } from "./fixed-width";
import { readXlsx, type RawRows } from "./xlsx-read";
import { SheetError } from "./zip";

/** Options of `readSpreadsheet` and `readSpreadsheetFile`. */
type ReadSpreadsheetOptions = {
  /** Rows per sheet, at most. Default 200 000. */
  maxRows?: number;
  /** The file's size, at most. Default 50 MB. */
  maxBytes?: number;
  /**
   * Reads a text file (any extension: `.txt`, `.dat`, `.prn` …) as fixed-width columns
   * (`parseFixedWidth`) instead of CSV; an xlsx is still read as one.
   */
  fixedWidth?: FixedWidthLayout;
  /** A CSV's delimiter, instead of detecting it (a saved import profile knows it). */
  delimiter?: ImportDelimiter;
  texts?: Partial<DataTexts["sheet"]>;
};

const MB = 1024 * 1024;
const DEFAULT_MAX_BYTES = 50 * MB;
const DEFAULT_MAX_ROWS = 200_000;
const TEXT_EXTENSIONS = new Set(["csv", "tsv", "txt"]);
const XLSX_EXTENSIONS = new Set(["xlsx", "xlsm"]);

const limitsOf = (
  options: ReadSpreadsheetOptions
): { maxBytes: number; maxRows: number; texts: DataTexts["sheet"] } => ({
  maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
  maxRows: options.maxRows ?? DEFAULT_MAX_ROWS,
  texts: { ...DATA_TEXTS.sheet, ...options.texts },
});

/** The failure a reader returns for `code`, with its sentence. */
export const sheetFailure = (
  code: SheetErrorCode,
  options: ReadSpreadsheetOptions = {}
): ReadResult => {
  const { maxBytes, maxRows, texts } = limitsOf(options);
  const message = {
    ENCRYPTED: `${texts.encrypted} ${texts.saveAs}`,
    UNSUPPORTED_FORMAT: `${texts.unsupported} ${texts.saveAs}`,
    TOO_LARGE: texts.tooLarge(Math.round(maxBytes / MB), maxRows),
    CORRUPT_FILE: texts.corrupt,
  }[code];
  return { ok: false, code, message };
};

const startsWith = (bytes: Uint8Array, magic: readonly number[]): boolean =>
  magic.every((byte, index) => bytes[index] === byte);

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
/** "EncryptionInfo" as an OLE directory entry stores it (UTF-16LE). */
const ENCRYPTION_INFO = new Uint8Array(
  Array.from("EncryptionInfo").flatMap((char) => [char.charCodeAt(0), 0])
);

const contains = (bytes: Uint8Array, needle: Uint8Array): boolean =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(
    needle
  ) !== -1;

const baseOf = (fileName: string): string =>
  fileName.slice(
    Math.max(fileName.lastIndexOf("/"), fileName.lastIndexOf("\\")) + 1
  );

const extensionOf = (fileName: string): string => {
  const base = baseOf(fileName);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
};

/** The name without its extension (a fixed-width file may have none: `EKSTRE`). */
const baseNameOf = (fileName: string): string => {
  const base = baseOf(fileName);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? base : base.slice(0, dot);
};

/** Squares rows off: holes become nulls, trailing empty rows and columns go. */
const finishRows = (raw: RawRows): CellValue[][] => {
  let height = raw.length;
  const lastFilled = (row: CellValue[] | undefined): number => {
    if (row === undefined) return -1;
    let at = row.length - 1;
    while (at >= 0 && (row[at] ?? null) === null) at -= 1;
    return at;
  };
  while (height > 0 && lastFilled(raw[height - 1]) === -1) height -= 1;
  let width = 0;
  for (let index = 0; index < height; index += 1) {
    width = Math.max(width, lastFilled(raw[index]) + 1);
  }
  const rows: CellValue[][] = new Array<CellValue[]>(height);
  for (let index = 0; index < height; index += 1) {
    const source = raw[index] ?? [];
    const row = new Array<CellValue>(width);
    for (let column = 0; column < width; column += 1)
      row[column] = source[column] ?? null;
    rows[index] = row;
  }
  return rows;
};

const readText = (
  bytes: Uint8Array,
  fileName: string,
  maxRows: number,
  { fixedWidth, delimiter }: ReadSpreadsheetOptions
): Sheet[] => {
  const text = decodeCsvBytes(bytes);
  const rows =
    fixedWidth === undefined
      ? parseCsv(text, delimiter ?? detectDelimiter(text), maxRows)
      : parseFixedWidth(text, fixedWidth, maxRows);
  return [{ name: baseNameOf(fileName), rows: finishRows(rows) }];
};

const readByContent = (
  bytes: Uint8Array,
  fileName: string,
  maxRows: number,
  options: ReadSpreadsheetOptions
): Sheet[] => {
  if (startsWith(bytes, ZIP_MAGIC)) {
    return readXlsx(bytes, maxRows).map((sheet) => ({
      name: sheet.name,
      rows: finishRows(sheet.rows),
    }));
  }
  if (startsWith(bytes, OLE_MAGIC)) {
    throw contains(bytes, ENCRYPTION_INFO)
      ? new SheetError("ENCRYPTED", "encrypted OOXML package")
      : new SheetError("UNSUPPORTED_FORMAT", "legacy binary workbook");
  }
  const extension = extensionOf(fileName);
  if (options.fixedWidth !== undefined || TEXT_EXTENSIONS.has(extension))
    return readText(bytes, fileName, maxRows, options);
  if (XLSX_EXTENSIONS.has(extension))
    throw new SheetError("CORRUPT_FILE", "not a zip");
  throw new SheetError("UNSUPPORTED_FORMAT", `unknown extension ${extension}`);
};

/**
 * Reads an import file into sheets. The content decides between xlsx and the binary formats it
 * refuses (old .xls, password-protected files), since users rename files freely; text falls
 * back to the extension (`.csv`, `.tsv`, `.txt`), or to `fixedWidth` when given. Never throws
 * for the file; a bad `fixedWidth` layout is the program's mistake and throws `TypeError`.
 */
export const readSpreadsheet = (
  bytes: Uint8Array,
  fileName: string,
  options: ReadSpreadsheetOptions = {}
): ReadResult => {
  const { maxBytes, maxRows } = limitsOf(options);
  if (options.fixedWidth !== undefined)
    checkFixedWidthLayout(options.fixedWidth);
  if (bytes.byteLength > maxBytes) return sheetFailure("TOO_LARGE", options);
  try {
    return {
      ok: true,
      sheets: readByContent(bytes, fileName, maxRows, options),
    };
  } catch (error) {
    const code = error instanceof SheetError ? error.code : "CORRUPT_FILE";
    return sheetFailure(code, options);
  }
};

export type { ReadSpreadsheetOptions };
