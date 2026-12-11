import { Buffer } from "node:buffer";

import type { CellValue } from "@handijitcom/data";

import type { ZipEntry } from "./zip";
import { extractZip, listZip, MAX_TOTAL_BYTES, SheetError } from "./zip";

/** Rows as read, possibly with holes where a sheet skips rows; `index.ts` squares them off. */
export type RawRows = (CellValue[] | undefined)[];

/** Called for `<name ...>`; `end` is where the element's content starts. */
type OpenHandler = (name: string, attrs: string, end: number) => void;
/** Called for `</name>` (and right after a self-closing tag); `start` is where content ends. */
type CloseHandler = (name: string, start: number) => void;

const GT = 62;
const SLASH = 47;
const QUESTION = 63;
const BANG = 33;
const QUOTE = 34;
const APOSTROPHE = 39;
const MAX_COLUMNS = 16384;
const DAY_MS = 86_400_000;
const EPOCH_1900 = Date.UTC(1899, 11, 30);
const EPOCH_1904 = Date.UTC(1904, 0, 1);
const LEAP_BUG_SERIAL = 61;

const corrupt = (detail: string): SheetError =>
  new SheetError("CORRUPT_FILE", detail);

/** The element name without a namespace prefix: `x:row` and `row` mean the same. */
const localName = (name: string): string => name.slice(name.indexOf(":") + 1);

const isNameEnd = (code: number): boolean =>
  code <= 32 || code === SLASH || code === GT;

/** Index of the `>` closing a start tag, skipping `>` inside quoted attribute values. */
const findTagEnd = (xml: string, from: number): number => {
  let quote = 0;
  for (let at = from; at < xml.length; at += 1) {
    const code = xml.charCodeAt(at);
    if (quote !== 0) {
      if (code === quote) quote = 0;
    } else if (code === QUOTE || code === APOSTROPHE) quote = code;
    else if (code === GT) return at;
  }
  throw corrupt("unterminated tag");
};

/** Skips `<?...?>`, `<!--...-->`, `<![CDATA[...]]>` and `<!DOCTYPE ...>`; returns the next index. */
const skipSpecial = (xml: string, at: number): number => {
  const [open, close] = xml.startsWith("<!--", at)
    ? ["<!--", "-->"]
    : xml.startsWith("<![CDATA[", at)
      ? ["<![CDATA[", "]]>"]
      : xml.charCodeAt(at + 1) === QUESTION
        ? ["<?", "?>"]
        : ["<!", ">"];
  const end = xml.indexOf(close, at + open.length);
  if (end === -1) throw corrupt(`unterminated ${open}`);
  return end + close.length;
};

/**
 * A minimal pull-free tag scanner: no DOM, no per-node objects, so a 100k-row sheet costs one
 * pass over the string. Text is not reported; handlers slice it between `end` and `start`.
 */
export const scanXml = (
  xml: string,
  onOpen: OpenHandler,
  onClose: CloseHandler
): void => {
  let at = xml.indexOf("<");
  while (at !== -1) {
    const next = xml.charCodeAt(at + 1);
    if (next === SLASH) {
      const gt = xml.indexOf(">", at);
      if (gt === -1) throw corrupt("unterminated end tag");
      onClose(localName(xml.slice(at + 2, gt).trim()), at);
      at = xml.indexOf("<", gt + 1);
      continue;
    }
    if (next === BANG || next === QUESTION) {
      at = xml.indexOf("<", skipSpecial(xml, at));
      continue;
    }
    let nameEnd = at + 1;
    while (nameEnd < xml.length && !isNameEnd(xml.charCodeAt(nameEnd)))
      nameEnd += 1;
    const gt = findTagEnd(xml, nameEnd);
    const selfClosing = xml.charCodeAt(gt - 1) === SLASH;
    const name = localName(xml.slice(at + 1, nameEnd));
    onOpen(name, xml.slice(nameEnd, selfClosing ? gt - 1 : gt), gt + 1);
    if (selfClosing) onClose(name, gt + 1);
    at = xml.indexOf("<", gt + 1);
  }
};

const ENTITY = /&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|amp|quot|apos);/g;
const NAMED: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

