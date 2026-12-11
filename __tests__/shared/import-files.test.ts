import { describe, expect, test } from "vitest";

import {
  checkFixedWidthLayout,
  createImportFileStore,
  displayCell,
  wireCell,
} from "../../lib/index";
import type { FixedWidthLayout, Sheet } from "../../lib/index";

describe("displayCell, wireCell", () => {
  test("should show a cell as a wizard's sample does", () => {
    expect(displayCell(null)).toBe("");
    expect(displayCell(new Date("2026-03-05T23:30:00.000Z"))).toBe(
      "05.03.2026"
    );
    expect(displayCell(new Date(Number.NaN))).toBe("");
    expect(displayCell(true)).toBe("Doğru");
    expect(displayCell(false)).toBe("Yanlış");
    expect(displayCell(false, { true: "Evet", false: "Hayır" })).toBe("Hayır");
    expect(displayCell(-12.5)).toBe("-12,5");
    expect(displayCell(-0)).toBe("0");
    expect(displayCell("metin")).toBe("metin");
  });

  test("should send a date as its ISO day and the rest as it is", () => {
    expect(wireCell(new Date("2026-03-05T00:00:00.000Z"))).toBe("2026-03-05");
    expect(wireCell(new Date(Number.NaN))).toBeNull();
    expect(wireCell(1.5)).toBe(1.5);
    expect(wireCell("x")).toBe("x");
    expect(wireCell(null)).toBeNull();
    expect(wireCell(false)).toBe(false);
  });
});

describe("createImportFileStore", () => {
  const sheet = (name: string, rows: Sheet["rows"]): Sheet => ({ name, rows });
  const tokens = () => {
    let next = 0;
    return () => `t${String((next += 1))}`;
  };

  test("should answer samples and keep the rows for the token", () => {
    const store = createImportFileStore({
      newToken: tokens(),
      sampleRows: 2,
      texts: { true: "Evet" },
    });
    const picked = store.add("liste.xlsx", [
      sheet("Ürünler", [
        ["Kod", "Aktif", "Tarih"],
        ["A1", true, new Date("2026-01-02T00:00:00.000Z")],
        ["A2", false, null],
      ]),
    ]);
    expect(picked).toEqual({
      token: "t1",
      fileName: "liste.xlsx",
      sheets: [
        {
          name: "Ürünler",
          rowCount: 3,
          sample: [
            ["Kod", "Aktif", "Tarih"],
            ["A1", "Evet", "02.01.2026"],
          ],
        },
      ],
    });
    expect(store.rows("t1", 0, 0)).toEqual({
      fileName: "liste.xlsx",
      rows: [
        ["A1", true, "2026-01-02"],
        ["A2", false, null],
      ],
    });
    expect(store.rows("t1", 1, 0)).toBeNull();
    expect(store.rows("nope", 0, 0)).toBeNull();
    store.drop("t1");
    expect(store.rows("t1", 0, 0)).toBeNull();
  });

  test("should keep only the newest files, at least one", () => {
    const store = createImportFileStore({ newToken: tokens(), keep: 2 });
    for (let index = 0; index < 3; index += 1)
      store.add(`f${String(index)}`, [sheet("s", [["x"]])]);
    expect(store.rows("t1", 0, 0)).toBeNull();
    expect(store.rows("t2", 0, -1)?.rows).toEqual([["x"]]);
    expect(store.rows("t3", 0, -1)?.fileName).toBe("f2");

    const one = createImportFileStore({ newToken: tokens(), keep: 0 });
    one.add("a", []);
    one.add("b", []);
    expect(one.rows("t1", 0, 0)).toBeNull();
    expect(one.add("c", []).sheets).toEqual([]);
  });

  test("should make random tokens and 30-row samples by default", () => {
    const store = createImportFileStore();
    const rows = Array.from({ length: 40 }, (_, index) => [index]);
    const picked = store.add("a.csv", [sheet("a", rows)]);
    expect(picked.token).toMatch(/^[0-9a-f-]{36}$/);
    expect(picked.sheets[0]?.sample).toHaveLength(30);
    expect(picked.sheets[0]?.rowCount).toBe(40);
  });
});

describe("checkFixedWidthLayout", () => {
  test("should accept a sound layout, columns in any order", () => {
    expect(() =>
      checkFixedWidthLayout({
        columns: [
          { start: 10, width: 5, name: "Tutar" },
          { start: 0, width: 10 },
        ],
        skipLines: 2,
      })
    ).not.toThrow();
  });

  test.each([
    [null, "parseFixedWidth: the layout is an object"],
    ["x", "parseFixedWidth: the layout is an object"],
    [{ columns: [] }, "parseFixedWidth: name at least one column"],
    [{ columns: "x" }, "parseFixedWidth: name at least one column"],
    [
      { columns: [{ start: 0, width: 1 }], skipLines: -1 },
      "parseFixedWidth: skipLines must be a whole number",
    ],
    [
      { columns: [{ start: 0, width: 1 }], skipLines: 0.5 },
      "parseFixedWidth: skipLines must be a whole number",
    ],
    [{ columns: [null] }, "a column has a whole start"],
    [{ columns: [7] }, "a column has a whole start"],
    [{ columns: [{ start: -1, width: 1 }] }, "a column has a whole start"],
    [{ columns: [{ start: 0.5, width: 1 }] }, "a column has a whole start"],
    [{ columns: [{ start: 0, width: 0 }] }, "a column has a whole start"],
    [{ columns: [{ start: 0, width: "2" }] }, "a column has a whole start"],
    [
      { columns: [{ start: 0, width: 1, name: 3 }] },
      "a column has a whole start",
    ],
    [
      {
        columns: [
          { start: 0, width: 5 },
          { start: 4, width: 2 },
        ],
      },
      "parseFixedWidth: the column at 4 overlaps the one before it",
    ],
  ])("should refuse %o", (layout, message) => {
    expect(() =>
      checkFixedWidthLayout(layout as unknown as FixedWidthLayout)
    ).toThrow(message);
  });
});
