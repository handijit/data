import { Buffer } from "node:buffer";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  ArchiveTooLargeError,
  extractArchiveEntry,
  readArchiveEntries,
  readArchiveEntry,
  writeArchive,
} from "../../lib/node";
import { extractZip, listZip, SheetError } from "../../lib/sheet";

const POSIX = process.platform !== "win32";
const WHEN = new Date(2026, 10, 12, 10, 30, 14);

const codeOf = async (work: Promise<unknown>): Promise<unknown> => {
  try {
    await work;
  } catch (error) {
    return error instanceof SheetError ? [error.code, error.message] : error;
  }
  return undefined;
};

describe("writeArchive and its readers", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-archive-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const sample = async (): Promise<{ path: string; db: string }> => {
    const db = join(root, "veri.db");
    writeFileSync(db, Buffer.from("satır ".repeat(4000)));
    const path = join(root, "yedek.zip");
    const size = await writeArchive(
      path,
      [
        { name: "manifest.json", data: Buffer.from('{"a":1}') },
        { name: "veri.db", path: db },
        { name: "mühürlü", path: db, stored: true },
        { name: "ham", data: new Uint8Array([9, 8, 7]), stored: true },
        { name: "boş", data: new Uint8Array(0) },
        { name: "boş-ham", data: new Uint8Array(0), stored: true },
      ],
      { when: WHEN }
    );
    expect(statSync(path).size).toBe(size);
    return { path, db };
  };

  test("should write a zip any reader opens, streamed parts and stored ones included", async () => {
    const { path, db } = await sample();
    const bytes = readFileSync(path);
    const listed = listZip(bytes);
    expect([...listed.keys()]).toEqual([
      "manifest.json",
      "veri.db",
      "mühürlü",
      "ham",
      "boş",
      "boş-ham",
    ]);
    expect(listed.get("veri.db")?.method).toBe(8);
    expect(listed.get("mühürlü")?.method).toBe(0);
    expect(listed.get("ham")?.method).toBe(0);
    expect(
      extractZip(bytes, listed.get("veri.db") as never).equals(readFileSync(db))
    ).toBe(true);

    const entries = await readArchiveEntries(path);
    expect([...entries.keys()]).toEqual([...listed.keys()]);
    expect(
      (
        await readArchiveEntry(path, entries.get("manifest.json") as never)
      ).toString()
    ).toBe('{"a":1}');
    expect([
      ...(await readArchiveEntry(path, entries.get("ham") as never)),
    ]).toEqual([9, 8, 7]);
    expect(await readArchiveEntry(path, entries.get("boş") as never)).toEqual(
      Buffer.alloc(0)
    );
    // A stored empty part has no bytes at all.
    expect(entries.get("boş-ham")?.compressedSize).toBe(0);
    expect(
      await readArchiveEntry(path, entries.get("boş-ham") as never)
    ).toEqual(Buffer.alloc(0));
    const target = join(root, "cikan.db");
    await extractArchiveEntry(path, entries.get("mühürlü") as never, target);
    expect(readFileSync(target).equals(readFileSync(db))).toBe(true);
    if (POSIX) {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(target).mode & 0o777).toBe(0o600);
    }
  });

  test("should pass a part through the given streams on the way out", async () => {
    const { path } = await sample();
    const entries = await readArchiveEntries(path);
    const target = join(root, "upper.txt");
    const { Transform } = await import("node:stream");
    const upper = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        done(null, Buffer.from(chunk.toString("utf8").toUpperCase()));
      },
    });
    await extractArchiveEntry(
      path,
      entries.get("manifest.json") as never,
      target,
      0o640,
      [upper]
    );
    expect(readFileSync(target, "utf8")).toBe('{"A":1}');
    if (POSIX) expect(statSync(target).mode & 0o777).toBe(0o640);
  });

  test("should stamp the parts with now and the owner-only mode by default", async () => {
    const path = join(root, "a.zip");
    const before = Date.now();
    await writeArchive(path, [{ name: "a", data: Buffer.from("x") }]);
    expect(statSync(path).mtimeMs).toBeGreaterThanOrEqual(before - 2000);
    expect(listZip(readFileSync(path)).has("a")).toBe(true);
    if (POSIX) expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("should refuse more parts than a zip without ZIP64 holds, before writing", async () => {
    const path = join(root, "many.zip");
    const parts = Array.from({ length: 0x10000 }, (_, index) => ({
      name: String(index),
      data: new Uint8Array(0),
    }));
    await expect(writeArchive(path, parts)).rejects.toBeInstanceOf(
      ArchiveTooLargeError
    );
    await expect(writeArchive(path, parts)).rejects.toThrow(
      "65536 parts are more than a zip without ZIP64 holds"
    );
  });

  test("should refuse a part or an archive over maxBytes", async () => {
    const big = Buffer.alloc(5000, 1);
    const error = await writeArchive(
      join(root, "a.zip"),
      [{ name: "büyük", data: big, stored: true }],
      { maxBytes: 4000 }
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ArchiveTooLargeError);
    expect(error).toMatchObject({
      name: "ArchiveTooLargeError",
      message: "büyük is larger than a zip without ZIP64 holds",
    });
    // The part fits packed and unpacked, but the archive would pass the limit with its descriptor.
    await expect(
      writeArchive(
        join(root, "b.zip"),
        [{ name: "a", data: Buffer.alloc(40) }],
        { maxBytes: 45 }
      )
    ).rejects.toBeInstanceOf(ArchiveTooLargeError);
    // Uncompressed size within, packed size over: random bytes grow when deflated.
    await expect(
      writeArchive(
        join(root, "c.zip"),
        [{ name: "n", data: randomBytes(300) }],
        { maxBytes: 301 }
      )
    ).rejects.toBeInstanceOf(ArchiveTooLargeError);
    // A limit above what a zip holds is held to the zip's.
    await expect(
      writeArchive(join(root, "d.zip"), [{ name: "a", data: big }], {
        maxBytes: Number.MAX_SAFE_INTEGER,
      })
    ).resolves.toBeGreaterThan(0);
  });

  test("should refuse a file that is not an archive, or whose directory runs past it", async () => {
    const junk = join(root, "junk");
    writeFileSync(junk, "not a zip at all");
    expect(((await codeOf(readArchiveEntries(junk))) as unknown[])[0]).toBe(
      "CORRUPT_FILE"
    );
    const { path } = await sample();
    const bytes = readFileSync(path);
    bytes.writeUInt32LE(bytes.length, bytes.length - 22 + 16);
    writeFileSync(path, bytes);
    expect(await codeOf(readArchiveEntries(path))).toEqual([
      "CORRUPT_FILE",
      "central directory runs past the file",
    ]);
  });

  test("should refuse a part whose local header is damaged or missing", async () => {
    const { path } = await sample();
    const entries = await readArchiveEntries(path);
    const manifest = entries.get("manifest.json") as never as {
      localOffset: number;
    };
    const bytes = readFileSync(path);
    bytes.writeUInt32LE(0, manifest.localOffset);
    writeFileSync(path, bytes);
    expect(await codeOf(readArchiveEntry(path, manifest as never))).toEqual([
      "CORRUPT_FILE",
      "local header is damaged",
    ]);
    // A header past the end of the file reads short.
    expect(
      await codeOf(
        readArchiveEntry(path, {
          ...(manifest as object),
          localOffset: bytes.length - 4,
        } as never)
      )
    ).toEqual(["CORRUPT_FILE", "local header is damaged"]);
  });

  test("should refuse an unknown method, a size or CRC that does not match, and bytes that do not inflate", async () => {
    const { path } = await sample();
    const entries = await readArchiveEntries(path);
    const manifest = entries.get("manifest.json") as never as Record<
      string,
      number
    >;
    expect(
      await codeOf(readArchiveEntry(path, { ...manifest, method: 12 } as never))
    ).toEqual(["CORRUPT_FILE", "compression method 12 is not supported"]);
    expect(
      await codeOf(
        readArchiveEntry(path, {
          ...manifest,
          uncompressedSize: (manifest.uncompressedSize as number) + 1,
        } as never)
      )
    ).toEqual(["CORRUPT_FILE", "manifest.json: size does not match"]);
    expect(
      await codeOf(
        readArchiveEntry(path, {
          ...manifest,
          crc: ((manifest.crc as number) + 1) >>> 0,
        } as never)
      )
    ).toEqual(["CORRUPT_FILE", "CRC mismatch in manifest.json"]);
    // The stored part read as deflated: its bytes are no deflate stream.
    const stored = entries.get("ham") as never as Record<string, number>;
    expect(
      await codeOf(readArchiveEntry(path, { ...stored, method: 8 } as never))
    ).toEqual(["CORRUPT_FILE", "ham does not inflate"]);
  });

  test("should refuse a part that declares more than maxBytes before reading it", async () => {
    const { path } = await sample();
    const entries = await readArchiveEntries(path);
    expect(
      await codeOf(readArchiveEntry(path, entries.get("veri.db") as never, 10))
    ).toEqual(["TOO_LARGE", "veri.db declares 28000 bytes"]);
  });
});
