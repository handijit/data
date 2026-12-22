import { Buffer } from "node:buffer";
import { createReadStream, createWriteStream } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { PassThrough, Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  crc32,
  createDeflateRaw,
  createInflateRaw,
  deflateRawSync,
} from "node:zlib";

import {
  dosDateTime,
  parseZipDirectory,
  SheetError,
  ZIP,
  zipDirectoryOf,
  type ZipEntry,
} from "@handijitcom/data/sheet";

/**
 * The backup archive, streamed to and from disk: a database of gigabytes never sits in memory
 * whole (Node reads at most 2 GiB into one buffer). A plain zip (no ZIP64, so up to 4 GiB per
 * part), deflated, with each part's CRC and sizes after its data (a data descriptor), which any
 * unzip tool reads; the in-memory reader (`listZip`, `extractZip`) reads it as well.
 */

/**
 * A part of an archive: bytes in memory, or a file streamed from disk. `stored`: written as it
 * is, without deflating (bytes that do not compress).
 */
export type ArchiveInput =
  | { name: string; data: Uint8Array; stored?: boolean }
  | { name: string; path: string; stored?: boolean };

const FLAG_DESCRIPTOR = 0x8;
const SIG_DESCRIPTOR = 0x08074b50;
const DESCRIPTOR_SIZE = 16;
const LIMIT = 0xffffffff;

/** The parts do not fit a zip without ZIP64: a part or the archive of 4 GiB, or 65 535 parts. */
export class ArchiveTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveTooLargeError";
  }
}

const corrupt = (detail: string): SheetError =>
  new SheetError("CORRUPT_FILE", detail);

/** Counts and checksums what passes through. */
const meter = () => {
  let crc = 0;
  let size = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      crc = crc32(chunk, crc);
      size += chunk.length;
      done(null, chunk);
    },
  });
  return { stream, result: () => ({ crc: crc >>> 0, size }) };
};

/** Options of `writeArchive`. */
export type WriteArchiveOptions = {
  /** The parts' time stamp. Default: now. */
  when?: Date;
  /** The new file's mode. Default 0o600 (the owner only). */
  mode?: number;
  /**
   * The largest a part, packed or not, and the archive before its directory may grow; at most
   * (and by default) just under 4 GiB, what a zip without ZIP64 holds.
   */
  maxBytes?: number;
};

