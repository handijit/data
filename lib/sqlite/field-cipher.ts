import { Buffer } from "node:buffer";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from "node:crypto";

import { DATA_TEXTS, DataError } from "@handijitcom/data";

/** Encrypts and decrypts sensitive column values (data contract §13). */
export type FieldCipher = {
  /** `enc:v1:<nonce>:<ciphertext>`; `context` (the table and column) is bound to the value. */
  encrypt: (plain: string, context?: string) => string;
  /** The plain text; a value made with another key or context throws `DataError` (`FIELD_UNREADABLE`). */
  decrypt: (value: string, context?: string) => string;
  /**
   * A keyed digest for an exact-match lookup column (data contract §13, "ayrı karma sütunla tam
   * eşleşme"): HMAC-SHA-256 under a key derived from the field key, 64 lower-case hex
   * characters, the same for the same value, key and `context`. Unlike a plain SHA-256, a short
   * value (a 4-digit PIN) cannot be found by trying every value without the field key.
   * `createFieldCipher` always gives it; optional so a cipher made elsewhere still fits.
   *
   * The digest is bound to the field key: a file of another key gives another digest for the
   * same value. When the key changes for a value (a `plainSensitive` archive restored into
   * another company file, which seals the values again under that file's key), every digest
   * of it must be made again, or each lookup misses without an error. Declare the digest column
   * with `digestOf` (`pin_digest: { type: "hash", nullable: true, digestOf: "pin" }`): the
   * store writes it as `digest(value, "<table>.<column>")` and `restoreDataArchive` rebuilds it
   * with the file's own cipher, never taking the archive's. A digest column kept by hand stays
   * the source file's after such a restore and must be rebuilt by its owner.
   */
  digest?: (value: string, context?: string) => string;
};

const PREFIX = "enc:v1:";
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
/** HKDF's `info` for the digest key, so the HMAC never runs under the AES key itself. */
const DIGEST_INFO = "handijit-field-digest-v1";
const VALUE = /^enc:v1:([A-Za-z0-9_-]{16}):([A-Za-z0-9_-]{22,})$/;

/** Whether a stored value is encrypted (`enc:v1:…`). */
export const isEncryptedValue = (value: unknown): value is string =>
  typeof value === "string" && value.startsWith(PREFIX);

/** A new field key: 32 random bytes, for the program's secret store to keep (one per company file). */
export const generateFieldKey = (): Uint8Array =>
  new Uint8Array(randomBytes(KEY_BYTES));

/**
 * The field cipher of one company file (data contract §13): AES-256-GCM under the file's field
 * key, a random 96-bit nonce per value, the 128-bit tag after the ciphertext, both in base64url:
 * `enc:v1:<nonce>:<ciphertext+tag>`. `context` (the store passes `table.column`) is the
 * additional data, so a value moved to another column does not decrypt. The key comes from
 * the program's secret store (the operating system's, such as `@handijitcom/electron`'s); the package never keeps it. `digest` is
 * HMAC-SHA-256 under a second key derived from the field key with HKDF-SHA-256 (RFC 5869, info
 * `handijit-field-digest-v1`); its input is the length of `context` in UTF-8 bytes (4 bytes,
 * big-endian), `context`, then the value, so no two pairs share an input. Like the sealed
 * values, a digest belongs to this key: a value moved to a file of another key needs its digest
 * made again there (`digestOf` columns are; see `FieldCipher.digest`).
 */
export const createFieldCipher = (
  key: Uint8Array,
  texts: { fieldUnreadable?: string } = {}
): Required<FieldCipher> => {
  if (!(key instanceof Uint8Array) || key.length !== KEY_BYTES)
    throw new TypeError("createFieldCipher: the key must be 32 bytes");
  const secret = Buffer.from(key);
  const unreadable = texts.fieldUnreadable ?? DATA_TEXTS.store.fieldUnreadable;
  const digestKey = Buffer.from(
    hkdfSync("sha256", secret, Buffer.alloc(0), DIGEST_INFO, KEY_BYTES)
  );
  return {
    encrypt: (plain, context = "") => {
      if (typeof plain !== "string")
        throw new TypeError("FieldCipher.encrypt: expected a string");
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv("aes-256-gcm", secret, nonce, {
        authTagLength: TAG_BYTES,
      });
      cipher.setAAD(Buffer.from(context, "utf8"));
      const sealed = Buffer.concat([
        cipher.update(plain, "utf8"),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      return `${PREFIX}${nonce.toString("base64url")}:${sealed.toString("base64url")}`;
    },
    decrypt: (value, context = "") => {
      const match = typeof value === "string" ? VALUE.exec(value) : null;
      if (match === null)
        throw new TypeError("FieldCipher.decrypt: not an enc:v1 value");
      const nonce = Buffer.from(match[1] as string, "base64url");
      const sealed = Buffer.from(match[2] as string, "base64url");
      try {
        const decipher = createDecipheriv("aes-256-gcm", secret, nonce, {
          authTagLength: TAG_BYTES,
        });
        decipher.setAAD(Buffer.from(context, "utf8"));
        decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
        return Buffer.concat([
          decipher.update(sealed.subarray(0, sealed.length - TAG_BYTES)),
          decipher.final(),
        ]).toString("utf8");
      } catch (error) {
        throw new DataError(unreadable, "FIELD_UNREADABLE", { cause: error });
      }
    },
    digest: (value, context = "") => {
      if (typeof value !== "string" || typeof context !== "string")
        throw new TypeError("FieldCipher.digest: expected a string");
      const bound = Buffer.from(context, "utf8");
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bound.length);
      return createHmac("sha256", digestKey)
        .update(length)
        .update(bound)
        .update(value, "utf8")
        .digest("hex");
    },
  };
};
