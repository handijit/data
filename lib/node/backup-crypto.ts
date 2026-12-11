import { Buffer } from "node:buffer";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt,
  type ScryptOptions,
} from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import type { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
  createDeflateRaw,
  createInflateRaw,
  deflateRawSync,
  inflateRawSync,
} from "node:zlib";

/**
 * A backup's optional password, as its manifest records it. The key is derived from the
 * password with scrypt (RFC 7914) and each part is compressed (raw deflate) and then sealed
 * with AES-256-GCM under a random 96-bit IV, its name as additional data so that parts cannot
 * be swapped. The manifest itself stays readable (which program, when, what it counts), and
 * carries everything needed to open the parts again except the password.
 *
 * - scrypt: https://nodejs.org/api/crypto.html#cryptoscryptpassword-salt-keylen-options-callback
 * - AES-GCM: https://nodejs.org/api/crypto.html#class-cipheriv (`setAAD`, `getAuthTag`)
 * - Parameters: OWASP Password Storage Cheat Sheet, scrypt N = 2^15, r = 8, p = 3, one of its
 *   equally strong settings (2^17, 8, 1 is another), the one that needs 32 MiB instead of
 *   128 MiB in main's process
 *   (https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html#scrypt)
 * - IV length: NIST SP 800-38D §8.2 (https://doi.org/10.6028/NIST.SP.800-38D)
 */
export type BackupEncryption = {
  version: 1;
  cipher: "aes-256-gcm";
  compression: "deflate-raw";
  kdf: { name: "scrypt"; salt: string; N: number; r: number; p: number };
  /** A seal over nothing: opening it tells a wrong password from a damaged part. */
  check: { iv: string; tag: string };
  /** Each sealed part by its name in the archive. */
  parts: Record<string, { iv: string; tag: string }>;
};

/** Why a sealed backup could not be opened; the backup service turns it into a `BackupError`. */
export class SealError extends Error {
  readonly reason: "WRONG_PASSWORD" | "DAMAGED" | "NEWER";

  constructor(reason: SealError["reason"]) {
    super(reason);
    this.name = "SealError";
    this.reason = reason;
  }
}

const CIPHER = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SALT_BYTES = 16;
const CHECK = Buffer.from("handijit-backup-password-check", "utf8");
/** The memory scrypt may take, at most: what a crafted backup could make us spend. */
const MAX_SCRYPT_MEMORY = 256 * 1024 * 1024;

/** OWASP's scrypt cost for p = 3, as the power of two of N. */
export const DEFAULT_SCRYPT_COST = 15;
/** The most a sealed attachment may inflate to (what `readArchiveEntry` reads at most). */
const MAX_PART_BYTES = 100 * 1024 * 1024;

const encode = (bytes: Buffer): string => bytes.toString("base64");
const decode = (text: unknown, length: number): Buffer => {
  if (typeof text !== "string") throw new SealError("DAMAGED");
  const bytes = Buffer.from(text, "base64");
  if (bytes.length !== length) throw new SealError("DAMAGED");
  return bytes;
};

// Node checks scrypt's parameters before it starts and throws for ones it refuses; promisified,
// that throw is a rejection too.
const scryptKey = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions
) => Promise<Buffer>;

/** scrypt needs 128 · N · r bytes; Node's default ceiling (32 MiB) is below N = 2^17. */
const deriveKey = async (
  password: string,
  kdf: BackupEncryption["kdf"]
): Promise<Buffer> =>
  // The same text typed in another Unicode form (macOS keyboards give NFD) is the same.
  scryptKey(
    password.normalize("NFC"),
    decode(kdf.salt, SALT_BYTES),
    KEY_BYTES,
    {
      N: kdf.N,
      r: kdf.r,
      p: kdf.p,
      maxmem: 2 * 128 * kdf.N * kdf.r,
    }
  );

const sealBytes = (key: Buffer, name: Buffer, plain: Buffer) => {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(CIPHER, key, iv);
  cipher.setAAD(name);
  const sealed = Buffer.concat([cipher.update(plain), cipher.final()]);
  return { sealed, iv: encode(iv), tag: encode(cipher.getAuthTag()) };
};

const decipher = (
  key: Buffer,
  name: Buffer,
  part: { iv: unknown; tag: unknown }
) => {
  const opening = createDecipheriv(CIPHER, key, decode(part.iv, IV_BYTES));
  opening.setAAD(name);
  opening.setAuthTag(decode(part.tag, TAG_BYTES));
  return opening;
};

