import { describe, expect, test } from "vitest";

import {
  assignColumn,
  carryMapping,
  columnCount,
  columnLabel,
  columnLetter,
  detectHeaderRow,
  exampleValue,
  headersOf,
  matchScore,
  missingRequired,
  normalizeHeader,
  suggestMapping,
  toHeaderMapping,
  toRequestMapping,
} from "../../lib/index";
import type { ImportField } from "../../lib/index";

const field = (
  key: string,
  label: string,
  aliases: string[] = [],
  required = false
): ImportField => ({ key, label, type: "text", required, aliases });

const FIELDS: ImportField[] = [
  field("code", "Stok Kodu", ["kod", "sku", "ürün kodu"], true),
  field("name", "Ürün Adı", ["ad", "açıklama"], true),
  field("price", "Fiyat", ["birim fiyat", "satış fiyatı"]),
  field("barcode", "Barkod", ["ean"]),
];

describe("columnLetter, columnLabel", () => {
  test.each([
    [0, "A"],
    [25, "Z"],
    [26, "AA"],
    [27, "AB"],
    [701, "ZZ"],
    [702, "AAA"],
    [-3, "A"],
    [1.9, "B"],
  ])("should letter column %s as %s", (index, letters) => {
    expect(columnLetter(index)).toBe(letters);
  });

  test("should label a column with its letter and header, or the untitled text", () => {
    expect(columnLabel(1, "Ürün adı", "(başlıksız)")).toBe("B · Ürün adı");
    expect(columnLabel(2, "", "(başlıksız)")).toBe("C · (başlıksız)");
  });
});

describe("normalizeHeader, columnCount, headersOf, exampleValue", () => {
  test("should fold a header to a comparison key", () => {
    expect(normalizeHeader("  İŞLEM / Tarihi  ")).toBe("islem tarihi");
    expect(normalizeHeader("Ürün_Adı")).toBe("urun adi");
    expect(normalizeHeader("***")).toBe("");
  });

  test("should measure the widest row and pad and trim the header row", () => {
    const sample = [["a"], [" Kod ", "Ad"], ["1", "2", "3"]];
    expect(columnCount(sample)).toBe(3);
    expect(columnCount([])).toBe(0);
    expect(headersOf(sample, 1)).toEqual(["Kod", "Ad", ""]);
    expect(headersOf(sample, 9)).toEqual(["", "", ""]);
  });

  test("should give the first non-empty value under a column", () => {
    const sample = [["Kod", "Ad"], ["", " Kalem "], ["A1"], ["A2", "Silgi"]];
    expect(exampleValue(sample, 0, 0)).toBe("A1");
    expect(exampleValue(sample, 0, 1)).toBe("Kalem");
    expect(exampleValue(sample, 0, 5)).toBe("");
    expect(exampleValue(sample, 3, 0)).toBe("");
  });
});

describe("matchScore", () => {
  const product = FIELDS[0] as ImportField;

  test("should score the label, an alias, a leading alias and an alias's words", () => {
    expect(matchScore("STOK KODU", product)).toBe(5);
    expect(matchScore("SKU", product)).toBe(4);
    expect(matchScore("ürün kodu (zorunlu)", product)).toBe(2);
    expect(matchScore("kodu ürün", product)).toBe(1);
    expect(matchScore("Renk", product)).toBe(0);
    expect(matchScore("  ", product)).toBe(0);
  });

  test("should skip a short single-word alias inside a longer header, and empty aliases", () => {
    const name = field("name", "İsim", ["ad", "--"]);
    expect(matchScore("ad", name)).toBe(4);
    expect(matchScore("ad soyad", name)).toBe(0);
    expect(matchScore("adres", name)).toBe(0);
  });

  test("should keep the best of several aliases", () => {
    const price = field("price", "Fiyat", ["birim", "birim fiyat"]);
    expect(matchScore("birim fiyat tl", price)).toBe(2);
    expect(matchScore("tl fiyat birim", price)).toBe(1);
  });
});

