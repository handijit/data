import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";

import { checkFixedWidthLayout } from "@handijitcom/data";
import type { ReadResult } from "@handijitcom/data";

import {
  readSpreadsheet,
  sheetFailure,
  type ReadSpreadsheetOptions,
} from "./read-spreadsheet";

/**
 * Reads an import file from disk, synchronously: meant for the data process, where a large or
 * hostile file never freezes the window. Its size is checked before a byte is read, so a file
 * of gigabytes is refused with the size message instead of being loaded into memory (or
 * failing past Node's 2 GiB buffer limit with an error the user cannot read). Never throws for
 * the file: one that is gone or unreadable reads as `CORRUPT_FILE`; a bad `fixedWidth` layout
 * is the program's mistake and throws `TypeError`.
 */
export const readSpreadsheetFile = (
  path: string,
  options: ReadSpreadsheetOptions = {}
): ReadResult => {
  const maxBytes = options.maxBytes ?? 50 * 1024 * 1024;
  if (options.fixedWidth !== undefined)
    checkFixedWidthLayout(options.fixedWidth);
  try {
    if (statSync(path).size > maxBytes)
      return sheetFailure("TOO_LARGE", options);
    return readSpreadsheet(readFileSync(path), basename(path), options);
  } catch {
    return sheetFailure("CORRUPT_FILE", options);
  }
};
