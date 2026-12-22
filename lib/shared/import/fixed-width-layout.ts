import type { FixedWidthLayout } from "../../types/import";

/**
 * Checks a fixed-width layout (`parseFixedWidth`, a saved import format's `fixedWidth`): at
 * least one column, each with a whole `start` from 0, a whole `width` from 1, an optional
 * text `name` and an optional boolean `trim`, none overlapping another, and a whole `skipLines` from 0. A bad one is the
 * program's mistake, so it throws `TypeError`.
 */
export const checkFixedWidthLayout = (layout: FixedWidthLayout): void => {
  if (typeof layout !== "object" || layout === null)
    throw new TypeError("parseFixedWidth: the layout is an object");
  const { columns, skipLines = 0 } = layout;
  if (!Array.isArray(columns) || columns.length === 0)
    throw new TypeError("parseFixedWidth: name at least one column");
  if (!Number.isInteger(skipLines) || skipLines < 0)
    throw new TypeError("parseFixedWidth: skipLines must be a whole number");
  for (const column of columns as readonly unknown[]) {
    const { start, width, name, trim } = (column ?? {}) as Record<
      string,
      unknown
    >;
    if (
      typeof column !== "object" ||
      !Number.isInteger(start) ||
      (start as number) < 0 ||
      !Number.isInteger(width) ||
      (width as number) < 1 ||
      (name !== undefined && typeof name !== "string") ||
      (trim !== undefined && typeof trim !== "boolean")
    )
      throw new TypeError(
        "parseFixedWidth: a column has a whole start from 0, a width from 1, a text name and a boolean trim"
      );
  }
  const sorted = [...columns].sort((a, b) => a.start - b.start);
  let end = 0;
  for (const column of sorted) {
    if (column.start < end)
      throw new TypeError(
        `parseFixedWidth: the column at ${String(column.start)} overlaps the one before it`
      );
    end = column.start + column.width;
  }
};
