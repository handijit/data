import { Buffer } from "node:buffer";

import { describe, expect, test } from "vitest";

import type { CellValue } from "../../lib/index";

import {
  buildCsv,
  decodeCsvBytes,
  decodeWindows1254,
  detectDelimiter,
  parseCsv,
  SheetError,
} from "../../lib/sheet";

const csvText = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString("utf8");

describe("decodeWindows1254", () => {
  test("should map the Turkish letters and the 0x80–0x9F block", () => {
    const bytes = Uint8Array.from([
      0xd0, 0xdd, 0xde, 0xf0, 0xfd, 0xfe, 0xc7, 0xe7, 0xd6, 0xf6, 0xdc, 0xfc,
      0x80, 0x81, 0x8a, 0x9f, 0x41, 0xa0,
    ]);
    expect(decodeWindows1254(bytes)).toBe("ĞİŞğışÇçÖöÜü€\u0081ŠŸA ");
  });

  test("should decode input longer than one chunk", () => {
    const bytes = new Uint8Array(20_000).fill(0xfd);
    const text = decodeWindows1254(bytes);
    expect(text.length).toBe(20_000);
    expect(new Set(text)).toEqual(new Set(["ı"]));
  });

  test("should decode nothing to nothing", () => {
    expect(decodeWindows1254(new Uint8Array(0))).toBe("");
  });
});

describe("decodeCsvBytes", () => {
  test("should honour a UTF-8 byte order mark", () => {
    expect(decodeCsvBytes(Buffer.from("\ufeffKod;Ad", "utf8"))).toBe("Kod;Ad");
  });

  test("should honour UTF-16 LE and BE byte order marks", () => {
    const le = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from("Şişe", "utf16le"),
    ]);
    expect(decodeCsvBytes(le)).toBe("Şişe");
    const be = Buffer.concat([
      Buffer.from([0xfe, 0xff]),
      Buffer.from("Ağ", "utf16le").swap16(),
      Buffer.from([0x00]),
    ]);
    // A stray last byte of a UTF-16 BE file is dropped.
    expect(decodeCsvBytes(be)).toBe("Ağ");
  });

  test("should take valid UTF-8 without a mark, else Windows-1254", () => {
    expect(decodeCsvBytes(Buffer.from("Işık", "utf8"))).toBe("Işık");
    expect(decodeCsvBytes(Uint8Array.from([0x49, 0xfe, 0xfd, 0x6b]))).toBe(
      "Işık"
    );
  });

  test("should read a view into a larger buffer", () => {
    const whole = Buffer.from("xxA;Bxx");
    expect(
      decodeCsvBytes(new Uint8Array(whole.buffer, whole.byteOffset + 2, 3))
    ).toBe("A;B");
  });
});

describe("detectDelimiter", () => {
  test("should pick the separator that splits the lines evenly", () => {
    expect(detectDelimiter("a;b;c\n1;2;3\n")).toBe(";");
    expect(detectDelimiter("a,b,c\r\n1,2,3\r\n")).toBe(",");
    expect(detectDelimiter("a\tb\n1\t2")).toBe("\t");
    expect(detectDelimiter("a|b\r1|2")).toBe("|");
  });

  test("should not take Turkish decimal commas for a separator", () => {
    expect(detectDelimiter("Ad;Tutar\nKalem;1,5\nDefter;12,75\n")).toBe(";");
  });

  test("should ignore separators inside quotes", () => {
    expect(detectDelimiter('"a;b",c\n"d;e",f\n')).toBe(",");
  });

  test("should prefer the more consistent separator", () => {
    // `,` splits only the first line; `;` splits every line once.
    expect(detectDelimiter("a,b;c\nd;e\nf;g\n")).toBe(";");
    expect(detectDelimiter("a;b,c\nd,e\nf,g\n")).toBe(",");
  });

  test("should fall back to ; when nothing splits the first line", () => {
    expect(detectDelimiter("")).toBe(";");
    expect(detectDelimiter("just text\nno separators")).toBe(";");
    expect(detectDelimiter("one line;\n")).toBe(";");
  });

  test("should sample at most twenty lines", () => {
    const head = Array.from({ length: 20 }, () => "a;b").join("\n");
    const tail = Array.from({ length: 100 }, () => "a,b,c").join("\n");
    expect(detectDelimiter(`${head}\n${tail}`)).toBe(";");
  });
});

