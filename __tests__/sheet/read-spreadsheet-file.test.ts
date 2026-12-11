import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { readSpreadsheetFile } from "../../lib/sheet";

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "data-sheet-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("readSpreadsheetFile", () => {
  test("should read a file from disk by its name", () => {
    const path = join(root, "liste.csv");
    writeFileSync(path, "Kod;Ad\nA1;Kalem\n");
    expect(readSpreadsheetFile(path)).toEqual({
      ok: true,
      sheets: [
        {
          name: "liste",
          rows: [
            ["Kod", "Ad"],
            ["A1", "Kalem"],
          ],
        },
      ],
    });
  });

  test("should refuse a file over the limit by its size, before reading it", () => {
    const path = join(root, "big.csv");
    writeFileSync(path, "0123456789");
    expect(readSpreadsheetFile(path, { maxBytes: 9 })).toMatchObject({
      ok: false,
      code: "TOO_LARGE",
    });
    expect(readSpreadsheetFile(path, { maxBytes: 10 })).toMatchObject({
      ok: true,
    });
  });

  test("should read a missing file or a folder as corrupt", () => {
    expect(readSpreadsheetFile(join(root, "gone.csv"))).toMatchObject({
      ok: false,
      code: "CORRUPT_FILE",
    });
    expect(
      readSpreadsheetFile(root, { texts: { corrupt: "okunamadı" } })
    ).toEqual({ ok: false, code: "CORRUPT_FILE", message: "okunamadı" });
  });

  test("should read a text file as fixed width and refuse a bad layout", () => {
    const path = join(root, "EKSTRE");
    writeFileSync(path, "A01\n");
    expect(
      readSpreadsheetFile(path, {
        fixedWidth: { columns: [{ start: 0, width: 1 }] },
      })
    ).toEqual({ ok: true, sheets: [{ name: "EKSTRE", rows: [["A"]] }] });
    expect(() =>
      readSpreadsheetFile(path, {
        fixedWidth: { columns: [{ start: -1, width: 1 }] },
      })
    ).toThrow(TypeError);
  });
});