describe("suggestMapping", () => {
  test("should give each column to one field, strongest match first", () => {
    expect(
      suggestMapping(["SKU", "Ürün Adı", "Birim Fiyat", "Not"], FIELDS)
    ).toEqual({ code: 0, name: 1, price: 2, barcode: null });
  });

  test("should prefer a required field on a tie, then field order, then the column", () => {
    const fields = [
      field("optional", "X", ["ortak"]),
      field("needed", "Y", ["ortak"], true),
    ];
    expect(suggestMapping(["ortak"], fields)).toEqual({
      optional: null,
      needed: 0,
    });
    const both = [field("a", "A", ["ortak"]), field("b", "B", ["ortak"])];
    expect(suggestMapping(["ortak", "ortak"], both)).toEqual({ a: 0, b: 1 });
    expect(
      suggestMapping(["ortak", "ortak"], [both[0] as ImportField])
    ).toEqual({
      a: 0,
    });
  });

  test("should leave taken columns alone", () => {
    expect(suggestMapping(["SKU", "Kod"], FIELDS, new Set([0]))).toMatchObject({
      code: 1,
    });
  });
});

describe("detectHeaderRow", () => {
  test("should find the first wide, mostly-text row that names a field", () => {
    const sample = [
      ["Ürün Listesi"],
      [],
      ["Stok Kodu", "Ürün Adı", "Fiyat"],
      ["A1", "Kalem", "12,50"],
    ];
    expect(detectHeaderRow(sample, FIELDS)).toBe(2);
  });

  test("should fall back to the row naming the most fields, then the first filled row", () => {
    // Narrow rows naming fields: not wide enough to win outright.
    const numbers = ["1", "2", "3", "4", "5", "6"];
    expect(
      detectHeaderRow(
        [["Barkod"], ["Stok Kodu", "Ürün Adı"], numbers, numbers],
        FIELDS
      )
    ).toBe(1);
    expect(
      detectHeaderRow(
        [["Stok Kodu", "Ürün Adı"], ["Barkod"], numbers, numbers],
        FIELDS
      )
    ).toBe(0);
    // A numeric row that names a field is not text enough.
    const numeric = [
      ["", ""],
      ["12", "13", "Barkod", "1", "2"],
    ];
    expect(detectHeaderRow(numeric, FIELDS)).toBe(1);
    expect(detectHeaderRow([[""], [" "], ["x", "y"]], FIELDS)).toBe(2);
    expect(detectHeaderRow([[""], []], FIELDS)).toBe(0);
    expect(detectHeaderRow([], FIELDS)).toBe(0);
  });

  test("should scan only the first scanRows rows", () => {
    const sample = [["x"], ["y"], ["Stok Kodu", "Ürün Adı"]];
    expect(detectHeaderRow(sample, FIELDS, 2)).toBe(0);
    expect(detectHeaderRow(sample, FIELDS)).toBe(2);
  });
});

describe("assignColumn, missingRequired, toRequestMapping, toHeaderMapping", () => {
  test("should move a column to a field and say who lost it", () => {
    expect(assignColumn({ code: 0, name: 1 }, "name", 0)).toEqual({
      mapping: { code: null, name: 0 },
      displaced: "code",
    });
    expect(assignColumn({ code: 0, name: 1 }, "name", null)).toEqual({
      mapping: { code: 0, name: null },
      displaced: null,
    });
    expect(assignColumn({ code: 0 }, "code", 0)).toEqual({
      mapping: { code: 0 },
      displaced: null,
    });
  });

  test("should list the labels of required fields without a column", () => {
    expect(missingRequired({ code: null }, FIELDS)).toEqual([
      "Stok Kodu",
      "Ürün Adı",
    ]);
    expect(missingRequired({ code: 0, name: 1 }, FIELDS)).toEqual([]);
  });

  test("should leave unused fields out of a request and keep headers by name", () => {
    expect(toRequestMapping({ code: 0, name: null, price: 2 })).toEqual({
      code: 0,
      price: 2,
    });
    expect(
      toHeaderMapping({ code: 0, name: null, price: 9 }, ["Stok Kodu", "Ad"])
    ).toEqual({ code: "stok kodu", name: null, price: "" });
  });
});

describe("carryMapping", () => {
  test("should find each field's column by its header, keep do-not-use, and suggest the rest", () => {
    const headers = ["Fiyat", "Kod", "Ürün Adı", "Kod"];
    expect(
      carryMapping(
        { code: "kod", price: null, barcode: "ean" },
        headers,
        FIELDS
      )
    ).toEqual({ code: 1, price: null, barcode: null, name: 2 });
  });

  test("should give a header to one field only and treat an empty header as not found", () => {
    const fields = [field("a", "A"), field("b", "B")];
    expect(carryMapping({ a: "kod", b: "kod" }, ["Kod"], fields)).toEqual({
      a: 0,
      b: null,
    });
    expect(
      carryMapping({ a: "", b: undefined as never }, [""], fields)
    ).toEqual({ a: null, b: null });
  });
});
