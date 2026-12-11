import { Buffer } from "node:buffer";

import type { CellValue, ColumnKind, WriteColumn } from "@handijitcom/data";

import { formatDate, hasTime, NUMERIC_KINDS } from "./xlsx-write";
import { SheetError } from "./zip";

/** A delimiter a CSV may use; Turkish Excel writes `;` because `,` is the decimal separator. */
export type Delimiter = ";" | "," | "\t" | "|";

/** Windows-1254 (Turkish) 0x80–0x9F; the bytes Windows leaves undefined map to themselves. */
const CP1254_LOW = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030,
  0x160, 0x2039, 0x152, 0x8d, 0x8e, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d,
  0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x9e,
  0x178,
];

/** Where Windows-1254 differs from Latin-1 in 0xA0–0xFF: the Turkish letters. */
const CP1254_TURKISH: Record<number, number> = {
  0xd0: 0x11e, // Ğ
  0xdd: 0x130, // İ
  0xde: 0x15e, // Ş
  0xf0: 0x11f, // ğ
  0xfd: 0x131, // ı
  0xfe: 0x15f, // ş
};

const cp1254Char = (byte: number): number => {
  if (byte < 0x80) return byte;
  if (byte < 0xa0) return CP1254_LOW[byte - 0x80] as number;
  return CP1254_TURKISH[byte] ?? byte;
};

const CHUNK = 8192;

/** Decodes Windows-1254, the encoding Turkish Windows Excel saves "CSV" in. */
export const decodeWindows1254 = (bytes: Uint8Array): string => {
  const parts: string[] = [];
  const units = new Uint16Array(CHUNK);
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const end = Math.min(start + CHUNK, bytes.length);
    for (let at = start; at < end; at += 1)
      units[at - start] = cp1254Char(bytes[at] as number);
    parts.push(String.fromCharCode(...units.subarray(0, end - start)));
  }
  return parts.join("");
};

const utf8 = new TextDecoder("utf-8", { fatal: true });

/**
 * Text from a CSV's bytes: a byte order mark decides (UTF-8, UTF-16 LE/BE); without one,
 * valid UTF-8 wins and anything else is taken as Windows-1254.
 */
export const decodeCsvBytes = (bytes: Uint8Array): string => {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)
    return buf.toString("utf8", 3);
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.toString("utf16le", 2);
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    return Buffer.from(buf.subarray(2, buf.length - (buf.length % 2)))
      .swap16()
      .toString("utf16le");
  }
  try {
    return utf8.decode(buf);
  } catch {
    return decodeWindows1254(buf);
  }
};

const CANDIDATES: Delimiter[] = [";", "\t", ",", "|"];
const SAMPLE_LINES = 20;
const SAMPLE_CHARS = 65_536;

/** Per line of the sample, how often each candidate occurs outside quotes. */
const countDelimiters = (text: string): Map<Delimiter, number[]> => {
  const counts = new Map<Delimiter, number[]>(CANDIDATES.map((d) => [d, [0]]));
  let quoted = false;
  let lines = 0;
  const limit = Math.min(text.length, SAMPLE_CHARS);
  for (let at = 0; at < limit && lines < SAMPLE_LINES; at += 1) {
    const char = text.charAt(at);
    if (char === '"') quoted = !quoted;
    else if (!quoted && (char === "\n" || char === "\r")) {
      if (char === "\r" && text[at + 1] === "\n") at += 1;
      lines += 1;
      for (const list of counts.values()) list.push(0);
    } else if (!quoted) {
      const list = counts.get(char as Delimiter);
      if (list !== undefined)
        list[list.length - 1] = (list[list.length - 1] as number) + 1;
    }
  }
  return counts;
};

/**
 * Picks the delimiter that splits the first lines most consistently. Ties go to `;`, then tab,
 * then `,`, so Turkish decimals (`1,5`) never pass for a separator.
 */
export const detectDelimiter = (text: string): Delimiter => {
  let best: Delimiter = ";";
  let bestScore = 0;
  for (const [delimiter, all] of countDelimiters(text)) {
    const lines =
      all.length > 1 && all[all.length - 1] === 0 ? all.slice(0, -1) : all;
    const first = lines[0] as number;
    if (first === 0) continue;
    const score =
      lines.filter((count) => count === first).length / lines.length;
    if (score > bestScore) {
      best = delimiter;
      bestScore = score;
    }
  }
  return best;
};

const QUOTE = 34;
const CR = 13;
const LF = 10;

