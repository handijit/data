import { Buffer } from "node:buffer";
import { crc32, deflateRawSync } from "node:zlib";

import { describe, expect, test } from "vitest";

import {
  BACKUP_MAX_ENTRY_BYTES,
  dosDateTime,
  extractZip,
  listZip,
  MAX_ENTRIES,
  MAX_ENTRY_BYTES,
  MAX_TOTAL_BYTES,
  parseZipDirectory,
  SheetError,
  writeZip,
  ZIP,
  zipDirectoryOf,
} from "../../lib/sheet";
import type { ZipEntry } from "../../lib/sheet";
import { rawZip } from "../support/sheet-zip";

const text = (value: string): Uint8Array => new TextEncoder().encode(value);

/** The code of the `SheetError` a call throws. */
const codeOf = (work: () => unknown): string | undefined => {
  try {
    work();
  } catch (error) {
    if (error instanceof SheetError) return `${error.code}: ${error.message}`;
    throw error;
  }
  return undefined;
};

const only = (zip: Uint8Array): ZipEntry =>
  [...listZip(zip).values()][0] as ZipEntry;

describe("zip constants", () => {
  test("should keep the limits a workbook and a backup are read with", () => {
    expect(MAX_ENTRY_BYTES).toBe(100 * 1024 * 1024);
    expect(MAX_TOTAL_BYTES).toBe(300 * 1024 * 1024);
    expect(BACKUP_MAX_ENTRY_BYTES).toBe(0xfffffffe);
    expect(MAX_ENTRIES).toBe(0xffff);
    expect(ZIP).toEqual({
      SIG_LOCAL: 0x04034b50,
      SIG_CENTRAL: 0x02014b50,
      SIG_END: 0x06054b50,
      END_SIZE: 22,
      CENTRAL_SIZE: 46,
      LOCAL_SIZE: 30,
      STORED: 0,
      DEFLATE: 8,
      FLAG_UTF8: 0x800,
      MAX_ENTRIES: 0xffff,
    });
  });
});

describe("SheetError", () => {
  test("should carry its code, message and name", () => {
    const error = new SheetError("TOO_LARGE", "too many rows");
    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe("TOO_LARGE");
    expect(error.message).toBe("too many rows");
    expect(error.name).toBe("SheetError");
  });
});

describe("writeZip and listZip", () => {
  test("should round-trip files with UTF-8 names, empty data and the time stamp", () => {
    const now = new Date(2026, 10, 12, 14, 35, 47);
    const zip = writeZip(
      [
        { name: "şube/ürünler.csv", data: text("Kod;Ad\r\nA1;Kalem\r\n") },
        { name: "boş.txt", data: new Uint8Array(0) },
      ],
      now
    );
    const entries = listZip(zip);
    expect([...entries.keys()]).toEqual(["şube/ürünler.csv", "boş.txt"]);
    const first = entries.get("şube/ürünler.csv") as ZipEntry;
    expect(first.method).toBe(8);
    expect(first.flags).toBe(0x800);
    expect(first.uncompressedSize).toBe(18);
    expect(first.localOffset).toBe(0);
    expect(extractZip(zip, first).toString("utf8")).toBe(
      "Kod;Ad\r\nA1;Kalem\r\n"
    );
    expect(extractZip(zip, entries.get("boş.txt") as ZipEntry).length).toBe(0);
    // The local header carries the MS-DOS stamp of `now`.
    const stamp = dosDateTime(now);
    const buf = Buffer.from(zip);
    expect(buf.readUInt16LE(10)).toBe(stamp.time);
    expect(buf.readUInt16LE(12)).toBe(stamp.date);
  });

  test("should write an empty archive that lists nothing", () => {
    const zip = writeZip([]);
    expect(zip.length).toBe(22);
    expect(listZip(zip).size).toBe(0);
  });

  test("should accept a Uint8Array view that is not a Buffer", () => {
    const zip = writeZip([{ name: "a", data: text("abc") }]);
    const copy = new Uint8Array(zip.length + 4);
    copy.set(zip, 4);
    const view = copy.subarray(4);
    expect(Buffer.isBuffer(view)).toBe(false);
    expect(extractZip(view, only(view)).toString()).toBe("abc");
  });

  test("should refuse more entries than a zip without ZIP64 holds", () => {
    const files = Array.from({ length: MAX_ENTRIES + 1 }, () => ({
      name: "x",
      data: new Uint8Array(0),
    }));
    expect(codeOf(() => writeZip(files))).toBe(
      "TOO_LARGE: 65536 entries are more than a zip without ZIP64 holds"
    );
  });

  test("should find the end record behind a comment and read latin1 and backslash names", () => {
    const zip = rawZip(
      [
        {
          name: "dir\\ç.txt",
          data: "x",
          method: 0,
          nameEncoding: "latin1",
        },
      ],
      { comment: "a comment of the archiver" }
    );
    expect([...listZip(zip).keys()]).toEqual(["dir/ç.txt"]);
  });

  test("should refuse what is not a sound zip", () => {
    expect(codeOf(() => listZip(new Uint8Array(10)))).toBe(
      "CORRUPT_FILE: file too short for a zip"
    );
    expect(codeOf(() => listZip(new Uint8Array(100)))).toBe(
      "CORRUPT_FILE: zip end record not found"
    );
    const good = rawZip([{ name: "a", data: "abc" }]);
    expect(
      codeOf(() => listZip(rawZip([], { centralOffset: 0xffffffff })))
    ).toBe("CORRUPT_FILE: ZIP64 archives are not supported");
    // The directory offset points past the file, at the local header, or the count lies.
    expect(
      codeOf(() =>
        listZip(rawZip([{ name: "a", data: "abc" }], { centralOffset: 9999 }))
      )
    ).toBe("CORRUPT_FILE: central directory entry is damaged");
    expect(
      codeOf(() =>
        listZip(rawZip([{ name: "a", data: "abc" }], { centralOffset: 0 }))
      )
    ).toBe("CORRUPT_FILE: central directory entry is damaged");
    expect(
      codeOf(() => listZip(rawZip([{ name: "a", data: "abc" }], { count: 2 })))
    ).toBe("CORRUPT_FILE: central directory entry is damaged");
    // A name length that runs past the end of the file.
    const long = Buffer.from(good);
    const central = long.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    long.writeUInt16LE(0xffff, central + 28);
    expect(codeOf(() => listZip(long))).toBe(
      "CORRUPT_FILE: central directory entry runs past the file"
    );
  });
});

