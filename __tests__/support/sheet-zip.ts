import { Buffer } from "node:buffer";
import { crc32, deflateRawSync } from "node:zlib";

/** One entry of a hand-built zip; every header field can be bent to make a damaged file. */
export type RawZipEntry = {
  name: string;
  data: Uint8Array | string;
  /** 0 stored, 8 deflated (default), anything else unsupported. */
  method?: number;
  flags?: number;
  /** Overrides of what the central directory declares. */
  crc?: number;
  compressedSize?: number;
  uncompressedSize?: number;
  /** The name's bytes as given (latin1) instead of UTF-8. */
  nameEncoding?: "utf8" | "latin1";
  /** Bytes of the local header's extra field. */
  localExtra?: number;
  /** Where the central directory says the local header is. */
  localOffset?: number;
};

/** Options of the end record. */
export type RawZipOptions = {
  /** Overrides the entry count of the end record. */
  count?: number;
  /** Overrides the central directory offset of the end record. */
  centralOffset?: number;
  /** A comment after the end record. */
  comment?: string;
};

/**
 * Writes a zip byte by byte, the way a real archiver does, so a test can store an entry
 * uncompressed, flag it as encrypted or make it lie about its size, CRC or offset.
 */
export const rawZip = (
  entries: readonly RawZipEntry[],
  { count, centralOffset, comment = "" }: RawZipOptions = {}
): Buffer => {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.from(
      typeof entry.data === "string" ? Buffer.from(entry.data) : entry.data
    );
    const method = entry.method ?? 8;
    const packed = method === 8 ? deflateRawSync(data) : data;
    const flags = entry.flags ?? 0;
    const name = Buffer.from(entry.name, entry.nameEncoding ?? "utf8");
    const crc = entry.crc ?? crc32(data) >>> 0;
    const compressed = entry.compressedSize ?? packed.length;
    const size = entry.uncompressedSize ?? data.length;
    const extra = Buffer.alloc(entry.localExtra ?? 0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed, 18);
    local.writeUInt32LE(size, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed, 20);
    central.writeUInt32LE(size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(entry.localOffset ?? offset, 42);
    locals.push(local, name, extra, packed);
    centrals.push(central, name);
    offset += local.length + name.length + extra.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const commentBytes = Buffer.from(comment, "latin1");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count ?? entries.length, 8);
  end.writeUInt16LE(count ?? entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(centralOffset ?? offset, 16);
  end.writeUInt16LE(commentBytes.length, 20);
  return Buffer.concat([...locals, directory, end, commentBytes]);
};
