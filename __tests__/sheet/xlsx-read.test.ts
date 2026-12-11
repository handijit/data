import { Buffer } from "node:buffer";

import { describe, expect, test } from "vitest";

import { readXlsx, serialToDate, SheetError, writeZip } from "../../lib/sheet";
import {
  decodeEntities,
  decodeText,
  isDateFormat,
  parseAttrs,
  parseDateStyles,
  parseRef,
  parseSharedStrings,
  parseWorksheet,
  resolveTarget,
  scanXml,
} from "../../lib/sheet/xlsx-read";
import { rel, sheetXml, xlsxPackage } from "../support/sheet-xlsx";

const codeOf = (work: () => unknown): string | undefined => {
  try {
    work();
  } catch (error) {
    if (error instanceof SheetError) return `${error.code}: ${error.message}`;
    throw error;
  }
  return undefined;
};

const CONTEXT = {
  shared: ["sıfır", "bir"],
  dateStyles: [false, true],
  date1904: false,
  maxRows: 100,
};

/** The events a scan reports, as text. */
const events = (xml: string): string[] => {
  const seen: string[] = [];
  scanXml(
    xml,
    (name, attrs, end) => seen.push(`<${name}${attrs}|${end}`),
    (name, start) => seen.push(`</${name}|${start}`)
  );
  return seen;
};

describe("scanXml", () => {
  test("should report start tags with their attributes, end tags and self-closing tags", () => {
    expect(events("<a x=\"1\"><b/><c:d y='>'>t</c:d></a>")).toEqual([
      '<a x="1"|9',
      "<b|13",
      "</b|13",
      "<d y='>'|24",
      "</d|25",
      "</a|31",
    ]);
  });

  test("should skip declarations, comments, CDATA and doctypes", () => {
    expect(
      events(
        '<?xml version="1.0"?><!DOCTYPE x><!-- <a> --><r><![CDATA[<b>]]></r>'
      )
    ).toEqual(["<r|48", "</r|63"]);
  });

  test("should refuse unterminated markup", () => {
    expect(codeOf(() => events("<a"))).toBe("CORRUPT_FILE: unterminated tag");
    expect(codeOf(() => events('<a b="'))).toBe(
      "CORRUPT_FILE: unterminated tag"
    );
    expect(codeOf(() => events("<a></a"))).toBe(
      "CORRUPT_FILE: unterminated end tag"
    );
    expect(codeOf(() => events("<!-- x"))).toBe(
      "CORRUPT_FILE: unterminated <!--"
    );
    expect(codeOf(() => events("<![CDATA[ x"))).toBe(
      "CORRUPT_FILE: unterminated <![CDATA["
    );
    expect(codeOf(() => events("<?xml"))).toBe("CORRUPT_FILE: unterminated <?");
    expect(codeOf(() => events("<!DOCTYPE"))).toBe(
      "CORRUPT_FILE: unterminated <!"
    );
  });

  test("should report nothing for text without markup", () => {
    expect(events("plain")).toEqual([]);
  });
});

describe("decodeEntities and decodeText", () => {
  test("should decode named and numeric references and leave unknown ones", () => {
    expect(
      decodeEntities(
        "&lt;&gt;&amp;&quot;&apos;&#351;&#x15F;&#0;&#x110000;&nbsp;"
      )
    ).toBe("<>&\"'şş&#0;&#x110000;&nbsp;");
    expect(decodeEntities("no entity")).toBe("no entity");
  });

  test("should normalise line ends, keep CDATA and decode Excel's escapes", () => {
    expect(decodeText("a\r\nb\rc")).toBe("a\nb\nc");
    expect(decodeText("x_x000D_y _x005F_x0041_ _x00e7_")).toBe(
      "x\ry _x0041_ ç"
    );
    expect(decodeText("a&amp;<![CDATA[<&amp;>]]>b<![CDATA[]]>&lt;")).toBe(
      "a&<&amp;>b<"
    );
  });
});