describe("zipDirectoryOf and parseZipDirectory", () => {
  test("should locate and read a directory from the tail of a file", () => {
    const zip = rawZip([
      { name: "a.txt", data: "alpha" },
      { name: "b.txt", data: "beta", method: 0 },
    ]);
    const { count, size, offset } = zipDirectoryOf(zip.subarray(0));
    expect(count).toBe(2);
    expect(offset + size + 22).toBe(zip.length);
    const entries = parseZipDirectory(
      new Uint8Array(zip.subarray(offset, offset + size)),
      count
    );
    expect([...entries.keys()]).toEqual(["a.txt", "b.txt"]);
    expect(extractZip(zip, entries.get("b.txt") as ZipEntry).toString()).toBe(
      "beta"
    );
  });

  test("should refuse a short tail, a ZIP64 archive and a damaged directory", () => {
    expect(codeOf(() => zipDirectoryOf(new Uint8Array(3)))).toBe(
      "CORRUPT_FILE: file too short for a zip"
    );
    expect(
      codeOf(() => zipDirectoryOf(rawZip([], { centralOffset: 0xffffffff })))
    ).toBe("CORRUPT_FILE: ZIP64 archives are not supported");
    expect(codeOf(() => parseZipDirectory(new Uint8Array(46), 1))).toBe(
      "CORRUPT_FILE: central directory entry is damaged"
    );
    expect(parseZipDirectory(new Uint8Array(0), 0).size).toBe(0);
  });
});

