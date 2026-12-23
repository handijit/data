import { Buffer } from "node:buffer";

import type {
  CellValue,
  ColumnKind,
  DataTable,
  WriteColumn,
} from "@handijitcom/data";

import { writeZip } from "./zip";

const NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_REL =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_PKG_REL =
  "http://schemas.openxmlformats.org/package/2006/relationships";
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const DAY_MS = 86_400_000;
const EPOCH_1900 = Date.UTC(1899, 11, 30);
const FIRST_SERIAL_DATE = Date.UTC(1900, 0, 1);
const LEAP_BUG_DATE = Date.UTC(1900, 2, 1);
const MAX_SHEET_NAME = 31;
const MIN_WIDTH = 8;
const MAX_WIDTH = 60;
const WIDTH_SAMPLE = 1000;
const APPLICATION = "Han Dijit";
/** The rows Excel's sheet holds, its heading among them. */
const MAX_SHEET_ROWS = 1_048_576;
/** How many pieces of XML become bytes at once: one string holds at most some 500 MB. */
const BYTES_EVERY = 20_000;

/** Style indexes into `cellXfs` of the generated styles.xml. */
const STYLE = {
  plain: 0,
  header: 1,
  integer: 2,
  number: 3,
  money: 4,
  percent: 5,
  date: 6,
  datetime: 7,
  text: 8,
} as const;

const KIND_STYLE: Record<ColumnKind, number> = {
  text: STYLE.text,
  number: STYLE.number,
  integer: STYLE.integer,
  money: STYLE.money,
  percent: STYLE.percent,
  date: STYLE.date,
  datetime: STYLE.datetime,
};

const isXmlChar = (code: number): boolean =>
  code === 0x9 ||
  code === 0xa ||
  code === 0xd ||
  (code >= 0x20 && code !== 0xfffe && code !== 0xffff);

/** Drops characters XML 1.0 cannot carry (controls, lone surrogates); clean text is untouched. */
export const stripInvalidXml = (text: string): string => {
  let out: string[] | null = null;
  let last = 0;
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    let valid = isXmlChar(code);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = text.charCodeAt(at + 1);
      valid = low >= 0xdc00 && low <= 0xdfff;
      if (valid) at += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) valid = false;
    if (!valid) {
      out ??= [];
      out.push(text.slice(last, at));
      last = at + 1;
    }
  }
  return out === null ? text : out.join("") + text.slice(last);
};

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "\r": "_x000D_",
};

