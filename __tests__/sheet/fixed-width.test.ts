import { describe, expect, test } from "vitest";

import {
  checkImportProfile,
  profileReadOptions,
  toImportProfile,
} from "../../lib/index";
import { parseFixedWidth, readSpreadsheet, SheetError } from "../../lib/sheet";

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

  describe("a column that keeps its spaces (trim: false)", () => {
    const columns = [
      { start: 0, width: 4, name: "No" },
      { start: 4, width: 8, name: "Ad" },
      { start: 12, width: 5, name: "Cevap", trim: false },
      { start: 17, width: 2, name: "Kitapçık" },
    ];
    const HEAD = ["No", "Ad", "Cevap", "Kitapçık"];

    test("should keep every answer at its question, the other columns trimmed", () => {
      expect(
        parseFixedWidth(
          [
            " 101Ayşe     BCDE A",
            " 102Ali     ABCD  B",
            " 103Can     A  DE A",
            " 104Ece           B",
            " 105Su       B",
            " 106Naz     ",
            " 107",
          ].join("\r\n"),
          { columns }
        )
      ).toEqual([
        HEAD,
        ["101", "Ayşe", " BCDE", "A"],
        ["102", "Ali", "ABCD ", "B"],
        ["103", "Can", "A  DE", "A"],
        ["104", "Ece", "     ", "B"],
        // A line that ends early: as much as it holds, nothing made up.
        ["105", "Su", " B", null],
        ["106", "Naz", null, null],
        ["107", null, null, null],
      ]);
    });

    test("should trim as before with trim: true or without it", () => {
      const cut = (trim?: boolean) =>
        parseFixedWidth(" AB ", {
          columns: [
            { start: 0, width: 4, ...(trim !== undefined && { trim }) },
          ],
        });
      expect([cut(), cut(true), cut(false)]).toEqual([
        [["AB"]],
        [["AB"]],
        [[" AB "]],
      ]);
    });

    test("should read a windows-1254 file by a saved format that carries the option", () => {
      const settings = toImportProfile({
        headerRow: 0,
        mapping: { no: 0, answers: 2 },
        headers: HEAD,
        fixedWidth: { columns },
      });
      // Saved as JSON, as `createImportProfiles` keeps it.
      const saved = checkImportProfile(
        JSON.parse(JSON.stringify(settings)) as typeof settings
      );
      expect(saved.fixedWidth?.columns[2]).toEqual(columns[2]);
      const codes: Record<string, number> = {
        Ş: 0xde,
        ş: 0xfe,
        ı: 0xfd,
        ğ: 0xf0,
      };
      const bytes = Uint8Array.from(
        " 101Şığ      BC   A\r\n 102Işıl        EB",
        (letter) => codes[letter] ?? letter.charCodeAt(0)
      );
      const read = readSpreadsheet(
        bytes,
        "optik.txt",
        profileReadOptions(saved)
      );
      expect(read.ok && read.sheets[0]?.rows).toEqual([
        HEAD,
        ["101", "Şığ", " BC  ", "A"],
        ["102", "Işıl", "    E", "B"],
      ]);
    });

    test("should refuse a trim that is not a boolean", () => {
      expect(() =>
        parseFixedWidth("a", {
          columns: [{ start: 0, width: 1, trim: "no" as unknown as boolean }],
        })
      ).toThrow(/boolean trim/);
    });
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