describe("extractZip", () => {
  test("should read a stored entry and one behind a local extra field", () => {
    const zip = rawZip([
      { name: "s", data: "stored", method: 0 },
      { name: "d", data: "deflated", localExtra: 7 },
    ]);
    const entries = listZip(zip);
    expect(extractZip(zip, entries.get("s") as ZipEntry).toString()).toBe(
      "stored"
    );
    expect(extractZip(zip, entries.get("d") as ZipEntry).toString()).toBe(
      "deflated"
    );
  });

  test("should refuse an encrypted entry", () => {
    const zip = rawZip([{ name: "x", data: "secret", flags: 0x1 }]);
    expect(codeOf(() => extractZip(zip, only(zip)))).toBe(
      "ENCRYPTED: zip entry is encrypted"
    );
  });

  test("should refuse ZIP64 sizes", () => {
    const sized = rawZip([
      { name: "x", data: "a", uncompressedSize: 0xffffffff },
    ]);
    expect(codeOf(() => extractZip(sized, only(sized)))).toBe(
      "CORRUPT_FILE: ZIP64 entries are not supported"
    );
    const packed = rawZip([
      { name: "x", data: "a", compressedSize: 0xffffffff },
    ]);
    expect(codeOf(() => extractZip(packed, only(packed)))).toBe(
      "CORRUPT_FILE: ZIP64 entries are not supported"
    );
  });

  test("should refuse an entry larger than the limit before reading it", () => {
    const zip = rawZip([{ name: "big", data: "0123456789" }]);
    expect(codeOf(() => extractZip(zip, only(zip), { maxBytes: 9 }))).toBe(
      "TOO_LARGE: entry big declares 10 bytes"
    );
    expect(extractZip(zip, only(zip), { maxBytes: 10 }).toString()).toBe(
      "0123456789"
    );
  });

  test("should refuse a damaged local header and data past the file", () => {
    const zip = rawZip([{ name: "a", data: "abc" }]);
    const entry = only(zip);
    expect(codeOf(() => extractZip(zip, { ...entry, localOffset: 5 }))).toBe(
      "CORRUPT_FILE: local header is damaged"
    );
    expect(
      codeOf(() => extractZip(zip, { ...entry, localOffset: zip.length - 10 }))
    ).toBe("CORRUPT_FILE: local header is damaged");
    expect(
      codeOf(() => extractZip(zip, { ...entry, compressedSize: zip.length }))
    ).toBe("CORRUPT_FILE: entry data runs past the file");
  });

  test("should refuse an unsupported compression method", () => {
    const zip = rawZip([{ name: "a", data: "abc", method: 12 }]);
    expect(codeOf(() => extractZip(zip, only(zip)))).toBe(
      "CORRUPT_FILE: compression method 12 is not supported"
    );
  });

  test("should refuse a zip bomb that inflates past its declared size", () => {
    const bomb = Buffer.alloc(1_000_000);
    const zip = rawZip([{ name: "bomb", data: bomb, uncompressedSize: 10 }]);
    expect(codeOf(() => extractZip(zip, only(zip)))).toBe(
      "CORRUPT_FILE: entry data does not inflate to its declared size"
    );
  });

  test("should refuse damaged deflate data", () => {
    const zip = rawZip([
      { name: "a", data: Buffer.from([0xff, 0xff, 0xff]), method: 0 },
    ]);
    expect(codeOf(() => extractZip(zip, { ...only(zip), method: 8 }))).toBe(
      "CORRUPT_FILE: entry data does not inflate to its declared size"
    );
  });

  test("should refuse data shorter than declared and a wrong CRC", () => {
    const short = rawZip([
      { name: "s", data: "abc", method: 0, uncompressedSize: 4 },
    ]);
    expect(codeOf(() => extractZip(short, only(short)))).toBe(
      "CORRUPT_FILE: entry size does not match"
    );
    const inflatedShort = rawZip([
      { name: "d", data: "abc", uncompressedSize: 4 },
    ]);
    expect(codeOf(() => extractZip(inflatedShort, only(inflatedShort)))).toBe(
      "CORRUPT_FILE: entry size does not match"
    );
    const crc = rawZip([{ name: "c", data: "abc", crc: 1 }]);
    expect(codeOf(() => extractZip(crc, only(crc)))).toBe(
      "CORRUPT_FILE: CRC mismatch in c"
    );
  });

  test("should read an empty deflated entry", () => {
    const zip = rawZip([{ name: "e", data: "" }]);
    expect(extractZip(zip, only(zip)).length).toBe(0);
    expect(crc32(Buffer.alloc(0))).toBe(0);
    expect(deflateRawSync(Buffer.alloc(0)).length).toBeGreaterThan(0);
  });
});

describe("dosDateTime", () => {
  test("should pack the local time into the MS-DOS fields, seconds halved", () => {
    expect(dosDateTime(new Date(2026, 10, 12, 14, 35, 47))).toEqual({
      time: (14 << 11) | (35 << 5) | 23,
      date: (46 << 9) | (11 << 5) | 12,
    });
    expect(dosDateTime(new Date(1980, 0, 1, 0, 0, 0))).toEqual({
      time: 0,
      date: (1 << 5) | 1,
    });
  });

  test("should hold a year before 1980 at 1980", () => {
    expect(dosDateTime(new Date(1970, 5, 15, 0, 0, 0)).date).toBe(
      (0 << 9) | (6 << 5) | 15
    );
  });

  test("should give zeros for an invalid date", () => {
    expect(dosDateTime(new Date(Number.NaN))).toEqual({ time: 0, date: 0 });
  });
});
