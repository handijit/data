import type { DataTable } from "@handijitcom/data";

import { buildCsv, type WriteDelimiter } from "./csv";
import { buildXlsx } from "./xlsx-write";
import { writeZip } from "./zip";

/**
 * An Excel export of one or more lists: bold frozen header, autofilter, number formats by
 * column kind. Text columns are always strings, so stock codes keep their leading zeros.
 */
export const writeXlsx = (
  tables: readonly DataTable[],
  now: Date = new Date()
): Uint8Array => buildXlsx(tables, now);

/**
 * A CSV export that Turkish Excel opens correctly by double-click (BOM, `;`, comma decimals),
 * with formula injection neutralised.
 */
export const writeCsv = (
  columns: DataTable["columns"],
  rows: DataTable["rows"],
  options: { delimiter?: WriteDelimiter } = {}
): Uint8Array => buildCsv(columns, rows, options.delimiter);

/**
 * Lists as one file: every table a sheet of one workbook, or the first table as CSV (a CSV
 * holds one list; with no table, an empty file with only its byte order mark).
 */
export const exportTables = (
  tables: readonly DataTable[],
  format: "xlsx" | "csv",
  now: Date = new Date()
): Uint8Array => {
  if (format === "xlsx") return writeXlsx(tables, now);
  const first = tables[0];
  return writeCsv(first?.columns ?? [], first?.rows ?? []);
};

/** Options of `buildDataArchive`. */
type DataArchiveOptions = {
  /** A plain-text note at the end of the archive (what the files are). */
  readme?: { name: string; text: string };
  /** The files' time stamp. */
  now?: Date;
  delimiter?: WriteDelimiter;
};

/**
 * Every table as its own CSV file in one zip: the open-format dump of a program's data.
 * Each entry names its file (`urunler.csv`); text files are UTF-8 with CRLF line ends.
 */
export const buildDataArchive = (
  files: readonly {
    name: string;
    table: Pick<DataTable, "columns" | "rows">;
  }[],
  { readme, now = new Date(), delimiter }: DataArchiveOptions = {}
): Uint8Array => {
  const entries = files.map((file) => ({
    name: file.name,
    data: writeCsv(file.table.columns, file.table.rows, { delimiter }),
  }));
  if (readme !== undefined)
    entries.push({
      name: readme.name,
      data: new TextEncoder().encode(readme.text.replace(/\r?\n/g, "\r\n")),
    });
  return writeZip(entries, now);
};

export type { DataArchiveOptions };