describe("parseAttrs", () => {
  test("should read quoted values by local name, entity-decoded", () => {
    expect([
      ...parseAttrs(` r:id="rId1" name='A &amp; B' x = "1"`).entries(),
    ]).toEqual([
      ["id", "rId1"],
      ["name", "A & B"],
      ["x", "1"],
    ]);
  });
});

describe("resolveTarget", () => {
  test("should resolve relative, absolute, escaped and dotted targets", () => {
    expect(resolveTarget("xl/", "worksheets/sheet1.xml")).toBe(
      "xl/worksheets/sheet1.xml"
    );
    expect(resolveTarget("xl/", "/xl/sheet.xml")).toBe("xl/sheet.xml");
    expect(resolveTarget("xl/a/", "../b/./c.xml")).toBe("xl/b/c.xml");
    expect(resolveTarget("xl/", "sheet%201.xml")).toBe("xl/sheet 1.xml");
    expect(resolveTarget("xl/", "100%.xml")).toBe("xl/100%.xml");
    expect(resolveTarget("xl/", "a\\b.xml")).toBe("xl/a/b.xml");
  });
});

describe("parseSharedStrings", () => {
  test("should join rich text runs and leave out phonetic hints", () => {
    expect(
      parseSharedStrings(
        '<sst><si><t>düz</t></si><si><r><t>zen</t></r><r><t xml:space="preserve"> gin</t></r><rPh><t>x</t></rPh></si><si/><si><t>a&amp;b</t></si></sst>'
      )
    ).toEqual(["düz", "zen gin", "", "a&b"]);
  });
});

describe("isDateFormat", () => {
  test("should tell dates and times from numbers", () => {
    expect(isDateFormat("dd.mm.yyyy")).toBe(true);
    expect(isDateFormat("[$-41F]d mmmm yyyy")).toBe(true);
    expect(isDateFormat("hh:mm:ss")).toBe(true);
    expect(isDateFormat("[h]:mm")).toBe(false);
    expect(isDateFormat("[Red]#,##0.00")).toBe(false);
    expect(isDateFormat('#,##0 "days"')).toBe(false);
    expect(isDateFormat("0\\d")).toBe(false);
    expect(isDateFormat("_d0*s")).toBe(false);
    expect(isDateFormat("General")).toBe(false);
    expect(isDateFormat("0.00;dd")).toBe(false);
  });
});

describe("parseDateStyles", () => {
  test("should mark built-in and custom date formats of the cell styles", () => {
    expect(
      parseDateStyles(
        '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="dd.mm.yyyy"/><numFmt numFmtId="165" formatCode="0.00"/><numFmt numFmtId="166"/></numFmts>' +
          '<cellStyleXfs><xf numFmtId="14"/></cellStyleXfs>' +
          '<cellXfs><xf numFmtId="0"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/><xf/><xf numFmtId="166"/></cellXfs>' +
          '<dxfs><xf numFmtId="14"/></dxfs></styleSheet>'
      )
    ).toEqual([false, true, true, false, false, false]);
  });
});

describe("serialToDate", () => {
  test("should read the 1900 system with its leap-year bug", () => {
    expect(serialToDate(1, false).toISOString()).toBe(
      "1900-01-01T00:00:00.000Z"
    );
    expect(serialToDate(59, false).toISOString()).toBe(
      "1900-02-28T00:00:00.000Z"
    );
    expect(serialToDate(61, false).toISOString()).toBe(
      "1900-03-01T00:00:00.000Z"
    );
    expect(serialToDate(0, false).toISOString()).toBe(
      "1899-12-30T00:00:00.000Z"
    );
    expect(serialToDate(46024.5, false).toISOString()).toBe(
      "2026-01-02T12:00:00.000Z"
    );
  });

  test("should read the 1904 system", () => {
    expect(serialToDate(0, true).toISOString()).toBe(
      "1904-01-01T00:00:00.000Z"
    );
    expect(serialToDate(1.25, true).toISOString()).toBe(
      "1904-01-02T06:00:00.000Z"
    );
  });
});

