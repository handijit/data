import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

import { DATA_TEXTS, DataError, SchemaTooNewError } from "@handijitcom/data";
import type { DataKey, RecoveryEnvelope } from "@handijitcom/data";

import { isRecoveryEnvelope, keyIdOf } from "./data-key";
import { flush, PRIVATE_FILE } from "./private-files";

/**
 * The files of an encrypted database (`docs` in the README, "An encrypted data file"):
 *
 * - the copy (`veri.db`): the whole database in parts (`encrypted-parts.ts`), sealed in frames of
 *   4 MB;
 * - the journal (`veri.db-gunluk`): one record per saved request since that copy.
 *
 * Both are a plain header and a row of records. A record is sealed with AES-256-GCM under a key
 * derived (HKDF) from the data key and the file's own random id, with a random nonce; its
 * place, kind and length and the header's hash are its additional data, so a record moved,
 * repeated, left out or brought from another file does not open.
 */

const MAGIC = Buffer.from("HDSIFRE1");
/** How every plain database starts. https://www.sqlite.org/fileformat.html#magic_header_string */
const PLAIN_MAGIC = Buffer.from("SQLite format 3");
const MARK = Buffer.from("KYT1");
const CIPHER = "aes-256-gcm";
const FORMAT = 1;
/** The copy's: a row of parts. Its first form was one image, which reads as one part. */
const COPY_FORMAT = 2;
const FRAME = 4 * 1024 * 1024;
const MAX_HEADER = 64 * 1024;
/** mark 4, length 4, kind 1, place 8, nonce 12, tag 16 */
const RECORD_HEAD = 45;

/** What follows the data file's name for its journal. */
export const JOURNAL_SUFFIX = "-gunluk";
/** What follows a file's name while it is written. */
export const PARTIAL_SUFFIX = ".yeni";

const FRAME_MORE = 0;
const FRAME_LAST = 1;
const JOURNAL_BEGIN = 2;
const JOURNAL_CHANGES = 3;
const JOURNAL_END = 4;
/** The last frame of a part that another part follows. */
const FRAME_PART = 5;

type Header = {
  v: number;
  kind: "database" | "journal" | "file";
  /** The file's own random id; its key is derived from it. */
  id: string;
  /** The key the file needs, and the envelope its recovery code opens. */
  recovery: RecoveryEnvelope;
  /** A copy: the id of the copy it took the place of, whose journal it holds. */
  previous?: string | null;
  /** A journal: the id of the copy its changes follow. */
  copy?: string;
};

/**
 * An encrypted file that does not read as it was written. It carries SQLite's own code for a
 * damaged file, so the host treats both the same (`isCorruption`).
 */
export class DamagedFileError extends Error {
  readonly errcode = 11;

  constructor(detail: string) {
    super(`The encrypted file is damaged: ${detail}`);
    this.name = "DamagedFileError";
  }
}

export const newFileId = (): string => randomBytes(16).toString("hex");

const fileKey = (key: Uint8Array, header: Header): Buffer =>
  Buffer.from(
    hkdfSync(
      "sha256",
      key,
      Buffer.from(header.id, "hex"),
      `handijit data v1 ${header.kind}`,
      32
    )
  );

/** A file's key and the hash of its header, which every record is bound to. */
type Seal = { key: Buffer; header: Buffer };

const sealOf = (key: Uint8Array, header: Header, bytes: Buffer): Seal => ({
  key: fileKey(key, header),
  header: createHash("sha256").update(bytes).digest(),
});

const contextOf = (
  seal: Seal,
  place: number,
  kind: number,
  length: number
): Buffer => {
  const bytes = Buffer.alloc(13);
  bytes.writeBigUInt64LE(BigInt(place));
  bytes[8] = kind;
  bytes.writeUInt32LE(length, 9);
  return Buffer.concat([seal.header, bytes]);
};

const sealRecord = (
  seal: Seal,
  place: number,
  kind: number,
  plain: Uint8Array
): [Buffer, Buffer] => {
  const nonce = randomBytes(12);
  const cipher = createCipheriv(CIPHER, seal.key, nonce);
  cipher.setAAD(contextOf(seal, place, kind, plain.length));
  const body = cipher.update(plain);
  cipher.final();
  const head = Buffer.alloc(RECORD_HEAD);
  MARK.copy(head);
  head.writeUInt32LE(plain.length, 4);
  head[8] = kind;
  head.writeBigUInt64LE(BigInt(place), 9);
  nonce.copy(head, 17);
  cipher.getAuthTag().copy(head, 29);
  return [head, body];
};