/**
 * RFC 4180 parsing, lenient where Excel is: a quote inside an unquoted field is literal, text
 * after a closing quote is kept. Every value stays a string; empty fields are null.
 */
export const parseCsv = (
  text: string,
  delimiter: Delimiter,
  maxRows: number
): CellValue[][] => {
  const rows: CellValue[][] = [];
  const sep = delimiter.charCodeAt(0);
  let row: CellValue[] = [];
  let field = "";
  let at = 0;
  const endField = (): void => {
    row.push(field === "" ? null : field);
    field = "";
  };
  const endRow = (): void => {
    endField();
    if (rows.length >= maxRows)
      throw new SheetError("TOO_LARGE", "too many rows");
    rows.push(row);
    row = [];
  };
  while (at < text.length) {
    let code = text.charCodeAt(at);
    if (code === QUOTE && field === "") {
      let close = text.indexOf('"', at + 1);
      while (close !== -1 && text.charCodeAt(close + 1) === QUOTE) {
        close = text.indexOf('"', close + 2);
      }
      const end = close === -1 ? text.length : close;
      field = text.slice(at + 1, end).replaceAll('""', '"');
      at = end + 1;
      code = text.charCodeAt(at);
      while (at < text.length && code !== sep && code !== CR && code !== LF) {
        field += text.charAt(at);
        at += 1;
        code = text.charCodeAt(at);
      }
      continue;
    }
    if (code === sep) {
      endField();
      at += 1;
    } else if (code === CR || code === LF) {
      endRow();
      at += code === CR && text.charCodeAt(at + 1) === LF ? 2 : 1;
    } else {
      let stop = at + 1;
      while (stop < text.length) {
        const next = text.charCodeAt(stop);
        if (next === sep || next === CR || next === LF) break;
        stop += 1;
      }
      field += text.slice(at, stop);
      at = stop;
    }
  }
  if (field !== "" || row.length > 0) endRow();
  return rows;
};

/** A delimiter `writeCsv` may use. */
export type WriteDelimiter = ";" | "," | "\t";

const BOM = "\ufeff";
const FORMULA_START = /^[=+\-@\t\r]/;
const NUMBER_LIKE = /^[-+]?[\d.,]+%?$/;

/**
 * Text Excel would run as a formula gets a leading apostrophe. Number-like text in a numeric
 * column (`-5`) stays as is; anything else that starts like a formula is neutralised.
 */
const guardFormula = (text: string, kind: ColumnKind | undefined): string =>
  FORMULA_START.test(text) &&
  !(NUMERIC_KINDS.has(kind) && NUMBER_LIKE.test(text))
    ? `'${text}`
    : text;

/** One value as Turkish (`;`) or international (`,`, tab) Excel reads it back. */
const renderValue = (
  value: CellValue,
  kind: ColumnKind | undefined,
  delimiter: string
): string => {
  if (value === null) return "";
  const turkish = delimiter === ";";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "";
    return formatDate(
      value,
      kind === "datetime" || (kind !== "date" && hasTime(value))
    );
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    return turkish ? String(value).replace(".", ",") : String(value);
  }
  if (typeof value === "boolean") {
    if (turkish) return value ? "DOĞRU" : "YANLIŞ";
    return value ? "TRUE" : "FALSE";
  }
  return guardFormula(value, kind);
};

const quoteField = (text: string, delimiter: string): string =>
  text.includes(delimiter) || /["\r\n]/.test(text)
    ? `"${text.replaceAll('"', '""')}"`
    : text;

/**
 * A CSV for Excel: UTF-8 with a BOM (else Turkish Excel guesses Windows-1254), CRLF line ends,
 * and comma decimals when the delimiter is `;`, as Turkish Excel expects.
 */
export const buildCsv = (
  columns: readonly WriteColumn[],
  rows: readonly (readonly CellValue[])[],
  delimiter: WriteDelimiter = ";"
): Uint8Array => {
  const lines: string[] = [];
  if (columns.length > 0) {
    lines.push(
      columns
        .map((column) =>
          quoteField(guardFormula(column.header, "text"), delimiter)
        )
        .join(delimiter)
    );
  }
  for (const row of rows) {
    const cells: string[] = [];
    for (let index = 0; index < row.length; index += 1) {
      const text = renderValue(
        row[index] ?? null,
        columns[index]?.kind,
        delimiter
      );
      cells.push(quoteField(text, delimiter));
    }
    lines.push(cells.join(delimiter));
  }
  const body = lines.length > 0 ? `${lines.join("\r\n")}\r\n` : "";
  return Buffer.from(BOM + body, "utf8");
};