describe("parseRef", () => {
  test("should read column and row, zero-based, either case", () => {
    expect(parseRef("A1")).toEqual({ column: 0, row: 0 });
    expect(parseRef("ab12")).toEqual({ column: 27, row: 11 });
    expect(parseRef("$C$3")).toEqual({ column: 2, row: 2 });
    expect(parseRef("D")).toEqual({ column: 3, row: -1 });
    expect(parseRef("7")).toEqual({ column: -1, row: 6 });
  });
});

describe("parseWorksheet", () => {
  const read = (data: string, context = CONTEXT) =>
    parseWorksheet(sheetXml(data, '<cols><col min="1"/></cols>'), context);

  test("should read every cell type", () => {
    const rows = read(
      '<row r="1">' +
        '<c r="A1" t="s"><v>1</v></c>' +
        '<c r="B1" t="s"><v>9</v></c>' +
        '<c r="C1" t="s"/>' +
        '<c r="D1" t="str"><v>a&amp;b</v></c>' +
        '<c r="E1" t="str"><is><t>inline</t></is></c>' +
        '<c r="F1" t="inlineStr"><is><t>x</t><rPh><t>y</t></rPh></is></c>' +
        '<c r="G1" t="inlineStr"><v>v</v></c>' +
        '<c r="H1" t="inlineStr"/>' +
        '<c r="I1" t="b"><v>1</v></c>' +
        '<c r="J1" t="b"><v> TRUE </v></c>' +
        '<c r="K1" t="b"><v>0</v></c>' +
        '<c r="L1" t="b"/>' +
        '<c r="M1" t="e"><v>#DIV/0!</v></c>' +
        "</row>"
    );
    expect(rows).toEqual([
      ["bir", null, null, "a&b", "inline", "x", "v", null, true, true, false],
    ]);
  });

  test("should read ISO and numeric cells, dates by style", () => {
    const rows = read(
      '<row r="1">' +
        '<c r="A1" t="d"><v>2026-01-02T03:04:05</v></c>' +
        '<c r="B1" t="d"><v>2026-01-02T03:04:05+03:00</v></c>' +
        '<c r="C1" t="d"><v>not a date</v></c>' +
        '<c r="D1" t="d"/>' +
        '<c r="E1"><v>1.5</v></c>' +
        '<c r="F1" s="1"><v>46024</v></c>' +
        '<c r="G1" s="1"><v>-1</v></c>' +
        '<c r="H1" s="1"><v>1e12</v></c>' +
        '<c r="I1"><v> </v></c>' +
        '<c r="J1"><v>abc</v></c>' +
        '<c r="K1" t="n"><is><t>txt</t></is></c>' +
        '<c r="L1"><f>1+1</f></c>' +
        "</row>"
    );
    expect(rows[0]).toEqual([
      new Date("2026-01-02T03:04:05Z"),
      new Date("2026-01-02T00:04:05Z"),
      "not a date",
      null,
      1.5,
      new Date("2026-01-02T00:00:00Z"),
      -1,
      1e12,
      null,
      "abc",
      "txt",
    ]);
  });

  test("should place cells by reference, by position without one, and skip holes", () => {
    const rows = read(
      '<row r="2"><c r="C2"><v>1</v></c><c><v>2</v></c></row>' +
        '<row><c><v>3</v></c><c r="B"><v>4</v></c></row>' +
        '<row r="x"><c r="7"><v>5</v></c></row>' +
        '<row r="6"><c r="A9"><v>6</v></c></row>'
    );
    expect(rows[0]).toBeUndefined();
    expect(rows[1]).toEqual([null, null, 1, 2]);
    expect(rows[2]).toEqual([3, 4]);
    // A reference with only a row keeps the position's column and takes its own row.
    expect(rows[3]).toBeUndefined();
    expect(rows[6]).toEqual([5]);
    expect(rows[8]).toEqual([6]);
    expect(rows).toHaveLength(9);
  });

  test("should drop empty values, cells before any row and columns past XFD", () => {
    const rows = read(
      '<row r="1"><c r="A1" t="str"><v></v></c><c r="XFE1"><v>1</v></c><c r="B1"><v/></c></row>'
    );
    expect(rows).toEqual([]);
    expect(
      parseWorksheet(sheetXml('<c><v>1</v></c><row r="1"/>'), CONTEXT)
    ).toEqual([]);
  });

  test("should ignore cells outside sheetData", () => {
    expect(
      parseWorksheet(
        '<worksheet><c r="A1"><v>1</v></c><sheetData><row r="1"><c r="A1"><v>2</v></c></row></sheetData><c r="A1"><v>3</v></c></worksheet>',
        CONTEXT
      )
    ).toEqual([[2]]);
  });

  test("should refuse a row past the limit", () => {
    expect(
      codeOf(() =>
        read('<row r="3"><c r="A3"><v>1</v></c></row>', {
          ...CONTEXT,
          maxRows: 2,
        })
      )
    ).toBe("TOO_LARGE: too many rows");
  });
});