type Opened = { kind: number; plain: Buffer; next: number };

/** The record at `offset`; null when there is no whole, authentic record of that place. */
const openRecord = (
  seal: Seal,
  bytes: Buffer,
  offset: number,
  expected: number | null
): Opened | null => {
  const body = offset + RECORD_HEAD;
  if (body > bytes.length) return null;
  if (!bytes.subarray(offset, offset + 4).equals(MARK)) return null;
  const length = bytes.readUInt32LE(offset + 4);
  const kind = bytes[offset + 8] as number;
  const place = Number(bytes.readBigUInt64LE(offset + 9));
  if (expected !== null && place !== expected) return null;
  if (body + length > bytes.length) return null;
  const decipher = createDecipheriv(
    CIPHER,
    seal.key,
    bytes.subarray(offset + 17, offset + 29)
  );
  decipher.setAAD(contextOf(seal, place, kind, length));
  decipher.setAuthTag(bytes.subarray(offset + 29, body));
  const plain = decipher.update(bytes.subarray(body, body + length));
  try {
    decipher.final();
  } catch {
    return null;
  }
  return { kind, plain, next: body + length };
};

const headerBytes = (header: Header): Buffer => {
  const json = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(json.length);
  return Buffer.concat([MAGIC, length, json]);
};

const notEncrypted = (): DataError =>
  new DataError(DATA_TEXTS.encryption.notEncrypted, "NOT_ENCRYPTED");

/**
 * Reads the header at the start of a file's bytes. Only a plain database is "not encrypted"; any
 * other start is damage (a zeroed sector, an empty file), whose way on is a backup.
 */
const parseHeader = (
  start: Buffer
): { header: Header; bytes: Buffer; end: number } => {
  if (!start.subarray(0, MAGIC.length).equals(MAGIC))
    throw start.subarray(0, PLAIN_MAGIC.length).equals(PLAIN_MAGIC)
      ? notEncrypted()
      : new DamagedFileError("header");
  const from = MAGIC.length + 4;
  const end = start.length < from ? 0 : from + start.readUInt32LE(MAGIC.length);
  if (end === 0 || end > start.length) throw new DamagedFileError("header");
  let header: Header | null;
  try {
    header = JSON.parse(start.toString("utf8", from, end)) as Header | null;
  } catch {
    throw new DamagedFileError("header");
  }
  if (typeof header?.v === "number" && header.v > COPY_FORMAT)
    throw new SchemaTooNewError(header.v, COPY_FORMAT, "encrypted file");
  if (
    header === null ||
    !/^[0-9a-f]{32}$/.test(String(header.id)) ||
    !isRecoveryEnvelope(header.recovery)
  )
    throw new DamagedFileError("header");
  return { header, bytes: start.subarray(0, end), end };
};

/** A record that did not open: the file is of another key, or damaged. */
const unreadable = (key: DataKey, header: Header, detail: string): Error =>
  header.recovery.keyId === keyIdOf(key.key)
    ? new DamagedFileError(detail)
    : new DataError(DATA_TEXTS.encryption.wrongKey, "ENCRYPTION_KEY_WRONG");

const readStart = (file: number, size: number): Buffer => {
  const start = Buffer.alloc(Math.min(size, MAX_HEADER));
  readSync(file, start, 0, start.length, 0);
  return start;
};

const headerOf = (path: string): Header => {
  const file = openSync(path, "r");
  try {
    return parseHeader(readStart(file, fstatSync(file).size)).header;
  } finally {
    closeSync(file);
  }
};

/** The recovery envelope an encrypted data file or backup copy carries (no key needed). */
export const readRecoveryEnvelope = (path: string): RecoveryEnvelope =>
  headerOf(path).recovery;

/** The id of the copy at `path`. */
export const copyIdOf = (path: string): string => headerOf(path).id;

const writeAll = (file: number, bytes: Uint8Array, at: number): number => {
  let written = 0;
  while (written < bytes.length)
    written += writeSync(
      file,
      bytes,
      written,
      bytes.length - written,
      at + written
    );
  return at + written;
};

/** Writes a file whole and synced, or leaves nothing of it. */
const writeWhole = (path: string, parts: Iterable<Uint8Array>): number => {
  const file = openSync(path, "w", PRIVATE_FILE);
  try {
    let at = 0;
    for (const part of parts) at = writeAll(file, part, at);
    fsyncSync(file);
    closeSync(file);
    return at;
  } catch (error) {
    closeSync(file);
    rmSync(path, { force: true });
    throw error;
  }
};

