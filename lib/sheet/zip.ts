import { Buffer } from "node:buffer";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

import type { SheetErrorCode } from "@handijitcom/data";

/**
 * Thrown deep inside the readers so they stay linear; `readSpreadsheet` catches it at the
 * boundary and returns a typed result instead.
 */
export class SheetError extends Error {
  constructor(
    readonly code: SheetErrorCode,
    detail: string
  ) {
    super(detail);
    this.name = "SheetError";
  }
}

/** One file of a zip as its central directory describes it. */
export type ZipEntry = {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
};

/** A zip bomb guard: no single part of a real workbook or e-document comes near this. */
export const MAX_ENTRY_BYTES = 100 * 1024 * 1024;
/** All the parts of one workbook together (xlsx-read checks the sum before extracting). */
export const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
/** A backup's database: the largest entry a plain (non-ZIP64) archive can hold. */
export const BACKUP_MAX_ENTRY_BYTES = 0xfffffffe;

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const END_SIZE = 22;
const CENTRAL_SIZE = 46;
const LOCAL_SIZE = 30;
const MAX_COMMENT = 0xffff;
const STORED = 0;
const DEFLATE = 8;
const FLAG_ENCRYPTED = 0x1;
const FLAG_UTF8 = 0x800;
const ZIP64_MARK = 0xffffffff;
/** The most entries a zip without ZIP64 counts (16 bits in its end record). */
export const MAX_ENTRIES = 0xffff;

const corrupt = (detail: string): SheetError =>
  new SheetError("CORRUPT_FILE", detail);

const asBuffer = (bytes: Uint8Array): Buffer =>
  Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** The end-of-central-directory record sits in the last 22 + comment bytes. */
const findEnd = (buf: Buffer): number => {
  const lowest = Math.max(0, buf.length - END_SIZE - MAX_COMMENT);
  for (let at = buf.length - END_SIZE; at >= lowest; at -= 1) {
    if (buf.readUInt32LE(at) === SIG_END) return at;
  }
  throw corrupt("zip end record not found");
};

const readCentralEntry = (
  buf: Buffer,
  at: number
): { entry: ZipEntry; next: number } => {
  if (at + CENTRAL_SIZE > buf.length || buf.readUInt32LE(at) !== SIG_CENTRAL) {
    throw corrupt("central directory entry is damaged");
  }
  const flags = buf.readUInt16LE(at + 8);
  const nameLength = buf.readUInt16LE(at + 28);
  const next =
    at +
    CENTRAL_SIZE +
    nameLength +
    buf.readUInt16LE(at + 30) +
    buf.readUInt16LE(at + 32);
  if (next > buf.length)
    throw corrupt("central directory entry runs past the file");
  const nameBytes = buf.subarray(
    at + CENTRAL_SIZE,
    at + CENTRAL_SIZE + nameLength
  );
  const name = nameBytes
    .toString(flags & FLAG_UTF8 ? "utf8" : "latin1")
    .replace(/\\/g, "/");
  const entry: ZipEntry = {
    name,
    method: buf.readUInt16LE(at + 10),
    flags,
    crc: buf.readUInt32LE(at + 16),
    compressedSize: buf.readUInt32LE(at + 20),
    uncompressedSize: buf.readUInt32LE(at + 24),
    localOffset: buf.readUInt32LE(at + 42),
  };
  return { entry, next };
};

/**
 * Where a zip's central directory is, from a buffer holding the end of the file (the last
 * 22 + 65 535 bytes are enough): how many entries, how long, and at which offset of the file.
 */
export const zipDirectoryOf = (
  tail: Uint8Array
): { count: number; size: number; offset: number } => {
  const buf = asBuffer(tail);
  if (buf.length < END_SIZE) throw corrupt("file too short for a zip");
  const end = findEnd(buf);
  const offset = buf.readUInt32LE(end + 16);
  if (offset === ZIP64_MARK) throw corrupt("ZIP64 archives are not supported");
  return {
    count: buf.readUInt16LE(end + 10),
    size: buf.readUInt32LE(end + 12),
    offset,
  };
};

/** The entries of a central directory read on its own (`directory` starts at its first byte). */
export const parseZipDirectory = (
  directory: Uint8Array,
  count: number
): Map<string, ZipEntry> => {
  const buf = asBuffer(directory);
  const entries = new Map<string, ZipEntry>();
  let at = 0;
  for (let index = 0; index < count; index += 1) {
    const { entry, next } = readCentralEntry(buf, at);
    entries.set(entry.name, entry);
    at = next;
  }
  return entries;
};

/** The zip format's constants, for the streaming backup archive (`writeArchive` in /node). */
export const ZIP = {
  SIG_LOCAL,
  SIG_CENTRAL,
  SIG_END,
  END_SIZE,
  CENTRAL_SIZE,
  LOCAL_SIZE,
  STORED,
  DEFLATE,
  FLAG_UTF8,
  MAX_ENTRIES,
} as const;
export { dosDateTime };