describe("parseCsv", () => {
  test("should split rows and fields with LF, CRLF and CR line ends", () => {
    expect(parseCsv("a;b\r\nc;d\re;f\ng;h", ";", 100)).toEqual([
      ["a", "b"],
      ["c", "d"],
      ["e", "f"],
      ["g", "h"],
    ]);
  });

  test("should give null for empty fields and keep blank lines as rows", () => {
    expect(parseCsv("a;;\n\n;b\n", ";", 100)).toEqual([
      ["a", null, null],
      [null],
      [null, "b"],
    ]);
    expect(parseCsv("a;", ";", 100)).toEqual([["a", null]]);
    expect(parseCsv("", ";", 100)).toEqual([]);
  });

  test("should read quoted fields with separators, line ends and doubled quotes", () => {
    expect(parseCsv('"a;b";"line1\r\nline2";"say ""hi"""\n', ";", 100)).toEqual(
      [["a;b", "line1\r\nline2", 'say "hi"']]
    );
    expect(parseCsv('"";x', ";", 100)).toEqual([[null, "x"]]);
  });

  test("should keep text after a closing quote and a quote inside an unquoted field", () => {
    expect(parseCsv('"a"b;c"d"\n', ";", 100)).toEqual([["ab", 'c"d"']]);
    expect(parseCsv('"a" ;x\r\n', ";", 100)).toEqual([["a ", "x"]]);
  });

  test("should take an unclosed quote to the end of the text", () => {
    expect(parseCsv('x;"open\nstill', ";", 100)).toEqual([
      ["x", "open\nstill"],
    ]);
    expect(parseCsv('"', ";", 100)).toEqual([]);
  });

  test("should refuse more rows than the limit", () => {
    expect(parseCsv("a\nb\n", ";", 2)).toEqual([["a"], ["b"]]);
    expect(() => parseCsv("a\nb\nc", ";", 2)).toThrow(SheetError);
    try {
      parseCsv("a\nb\nc", ";", 2);
    } catch (error) {
      expect((error as SheetError).code).toBe("TOO_LARGE");
    }
  });

  test("should split by tab, comma and pipe", () => {
    expect(parseCsv("a\tb", "\t", 10)).toEqual([["a", "b"]]);
    expect(parseCsv("a,b", ",", 10)).toEqual([["a", "b"]]);
    expect(parseCsv("a|b", "|", 10)).toEqual([["a", "b"]]);
  });
});

describe("buildCsv", () => {
  test("should write a BOM, CRLF lines, Turkish decimals and words with ;", () => {
    const bytes = buildCsv(
      [
        { header: "Ad" },
        { header: "Tutar", kind: "money" },
        { header: "Aktif" },
        { header: "Tarih", kind: "date" },
      ],
      [
        ["Kalem", 1.5, true, new Date(Date.UTC(2026, 10, 12, 9, 30))],
        ["Defter", -12.75, false, null],
      ]
    );
    expect(Buffer.from(bytes).subarray(0, 3)).toEqual(
      Buffer.from([0xef, 0xbb, 0xbf])
    );
    expect(csvText(bytes)).toBe(
      "\ufeffAd;Tutar;Aktif;Tarih\r\nKalem;1,5;DOĞRU;12.11.2026\r\nDefter;-12,75;YANLIŞ;\r\n"
    );
  });

  test("should write international decimals and TRUE/FALSE with , and tab", () => {
    const columns = [{ header: "n" }, { header: "b" }];
    expect(csvText(buildCsv(columns, [[1.5, true]], ","))).toBe(
      "\ufeffn,b\r\n1.5,TRUE\r\n"
    );
    expect(csvText(buildCsv(columns, [[2.25, false]], "\t"))).toBe(
      "\ufeffn\tb\r\n2.25\tFALSE\r\n"
    );
  });

  test("should show a date's time unless the column is a date column", () => {
    const at = new Date(Date.UTC(2026, 0, 2, 3, 4));
    const midnight = new Date(Date.UTC(2026, 0, 2));
    const rows = [[at, at, at, midnight, midnight]];
    const columns = [
      { header: "a" },
      { header: "b", kind: "date" as const },
      { header: "c", kind: "datetime" as const },
      { header: "d" },
      { header: "e", kind: "datetime" as const },
    ];
    expect(csvText(buildCsv(columns, rows))).toBe(
      "\ufeffa;b;c;d;e\r\n02.01.2026 03:04;02.01.2026;02.01.2026 03:04;02.01.2026;02.01.2026 00:00\r\n"
    );
  });

  test("should leave invalid dates and non-finite numbers empty", () => {
    expect(
      csvText(
        buildCsv(
          [],
          [[new Date(Number.NaN), Number.NaN, Infinity, -Infinity, -0]]
        )
      )
    ).toBe("\ufeff;;;;0\r\n");
  });

  test("should quote separators, quotes and line ends", () => {
    expect(
      csvText(buildCsv([], [["a;b", 'say "hi"', "x\ny", "r\rs", "a,b"]]))
    ).toBe('\ufeff"a;b";"say ""hi""";"x\ny";"r\rs";a,b\r\n');
    expect(csvText(buildCsv([], [["a,b"]], ","))).toBe('\ufeff"a,b"\r\n');
  });

  test("should neutralise formulas, but not numbers in a numeric column", () => {
    const columns = [
      { header: "=SUM(A1)" },
      { header: "Tutar", kind: "number" as const },
      { header: "Not", kind: "text" as const },
    ];
    expect(
      csvText(
        buildCsv(columns, [
          ["=1+1", "-5", "-5"],
          ["+90 555", "+3,5%", "@x"],
          ["\tTab", "-x", "plain"],
        ])
      )
    ).toBe(
      "\ufeff'=SUM(A1);Tutar;Not\r\n'=1+1;-5;'-5\r\n'+90 555;+3,5%;'@x\r\n'\tTab;'-x;plain\r\n"
    );
  });

  test("should write only the BOM for no columns and no rows", () => {
    expect(csvText(buildCsv([], []))).toBe("\ufeff");
  });

  test("should treat a hole in a row as an empty cell and ragged rows as they are", () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = ["a", , "c"] as unknown as CellValue[];
    expect(csvText(buildCsv([{ header: "h" }], [sparse, []]))).toBe(
      "\ufeffh\r\na;;c\r\n\r\n"
    );
  });
});