type Frame = { plain: Uint8Array; kind: number };

/** The parts in frames; the last one is known only when no other follows. */
const framesOf = function* (parts: Iterable<Uint8Array>): Generator<Frame> {
  let held: Buffer | null = null;
  for (const part of parts) {
    // A part's memory is given back when the next is asked for, so its last frame is a copy.
    if (held !== null) yield { plain: held, kind: FRAME_PART };
    const whole = Math.max(0, Math.ceil(part.length / FRAME) - 1) * FRAME;
    for (let from = 0; from < whole; from += FRAME)
      yield { plain: part.subarray(from, from + FRAME), kind: FRAME_MORE };
    held = Buffer.from(part.subarray(whole));
  }
  // A database is never without its first part, the list.
  yield { plain: held as Buffer, kind: FRAME_LAST };
};

const sealedFrames = function* (
  key: Uint8Array,
  header: Header,
  frames: Iterable<Frame>
): Generator<Uint8Array> {
  const bytes = headerBytes(header);
  const seal = sealOf(key, header, bytes);
  yield bytes;
  let place = 0;
  for (const { plain, kind } of frames) {
    yield* sealRecord(seal, place, kind, plain);
    place += 1;
  }
};

/** Which copy a new one is: its id, and the id of the one whose place it takes. */
type CopyIdentity = { id: string; previous: string | null };

/** Writes a database's parts as an encrypted copy, whole and synced, at `path`. */
export const writeCopy = (
  path: string,
  { key, recovery }: DataKey,
  parts: Iterable<Uint8Array>,
  { id, previous }: CopyIdentity
): void => {
  const header: Header = {
    v: COPY_FORMAT,
    kind: "database",
    id,
    previous,
    recovery,
  };
  writeWhole(path, sealedFrames(key, header, framesOf(parts)));
};

type OpenCopy = { header: Header; frames: () => Generator<Frame> };

/** Opens the copy at `path` frame by frame; a frame that does not open throws. */
const withCopy = <T>(
  path: string,
  key: DataKey,
  work: (copy: OpenCopy) => T
): T => {
  const file = openSync(path, "r");
  try {
    const fileSize = fstatSync(file).size;
    const { header, bytes, end } = parseHeader(readStart(file, fileSize));
    if (header.kind !== "database") throw new DamagedFileError("not a copy");
    const seal = sealOf(key.key, header, bytes);
    const frames = function* (): Generator<Frame> {
      const buffer = Buffer.allocUnsafeSlow(FRAME + RECORD_HEAD);
      let at = end;
      let isLast = false;
      for (let place = 0; at < fileSize && !isLast; place += 1) {
        const length = readSync(file, buffer, 0, buffer.length, at);
        const frame = openRecord(seal, buffer.subarray(0, length), 0, place);
        if (frame === null)
          throw unreadable(key, header, `copy frame ${String(place)}`);
        at += frame.next;
        isLast = frame.kind === FRAME_LAST;
        yield { plain: frame.plain, kind: frame.kind };
      }
      if (!isLast || at < fileSize) throw new DamagedFileError("copy length");
    };
    return work({ header, frames });
  } finally {
    closeSync(file);
  }
};

/** Frames put together again, a part at a time. */
const partsOf = function* (frames: Iterable<Frame>): Generator<Uint8Array> {
  let held: Uint8Array[] = [];
  for (const { plain, kind } of frames) {
    held.push(plain);
    if (kind === FRAME_MORE) continue;
    const part = new Uint8Array(
      held.reduce((sum, { length }) => sum + length, 0)
    );
    let at = 0;
    for (const piece of held) {
      part.set(piece, at);
      at += piece.length;
    }
    held = [];
    yield part;
  }
};

/** Reads the copy at `path`: `load` takes the database's parts, and is told the copy's identity. */
export const readCopy = <T>(
  path: string,
  key: DataKey,
  load: (parts: Iterable<Uint8Array>) => T
): CopyIdentity & { recovery: RecoveryEnvelope; database: T } =>
  withCopy(path, key, ({ header, frames }) => ({
    id: header.id,
    previous: header.previous ?? null,
    recovery: header.recovery,
    database: load(partsOf(frames())),
  }));

/**
 * Writes the copy at `source` again at `target` under `to` (its key, its recovery envelope), a
 * frame at a time: the database is never whole in memory and never plain on the disk.
 */
