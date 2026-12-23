import { describe, expect, test } from "vitest";

import type { CellValue, DataTable } from "../../lib/index";
import {
  buildXlsx,
  dateToSerial,
  escapeAttr,
  escapeText,
  extractZip,
  listZip,
  readSpreadsheet,
  sanitizeSheetNames,
  serialToDate,
  stripInvalidXml,
} from "../../lib/sheet";
import type { ZipEntry } from "../../lib/sheet";
import {
  columnLetters,
  formatDate,
  hasTime,
  NUMERIC_KINDS,
} from "../../lib/sheet/xlsx-write";

const NOW = new Date(Date.UTC(2026, 10, 12, 10, 0, 0));

/** Every part of a package as text. */
const partsOf = (zip: Uint8Array): Record<string, string> => {
  const entries = listZip(zip);
  return Object.fromEntries(
    [...entries].map(([name, entry]) => [
      name,
      extractZip(zip, entry as ZipEntry).toString("utf8"),
    ])
  );
};

/** The sheets of a written workbook as the reader gives them back. */
const readBack = (zip: Uint8Array): { name: string; rows: CellValue[][] }[] => {
  const result = readSpreadsheet(zip, "out.xlsx");
  if (!result.ok) throw new Error(result.message);
  return result.sheets;
};

describe("stripInvalidXml", () => {
  test("should keep clean text as the same string", () => {
    const clean = "Şişe\tA\r\n😀";
    expect(stripInvalidXml(clean)).toBe(clean);
  });

  test("should drop controls, U+FFFE/U+FFFF and lone surrogates", () => {
    expect(
      stripInvalidXml("a\u0000b\u0008c\u001fd￾e￿ f\ud800g\udc00h😀\ud83d")
    ).toBe("abcde fgh😀");
  });
});

describe("escapeAttr and escapeText", () => {
  test("should escape markup characters in attributes", () => {
    expect(escapeAttr(`a&b<c>d"e'\u0001`)).toBe("a&amp;b&lt;c&gt;d&quot;e'");
  });

  test("should escape cell text, carriage returns and literal _xHHHH_", () => {
    expect(escapeText('a&<>"\rb _x0041_ _xZZZZ_')).toBe(
      "a&amp;&lt;&gt;&quot;_x000D_b _x005F_x0041_ _xZZZZ_"
    );
  });
});

describe("dateToSerial", () => {
  test("should count days from the 1900 system, minus the phantom 29 February", () => {
    expect(dateToSerial(new Date(Date.UTC(1900, 0, 1)))).toBe(1);
    expect(dateToSerial(new Date(Date.UTC(1900, 1, 28)))).toBe(59);
    expect(dateToSerial(new Date(Date.UTC(1900, 2, 1)))).toBe(61);
    expect(dateToSerial(new Date(Date.UTC(2026, 10, 12, 12)))).toBe(46338.5);
  });

  test("should round-trip with serialToDate", () => {
    for (const ms of [
      Date.UTC(1900, 0, 1),
      Date.UTC(1900, 1, 28),
      Date.UTC(1900, 2, 1),
      Date.UTC(1999, 11, 31, 23, 59),
      Date.UTC(2026, 10, 12, 9, 30),
    ]) {
      expect(serialToDate(dateToSerial(new Date(ms)), false).getTime()).toBe(
        ms
      );
    }
  });
});

describe("formatDate, hasTime, columnLetters, NUMERIC_KINDS", () => {
  test("should format in UTC with and without the time", () => {
    const at = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(formatDate(at, false)).toBe("02.01.2026");
    expect(formatDate(at, true)).toBe("02.01.2026 03:04");
    expect(hasTime(at)).toBe(true);
    expect(hasTime(new Date(Date.UTC(2026, 0, 2)))).toBe(false);
    expect(hasTime(new Date(Date.UTC(1960, 0, 2)))).toBe(false);
  });

  test("should name columns like Excel", () => {
    expect([0, 25, 26, 27, 51, 52, 701, 702, 16383].map(columnLetters)).toEqual(
      ["A", "Z", "AA", "AB", "AZ", "BA", "ZZ", "AAA", "XFD"]
    );
  });

  test("should list the numeric kinds", () => {
    expect([...NUMERIC_KINDS]).toEqual([
      "number",
      "integer",
      "money",
      "percent",
    ]);
  });
});