const decodeEntity = (whole: string, body: string): string => {
  const named = NAMED[body];
  if (named !== undefined) return named;
  const code = body.startsWith("#x")
    ? parseInt(body.slice(2), 16)
    : parseInt(body.slice(1), 10);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
};

/** XML entities and character references; the common entity-free string is returned as is. */
export const decodeEntities = (raw: string): string =>
  raw.includes("&") ? raw.replace(ENTITY, decodeEntity) : raw;

const ESCAPE = /_x([0-9A-Fa-f]{4})_/g;

/** Excel writes characters XML cannot hold (and literal `_xHHHH_`) as `_xHHHH_`. */
const decodeEscapes = (text: string): string =>
  text.includes("_x")
    ? text.replace(ESCAPE, (_whole, hex: string) =>
        String.fromCharCode(parseInt(hex, 16))
      )
    : text;

const CDATA = /<!\[CDATA\[([\s\S]*?)\]\]>/g;

/** Element text as XML defines it: line ends normalised, CDATA kept verbatim, entities decoded. */
export const decodeText = (raw: string): string => {
  const text = raw.includes("\r") ? raw.replace(/\r\n?/g, "\n") : raw;
  if (!text.includes("<")) return decodeEscapes(decodeEntities(text));
  let out = "";
  let last = 0;
  for (const match of text.matchAll(CDATA)) {
    out +=
      decodeEscapes(decodeEntities(text.slice(last, match.index))) +
      (match[1] as string);
    last = match.index + match[0].length;
  }
  return out + decodeEscapes(decodeEntities(text.slice(last)));
};

const ATTRIBUTE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

/** Attributes by local name (`r:id` → `id`), values entity-decoded; order never matters. */
export const parseAttrs = (source: string): Map<string, string> => {
  const attrs = new Map<string, string>();
  for (const match of source.matchAll(ATTRIBUTE)) {
    attrs.set(
      localName(match[1] as string),
      decodeEntities(match[2] ?? (match[3] as string))
    );
  }
  return attrs;
};

/** Decodes a part to text, honouring a UTF-8 or UTF-16 byte order mark. */
const partText = (buf: Buffer): string => {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.toString("utf16le", 2);
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    return Buffer.from(buf.subarray(2, buf.length - (buf.length % 2)))
      .swap16()
      .toString("utf16le");
  }
  const text = buf.toString("utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
};

/** Resolves a relationship target against the directory of the part that names it. */
export const resolveTarget = (baseDir: string, target: string): string => {
  let decoded = target;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    // A stray `%` is a literal character, not an escape.
  }
  const joined = decoded.startsWith("/") ? decoded.slice(1) : baseDir + decoded;
  const parts: string[] = [];
  for (const part of joined.replace(/\\/g, "/").split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "." && part !== "") parts.push(part);
  }
  return parts.join("/");
};

const directoryOf = (path: string): string =>
  path.slice(0, path.lastIndexOf("/") + 1);

const relsPathOf = (path: string): string =>
  `${directoryOf(path)}_rels/${path.slice(path.lastIndexOf("/") + 1)}.rels`;

type Relationship = { target: string; type: string };

/** A zip opened once, its parts looked up by name (falling back to case-insensitive). */
type Package = {
  bytes: Uint8Array;
  entries: Map<string, ZipEntry>;
  lower: Map<string, ZipEntry>;
};

const openPackage = (bytes: Uint8Array): Package => {
  const entries = listZip(bytes);
  // A zip bomb spread over many parts: the parts together stay under a cap too.
  let total = 0;
  for (const entry of entries.values()) total += entry.uncompressedSize;
  if (total > MAX_TOTAL_BYTES)
    throw new SheetError("TOO_LARGE", `parts declare ${String(total)} bytes`);
  const lower = new Map<string, ZipEntry>();
  for (const [name, entry] of entries) lower.set(name.toLowerCase(), entry);
  return { bytes, entries, lower };
};

const findPart = (pkg: Package, path: string): ZipEntry | undefined =>
  pkg.entries.get(path) ?? pkg.lower.get(path.toLowerCase());

