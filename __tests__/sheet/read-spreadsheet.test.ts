import { Buffer } from "node:buffer";

import { describe, expect, test } from "vitest";

import { DATA_TEXTS } from "../../lib/index";
import type { ReadResult } from "../../lib/index";
import {
  buildXlsx,
  readSpreadsheet,
  sheetFailure,
  writeZip,
} from "../../lib/sheet";
import { rawZip } from "../support/sheet-zip";
import { sheetXml, xlsxPackage } from "../support/sheet-xlsx";

const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const T = DATA_TEXTS.sheet;

/** The sentence of a failed read. */
const messageOf = (result: ReadResult): string =>
  result.ok ? "ok" : result.message;

const codeOf = (bytes: Uint8Array, name: string): string => {
  const result = readSpreadsheet(bytes, name);
  return result.ok ? "ok" : result.code;
};

describe("sheetFailure", () => {
  test("should give each code its sentence", () => {
    expect(sheetFailure("ENCRYPTED")).toEqual({
      ok: false,
      code: "ENCRYPTED",
      message: `${T.encrypted} ${T.saveAs}`,
    });
    expect(messageOf(sheetFailure("UNSUPPORTED_FORMAT"))).toBe(
      `${T.unsupported} ${T.saveAs}`
    );
    expect(messageOf(sheetFailure("CORRUPT_FILE"))).toBe(T.corrupt);
    expect(messageOf(sheetFailure("TOO_LARGE"))).toBe(T.tooLarge(50, 200_000));
  });

  test("should use the given limits and texts", () => {
    expect(
      messageOf(
        sheetFailure("TOO_LARGE", {
          maxBytes: 3 * 1024 * 1024,
          maxRows: 10,
          texts: { tooLarge: (mb, rows) => `${mb}/${rows}` },
        })
      )
    ).toBe("3/10");
    expect(
      messageOf(sheetFailure("CORRUPT_FILE", { texts: { corrupt: "bozuk" } }))
    ).toBe("bozuk");
  });
});