/** Escapes an attribute value (or text that Excel does not `_xHHHH_`-decode). */
export const escapeAttr = (text: string): string =>
  stripInvalidXml(text).replace(/[&<>"]/g, (char) => ESCAPES[char] as string);

/**
 * Escapes cell text. A carriage return and a literal `_xHHHH_` go through Excel's own
 * escape, since XML would normalise the one and Excel would decode the other.
 */
export const escapeText = (text: string): string =>
  stripInvalidXml(text)
    .replace(/_(x[0-9A-Fa-f]{4}_)/g, "_x005F_$1")
    .replace(/[&<>"\r]/g, (char) => ESCAPES[char] as string);

/** A date as an Excel 1900-system serial, read as UTC so no time zone shifts it. */
export const dateToSerial = (date: Date): number => {
  const ms = date.getTime();
  // Before March 1900 Excel counts a 29 February that never was.
  const serial = (ms - EPOCH_1900) / DAY_MS;
  return ms < LEAP_BUG_DATE ? serial - 1 : serial;
};

const pad = (value: number): string => String(value).padStart(2, "0");

/** `dd.MM.yyyy`, or `dd.MM.yyyy HH:mm` with the time, in UTC like every date here. */
export const formatDate = (date: Date, withTime: boolean): string => {
  const day = `${pad(date.getUTCDate())}.${pad(date.getUTCMonth() + 1)}.${date.getUTCFullYear()}`;
  return withTime
    ? `${day} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
    : day;
};

/** Whether a date carries a time of day worth showing. */
export const hasTime = (date: Date): boolean => date.getTime() % DAY_MS !== 0;

/** `A`, `B`, ..., `Z`, `AA`, ... for a zero-based column index. */
export const columnLetters = (index: number): string => {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
};

const FORBIDDEN_NAME = /[[\]:*?/\\]/g;

/** The name of a sheet whose own name is empty, by its position from 1: `Sayfa1`, `Sayfa2`… */
const defaultSheetName = (position: number): string => `Sayfa${position}`;

/**
 * Sheet names Excel accepts: at most 31 characters, none of `[]:*?/\`, not starting or ending
 * with an apostrophe, not "History", and unique regardless of case. A name left empty becomes
 * `fallbackName(position)`.
 */
export const sanitizeSheetNames = (
  names: readonly string[],
  fallbackName: (position: number) => string = defaultSheetName
): string[] => {
  const used = new Set<string>();
  return names.map((raw, index) => {
    let base = stripInvalidXml(raw)
      .replace(FORBIDDEN_NAME, "_")
      .trim()
      .replace(/^'+|'+$/g, "");
    if (base === "") base = fallbackName(index + 1);
    if (base.toLowerCase() === "history") base = `${base}_`;
    const cut = (text: string, room: number): string =>
      Array.from(text).slice(0, room).join("");
    let name = cut(base, MAX_SHEET_NAME);
    for (let n = 2; used.has(name.toLowerCase()); n += 1) {
      const suffix = ` (${n})`;
      name = cut(base, MAX_SHEET_NAME - suffix.length) + suffix;
    }
    used.add(name.toLowerCase());
    return name;
  });
};

/** The shared string table, deduplicated as it fills. */
class SharedStrings {
  private readonly index = new Map<string, number>();
  readonly list: string[] = [];
  count = 0;

  add(text: string): number {
    this.count += 1;
    let at = this.index.get(text);
    if (at === undefined) {
      at = this.list.length;
      this.index.set(text, at);
      this.list.push(text);
    }
    return at;
  }
}

/** Kinds whose cells hold numbers; CSV leaves number-like text in them unguarded. */
export const NUMERIC_KINDS = new Set<ColumnKind | undefined>([
  "number",
  "integer",
  "money",
  "percent",
]);

/** Text as a column of the given kind shows it, used for `text` columns and width estimates. */
const displayText = (
  value: CellValue,
  kind: ColumnKind | undefined
): string => {
  if (value instanceof Date) {
    return formatDate(
      value,
      kind === "datetime" || (kind !== "date" && hasTime(value))
    );
  }
  return String(value);
};

const stringCell = (
  ref: string,
  text: string,
  style: number,
  shared: SharedStrings
): string =>
  `<c r="${ref}" t="s"${style === 0 ? "" : ` s="${style}"`}><v>${shared.add(text)}</v></c>`;

const numberCell = (ref: string, value: number, style: number): string =>
  `<c r="${ref}"${style === 0 ? "" : ` s="${style}"`}><v>${value}</v></c>`;

const dateStyle = (value: Date, kind: ColumnKind | undefined): number => {
  if (kind === "date" || kind === "datetime") return KIND_STYLE[kind];
  return hasTime(value) ? STYLE.datetime : STYLE.date;
};

/** XML pieces as one part's bytes, turned to bytes in turns so that no string grows with the list. */
const xmlBytes = (pieces: readonly string[]): Buffer => {
  const chunks: Buffer[] = [];
  for (let at = 0; at < pieces.length; at += BYTES_EVERY)
    chunks.push(
      Buffer.from(pieces.slice(at, at + BYTES_EVERY).join(""), "utf8")
    );
  return Buffer.concat(chunks);
};

/** One cell's XML, or '' for an empty cell (which is simply not written). */
const cellXml = (
  ref: string,
  value: CellValue,
  kind: ColumnKind | undefined,
  shared: SharedStrings
): string => {
  if (value === null || value === "") return "";
  // An invalid date or a number that is no amount has nothing to show, whatever the column.
  if (value instanceof Date && Number.isNaN(value.getTime())) return "";
  if (typeof value === "number" && !Number.isFinite(value)) return "";
  if (kind === "text")
    return stringCell(ref, displayText(value, kind), STYLE.text, shared);
  if (typeof value === "string") return stringCell(ref, value, 0, shared);
  if (typeof value === "boolean")
    return `<c r="${ref}" t="b"><v>${value ? 1 : 0}</v></c>`;
  if (value instanceof Date) {
    if (value.getTime() < FIRST_SERIAL_DATE) {
      return stringCell(ref, displayText(value, kind), 0, shared);
    }
    return numberCell(ref, dateToSerial(value), dateStyle(value, kind));
  }
  return numberCell(ref, value, kind === undefined ? 0 : KIND_STYLE[kind]);
};

/** Characters a column needs: the given width, or the longest sampled value, capped. */
const columnWidth = (
  column: WriteColumn,
  index: number,
  rows: CellValue[][]
): number => {
  // A width that is not a number (NaN) falls back to the estimate, as if none were given.
  if (column.width !== undefined && !Number.isNaN(column.width))
    return Math.min(Math.max(column.width, 1), 255);
  let longest = column.header.length + 2;
  const sample = Math.min(rows.length, WIDTH_SAMPLE);
  for (let row = 0; row < sample; row += 1) {
    const value = rows[row]?.[index] ?? null;
    if (value === null) continue;
    const text = displayText(value, column.kind);
    const grouping =
      typeof value === "number" ? Math.floor(text.length / 3) : 0;
    longest = Math.max(longest, text.length + grouping);
  }
  return Math.min(Math.max(longest + 1, MIN_WIDTH), MAX_WIDTH);
};

const headerRow = (
  columns: WriteColumn[],
  letters: string[],
  shared: SharedStrings
): string => {
  const cells = columns.map((column, index) =>
    column.header === ""
      ? ""
      : stringCell(
          `${letters[index] as string}1`,
          column.header,
          STYLE.header,
          shared
        )
  );
  return `<row r="1">${cells.join("")}</row>`;
};

/** The worksheet part: frozen header, autofilter, widths, then the data rows. */
const worksheetXml = (
  sheet: DataTable,
  shared: SharedStrings,
  selected: boolean
): { xml: Buffer; range: string | null } => {
  const { columns, rows } = sheet;
  const width = rows.reduce(
    (most, row) => Math.max(most, row.length),
    columns.length
  );
  const letters = Array.from({ length: width }, (_, index) =>
    columnLetters(index)
  );
  const hasHeader = columns.length > 0;
  const offset = hasHeader ? 2 : 1;
  const lastRow = rows.length + offset - 1;
  const range =
    width > 0 && lastRow > 0
      ? `A1:${letters[width - 1] as string}${lastRow}`
      : null;
  const parts: string[] = [
    XML_HEAD,
    `<worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">`,
  ];
  parts.push(`<dimension ref="${range ?? "A1"}"/>`);
  parts.push(
    `<sheetViews><sheetView workbookViewId="0"${selected ? ' tabSelected="1"' : ""}>`
  );
  if (hasHeader) {
    parts.push(
      '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>',
      '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>'
    );
  }
  parts.push('</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/>');
  if (hasHeader) {
    parts.push("<cols>");
    columns.forEach((column, index) => {
      const n = index + 1;
      const chars = columnWidth(column, index, rows);
      parts.push(
        `<col min="${n}" max="${n}" width="${chars}" customWidth="1"/>`
      );
    });
    parts.push("</cols>");
  }
  parts.push("<sheetData>");
  if (hasHeader) parts.push(headerRow(columns, letters, shared));
  rows.forEach((row, rowIndex) => {
    const number = rowIndex + offset;
    let cells = "";
    for (let index = 0; index < row.length; index += 1) {
      const ref = `${letters[index] as string}${number}`;
      cells += cellXml(ref, row[index] ?? null, columns[index]?.kind, shared);
    }
    if (cells !== "") parts.push(`<row r="${number}">${cells}</row>`);
  });
  parts.push("</sheetData>");
  const filter = hasHeader && range !== null ? range : null;
  if (filter !== null) parts.push(`<autoFilter ref="${filter}"/>`);
  parts.push("</worksheet>");
  return { xml: xmlBytes(parts), range: filter };
};

const sharedStringsXml = (shared: SharedStrings): Buffer => {
  const items = shared.list.map((text) => {
    const escaped = escapeText(text);
    const space = /^\s|\s$/.test(text) ? ' xml:space="preserve"' : "";
    return `<si><t${space}>${escaped}</t></si>`;
  });
  return xmlBytes([
    `${XML_HEAD}<sst xmlns="${NS_MAIN}" count="${shared.count}" uniqueCount="${shared.list.length}">`,
    ...items,
    "</sst>",
  ]);
};

const STYLES_XML = `${XML_HEAD}<styleSheet xmlns="${NS_MAIN}">\
<numFmts count="3">\
<numFmt numFmtId="164" formatCode="#,##0.###"/>\
<numFmt numFmtId="165" formatCode="dd.mm.yyyy"/>\
<numFmt numFmtId="166" formatCode="dd.mm.yyyy hh:mm"/>\
</numFmts>\
<fonts count="2">\
<font><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font>\
<font><b/><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font>\
</fonts>\
<fills count="3">\
<fill><patternFill patternType="none"/></fill>\
<fill><patternFill patternType="gray125"/></fill>\
<fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF5"/><bgColor indexed="64"/></patternFill></fill>\
</fills>\
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>\
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>\
<cellXfs count="9">\
<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>\
<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>\
<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>\
<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>\
<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>\
<xf numFmtId="10" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>\
<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>\
<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>\
<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>\
</cellXfs>\
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>\
<dxfs count="0"/><tableStyles count="0" defaultTableStyle="TableStyleMedium2" defaultPivotStyle="PivotStyleLight16"/>\
</styleSheet>`;

const absoluteRange = (range: string): string =>
  range.replace(/([A-Z]+)(\d+)/g, "$$$1$$$2");

const workbookXml = (names: string[], filters: (string | null)[]): string => {
  const sheets = names.map(
    (name, index) =>
      `<sheet name="${escapeAttr(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`
  );
  const defined = filters.flatMap((range, index) => {
    if (range === null) return [];
    const quoted = `'${(names[index] as string).replace(/'/g, "''")}'`;
    return [
      `<definedName name="_xlnm._FilterDatabase" localSheetId="${index}" hidden="1">${escapeAttr(quoted)}!${absoluteRange(range)}</definedName>`,
    ];
  });
  return (
    `${XML_HEAD}<workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><workbookPr/>` +
    `<bookViews><workbookView activeTab="0"/></bookViews><sheets>${sheets.join("")}</sheets>` +
    (defined.length > 0
      ? `<definedNames>${defined.join("")}</definedNames>`
      : "") +
    "</workbook>"
  );
};

const workbookRelsXml = (count: number): string => {
  const rels = Array.from(
    { length: count },
    (_, index) =>
      `<Relationship Id="rId${index + 1}" Type="${NS_REL}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`
  );
  rels.push(
    `<Relationship Id="rId${count + 1}" Type="${NS_REL}/styles" Target="styles.xml"/>`,
    `<Relationship Id="rId${count + 2}" Type="${NS_REL}/sharedStrings" Target="sharedStrings.xml"/>`
  );
  return `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">${rels.join("")}</Relationships>`;
};

const contentTypesXml = (count: number): string => {
  const ct = "application/vnd.openxmlformats-officedocument";
  const sheets = Array.from(
    { length: count },
    (_, index) =>
      `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="${ct}.spreadsheetml.worksheet+xml"/>`
  );
  return (
    `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="${ct.replace("-officedocument", "-package")}.relationships+xml"/>` +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    `<Override PartName="/xl/workbook.xml" ContentType="${ct}.spreadsheetml.sheet.main+xml"/>` +
    sheets.join("") +
    `<Override PartName="/xl/styles.xml" ContentType="${ct}.spreadsheetml.styles+xml"/>` +
    `<Override PartName="/xl/sharedStrings.xml" ContentType="${ct}.spreadsheetml.sharedStrings+xml"/>` +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    `<Override PartName="/docProps/app.xml" ContentType="${ct}.extended-properties+xml"/>` +
    "</Types>"
  );
};

const ROOT_RELS = `${XML_HEAD}<Relationships xmlns="${NS_PKG_REL}">\
<Relationship Id="rId1" Type="${NS_REL}/officeDocument" Target="xl/workbook.xml"/>\
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>\
<Relationship Id="rId3" Type="${NS_REL}/extended-properties" Target="docProps/app.xml"/>\
</Relationships>`;

const appXml = (names: string[]): string =>
  `${XML_HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ` +
  'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
  `<Application>${APPLICATION}</Application><DocSecurity>0</DocSecurity><ScaleCrop>false</ScaleCrop>` +
  '<HeadingPairs><vt:vector size="2" baseType="variant"><vt:variant><vt:lpstr>Worksheets</vt:lpstr></vt:variant>' +
  `<vt:variant><vt:i4>${names.length}</vt:i4></vt:variant></vt:vector></HeadingPairs>` +
  `<TitlesOfParts><vt:vector size="${names.length}" baseType="lpstr">` +
  names.map((name) => `<vt:lpstr>${escapeAttr(name)}</vt:lpstr>`).join("") +
  "</vt:vector></TitlesOfParts></Properties>";

const coreXml = (now: Date): string => {
  const stamp = `${now.toISOString().slice(0, 19)}Z`;
  return (
    `${XML_HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    `<dc:creator>${APPLICATION}</dc:creator>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${stamp}</dcterms:created>` +
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${stamp}</dcterms:modified>` +
    "</cp:coreProperties>"
  );
};

/** A table longer than a sheet goes on in the next one, under the same headings: nothing is cut. */
const continued = (sheet: DataTable, sheetRows: number): DataTable[] => {
  const room = sheetRows - (sheet.columns.length > 0 ? 1 : 0);
  if (sheet.rows.length <= room) return [sheet];
  const sheets: DataTable[] = [];
  for (let at = 0; at < sheet.rows.length; at += room)
    sheets.push({ ...sheet, rows: sheet.rows.slice(at, at + room) });
  return sheets;
};

/**
 * Builds a complete xlsx package; an empty list still yields one empty sheet, since Excel
 * refuses a workbook without one. A sheet whose name is empty is named `fallbackName(position)`
 * (`Sayfa1` by default). A table of more rows than a sheet holds goes on in `<name> (2)`.
 */
export const buildXlsx = (
  input: readonly DataTable[],
  now: Date = new Date(),
  fallbackName: (position: number) => string = defaultSheetName,
  sheetRows: number = MAX_SHEET_ROWS
): Uint8Array => {
  const sheets: readonly DataTable[] =
    input.length > 0
      ? input.flatMap((sheet) => continued(sheet, sheetRows))
      : [{ name: "", columns: [], rows: [] }];
  const names = sanitizeSheetNames(
    sheets.map((sheet) => sheet.name),
    fallbackName
  );
  const shared = new SharedStrings();
  const parts = sheets.map((sheet, index) =>
    worksheetXml(sheet, shared, index === 0)
  );
  const text = (name: string, xml: string) => ({
    name,
    data: Buffer.from(xml, "utf8"),
  });
  return writeZip(
    [
      text("[Content_Types].xml", contentTypesXml(sheets.length)),
      text("_rels/.rels", ROOT_RELS),
      text("docProps/app.xml", appXml(names)),
      text("docProps/core.xml", coreXml(now)),
      text(
        "xl/workbook.xml",
        workbookXml(
          names,
          parts.map((part) => part.range)
        )
      ),
      text("xl/_rels/workbook.xml.rels", workbookRelsXml(sheets.length)),
      text("xl/styles.xml", STYLES_XML),
      { name: "xl/sharedStrings.xml", data: sharedStringsXml(shared) },
      ...parts.map((part, index) => ({
        name: `xl/worksheets/sheet${index + 1}.xml`,
        data: part.xml,
      })),
    ],
    now
  );
};