/** Lists a zip's entries by name; throws `SheetError` for anything that is not a sound zip. */
export const listZip = (bytes: Uint8Array): Map<string, ZipEntry> => {
  const buf = asBuffer(bytes);
  if (buf.length < END_SIZE) throw corrupt("file too short for a zip");
  const end = findEnd(buf);
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  if (at === ZIP64_MARK) throw corrupt("ZIP64 archives are not supported");
  const entries = new Map<string, ZipEntry>();
  for (let index = 0; index < count; index += 1) {
    const { entry, next } = readCentralEntry(buf, at);
    entries.set(entry.name, entry);
    at = next;
  }
  return entries;
};

const inflate = (data: Buffer, expected: number): Buffer => {
  try {
    return inflateRawSync(data, { maxOutputLength: Math.max(expected, 1) });
  } catch {
    // Damaged data, or more output than the directory promised (a lying zip bomb).
    throw corrupt("entry data does not inflate to its declared size");
  }
};

/** Extracts one entry, verifying its size and CRC-32 so a damaged file never reads as data. */
export const extractZip = (
  bytes: Uint8Array,
  entry: ZipEntry,
  { maxBytes = MAX_ENTRY_BYTES }: { maxBytes?: number } = {}
): Buffer => {
  const buf = asBuffer(bytes);
  if (entry.flags & FLAG_ENCRYPTED)
    throw new SheetError("ENCRYPTED", "zip entry is encrypted");
  if (
    entry.uncompressedSize === ZIP64_MARK ||
    entry.compressedSize === ZIP64_MARK
  ) {
    throw corrupt("ZIP64 entries are not supported");
  }
  if (entry.uncompressedSize > maxBytes) {
    throw new SheetError(
      "TOO_LARGE",
      `entry ${entry.name} declares ${entry.uncompressedSize} bytes`
    );
  }
  const at = entry.localOffset;
  if (at + LOCAL_SIZE > buf.length || buf.readUInt32LE(at) !== SIG_LOCAL) {
    throw corrupt("local header is damaged");
  }
  const start =
    at + LOCAL_SIZE + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28);
  const stop = start + entry.compressedSize;
  if (stop > buf.length) throw corrupt("entry data runs past the file");
  const data = buf.subarray(start, stop);
  let out: Buffer;
  if (entry.method === STORED) out = data;
  else if (entry.method === DEFLATE)
    out = inflate(data, entry.uncompressedSize);
  else throw corrupt(`compression method ${entry.method} is not supported`);
  if (out.length !== entry.uncompressedSize)
    throw corrupt("entry size does not match");
  if (crc32(out) >>> 0 !== entry.crc)
    throw corrupt(`CRC mismatch in ${entry.name}`);
  return out;
};

/** A file to put into a zip. */
export type ZipInput = { name: string; data: Uint8Array };

/** The years an MS-DOS date counts from 1980: seven bits, so 1980 to 2107. */
const MAX_DOS_YEAR = 127;

/**
 * MS-DOS date and time, the only timestamp a plain zip header carries. The year is held to
 * 1980–2107, the range its seven bits hold; a later one would spill into the next field.
 */
const dosDateTime = (date: Date): { time: number; date: number } => ({
  time:
    (date.getHours() << 11) |
    (date.getMinutes() << 5) |
    Math.floor(date.getSeconds() / 2),
  date:
    (Math.min(Math.max(date.getFullYear() - 1980, 0), MAX_DOS_YEAR) << 9) |
    ((date.getMonth() + 1) << 5) |
    date.getDate(),
});

/** Builds a deflated zip; xlsx needs nothing more (no ZIP64, no encryption, no comments). */
export const writeZip = (
  files: readonly ZipInput[],
  now: Date = new Date()
): Uint8Array => {
  // The end record counts entries in 16 bits; more would need ZIP64.
  if (files.length > MAX_ENTRIES)
    throw new SheetError(
      "TOO_LARGE",
      `${String(files.length)} entries are more than a zip without ZIP64 holds`
    );
  const stamp = dosDateTime(now);
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = asBuffer(file.data);
    const packed = deflateRawSync(data);
    const crc = crc32(data) >>> 0;
    const local = Buffer.alloc(LOCAL_SIZE);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(DEFLATE, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const header = Buffer.alloc(CENTRAL_SIZE);
    header.writeUInt32LE(SIG_CENTRAL, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(20, 6);
    local.copy(header, 8, 6, 30);
    header.writeUInt32LE(offset, 42);
    chunks.push(local, name, packed);
    central.push(header, name);
    offset += local.length + name.length + packed.length;
  }
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const end = Buffer.alloc(END_SIZE);
  end.writeUInt32LE(SIG_END, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...central, end]);
};