describe("readXlsx", () => {
  test("should read sheets in workbook order with shared strings, styles and the 1904 system", () => {
    const bytes = xlsxPackage({
      sheets:
        '<sheet name="İkinci" r:id="rId2"/><sheet name="Grafik" r:id="rId3"/><sheet name="Birinci" r:id="rId1"/>',
      workbookPr: '<workbookPr date1904="true"/>',
      workbookRels: `<Relationships>${rel("rId1", "worksheet", "worksheets/sheet1.xml")}${rel("rId2", "worksheet", "/xl/worksheets/sheet2.xml")}${rel("rId3", "chartsheet", "chartsheets/sheet1.xml")}${rel("rId4", "hyperlink", "http://x")}<Relationship Id="rId5" Type="x" Target="http://e" TargetMode="External"/><Relationship Id="rId6"/><Relationship Target="unnamed.xml"/>${rel("rId7", "sharedStrings", "strings.xml")}${rel("rId8", "styles", "theme.xml")}</Relationships>`,
      worksheets: {
        "xl/worksheets/sheet1.xml": sheetXml(
          '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" s="1"><v>1</v></c></row>'
        ),
        "xl/worksheets/sheet2.xml": sheetXml(
          '<row r="1"><c r="A1"><v>2</v></c></row>'
        ),
      },
      extra: {
        "xl/strings.xml": "<sst><si><t>ilk</t></si></sst>",
        "xl/theme.xml":
          '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
      },
    });
    expect(readXlsx(bytes, 100)).toEqual([
      { name: "İkinci", rows: [[2]] },
      {
        name: "Birinci",
        rows: [["ilk", new Date("1904-01-02T00:00:00Z")]],
      },
    ]);
  });

  test("should find default parts by name, case-insensitively, without relationships", () => {
    const bytes = xlsxPackage({
      rootRels: null,
      workbookRels: `<Relationships>${rel("rId1", "worksheet", "worksheets/sheet1.xml")}</Relationships>`,
      workbookPr: '<workbookPr date1904="1"/>',
      worksheets: {
        "XL/Worksheets/Sheet1.xml": sheetXml(
          '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" s="1"><v>0</v></c></row>'
        ),
      },
      sharedStrings: "<sst><si><t>varsayılan</t></si></sst>",
      styles:
        '<styleSheet><cellXfs><xf/><xf numFmtId="22"/></cellXfs></styleSheet>',
    });
    expect(readXlsx(bytes, 100)).toEqual([
      {
        name: "Sheet1",
        rows: [["varsayılan", new Date("1904-01-01T00:00:00Z")]],
      },
    ]);
  });

  test("should read parts saved with a byte order mark, UTF-16 included", () => {
    const utf16 = (text: string, bigEndian: boolean): Uint8Array => {
      const le = Buffer.from(text, "utf16le");
      return Uint8Array.from([
        ...(bigEndian ? [0xfe, 0xff] : [0xff, 0xfe]),
        ...(bigEndian ? Buffer.from(le).swap16() : le),
        ...(bigEndian ? [0x00] : []),
      ]);
    };
    const bytes = writeZip([
      {
        name: "xl/workbook.xml",
        data: Buffer.from(
          '\ufeff<workbook><sheets><sheet name="A" r:id="rId1"/><sheet name="B" r:id="rId2"/></sheets></workbook>'
        ),
      },
      {
        name: "xl/_rels/workbook.xml.rels",
        data: Buffer.from(
          `<Relationships>${rel("rId1", "worksheet", "s1.xml")}${rel("rId2", "worksheet", "s2.xml")}</Relationships>`
        ),
      },
      {
        name: "xl/s1.xml",
        data: utf16(sheetXml('<row r="1"><c><v>1</v></c></row>'), false),
      },
      {
        name: "xl/s2.xml",
        data: utf16(sheetXml('<row r="1"><c><v>2</v></c></row>'), true),
      },
    ]);
    expect(readXlsx(bytes, 10)).toEqual([
      { name: "A", rows: [[1]] },
      { name: "B", rows: [[2]] },
    ]);
  });

  test("should read a sheet without a name or relationship id as missing", () => {
    expect(
      codeOf(() => readXlsx(xlsxPackage({ sheets: "<sheet/>" }), 10))
    ).toBe("CORRUPT_FILE: worksheet  is missing");
    expect(
      codeOf(() =>
        readXlsx(
          xlsxPackage({
            sheets: '<sheet name="Gone" r:id="rId1"/>',
            worksheets: {},
          }),
          10
        )
      )
    ).toBe("CORRUPT_FILE: worksheet Gone is missing");
  });

  test("should refuse a package without a workbook, or of another format", () => {
    const only = (name: string): Uint8Array =>
      writeZip([{ name, data: Buffer.from("x") }]);
    expect(codeOf(() => readXlsx(only("readme.txt"), 10))).toBe(
      "CORRUPT_FILE: workbook part is missing"
    );
    for (const name of [
      "xl/workbook.bin",
      "mimetype",
      "content.xml",
      "word/document.xml",
    ]) {
      expect(codeOf(() => readXlsx(only(name), 10))).toBe(
        "UNSUPPORTED_FORMAT: zip is not an xlsx workbook"
      );
    }
    // An xlsb names its binary workbook as the office document.
    const xlsb = writeZip([
      {
        name: "_rels/.rels",
        data: Buffer.from(
          `<Relationships>${rel("rId1", "officeDocument", "xl/workbook.bin")}</Relationships>`
        ),
      },
      { name: "xl/workbook.bin", data: Buffer.from("x") },
    ]);
    expect(codeOf(() => readXlsx(xlsb, 10))).toBe(
      "UNSUPPORTED_FORMAT: zip is not an xlsx workbook"
    );
  });

  test("should refuse parts that together declare more than the total limit", () => {
    const zip = Buffer.from(xlsxPackage());
    // Make the first directory entry declare 300 MB + 1 byte.
    const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt32LE(300 * 1024 * 1024 + 1, central + 24);
    expect(codeOf(() => readXlsx(zip, 10))).toMatch(
      /^TOO_LARGE: parts declare \d+ bytes$/
    );
  });

  test("should honour a workbook in another folder", () => {
    const bytes = xlsxPackage({
      workbookPath: "book/main.xml",
      rootRels: `<Relationships>${rel("rId1", "officeDocument", "book/main.xml")}</Relationships>`,
      worksheets: {
        "book/worksheets/sheet1.xml": sheetXml(
          '<row r="1"><c r="A1"><v>7</v></c></row>'
        ),
      },
    });
    expect(readXlsx(bytes, 10)).toEqual([{ name: "Sheet1", rows: [[7]] }]);
  });
});