const readPart = (pkg: Package, path: string): string | null => {
  const entry = findPart(pkg, path);
  return entry === undefined ? null : partText(extractZip(pkg.bytes, entry));
};

const readRels = (
  pkg: Package,
  partPath: string
): Map<string, Relationship> => {
  const rels = new Map<string, Relationship>();
  const xml = readPart(pkg, relsPathOf(partPath));
  if (xml === null) return rels;
  const baseDir = directoryOf(partPath);
  scanXml(
    xml,
    (name, source) => {
      if (name !== "Relationship") return;
      const attrs = parseAttrs(source);
      const target = attrs.get("Target");
      if (target === undefined || attrs.get("TargetMode") === "External")
        return;
      rels.set(attrs.get("Id") ?? "", {
        target: resolveTarget(baseDir, target),
        type: attrs.get("Type") ?? "",
      });
    },
    () => undefined
  );
  return rels;
};

const relOfType = (
  rels: Map<string, Relationship>,
  suffix: string
): string | undefined =>
  [...rels.values()].find((rel) => rel.type.endsWith(suffix))?.target;

/** Collects the text of `<t>` runs, leaving out phonetic hints (`<rPh>`), as Excel shows it. */
const textCollector = (xml: string) => {
  const parts: string[] = [];
  let start = -1;
  let phonetic = 0;
  return {
    open(name: string, end: number): void {
      if (name === "rPh") phonetic += 1;
      else if (name === "t" && phonetic === 0) start = end;
    },
    close(name: string, at: number): void {
      if (name === "rPh") phonetic -= 1;
      else if (name === "t" && start !== -1) {
        parts.push(decodeText(xml.slice(start, at)));
        start = -1;
      }
    },
    take(): string {
      const text = parts.join("");
      parts.length = 0;
      return text;
    },
  };
};

/** The shared string table, in order; rich text runs concatenated. */
export const parseSharedStrings = (xml: string): string[] => {
  const strings: string[] = [];
  const text = textCollector(xml);
  scanXml(
    xml,
    (name, _attrs, end) => text.open(name, end),
    (name, at) => {
      if (name === "si") strings.push(text.take());
      else text.close(name, at);
    }
  );
  return strings;
};

const BUILTIN_DATE_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);

/**
 * Whether a custom number format shows a date or time. Quoted text, escapes, fills and
 * `[...]` blocks (colours, locales) are ignored; an elapsed-time `[h]`/`[m]`/`[s]` is a
 * duration, which stays a number.
 */
export const isDateFormat = (code: string): boolean => {
  const section = code.split(";")[0] as string;
  if (/\[(h+|m+|s+)\]/i.test(section)) return false;
  const bare = section
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/[_*]./g, "")
    .replace(/\[[^\]]*\]/g, "");
  if (/general/i.test(bare)) return false;
  return /[dmyhs]/i.test(bare);
};

/** For every cell style index (`s`), whether it formats numbers as dates. */
export const parseDateStyles = (xml: string): boolean[] => {
  const custom = new Map<number, string>();
  const dateStyles: boolean[] = [];
  let inCellXfs = false;
  scanXml(
    xml,
    (name, source) => {
      if (name === "numFmt") {
        const attrs = parseAttrs(source);
        custom.set(
          Number(attrs.get("numFmtId")),
          attrs.get("formatCode") ?? ""
        );
      } else if (name === "cellXfs") inCellXfs = true;
      else if (name === "xf" && inCellXfs) {
        const id = Number(parseAttrs(source).get("numFmtId") ?? 0);
        const code = custom.get(id);
        dateStyles.push(
          code === undefined ? BUILTIN_DATE_IDS.has(id) : isDateFormat(code)
        );
      }
    },
    (name) => {
      if (name === "cellXfs") inCellXfs = false;
    }
  );
  return dateStyles;
};

/** Converts a serial day number to a UTC date, including the 1900 leap-year bug. */
export const serialToDate = (serial: number, date1904: boolean): Date => {
  if (date1904) return new Date(Math.round(EPOCH_1904 + serial * DAY_MS));
  // Serials 1..60 count from 1900-01-01 because Excel believes 1900-02-29 existed.
  const shift = serial >= 1 && serial < LEAP_BUG_SERIAL ? 1 : 0;
  return new Date(Math.round(EPOCH_1900 + (serial + shift) * DAY_MS));
};