export const resealCopy = (
  source: string,
  from: DataKey,
  target: string,
  to: DataKey,
  { id, previous }: CopyIdentity
): void => {
  withCopy(source, from, ({ frames }) => {
    const header: Header = {
      v: COPY_FORMAT,
      kind: "database",
      id,
      previous,
      recovery: to.recovery,
    };
    writeWhole(target, sealedFrames(to.key, header, frames()));
  });
};

/** The open journal: where the next record goes. */
export type Journal = {
  readonly size: () => number;
  /** Adds one record and syncs it; on a failure nothing of it stays in the file. */
  readonly append: (changes: Uint8Array) => void;
  /** Marks a clean end (every record before it must read from now on) and closes the file. */
  readonly close: () => void;
  /** Closes the file as it is. */
  readonly abandon: () => void;
};

const openJournal = (
  path: string,
  seal: Seal,
  start: { size: number; place: number }
): Journal => {
  const file = openSync(path, "r+");
  let { size, place } = start;
  let isOpen = true;
  const add = (kind: number, plain: Uint8Array): void => {
    const record = Buffer.concat(sealRecord(seal, place, kind, plain));
    try {
      writeAll(file, record, size);
      fsyncSync(file);
    } catch (error) {
      try {
        ftruncateSync(file, size);
      } catch {
        // A cut record at the end is dropped when the file opens again.
      }
      throw error;
    }
    size += record.length;
    place += 1;
  };
  const abandon = (): void => {
    if (isOpen) closeSync(file);
    isOpen = false;
  };
  return {
    size: () => size,
    append: (changes) => add(JOURNAL_CHANGES, changes),
    close: () => {
      try {
        add(JOURNAL_END, new Uint8Array(0));
      } catch {
        // Every change is saved already; only the mark of a clean end is missing.
      }
      abandon();
    },
    abandon,
  };
};

/** Writes an empty journal that follows the copy `copy`, beside its place. */
const writeJournal = (
  path: string,
  { key, recovery }: DataKey,
  copy: string
) => {
  const header: Header = {
    v: FORMAT,
    kind: "journal",
    id: newFileId(),
    copy,
    recovery,
  };
  const bytes = headerBytes(header);
  const seal = sealOf(key, header, bytes);
  const size = writeWhole(`${path}${PARTIAL_SUFFIX}`, [
    bytes,
    ...sealRecord(seal, 0, JOURNAL_BEGIN, new Uint8Array(0)),
  ]);
  return { seal, size };
};

/** Puts an empty journal for the copy `copy` in place at once. */
export const startJournal = (
  path: string,
  key: DataKey,
  copy: string
): Journal => {
  const { seal, size } = writeJournal(path, key, copy);
  renameSync(`${path}${PARTIAL_SUFFIX}`, path);
  flush(dirname(path));
  return openJournal(path, seal, { size, place: 1 });
};

/**
 * Replaces the copy at `path` and starts its journal again. Both files are whole and synced
 * before the first rename, and the new copy names the one it replaces: stopped between the two
 * renames, the old journal is known to be inside the new copy and is dropped.
 */