describe("readSpreadsheet", () => {
  test("should read a CSV by its extension, detecting the delimiter, squared off", () => {
    const bytes = Buffer.from(
      "Kod;Ad;\r\nA1;Kalem;\r\nB2\r\n\r\n;\r\n",
      "utf8"
    );
    expect(readSpreadsheet(bytes, "C:\\Users\\x\\ürünler.CSV")).toEqual({
      ok: true,
      sheets: [
        {
          name: "ürünler",
          rows: [
            ["Kod", "Ad"],
            ["A1", "Kalem"],
            ["B2", null],
          ],
        },
      ],
    });
  });

  test("should read .tsv and .txt as text, with a given delimiter", () => {
    expect(readSpreadsheet(Buffer.from("a\tb"), "dir/x.tsv")).toMatchObject({
      ok: true,
      sheets: [{ name: "x", rows: [["a", "b"]] }],
    });
    expect(
      readSpreadsheet(Buffer.from("a;b,c"), "x.txt", { delimiter: "," })
    ).toMatchObject({ ok: true, sheets: [{ rows: [["a;b", "c"]] }] });
  });

  test("should read any text file as fixed width when a layout is given", () => {
    const layout = {
      columns: [
        { start: 0, width: 3, name: "Kod" },
        { start: 3, width: 5 },
      ],
    };
    expect(
      readSpreadsheet(Buffer.from("A01Kalem\nB02Silgi\n"), "EKSTRE", {
        fixedWidth: layout,
      })
    ).toEqual({
      ok: true,
      sheets: [
        {
          name: "EKSTRE",
          rows: [
            ["Kod", null],
            ["A01", "Kalem"],
            ["B02", "Silgi"],
          ],
        },
      ],
    });
    expect(() =>
      readSpreadsheet(Buffer.from("x"), "x.txt", {
        fixedWidth: { columns: [] },
      })
    ).toThrow(TypeError);
  });

  test("should read an xlsx by its content whatever its name", () => {
    const zip = buildXlsx(
      [{ name: "Liste", columns: [{ header: "Kod" }], rows: [["A1"]] }],
      new Date(2026, 0, 1)
    );
    expect(readSpreadsheet(zip, "renamed.csv")).toEqual({
      ok: true,
      sheets: [{ name: "Liste", rows: [["Kod"], ["A1"]] }],
    });
  });

  test("should square off sparse xlsx rows", () => {
    const bytes = xlsxPackage({
      worksheets: {
        "xl/worksheets/sheet1.xml": sheetXml(
          '<row r="2"><c r="B2"><v>1</v></c></row><row r="4"><c r="A4"><v>2</v></c><c r="D4" t="str"><v></v></c></row><row r="5"><c r="C5" t="e"><v>#N/A</v></c></row>'
        ),
      },
    });
    expect(readSpreadsheet(bytes, "a.xlsx")).toEqual({
      ok: true,
      sheets: [
        {
          name: "Sheet1",
          rows: [
            [null, null],
            [null, 1],
            [null, null],
            [2, null],
          ],
        },
      ],
    });
  });

  test("should refuse an old binary workbook and an encrypted package", () => {
    expect(codeOf(Uint8Array.from([...OLE, 0, 0, 0]), "a.xls")).toBe(
      "UNSUPPORTED_FORMAT"
    );
    const marker = Buffer.from("EncryptionInfo", "utf16le");
    expect(
      codeOf(
        Uint8Array.from([...OLE, ...new Array<number>(100).fill(0), ...marker]),
        "a.xlsx"
      )
    ).toBe("ENCRYPTED");
  });

  test("should refuse an encrypted zip entry", () => {
    const zip = rawZip([{ name: "xl/workbook.xml", data: "x", flags: 1 }]);
    expect(codeOf(zip, "a.xlsx")).toBe("ENCRYPTED");
  });

  test("should call an xlsx that is no zip corrupt and an unknown extension unsupported", () => {
    expect(codeOf(Buffer.from("not a zip"), "a.xlsx")).toBe("CORRUPT_FILE");
    expect(codeOf(Buffer.from("not a zip"), "a.XLSM")).toBe("CORRUPT_FILE");
    expect(codeOf(Buffer.from("x"), "a.pdf")).toBe("UNSUPPORTED_FORMAT");
    expect(codeOf(Buffer.from("x"), "noextension")).toBe("UNSUPPORTED_FORMAT");
    expect(codeOf(Buffer.from("x"), ".csv")).toBe("UNSUPPORTED_FORMAT");
    expect(codeOf(Buffer.from("x"), "dir.d/file")).toBe("UNSUPPORTED_FORMAT");
  });

  test("should refuse a damaged zip as corrupt", () => {
    expect(codeOf(Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2]), "a.xlsx")).toBe(
      "CORRUPT_FILE"
    );
  });

  test("should refuse a file over the byte limit before reading it", () => {
    expect(
      readSpreadsheet(Buffer.from("a;b"), "a.csv", {
        maxBytes: 2,
        texts: { tooLarge: () => "büyük" },
      })
    ).toEqual({ ok: false, code: "TOO_LARGE", message: "büyük" });
  });

  test("should refuse more rows than the limit, in a CSV and in an xlsx", () => {
    expect(
      readSpreadsheet(Buffer.from("a\nb\nc"), "a.csv", { maxRows: 2 })
    ).toMatchObject({ ok: false, code: "TOO_LARGE" });
    const zip = buildXlsx(
      [{ name: "s", columns: [], rows: [["a"], ["b"], ["c"]] }],
      new Date(2026, 0, 1)
    );
    expect(readSpreadsheet(zip, "a.xlsx", { maxRows: 2 })).toMatchObject({
      ok: false,
      code: "TOO_LARGE",
    });
  });

  test("should turn an unexpected failure into a corrupt file", () => {
    // A part that is not valid UTF-16 or XML still never throws out of the reader.
    const zip = writeZip([
      { name: "xl/workbook.xml", data: Buffer.from("<workbook") },
    ]);
    expect(codeOf(zip, "a.xlsx")).toBe("CORRUPT_FILE");
    const throwing = new Proxy(new Uint8Array(4).fill(0x50), {
      get: (target, key) => {
        if (key === "0") throw new Error("boom");
        return Reflect.get(target, key) as unknown;
      },
    });
    expect(codeOf(throwing, "a.csv")).toBe("CORRUPT_FILE");
  });
});