describe("sanitizeSheetNames", () => {
  test("should replace forbidden characters, trim apostrophes and spaces", () => {
    expect(
      sanitizeSheetNames(["a[b]c:d*e?f/g\\h", "  'Ad'  ", "'''", "\u0001"])
    ).toEqual(["a_b_c_d_e_f_g_h", "Ad", "Sayfa3", "Sayfa4"]);
  });

  test("should rename History and make names unique regardless of case", () => {
    expect(
      sanitizeSheetNames(["History", "Liste", "liste", "LISTE", ""])
    ).toEqual(["History_", "Liste", "liste (2)", "LISTE (3)", "Sayfa5"]);
  });

  test("should cut names to 31 characters, by code point, with room for a suffix", () => {
    const long = "Ç".repeat(40);
    const [first, second] = sanitizeSheetNames([long, long]);
    expect(Array.from(first as string)).toHaveLength(31);
    expect(second).toBe(`${"Ç".repeat(27)} (2)`);
    const emoji = "😀".repeat(40);
    expect(Array.from(sanitizeSheetNames([emoji])[0] as string)).toHaveLength(
      31
    );
  });

  test("should use the given name for an empty one", () => {
    expect(sanitizeSheetNames(["", "x"], (n) => `Sheet${n}`)).toEqual([
      "Sheet1",
      "x",
    ]);
  });
});

