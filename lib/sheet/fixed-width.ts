import { checkFixedWidthLayout } from "@handijitcom/data";
import type { CellValue, FixedWidthLayout } from "@handijitcom/data";

import { SheetError } from "./zip";

/**
 * Cuts a fixed-width text into rows of cells (catalog §6 data row, "sabit genişlik"): each
 * line is split at the layout's columns, in the order the layout lists them, positions counted
 * in characters (code points) after decoding. Cells are trimmed; an empty one is null. When a
 * column has a `name`, the first row is the names, so the column mapping matches headers as it
 * does for a spreadsheet. Blank lines at the end are dropped; more than `maxRows` lines throw
 * `SheetError` (`TOO_LARGE`).
 */
export const parseFixedWidth = (
  text: string,
  layout: FixedWidthLayout,
  maxRows = 200_000
): CellValue[][] => {
  checkFixedWidthLayout(layout);
  const { columns, skipLines = 0 } = layout;
  const lines = text.split(/\r\n|\n|\r/).slice(skipLines);
  while (lines.length > 0 && (lines.at(-1) as string).trim() === "")
    lines.pop();
  const rows: CellValue[][] = [];
  if (columns.some((column) => column.name !== undefined))
    rows.push(columns.map((column) => column.name ?? null));
  if (rows.length + lines.length > maxRows)
    throw new SheetError("TOO_LARGE", "too many rows");
  for (const line of lines) {
    const characters = Array.from(line);
    rows.push(
      columns.map((column) => {
        const cell = characters
          .slice(column.start, column.start + column.width)
          .join("")
          .trim();
        return cell === "" ? null : cell;
      })
    );
  }
  return rows;
};