export const replaceCopy = (
  path: string,
  key: DataKey,
  parts: Iterable<Uint8Array>,
  { previous, journal }: { previous: string; journal: Journal }
): { id: string; journal: Journal } => {
  const id = newFileId();
  const journalPath = `${path}${JOURNAL_SUFFIX}`;
  const partial = `${path}${PARTIAL_SUFFIX}`;
  writeCopy(partial, key, parts, { id, previous });
  let started: { seal: Seal; size: number };
  try {
    started = writeJournal(journalPath, key, id);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
  // Windows does not rename over an open file.
  journal.abandon();
  renameSync(partial, path);
  renameSync(`${journalPath}${PARTIAL_SUFFIX}`, journalPath);
  flush(dirname(path));
  return {
    id,
    journal: openJournal(journalPath, started.seal, {
      size: started.size,
      place: 1,
    }),
  };
};

type ReadJournal = {
  seal: Seal;
  changes: Buffer[];
  size: number;
  place: number;
  /** Bytes of a last record that was cut while it was written. */
  torn: number;
};

/**
 * Reads the journal at `path`; `follows` decides by the id of the copy it was written for, and
 * null means that copy's successor already holds it.
 *
 * Every record is synced before the next is written, so a stop leaves at most one cut record, at
 * the very end: it was never answered as saved and is dropped. Anything else that does not read
 * is damage and throws: a break with an authentic record behind it, or after a clean end.
 */
const readJournal = (
  path: string,
  key: DataKey,
  follows: (copy: string) => boolean
): ReadJournal | null => {
  const bytes = readFileSync(path);
  const { header, bytes: head, end } = parseHeader(bytes);
  const seal = sealOf(key.key, header, head);
  const begin = openRecord(seal, bytes, end, 0);
  if (begin?.kind !== JOURNAL_BEGIN)
    throw unreadable(key, header, "journal start");
  if (!follows(String(header.copy))) return null;
  const changes: Buffer[] = [];
  let at = begin.next;
  let place = 1;
  let isClean = false;
  while (at < bytes.length) {
    const record = openRecord(seal, bytes, at, place);
    if (record === null) break;
    isClean = record.kind === JOURNAL_END;
    if (!isClean) changes.push(record.plain);
    at = record.next;
    place += 1;
  }
  if (at < bytes.length) {
    const damaged = (): Error =>
      new DamagedFileError(`journal record ${String(place)}`);
    if (isClean) throw damaged();
    for (
      let next = bytes.indexOf(MARK, at);
      next !== -1;
      next = bytes.indexOf(MARK, next + 1)
    )
      if (openRecord(seal, bytes, next, null) !== null) throw damaged();
  }
  return { seal, changes, size: at, place, torn: bytes.length - at };
};

/** The journal of a copy that is not there: only an empty one may be left behind. */
export const assertNoOrphan = (path: string, key: DataKey): void => {
  const journalPath = `${path}${JOURNAL_SUFFIX}`;
  if (!existsSync(journalPath)) return;
  const missing = (): Error =>
    new DamagedFileError("the copy of the journal is missing");
  let orphan: ReadJournal;
  try {
    orphan = readJournal(journalPath, key, () => true) as ReadJournal;
  } catch (error) {
    // Another key's journal: no code brings the copy back, only a backup does.
    throw error instanceof DataError ? missing() : error;
  }
  if (orphan.place > 1) throw missing();
};

/** The changes saved since the copy `copy`, and the journal open for more. */
export const continueJournal = (
  path: string,
  key: DataKey,
  copy: { id: string; previous: string | null }
): { changes: Buffer[]; open: () => Journal } => {
  const journalPath = `${path}${JOURNAL_SUFFIX}`;
  // A copy is never in place without its journal, so a missing one is lost work.
  if (!existsSync(journalPath))
    throw new DamagedFileError("the journal is missing");
  const read = readJournal(journalPath, key, (follows) => {
    if (follows === copy.id) return true;
    if (follows === copy.previous) return false;
    throw new DamagedFileError("the journal belongs to another copy");
  });
  if (read === null)
    return {
      changes: [],
      open: () => startJournal(journalPath, key, copy.id),
    };
  return {
    changes: read.changes,
    open: () => {
      if (read.torn > 0) {
        const file = openSync(journalPath, "r+");
        try {
          ftruncateSync(file, read.size);
          fsyncSync(file);
        } finally {
          closeSync(file);
        }
      }
      return openJournal(journalPath, read.seal, read);
    },
  };
};

/** Whether bytes are one of this package's encrypted files. */
export const isSealed = (bytes: Uint8Array): boolean =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .subarray(0, MAGIC.length)
    .equals(MAGIC);

/** The seal of a small file is bound to its name too, so two files cannot be swapped. */
const namedSeal = (
  key: Uint8Array,
  header: Header,
  bytes: Buffer,
  name: string
): Seal => sealOf(key, header, Buffer.concat([bytes, Buffer.from(name)]));

/**
 * Encrypts an attachment under the data key, bound to its file name. Sealing twice gives
 * different bytes (a nonce is never used again), so a program compares names, not contents.
 */
export const sealFile = (
  { key, recovery }: DataKey,
  name: string,
  content: Uint8Array
): Uint8Array => {
  const header: Header = {
    v: FORMAT,
    kind: "file",
    id: newFileId(),
    recovery,
  };
  const bytes = headerBytes(header);
  return Buffer.concat([
    bytes,
    ...sealRecord(namedSeal(key, header, bytes, name), 0, FRAME_LAST, content),
  ]);
};

/** The content `sealFile` encrypted; throws when it is not that name's, or damaged. */
export const openSealedFile = (
  key: DataKey,
  name: string,
  sealed: Uint8Array
): Uint8Array => {
  const whole = Buffer.from(
    sealed.buffer,
    sealed.byteOffset,
    sealed.byteLength
  );
  if (!isSealed(sealed)) throw notEncrypted();
  const { header, bytes, end } = parseHeader(whole);
  const record = openRecord(
    namedSeal(key.key, header, bytes, name),
    whole,
    end,
    0
  );
  if (record?.next !== whole.length)
    throw unreadable(key, header, "sealed file");
  return record.plain;
};
