import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  scryptSync,
} from "node:crypto";

import { DATA_TEXTS, DataError } from "@handijitcom/data";
import type { DataKey, RecoveryEnvelope } from "@handijitcom/data";

/**
 * The key of an encrypted data file and the code that brings it back. The key is 32 random
 * bytes; the operating system's key store keeps it (`resolveDataKey`). The recovery code is
 * 130 random bits printed once: a key derived from it wraps the data key (AES-256-GCM), and that
 * envelope, useless without the code, travels in every encrypted file and backup. Neither the
 * key nor the code is ever put into a message, a log or a file name.
 */

export const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const CIPHER = "aes-256-gcm";

// Crockford's base 32: no I, L, O or U, so a code read from paper has one reading.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CODE_LETTERS = 26;
const CHECK_LETTERS = 2;
const GROUP = 4;

const base32 = (bytes: Uint8Array, letters: number): string => {
  // One letter per byte's low five bits: 32 divides 256, so every letter is equally likely.
  let text = "";
  for (let index = 0; index < letters; index += 1)
    text += ALPHABET.charAt((bytes[index] as number) & 31);
  return text;
};

/** Two letters that catch a mistyped code before the slow derivation runs. */
const checkLetters = (letters: string): string =>
  base32(createHash("sha256").update(letters).digest(), CHECK_LETTERS);

const createCode = (): string => {
  const letters = base32(randomBytes(CODE_LETTERS), CODE_LETTERS);
  const whole = letters + checkLetters(letters);
  return (whole.match(new RegExp(`.{${String(GROUP)}}`, "g")) as string[]).join(
    "-"
  );
};

/** A typed code as it was printed: case, spaces and look-alike letters do not matter. */
const readCode = (typed: string): string | null => {
  const letters = typed
    .replace(/[\s\-–—]/g, "")
    .replace(/[ıİiIlL]/g, "1")
    .toUpperCase()
    .replaceAll("O", "0");
  if (letters.length !== CODE_LETTERS + CHECK_LETTERS) return null;
  const code = letters.slice(0, CODE_LETTERS);
  return checkLetters(code) === letters.slice(CODE_LETTERS) ? code : null;
};

const wrappingKey = (code: string, salt: Buffer): Buffer =>
  scryptSync(code, salt, KEY_BYTES);

/** Names a key without telling anything about it: which key a file needs. */
export const keyIdOf = (key: Uint8Array): string =>
  Buffer.from(
    hkdfSync("sha256", key, "", "handijit data v1 key id", 16)
  ).toString("hex");

const envelopeContext = (keyId: string): Buffer =>
  Buffer.from(`handijit data v1 recovery ${keyId}`);

const wrap = (key: Uint8Array, code: string): RecoveryEnvelope => {
  const keyId = keyIdOf(key);
  const salt = randomBytes(16);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(CIPHER, wrappingKey(code, salt), nonce);
  cipher.setAAD(envelopeContext(keyId));
  const data = Buffer.concat([cipher.update(key), cipher.final()]);
  return {
    keyId,
    salt: salt.toString("hex"),
    nonce: nonce.toString("hex"),
    tag: cipher.getAuthTag().toString("hex"),
    data: data.toString("hex"),
  };
};

const isHex = (value: unknown, bytes: number): value is string =>
  typeof value === "string" &&
  value.length === bytes * 2 &&
  /^[0-9a-f]+$/.test(value);

/** Whether a value read from a file has an envelope's shape. */
export const isRecoveryEnvelope = (
  value: unknown
): value is RecoveryEnvelope => {
  const envelope = value as Partial<RecoveryEnvelope> | null | undefined;
  return (
    isHex(envelope?.keyId, 16) &&
    isHex(envelope?.salt, 16) &&
    isHex(envelope?.nonce, NONCE_BYTES) &&
    isHex(envelope?.tag, TAG_BYTES) &&
    isHex(envelope?.data, KEY_BYTES)
  );
};

/** A key and the code to print; the code is in no other place. */
type CreatedDataKey = {
  dataKey: DataKey;
  /** 28 letters in groups of four: shown and printed once, never stored. */
  recoveryCode: string;
};

/** The same key under a new recovery code; files written from now on open with the new one. */
export const renewRecoveryCode = ({ key }: DataKey): CreatedDataKey => {
  const recoveryCode = createCode();
  return {
    dataKey: {
      key,
      recovery: wrap(key, readCode(recoveryCode) as string),
    },
    recoveryCode,
  };
};

/** A new data key with its recovery code (the program's first start). */
export const createDataKey = (): CreatedDataKey =>
  renewRecoveryCode({
    key: new Uint8Array(randomBytes(KEY_BYTES)),
  } as DataKey);

/**
 * The key inside an envelope, opened with the printed code. `RECOVERY_CODE_MISTYPED`: the
 * letters do not add up; `RECOVERY_CODE_WRONG`: a code of another file.
 */
export const unwrapDataKey = (
  recovery: RecoveryEnvelope,
  typed: string
): DataKey => {
  const code = readCode(typed);
  if (code === null)
    throw new DataError(
      DATA_TEXTS.encryption.codeMistyped,
      "RECOVERY_CODE_MISTYPED"
    );
  const decipher = createDecipheriv(
    CIPHER,
    wrappingKey(code, Buffer.from(recovery.salt, "hex")),
    Buffer.from(recovery.nonce, "hex")
  );
  decipher.setAAD(envelopeContext(recovery.keyId));
  decipher.setAuthTag(Buffer.from(recovery.tag, "hex"));
  const key = decipher.update(Buffer.from(recovery.data, "hex"));
  try {
    decipher.final();
  } catch {
    throw new DataError(DATA_TEXTS.encryption.codeWrong, "RECOVERY_CODE_WRONG");
  }
  return { key: new Uint8Array(key), recovery };
};

export type { CreatedDataKey };