/** `t="d"` cells hold ISO 8601; without a zone they are wall-clock values, read as UTC. */
const parseIsoDate = (text: string): CellValue => {
  const trimmed = text.trim();
  const zoned = /^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(trimmed)
    ? `${trimmed}Z`
    : trimmed;
  const date = new Date(zoned);
  return Number.isNaN(date.getTime()) ? text : date;
};

type CellRef = { column: number; row: number };

/** `AB12` → column 27, row 11 (zero-based); -1 where the part is missing. */
export const parseRef = (ref: string): CellRef => {
  let column = 0;
  let row = 0;
  let hasRow = false;
  for (let at = 0; at < ref.length; at += 1) {
    const code = ref.charCodeAt(at) | 0x20;
    if (code >= 97 && code <= 122) column = column * 26 + (code - 96);
    else if (code >= 48 && code <= 57) {
      row = row * 10 + (code - 48);
      hasRow = true;
    }
  }
  return { column: column - 1, row: hasRow ? row - 1 : -1 };
};

type SheetContext = {
  shared: string[];
  dateStyles: boolean[];
  date1904: boolean;
  maxRows: number;
};

type CellState = {
  type: string;
  style: number;
  value: string | null;
  inline: string | null;
};

const numberCell = (
  raw: string | null,
  cell: CellState,
  context: SheetContext
): CellValue => {
  if (raw === null) return cell.inline;
  if (raw.trim() === "") return null;
  const number = Number(raw);
  if (Number.isNaN(number)) return decodeText(raw);
  if (context.dateStyles[cell.style] === true && number >= 0) {
    // A serial past the year 275 760 (or Infinity) is no date: an Invalid Date would throw
    // wherever it is formatted, so the cell stays the number it holds.
    const date = serialToDate(number, context.date1904);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return number;
};

/** One cell's value from its type attribute, shared strings and style. */
const cellValue = (cell: CellState, context: SheetContext): CellValue => {
  const raw = cell.value;
  switch (cell.type) {
    case "s":
      return raw === null ? null : (context.shared[Number(raw)] ?? null);
    case "str":
      return raw === null ? cell.inline : decodeText(raw);
    case "inlineStr":
      return cell.inline ?? (raw === null ? null : decodeText(raw));
    case "b":
      return raw === null
        ? null
        : raw.trim() === "1" || raw.trim().toLowerCase() === "true";
    case "e":
      return null;
    case "d":
      return raw === null ? null : parseIsoDate(decodeText(raw));
    default:
      return numberCell(raw, cell, context);
  }
};

/**
 * Reads a worksheet's cells into rows by their `r` references. Empty cells are never stored,
 * so formatting that reaches row 1 048 576 costs nothing.
 */
export const parseWorksheet = (xml: string, context: SheetContext): RawRows => {
  const rows: RawRows = [];
  const inline = textCollector(xml);
  let inData = false;
  let inInline = false;
  let row = -1;
  let column = -1;
  let cellRow = -1;
  let valueStart = -1;
  const cell: CellState = { type: "", style: 0, value: null, inline: null };

  const place = (value: CellValue): void => {
    if (value === null || value === "" || cellRow < 0 || column >= MAX_COLUMNS)
      return;
    if (cellRow >= context.maxRows)
      throw new SheetError("TOO_LARGE", "too many rows");
    let target = rows[cellRow];
    if (target === undefined) {
      target = [];
      rows[cellRow] = target;
    }
    while (target.length < column) target.push(null);
    target[column] = value;
  };

  const openCell = (source: string): void => {
    const attrs = parseAttrs(source);
    const ref = attrs.get("r");
    const parsed = ref === undefined ? null : parseRef(ref);
    column = parsed !== null && parsed.column >= 0 ? parsed.column : column + 1;
    cellRow = parsed !== null && parsed.row >= 0 ? parsed.row : row;
    cell.type = attrs.get("t") ?? "";
    cell.style = Number(attrs.get("s") ?? 0);
    cell.value = null;
    cell.inline = null;
  };

  scanXml(
    xml,
    (name, source, end) => {
      if (name === "sheetData") inData = true;
      if (!inData) return;
      if (name === "row") {
        const r = Number(parseAttrs(source).get("r"));
        row = Number.isInteger(r) && r > 0 ? r - 1 : row + 1;
        column = -1;
      } else if (name === "c") openCell(source);
      else if (name === "v") valueStart = end;
      else if (name === "is") inInline = true;
      else if (inInline) inline.open(name, end);
    },
    (name, at) => {
      if (!inData) return;
      if (name === "v" && valueStart !== -1) {
        cell.value = xml.slice(valueStart, at);
        valueStart = -1;
      } else if (name === "is") {
        inInline = false;
        cell.inline = inline.take();
      } else if (inInline) inline.close(name, at);
      else if (name === "c") place(cellValue(cell, context));
      else if (name === "sheetData") inData = false;
    }
  );
  return rows;
};

type WorkbookSheet = { name: string; relId: string };

const parseWorkbook = (
  xml: string
): { sheets: WorkbookSheet[]; date1904: boolean } => {
  const sheets: WorkbookSheet[] = [];
  let date1904 = false;
  scanXml(
    xml,
    (name, source) => {
      if (name === "workbookPr") {
        const flag = parseAttrs(source).get("date1904");
        date1904 = flag === "1" || flag === "true";
      } else if (name === "sheet") {
        const attrs = parseAttrs(source);
        sheets.push({
          name: attrs.get("name") ?? "",
          relId: attrs.get("id") ?? "",
        });
      }
    },
    () => undefined
  );
  return { sheets, date1904 };
};

const OTHER_FORMATS = [
  "xl/workbook.bin",
  "mimetype",
  "content.xml",
  "word/document.xml",
];

const workbookPath = (pkg: Package): string => {
  const path =
    relOfType(readRels(pkg, ""), "/officeDocument") ?? "xl/workbook.xml";
  if (findPart(pkg, path) !== undefined && !path.endsWith(".bin")) return path;
  if (OTHER_FORMATS.some((name) => findPart(pkg, name) !== undefined)) {
    throw new SheetError("UNSUPPORTED_FORMAT", "zip is not an xlsx workbook");
  }
  throw corrupt("workbook part is missing");
};

const isWorksheet = (type: string): boolean =>
  type === "" || type.endsWith("/worksheet");

/** A sheet as read, before its rows are squared off. */
export type RawSheet = { name: string; rows: RawRows };

/**
 * Reads every worksheet of an xlsx/xlsm package in workbook order; chart and dialog sheets
 * are skipped. `maxRows` bounds each sheet's row count.
 */
export const readXlsx = (bytes: Uint8Array, maxRows: number): RawSheet[] => {
  const pkg = openPackage(bytes);
  const path = workbookPath(pkg);
  const { sheets, date1904 } = parseWorkbook(readPart(pkg, path) as string);
  const rels = readRels(pkg, path);
  const dir = directoryOf(path);
  const sharedXml = readPart(
    pkg,
    relOfType(rels, "/sharedStrings") ?? `${dir}sharedStrings.xml`
  );
  const stylesXml = readPart(
    pkg,
    relOfType(rels, "/styles") ?? `${dir}styles.xml`
  );
  const context: SheetContext = {
    shared: sharedXml === null ? [] : parseSharedStrings(sharedXml),
    dateStyles: stylesXml === null ? [] : parseDateStyles(stylesXml),
    date1904,
    maxRows,
  };
  const result: RawSheet[] = [];
  for (const sheet of sheets) {
    const rel = rels.get(sheet.relId);
    if (rel !== undefined && !isWorksheet(rel.type)) continue;
    const xml = rel === undefined ? null : readPart(pkg, rel.target);
    if (xml === null) throw corrupt(`worksheet ${sheet.name} is missing`);
    result.push({ name: sheet.name, rows: parseWorksheet(xml, context) });
  }
  return result;
};
