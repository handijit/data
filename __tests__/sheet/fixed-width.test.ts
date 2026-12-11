import { describe, expect, test } from "vitest";

import { parseFixedWidth, SheetError } from "../../lib/sheet";

describe("parseFixedWidth", () => {
  test("should cut lines at the layout's columns, in the layout's order, trimmed", () => {
    expect(
      parseFixedWidth("A01 Kalem   12,50\r\nB02 Silgi\rC03\n", {
        columns: [
          { start: 12, width: 5 },
          { start: 0, width: 3 },
          { start: 4, width: 8 },
        ],
      })
    ).toEqual([
      ["12,50", "A01", "Kalem"],
      [null, "B02", "Silgi"],
      [null, "C03", null],
    ]);
  });

  test("should count positions in code points and put named columns first as a header", () => {
    expect(
      parseFixedWidth("başlık\n\nŞ😀Ğ1\n  \n\n", {
        columns: [
          { start: 0, width: 1, name: "Harf" },
          { start: 1, width: 1 },
          { start: 2, width: 2, name: "Son" },
        ],
        skipLines: 1,
      })
    ).toEqual([
      ["Harf", null, "Son"],
      [null, null, null],
      ["Ş", "😀", "Ğ1"],
    ]);
  });

  test("should give no rows for text that is only blank lines", () => {
    expect(
      parseFixedWidth("\n \n", { columns: [{ start: 0, width: 1 }] })
    ).toEqual([]);
  });

  test("should refuse more lines than the limit, the header counted", () => {
    const layout = { columns: [{ start: 0, width: 1, name: "h" }] };
    expect(parseFixedWidth("a\nb", layout, 3)).toHaveLength(3);
    expect(() => parseFixedWidth("a\nb\nc", layout, 3)).toThrow(SheetError);
    expect(parseFixedWidth("a", { columns: [{ start: 0, width: 1 }] })).toEqual(
      [["a"]]
    );
  });

  test("should refuse a bad layout as the program's mistake", () => {
    expect(() =>
      parseFixedWidth("a", {
        columns: [
          { start: 0, width: 3 },
          { start: 2, width: 1 },
        ],
      })
    ).toThrow(TypeError);
  });
});