/** Writes the archive to `target`, part by part; returns its size in bytes. */
export const writeArchive = async (
  target: string,
  inputs: readonly ArchiveInput[],
  {
    when = new Date(),
    mode = 0o600,
    maxBytes = LIMIT,
  }: WriteArchiveOptions = {}
): Promise<number> => {
  const limit = Math.min(maxBytes, LIMIT);
  if (inputs.length > ZIP.MAX_ENTRIES)
    throw new ArchiveTooLargeError(
      `${String(inputs.length)} parts are more than a zip without ZIP64 holds`
    );
  const stamp = dosDateTime(when);
  const handle = await open(target, "w", mode);
  const central: Buffer[] = [];
  let offset = 0;
  const write = async (bytes: Buffer): Promise<void> => {
    await handle.write(bytes, 0, bytes.length, offset);
    offset += bytes.length;
  };
  try {
    for (const input of inputs) {
      const name = Buffer.from(input.name, "utf8");
      const start = offset;
      const local = Buffer.alloc(ZIP.LOCAL_SIZE);
      local.writeUInt32LE(ZIP.SIG_LOCAL, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(ZIP.FLAG_UTF8 | FLAG_DESCRIPTOR, 6);
      local.writeUInt16LE(input.stored === true ? ZIP.STORED : ZIP.DEFLATE, 8);
      local.writeUInt16LE(stamp.time, 10);
      local.writeUInt16LE(stamp.date, 12);
      local.writeUInt16LE(name.length, 26);
      await write(local);
      await write(name);
      let crc: number;
      let size: number;
      let packedSize: number;
      if ("data" in input) {
        const data = Buffer.from(
          input.data.buffer,
          input.data.byteOffset,
          input.data.byteLength
        );
        const packed = input.stored === true ? data : deflateRawSync(data);
        crc = crc32(data) >>> 0;
        size = data.length;
        packedSize = packed.length;
        await write(packed);
      } else {
        const plain = meter();
        const packedFrom = offset;
        await pipeline(
          createReadStream(input.path),
          plain.stream,
          input.stored === true
            ? new PassThrough()
            : createDeflateRaw({ level: 1 }),
          new Writable({
            write: (chunk: Buffer, _encoding, done) => {
              write(chunk).then(() => done(), done);
            },
          })
        );
        ({ crc, size } = plain.result());
        packedSize = offset - packedFrom;
      }
      // The data descriptor still follows, and the central directory must start below 4 GiB.
      if (
        size >= limit ||
        packedSize >= limit ||
        offset + DESCRIPTOR_SIZE >= limit
      )
        throw new ArchiveTooLargeError(
          `${input.name} is larger than a zip without ZIP64 holds`
        );
      const descriptor = Buffer.alloc(DESCRIPTOR_SIZE);
      descriptor.writeUInt32LE(SIG_DESCRIPTOR, 0);
      descriptor.writeUInt32LE(crc, 4);
      descriptor.writeUInt32LE(packedSize, 8);
      descriptor.writeUInt32LE(size, 12);
      await write(descriptor);
      const header = Buffer.alloc(ZIP.CENTRAL_SIZE);
      header.writeUInt32LE(ZIP.SIG_CENTRAL, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(20, 6);
      local.copy(header, 8, 6, 14);
      header.writeUInt32LE(crc, 16);
      header.writeUInt32LE(packedSize, 20);
      header.writeUInt32LE(size, 24);
      header.writeUInt16LE(name.length, 28);
      header.writeUInt32LE(start, 42);
      central.push(header, name);
    }
    const directoryAt = offset;
    for (const part of central) await write(part);
    const end = Buffer.alloc(ZIP.END_SIZE);
    end.writeUInt32LE(ZIP.SIG_END, 0);
    end.writeUInt16LE(inputs.length, 8);
    end.writeUInt16LE(inputs.length, 10);
    end.writeUInt32LE(offset - directoryAt, 12);
    end.writeUInt32LE(directoryAt, 16);
    await write(end);
    await handle.sync();
    return offset;
  } finally {
    await handle.close();
  }
};

/** An operating system's refusal (`ENOSPC`, `EIO`), as against what zlib says of the bytes. */
export const isSystemError = (error: unknown): boolean =>
  error instanceof Error && "syscall" in error;

const readAt = async (
  handle: FileHandle,
  position: number,
  length: number
): Promise<Buffer> => {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  return buffer.subarray(0, bytesRead);
};

/** The archive's parts by name, read from its central directory only. */
export const readArchiveEntries = async (
  path: string
): Promise<Map<string, ZipEntry>> => {
  const { size } = await stat(path);
  const handle = await open(path, "r");
  try {
    const tailLength = Math.min(size, ZIP.END_SIZE + 0xffff);
    const directory = zipDirectoryOf(
      await readAt(handle, size - tailLength, tailLength)
    );
    if (directory.offset + directory.size > size)
      throw corrupt("central directory runs past the file");
    return parseZipDirectory(
      await readAt(handle, directory.offset, directory.size),
      directory.count
    );
  } finally {
    await handle.close();
  }
};

/** Where a part's data starts (after its local header, whose name and extra field may differ). */
const dataStart = async (path: string, entry: ZipEntry): Promise<number> => {
  const handle = await open(path, "r");
  try {
    const local = await readAt(handle, entry.localOffset, ZIP.LOCAL_SIZE);
    if (
      local.length < ZIP.LOCAL_SIZE ||
      local.readUInt32LE(0) !== ZIP.SIG_LOCAL
    )
      throw corrupt("local header is damaged");
    return (
      entry.localOffset +
      ZIP.LOCAL_SIZE +
      local.readUInt16LE(26) +
      local.readUInt16LE(28)
    );
  } finally {
    await handle.close();
  }
};

/**
 * Streams one part into a sink, checking its size and CRC on the way. The sink is made once the
 * stream is ready to listen to it: one that failed earlier would end the process unheard.
 */
const streamEntry = async (
  path: string,
  entry: ZipEntry,
  sink: () => NodeJS.WritableStream
): Promise<void> => {
  if (entry.method !== ZIP.STORED && entry.method !== ZIP.DEFLATE)
    throw corrupt(
      `compression method ${String(entry.method)} is not supported`
    );
  const start = await dataStart(path, entry);
  const plain = meter();
  // An empty part has no bytes to read: a stream from `start` to `start - 1` is refused.
  const source =
    entry.compressedSize === 0
      ? Readable.from([])
      : createReadStream(path, {
          start,
          end: start + entry.compressedSize - 1,
        });
  try {
    await pipeline([
      source,
      ...(entry.method === ZIP.DEFLATE ? [createInflateRaw()] : []),
      plain.stream,
      sink(),
    ]);
  } catch (error) {
    // A full disk or a drive taken out is not the archive's damage.
    if (isSystemError(error)) throw error;
    throw corrupt(`${entry.name} does not inflate`);
  }
  const { crc, size } = plain.result();
  if (size !== entry.uncompressedSize)
    throw corrupt(`${entry.name}: size does not match`);
  if (crc !== entry.crc >>> 0) throw corrupt(`CRC mismatch in ${entry.name}`);
};

/** A small part (a manifest, an image) into memory; refused above `maxBytes`. */
export const readArchiveEntry = async (
  path: string,
  entry: ZipEntry,
  maxBytes = 100 * 1024 * 1024
): Promise<Buffer> => {
  if (entry.uncompressedSize > maxBytes)
    throw new SheetError(
      "TOO_LARGE",
      `${entry.name} declares ${String(entry.uncompressedSize)} bytes`
    );
  const chunks: Buffer[] = [];
  await streamEntry(
    path,
    entry,
    () =>
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          chunks.push(chunk);
          done();
        },
      })
  );
  return Buffer.concat(chunks);
};

/** A part streamed into a file of its own (a backup's database). */
export const extractArchiveEntry = async (
  path: string,
  entry: ZipEntry,
  target: string,
  mode = 0o600
): Promise<void> => {
  await streamEntry(path, entry, () => createWriteStream(target, { mode }));
};
