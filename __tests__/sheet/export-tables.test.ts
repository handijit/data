import { Buffer } from "node:buffer";

import { describe, expect, test } from "vitest";

import type { DataTable } from "../../lib/index";
import {
  buildDataArchive,
  exportTables,
  extractZip,
  listZip,
  readSpreadsheet,
  writeCsv,
  writeXlsx,
} from "../../lib/sheet";

const NOW = new Date(2026, 10, 12, 10, 0, 0);
const TABLE: DataTable = {
  name: "Ürünler",
  columns: [{ header: "Kod" }, { header: "Fiyat", kind: "money" }],
  rows: [
    ["0012", 1.5],
    ["A;B", 2],
  ],
};

const files = (zip: Uint8Array): Record<string, string> =>
  Object.fromEntries(
    [...listZip(zip)].map(([name, entry]) => [
      name,
      extractZip(zip, entry).toString("utf8"),
    ])
  );

describe("writeXlsx", () => {
  test("should write a workbook the reader reads back", () => {
    expect(readSpreadsheet(writeXlsx([TABLE], NOW), "x.xlsx")).toEqual({
      ok: true,
      sheets: [
        {
          name: "Ürünler",
          rows: [
            ["Kod", "Fiyat"],
            ["0012", 1.5],
            ["A;B", 2],
          ],
        },
      ],
    });
    expect(listZip(writeXlsx([])).has("xl/workbook.xml")).toBe(true);
  });
});

describe("writeCsv", () => {
  test("should write a Turkish Excel CSV by default, or with the given delimiter", () => {
    expect(Buffer.from(writeCsv(TABLE.columns, TABLE.rows)).toString()).toBe(
      '\ufeffKod;Fiyat\r\n0012;1,5\r\n"A;B";2\r\n'
    );
    expect(
      Buffer.from(
        writeCsv(TABLE.columns, TABLE.rows, { delimiter: "\t" })
      ).toString()
    ).toBe("\ufeffKod\tFiyat\r\n0012\t1.5\r\nA;B\t2\r\n");
  });
});

describe("exportTables", () => {
  test("should write every table as a sheet of one workbook", () => {
    const zip = exportTables(
      [TABLE, { ...TABLE, name: "İkinci" }],
      "xlsx",
      NOW
    );
    const result = readSpreadsheet(zip, "x.xlsx");
    expect(result.ok && result.sheets.map((sheet) => sheet.name)).toEqual([
      "Ürünler",
      "İkinci",
    ]);
    expect(listZip(exportTables([TABLE], "xlsx")).size).toBe(9);
  });

  test("should write the first table as CSV, or only the BOM for none", () => {
    expect(
      Buffer.from(
        exportTables([TABLE, { ...TABLE, rows: [] }], "csv", NOW)
      ).toString()
    ).toBe('\ufeffKod;Fiyat\r\n0012;1,5\r\n"A;B";2\r\n');
    expect(Buffer.from(exportTables([], "csv")).toString()).toBe("\ufeff");
  });
});

describe("buildDataArchive", () => {
  test("should put every table in its own CSV and a readme with CRLF line ends", () => {
    const zip = buildDataArchive(
      [
        { name: "urunler.csv", table: TABLE },
        { name: "bos.csv", table: { columns: [], rows: [] } },
      ],
      {
        readme: { name: "BENIOKU.txt", text: "Satır 1\nSatır 2\r\nSon" },
        now: NOW,
        delimiter: ",",
      }
    );
    expect(files(zip)).toEqual({
      "urunler.csv": "\ufeffKod,Fiyat\r\n0012,1.5\r\nA;B,2\r\n",
      "bos.csv": "\ufeff",
      "BENIOKU.txt": "Satır 1\r\nSatır 2\r\nSon",
    });
  });

  test("should write ; CSVs without a readme by default", () => {
    expect(files(buildDataArchive([{ name: "a.csv", table: TABLE }]))).toEqual({
      "a.csv": '\ufeffKod;Fiyat\r\n0012;1,5\r\n"A;B";2\r\n',
    });
  });
});
