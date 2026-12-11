import { writeZip } from "../../lib/sheet/zip";

const NS_REL =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/** A worksheet part around the given `<sheetData>` content. */
export const sheetXml = (data: string, before = ""): string =>
  `<?xml version="1.0"?><worksheet xmlns="main">${before}<sheetData>${data}</sheetData></worksheet>`;

/** A relationship of a hand-written package. */
export const rel = (id: string, type: string, target: string): string =>
  `<Relationship Id="${id}" Type="${NS_REL}/${type}" Target="${target}"/>`;

/** Options of `xlsxPackage`; a part left out is not written. */
export type XlsxParts = {
  /** The `<sheet>` elements of the workbook; default one sheet `Sheet1` with `rId1`. */
  sheets?: string;
  /** Extra content of the workbook before `<sheets>` (a `workbookPr`). */
  workbookPr?: string;
  /** The workbook's relationships; default `rId1` → worksheets/sheet1.xml. */
  workbookRels?: string | null;
  /** The root relationships; default the officeDocument at xl/workbook.xml. */
  rootRels?: string | null;
  /** Where the workbook is; default `xl/workbook.xml`. */
  workbookPath?: string;
  /** Worksheets by path. */
  worksheets?: Record<string, string>;
  sharedStrings?: string;
  styles?: string;
  /** Any further parts by path. */
  extra?: Record<string, string>;
};

/** A minimal xlsx package with exactly the parts a test names. */
export const xlsxPackage = ({
  sheets = '<sheet name="Sheet1" sheetId="1" r:id="rId1"/>',
  workbookPr = "",
  workbookRels = `<Relationships>${rel("rId1", "worksheet", "worksheets/sheet1.xml")}</Relationships>`,
  rootRels = `<Relationships>${rel("rId1", "officeDocument", "xl/workbook.xml")}</Relationships>`,
  workbookPath = "xl/workbook.xml",
  worksheets = { "xl/worksheets/sheet1.xml": sheetXml("") },
  sharedStrings,
  styles,
  extra = {},
}: XlsxParts = {}): Uint8Array => {
  const dir = workbookPath.slice(0, workbookPath.lastIndexOf("/") + 1);
  const base = workbookPath.slice(workbookPath.lastIndexOf("/") + 1);
  const parts: Record<string, string> = {
    [workbookPath]: `<workbook xmlns:r="${NS_REL}">${workbookPr}<sheets>${sheets}</sheets></workbook>`,
    ...worksheets,
    ...extra,
  };
  if (rootRels !== null) parts["_rels/.rels"] = rootRels;
  if (workbookRels !== null) parts[`${dir}_rels/${base}.rels`] = workbookRels;
  if (sharedStrings !== undefined)
    parts[`${dir}sharedStrings.xml`] = sharedStrings;
  if (styles !== undefined) parts[`${dir}styles.xml`] = styles;
  return writeZip(
    Object.entries(parts).map(([name, text]) => ({
      name,
      data: new TextEncoder().encode(text),
    })),
    new Date(2026, 0, 1)
  );
};
