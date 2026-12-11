// The spreadsheet, CSV and zip codec. The list below IS the entry's public contract; this file
// holds no logic.
import {
  buildCsv,
  decodeCsvBytes,
  decodeWindows1254,
  detectDelimiter,
  parseCsv,
} from "./sheet/csv";
import type { Delimiter, WriteDelimiter } from "./sheet/csv";
import {
  buildDataArchive,
  exportTables,
  writeCsv,
  writeXlsx,
} from "./sheet/export-tables";
import type { DataArchiveOptions } from "./sheet/export-tables";
import { parseFixedWidth } from "./sheet/fixed-width";
import { readSpreadsheet, sheetFailure } from "./sheet/read-spreadsheet";
import type { ReadSpreadsheetOptions } from "./sheet/read-spreadsheet";
import { readSpreadsheetFile } from "./sheet/read-spreadsheet-file";
import { readXlsx, serialToDate } from "./sheet/xlsx-read";
import type { RawRows, RawSheet } from "./sheet/xlsx-read";
import {
  buildXlsx,
  dateToSerial,
  escapeAttr,
  escapeText,
  sanitizeSheetNames,
  stripInvalidXml,
} from "./sheet/xlsx-write";
import {
  BACKUP_MAX_ENTRY_BYTES,
  dosDateTime,
  extractZip,
  listZip,
  MAX_ENTRIES,
  MAX_ENTRY_BYTES,
  MAX_TOTAL_BYTES,
  parseZipDirectory,
  SheetError,
  writeZip,
  ZIP,
  zipDirectoryOf,
} from "./sheet/zip";
import type { ZipEntry, ZipInput } from "./sheet/zip";

export {
  BACKUP_MAX_ENTRY_BYTES,
  buildCsv,
  buildDataArchive,
  buildXlsx,
  dateToSerial,
  decodeCsvBytes,
  decodeWindows1254,
  detectDelimiter,
  dosDateTime,
  escapeAttr,
  escapeText,
  exportTables,
  extractZip,
  listZip,
  MAX_ENTRIES,
  MAX_ENTRY_BYTES,
  MAX_TOTAL_BYTES,
  parseCsv,
  parseFixedWidth,
  parseZipDirectory,
  readSpreadsheet,
  readSpreadsheetFile,
  readXlsx,
  sanitizeSheetNames,
  serialToDate,
  SheetError,
  sheetFailure,
  stripInvalidXml,
  writeCsv,
  writeXlsx,
  writeZip,
  ZIP,
  zipDirectoryOf,
};
export type {
  DataArchiveOptions,
  Delimiter,
  RawRows,
  RawSheet,
  ReadSpreadsheetOptions,
  WriteDelimiter,
  ZipEntry,
  ZipInput,
};