describe("buildXlsx", () => {
  test("should go on in the next sheet when a list is longer than one, and cut nothing", () => {
    const rows = Array.from({ length: 7 }, (_, at) => [`K${at + 1}`, at + 1]);
    const zip = (columns: DataTable["columns"]) =>
      buildXlsx(
        [
          { name: "Ürünler", columns, rows },
          { name: "Cariler", columns, rows: rows.slice(0, 3) },
        ],
        NOW,
        undefined,
        4
      );
    const sheets = (bytes: Uint8Array) => {
      const read = readSpreadsheet(bytes, { fileName: "a.xlsx" });
      if (!read.ok) throw new Error(read.error.code);
      return read.sheets.map(({ name, rows: cells }) => [
        name,
        cells.map(([first]) => first),
      ]);
    };
    expect(
      sheets(zip([{ header: "Kod" }, { header: "Adet", kind: "integer" }]))
    ).toEqual([
      ["Ürünler", ["Kod", "K1", "K2", "K3"]],
      ["Ürünler (2)", ["Kod", "K4", "K5", "K6"]],
      ["Ürünler (3)", ["Kod", "K7"]],
      ["Cariler", ["Kod", "K1", "K2", "K3"]],
    ]);
    expect(sheets(zip([]))).toEqual([
      ["Ürünler", ["K1", "K2", "K3", "K4"]],
      ["Ürünler (2)", ["K5", "K6", "K7"]],
      ["Cariler", ["K1", "K2", "K3"]],
    ]);
  });

  test("should write the package parts Excel needs", () => {
    const parts = partsOf(
      buildXlsx(
        [
          { name: "Ürünler", columns: [{ header: "Kod" }], rows: [["A1"]] },
          { name: "O'Brien", columns: [], rows: [] },
        ],
        NOW
      )
    );
    expect(Object.keys(parts)).toEqual([
      "[Content_Types].xml",
      "_rels/.rels",
      "docProps/app.xml",
      "docProps/core.xml",
      "xl/workbook.xml",
      "xl/_rels/workbook.xml.rels",
      "xl/styles.xml",
      "xl/sharedStrings.xml",
      "xl/worksheets/sheet1.xml",
      "xl/worksheets/sheet2.xml",
    ]);
    expect(parts["docProps/core.xml"]).toContain(
      '<dcterms:created xsi:type="dcterms:W3CDTF">2026-11-12T10:00:00Z</dcterms:created>'
    );
    expect(parts["docProps/app.xml"]).toContain(
      "<vt:lpstr>Ürünler</vt:lpstr><vt:lpstr>O'Brien</vt:lpstr>"
    );
    expect(parts["xl/workbook.xml"]).toContain(
      '<definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">\'Ürünler\'!$A$1:$A$2</definedName>'
    );
    expect(parts["[Content_Types].xml"]).toContain(
      '<Override PartName="/xl/worksheets/sheet2.xml"'
    );
    expect(parts["xl/worksheets/sheet1.xml"]).toContain('tabSelected="1"');
    expect(parts["xl/worksheets/sheet2.xml"]).not.toContain("tabSelected");
    expect(parts["xl/worksheets/sheet2.xml"]).toContain(
      '<dimension ref="A1"/>'
    );
  });

  test("should quote an apostrophe of a sheet name in its filter range", () => {
    const parts = partsOf(
      buildXlsx(
        [{ name: "O'Brien", columns: [{ header: "a" }], rows: [] }],
        NOW
      )
    );
    expect(parts["xl/workbook.xml"]).toContain("'O''Brien'!$A$1:$A$1");
  });

  test("should still write one empty sheet for no lists", () => {
    const zip = buildXlsx([], NOW);
    const parts = partsOf(zip);
    expect(parts["xl/workbook.xml"]).toContain('<sheet name="Sayfa1"');
    expect(parts["xl/workbook.xml"]).not.toContain("definedNames");
    expect(readBack(zip)).toEqual([{ name: "Sayfa1", rows: [] }]);
  });

  test("should name an empty sheet name by the fallback", () => {
    const zip = buildXlsx(
      [{ name: "", columns: [], rows: [["x"]] }],
      NOW,
      (n) => `List ${n}`
    );
    expect(readBack(zip)[0]?.name).toBe("List 1");
  });

  test("should round-trip every kind of value through the reader", () => {
    const table: DataTable = {
      name: "Liste",
      columns: [
        { header: "Ad" },
        { header: "Adet", kind: "integer" },
        { header: "Oran", kind: "percent" },
        { header: "Fiyat", kind: "money" },
        { header: "Miktar", kind: "number" },
        { header: "Gün", kind: "date" },
        { header: "An", kind: "datetime" },
        { header: "Kod", kind: "text" },
        { header: "Aktif" },
        { header: "" },
      ],
      rows: [
        [
          "Kalem",
          3,
          0.18,
          12.5,
          -0.25,
          new Date(Date.UTC(2026, 0, 2)),
          new Date(Date.UTC(2026, 0, 2, 3, 4)),
          "007",
          true,
          "x",
        ],
        [
          "  spaced  ",
          null,
          null,
          null,
          null,
          null,
          null,
          new Date(Date.UTC(2026, 0, 2)),
          false,
          null,
        ],
      ],
    };
    const [sheet] = readBack(buildXlsx([table], NOW));
    expect(sheet?.rows).toEqual([
      [
        "Ad",
        "Adet",
        "Oran",
        "Fiyat",
        "Miktar",
        "Gün",
        "An",
        "Kod",
        "Aktif",
        null,
      ],
      [
        "Kalem",
        3,
        0.18,
        12.5,
        -0.25,
        new Date(Date.UTC(2026, 0, 2)),
        new Date(Date.UTC(2026, 0, 2, 3, 4)),
        "007",
        true,
        "x",
      ],
      [
        "  spaced  ",
        null,
        null,
        null,
        null,
        null,
        null,
        "02.01.2026",
        false,
        null,
      ],
    ]);
  });

  test("should give a date without a column its style by whether it has a time", () => {
    const parts = partsOf(
      buildXlsx(
        [
          {
            name: "s",
            columns: [],
            rows: [
              [
                new Date(Date.UTC(2026, 0, 2)),
                new Date(Date.UTC(2026, 0, 2, 5)),
                new Date(Date.UTC(1899, 0, 1)),
                Number.NaN,
                Infinity,
                new Date(Number.NaN),
                "",
                42,
              ],
            ],
          },
        ],
        NOW
      )
    );
    const xml = parts["xl/worksheets/sheet1.xml"] as string;
    expect(xml).toContain('<c r="A1" s="6"><v>46024</v></c>');
    expect(xml).toContain('<c r="B1" s="7"><v>46024.208333333336</v></c>');
    // Before 1900 a date has no serial; it is written as its text.
    expect(xml).toContain('<c r="C1" t="s"><v>0</v></c>');
    expect(parts["xl/sharedStrings.xml"]).toContain("<t>01.01.1899</t>");
    expect(xml).not.toContain('r="D1"');
    expect(xml).toContain('<c r="H1"><v>42</v></c>');
    expect(xml).not.toContain('r="E1"');
    expect(xml).not.toContain('r="F1"');
    expect(xml).not.toContain('r="G1"');
    // No header: no frozen pane, no widths, no filter.
    expect(xml).not.toContain("<pane");
    expect(xml).not.toContain("<cols>");
    expect(xml).not.toContain("autoFilter");
    expect(xml).toContain('<dimension ref="A1:H1"/>');
  });

  test("should deduplicate shared strings and preserve edge spaces", () => {
    const parts = partsOf(
      buildXlsx(
        [
          {
            name: "s",
            columns: [{ header: "a" }],
            rows: [["a"], [" b"], ["c\r_x0041_&"]],
          },
        ],
        NOW
      )
    );
    expect(parts["xl/sharedStrings.xml"]).toContain(
      'count="4" uniqueCount="3"'
    );
    expect(parts["xl/sharedStrings.xml"]).toContain(
      '<si><t xml:space="preserve"> b</t></si>'
    );
    expect(parts["xl/sharedStrings.xml"]).toContain(
      "<si><t>c_x000D__x005F_x0041_&amp;</t></si>"
    );
  });

  test("should round-trip text Excel would otherwise change", () => {
    const zip = buildXlsx(
      [{ name: "s", columns: [], rows: [["a\r\nb", "_x0041_", "x\u0001y"]] }],
      NOW
    );
    expect(readBack(zip)[0]?.rows).toEqual([["a\r\nb", "_x0041_", "xy"]]);
  });

  test("should size columns from the given width or the sampled values", () => {
    const xml = partsOf(
      buildXlsx(
        [
          {
            name: "s",
            columns: [
              { header: "a", width: 0 },
              { header: "b", width: 999 },
              { header: "c", width: 20 },
              { header: "Uzun başlık burada" },
              { header: "n", kind: "number" },
              { header: "d", kind: "date" },
              { header: "w" },
            ],
            rows: [
              [
                null,
                null,
                null,
                "x",
                1234567,
                new Date(Date.UTC(2026, 0, 1)),
                "y".repeat(100),
              ],
            ],
          },
        ],
        NOW
      )
    )["xl/worksheets/sheet1.xml"] as string;
    expect(xml).toContain('<col min="1" max="1" width="1" customWidth="1"/>');
    expect(xml).toContain('<col min="2" max="2" width="255" customWidth="1"/>');
    expect(xml).toContain('<col min="3" max="3" width="20" customWidth="1"/>');
    // header 18 chars + 2 + 1
    expect(xml).toContain('<col min="4" max="4" width="21" customWidth="1"/>');
    // 7 digits + 2 for grouping + 1
    expect(xml).toContain('<col min="5" max="5" width="10" customWidth="1"/>');
    expect(xml).toContain('<col min="6" max="6" width="11" customWidth="1"/>');
    expect(xml).toContain('<col min="7" max="7" width="60" customWidth="1"/>');
  });

  test("should sample only the first thousand rows for a width", () => {
    const rows: CellValue[][] = Array.from({ length: 1001 }, () => ["a"]);
    rows.push(["x".repeat(50)]);
    const xml = partsOf(
      buildXlsx([{ name: "s", columns: [{ header: "h" }], rows }], NOW)
    )["xl/worksheets/sheet1.xml"] as string;
    expect(xml).toContain('<col min="1" max="1" width="8" customWidth="1"/>');
  });

  test("should write rows wider than the header and skip empty rows", () => {
    const zip = buildXlsx(
      [
        {
          name: "s",
          columns: [{ header: "a" }],
          rows: [["1", "2", "3"], [null, ""], ["z"]],
        },
      ],
      NOW
    );
    const xml = partsOf(zip)["xl/worksheets/sheet1.xml"] as string;
    expect(xml).toContain('<dimension ref="A1:C4"/>');
    expect(xml).not.toContain('<row r="3">');
    expect(readBack(zip)[0]?.rows).toEqual([
      ["a", null, null],
      ["1", "2", "3"],
      [null, null, null],
      ["z", null, null],
    ]);
  });

  test("should write a header cell only where the header has text", () => {
    const xml = partsOf(
      buildXlsx(
        [{ name: "s", columns: [{ header: "" }, { header: "b" }], rows: [] }],
        NOW
      )
    )["xl/worksheets/sheet1.xml"] as string;
    expect(xml).toContain(
      '<row r="1"><c r="B1" t="s" s="1"><v>0</v></c></row>'
    );
  });

  test("should use the current time by default", () => {
    const before = Date.now();
    const parts = partsOf(buildXlsx([]));
    const stamp = /<dcterms:created[^>]*>([^<]+)</.exec(
      parts["docProps/core.xml"] as string
    )?.[1] as string;
    expect(Date.parse(stamp)).toBeGreaterThanOrEqual(
      Math.floor(before / 1000) * 1000
    );
  });
});