/** What seals the parts of one new backup. */
export type Sealer = {
  /** A file (the database copy) compressed and sealed into `target`, streamed. */
  sealFile: (source: string, target: string, name: string) => Promise<void>;
  /** A small part (an attachment) compressed and sealed in memory. */
  sealBytes: (bytes: Uint8Array, name: string) => Buffer;
  /** What the manifest records, once every part is sealed. */
  describe: () => BackupEncryption;
};

/** What opens the parts of a sealed backup. */
export type Opener = {
  /** The streams a sealed part passes through to come out as it was. */
  streams: (name: string) => Transform[];
  /** A small sealed part opened in memory. */
  bytes: (sealed: Buffer, name: string) => Buffer;
};

/** Seals the parts of one new backup under one password (one salt, one key). */
export const createSealer = async (
  password: string,
  cost: number
): Promise<Sealer> => {
  const kdf: BackupEncryption["kdf"] = {
    name: "scrypt",
    salt: encode(randomBytes(SALT_BYTES)),
    N: 2 ** cost,
    r: 8,
    p: 3,
  };
  const key = await deriveKey(password, kdf);
  const { iv, tag } = sealBytes(key, CHECK, Buffer.alloc(0));
  const parts: BackupEncryption["parts"] = {};
  return {
    sealFile: async (
      source: string,
      target: string,
      name: string
    ): Promise<void> => {
      const partIv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(CIPHER, key, partIv);
      cipher.setAAD(Buffer.from(name, "utf8"));
      await pipeline(
        createReadStream(source),
        createDeflateRaw({ level: 1 }),
        cipher,
        createWriteStream(target, { mode: 0o600 })
      );
      parts[name] = { iv: encode(partIv), tag: encode(cipher.getAuthTag()) };
    },
    sealBytes: (bytes: Uint8Array, name: string): Buffer => {
      const sealed = sealBytes(
        key,
        Buffer.from(name, "utf8"),
        deflateRawSync(bytes)
      );
      parts[name] = { iv: sealed.iv, tag: sealed.tag };
      return sealed.sealed;
    },
    describe: (): BackupEncryption => ({
      version: 1,
      cipher: CIPHER,
      compression: "deflate-raw",
      kdf,
      check: { iv, tag },
      parts: { ...parts },
    }),
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isPowerOfTwo = (value: number): boolean => (value & (value - 1)) === 0;

/** The scrypt parameters of a backup, refused if they would cost more than a backup of ours. */
const kdfOf = (value: unknown): BackupEncryption["kdf"] => {
  if (!isRecord(value) || value.name !== "scrypt")
    throw new SealError("DAMAGED");
  const { N, r, p } = value;
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p))
    throw new SealError("DAMAGED");
  const [n, blocks, lanes] = [N, r, p] as [number, number, number];
  if (
    n < 2 ||
    !isPowerOfTwo(n) ||
    blocks < 1 ||
    lanes < 1 ||
    lanes > 16 ||
    128 * n * blocks > MAX_SCRYPT_MEMORY / 2
  )
    throw new SealError("DAMAGED");
  return {
    name: "scrypt",
    salt: value.salt as string,
    N: n,
    r: blocks,
    p: lanes,
  };
};

/**
 * Opens a sealed backup with a password: the key is derived and checked against the backup's
 * check seal first, so a wrong password is told apart from a damaged part.
 */
export const openSealed = async (
  encryption: unknown,
  password: string
): Promise<Opener> => {
  if (!isRecord(encryption)) throw new SealError("DAMAGED");
  if (encryption.version !== 1 || encryption.cipher !== CIPHER)
    throw new SealError("NEWER");
  const kdf = kdfOf(encryption.kdf);
  const parts = isRecord(encryption.parts) ? encryption.parts : {};
  const check = isRecord(encryption.check) ? encryption.check : {};
  const key = await deriveKey(password, kdf);
  const checking = decipher(key, CHECK, { iv: check.iv, tag: check.tag });
  try {
    checking.final();
  } catch {
    throw new SealError("WRONG_PASSWORD");
  }
  const partOf = (name: string): { iv: unknown; tag: unknown } => {
    const part = parts[name];
    if (!isRecord(part)) throw new SealError("DAMAGED");
    return { iv: part.iv, tag: part.tag };
  };
  return {
    streams: (name: string): Transform[] => [
      decipher(key, Buffer.from(name, "utf8"), partOf(name)),
      createInflateRaw(),
    ],
    bytes: (sealed: Buffer, name: string): Buffer => {
      const opening = decipher(key, Buffer.from(name, "utf8"), partOf(name));
      try {
        return inflateRawSync(
          Buffer.concat([opening.update(sealed), opening.final()]),
          { maxOutputLength: MAX_PART_BYTES }
        );
      } catch {
        throw new SealError("DAMAGED");
      }
    },
  };
};
