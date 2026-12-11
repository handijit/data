import { foldTurkish } from "@handijitcom/tr";

import type {
  ColumnMapping,
  HeaderMapping,
  ImportField,
} from "../../types/import";

/** "A", "B", … "Z", "AA", "AB": the column letter Excel shows for a zero-based index. */
export const columnLetter = (index: number): string => {
  // Infinity would never run out of letters, and NaN has none.
  if (!Number.isFinite(index))
    throw new RangeError(
      `columnLetter: index must be a finite number, received ${String(index)}`
    );
  let rest = Math.max(0, Math.floor(index)) + 1;
  let letters = "";
  while (rest > 0) {
    const remainder = (rest - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    rest = Math.floor((rest - 1) / 26);
  }
  return letters;
};

/** Header text as a comparison key: Turkish folding, punctuation to spaces, single spaces. */
export const normalizeHeader = (text: string): string =>
  foldTurkish(text)
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** How many columns the sample has: the widest row. */
export const columnCount = (sample: readonly (readonly string[])[]): number =>
  sample.reduce((widest, row) => Math.max(widest, row.length), 0);

/** The header row's cells, trimmed and padded to the sample's width. */
export const headersOf = (
  sample: readonly (readonly string[])[],
  headerRow: number
): string[] => {
  const row = sample[headerRow] ?? [];
  return Array.from({ length: columnCount(sample) }, (_, index) =>
    (row[index] ?? "").trim()
  );
};

const isNumeric = (text: string): boolean =>
  /^[-+]?[\d.,\s%₺]+$/.test(text) && /\d/.test(text);

/**
 * How well a header matches a field: 5 the field's own label, 4 one of its aliases, 2 the
 * header starts with an alias, 1 every word of an alias appears in the header. 0 no match.
 */
export const matchScore = (header: string, field: ImportField): number => {
  const key = normalizeHeader(header);
  if (key === "") return 0;
  if (key === normalizeHeader(field.label)) return 5;
  const aliases = field.aliases
    .map(normalizeHeader)
    .filter((alias) => alias !== "");
  if (aliases.includes(key)) return 4;
  const words = key.split(" ");
  let best = 0;
  for (const alias of aliases) {
    const aliasWords = alias.split(" ");
    // A short single word ("ad", "il", "br") inside a longer header is too weak a hint.
    if (aliasWords.length === 1 && alias.length < 3) continue;
    if (key.startsWith(`${alias} `)) best = Math.max(best, 2);
    else if (aliasWords.every((word) => words.includes(word)))
      best = Math.max(best, 1);
  }
  return best;
};

/**
 * Suggests a column for each field from the header texts. Each column goes to one field: the
 * strongest matches are taken first, a required field before an optional one on a tie.
 * Columns in `taken` are left alone.
 */
export const suggestMapping = (
  headers: readonly string[],
  fields: readonly ImportField[],
  taken: ReadonlySet<number> = new Set()
): ColumnMapping => {
  const candidates: { field: number; column: number; score: number }[] = [];
  fields.forEach((field, fieldIndex) => {
    headers.forEach((header, column) => {
      const score = matchScore(header, field);
      if (score > 0) candidates.push({ field: fieldIndex, column, score });
    });
  });
  const required = (index: number): number =>
    Number(fields[index]?.required === true);
  candidates.sort(
    (a, b) =>
      b.score - a.score ||
      required(b.field) - required(a.field) ||
      a.field - b.field ||
      a.column - b.column
  );
  const mapping: ColumnMapping = Object.fromEntries(
    fields.map((field) => [field.key, null])
  );
  const used = new Set(taken);
  for (const candidate of candidates) {
    const field = fields[candidate.field] as ImportField;
    if (mapping[field.key] !== null || used.has(candidate.column)) continue;
    mapping[field.key] = candidate.column;
    used.add(candidate.column);
  }
  return mapping;
};

/**
 * Finds the header row among the first rows: the first row whose cells are mostly text (not
 * numbers), that is about as wide as the table and that names at least one field. Without such
 * a row, the row naming the most fields; without any, the first non-empty row.
 */
export const detectHeaderRow = (
  sample: readonly (readonly string[])[],
  fields: readonly ImportField[],
  scanRows = 15
): number => {
  const rows = sample.slice(0, scanRows);
  const filled = rows.map(
    (row) => row.filter((cell) => cell.trim() !== "").length
  );
  const widest = Math.max(0, ...filled);
  let bestRow = -1;
  let bestHits = 0;
  for (const [index, row] of rows.entries()) {
    const cells = row.map((cell) => cell.trim()).filter((cell) => cell !== "");
    if (cells.length === 0) continue;
    const textCells = cells.filter((cell) => !isNumeric(cell)).length;
    const hits = cells.filter((cell) =>
      fields.some((field) => matchScore(cell, field) >= 4)
    ).length;
    const isWide = cells.length >= Math.max(1, Math.ceil(widest / 2));
    if (isWide && textCells >= Math.ceil(cells.length * 0.6) && hits > 0)
      return index;
    if (hits > bestHits) {
      bestHits = hits;
      bestRow = index;
    }
  }
  if (bestRow >= 0) return bestRow;
  const firstFilled = filled.findIndex((count) => count > 0);
  return firstFilled < 0 ? 0 : firstFilled;
};

/** Gives a column to a field; a field that had the column loses it. Returns who lost it. */
export const assignColumn = (
  mapping: ColumnMapping,
  key: string,
  column: number | null
): { mapping: ColumnMapping; displaced: string | null } => {
  const next: ColumnMapping = { ...mapping };
  let displaced: string | null = null;
  if (column !== null) {
    for (const [other, value] of Object.entries(next)) {
      if (other !== key && value === column) {
        next[other] = null;
        displaced = other;
      }
    }
  }
  next[key] = column;
  return { mapping: next, displaced };
};

/** The labels of required fields without a column. */
export const missingRequired = (
  mapping: ColumnMapping,
  fields: readonly ImportField[]
): string[] =>
  fields
    .filter(
      (field) =>
        field.required &&
        (!Object.hasOwn(mapping, field.key) || mapping[field.key] === null)
    )
    .map((field) => field.label);

/** The mapping as an import request takes it: unused fields left out. */
export const toRequestMapping = (
  mapping: ColumnMapping
): Record<string, number> => {
  const result: Record<string, number> = {};
  for (const [key, column] of Object.entries(mapping))
    if (column !== null) result[key] = column;
  return result;
};

/** The mapping by header names, so it survives picking the file again with columns moved. */
export const toHeaderMapping = (
  mapping: ColumnMapping,
  headers: readonly string[]
): HeaderMapping =>
  Object.fromEntries(
    Object.entries(mapping).map(([key, column]) => [
      key,
      column === null ? null : normalizeHeader(headers[column] ?? ""),
    ])
  );

/**
 * Applies a mapping kept by header names to a new header row: a field finds its column by the
 * same header text; a field set to "do not use" stays so; the rest are suggested anew.
 */
export const carryMapping = (
  previous: HeaderMapping,
  headers: readonly string[],
  fields: readonly ImportField[]
): ColumnMapping => {
  const keys = headers.map(normalizeHeader);
  const mapping: ColumnMapping = {};
  const used = new Set<number>();
  const open: ImportField[] = [];
  for (const field of fields) {
    if (!Object.hasOwn(previous, field.key)) {
      open.push(field);
      continue;
    }
    const wanted = previous[field.key] ?? null;
    if (wanted === null) {
      mapping[field.key] = null;
      continue;
    }
    const column =
      wanted === ""
        ? -1
        : keys.findIndex((key, index) => key === wanted && !used.has(index));
    if (column >= 0) {
      mapping[field.key] = column;
      used.add(column);
    } else {
      open.push(field);
    }
  }
  return { ...mapping, ...suggestMapping(headers, open, used) };
};

/** A column as a picker lists it: "B · Ürün adı", or `untitled` for an empty header. */
export const columnLabel = (
  index: number,
  header: string,
  untitled: string
): string => `${columnLetter(index)} · ${header === "" ? untitled : header}`;

/** The first non-empty value under a column after the header row, as an example. */
export const exampleValue = (
  sample: readonly (readonly string[])[],
  headerRow: number,
  column: number
): string => {
  for (const row of sample.slice(headerRow + 1)) {
    const value = (row[column] ?? "").trim();
    if (value !== "") return value;
  }
  return "";
};
