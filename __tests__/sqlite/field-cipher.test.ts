import { Buffer } from "node:buffer";
import { createHmac, hkdfSync } from "node:crypto";

import { describe, expect, test } from "vitest";

import { DATA_TEXTS, DataError } from "../../lib/index";
import {
  createFieldCipher,
  generateFieldKey,
  isEncryptedValue,
} from "../../lib/sqlite";
import { KEY, OTHER_KEY } from "../support/sqlite-fixtures";

const VALUE = /^enc:v1:[A-Za-z0-9_-]{16}:[A-Za-z0-9_-]{22,}$/;

const errorOf = (work: () => unknown): DataError => {
  try {
    work();
  } catch (error) {
    return error as DataError;
  }
  throw new Error("expected a throw");
};

describe("createFieldCipher", () => {
  test("should seal text as enc:v1 with a fresh nonce and open it again", () => {
    const cipher = createFieldCipher(KEY);
    const first = cipher.encrypt("10000000146", "party_contact.tckn");
    const second = cipher.encrypt("10000000146", "party_contact.tckn");
    expect(first).toMatch(VALUE);
    expect(first).not.toBe(second);
    expect(cipher.decrypt(first, "party_contact.tckn")).toBe("10000000146");
    expect(cipher.decrypt(second, "party_contact.tckn")).toBe("10000000146");
  });

  test("should round-trip the empty text, Turkish letters and emoji without a context", () => {
    const cipher = createFieldCipher(KEY);
    for (const plain of ["", "Işık Çağrı Öz", "🔑", "a".repeat(5000)])
      expect(cipher.decrypt(cipher.encrypt(plain))).toBe(plain);
  });

  test("should bind the value to its context (the additional data)", () => {
    const cipher = createFieldCipher(KEY);
    const sealed = cipher.encrypt("1234", "shop_item.pin");
    const error = errorOf(() => cipher.decrypt(sealed, "shop_item.note"));
    expect(error).toBeInstanceOf(DataError);
    expect(error.code).toBe("FIELD_UNREADABLE");
    expect(error.message).toBe(DATA_TEXTS.store.fieldUnreadable);
    expect(error.cause).toBeInstanceOf(Error);
  });

  test("should refuse a value sealed under another key with the given sentence", () => {
    const sealed = createFieldCipher(OTHER_KEY).encrypt("x");
    const error = errorOf(() =>
      createFieldCipher(KEY, { fieldUnreadable: "Açılamadı" }).decrypt(sealed)
    );
    expect(error.code).toBe("FIELD_UNREADABLE");
    expect(error.message).toBe("Açılamadı");
  });

  test("should refuse a tampered ciphertext, nonce or tag", () => {
    const cipher = createFieldCipher(KEY);
    const sealed = cipher.encrypt("secret value");
    const [, , nonce, body] = sealed.split(":") as [
      string,
      string,
      string,
      string,
    ];
    const flip = (text: string, at: number): string =>
      text.slice(0, at) + (text[at] === "A" ? "B" : "A") + text.slice(at + 1);
    // Not the last character: its low bits may be unused base64 padding bits.
    for (const tampered of [
      `enc:v1:${flip(nonce, 0)}:${body}`,
      `enc:v1:${nonce}:${flip(body, 0)}`,
      `enc:v1:${nonce}:${flip(body, body.length - 2)}`,
    ])
      expect(errorOf(() => cipher.decrypt(tampered)).code).toBe(
        "FIELD_UNREADABLE"
      );
  });

  test("should refuse what is not an enc:v1 value with a TypeError", () => {
    const cipher = createFieldCipher(KEY);
    for (const value of [
      "plain",
      "enc:v2:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA",
      "enc:v1:short:AAAAAAAAAAAAAAAAAAAAAA",
      "enc:v1:AAAAAAAAAAAAAAAA:short",
      5,
      null,
    ])
      expect(() => cipher.decrypt(value as string)).toThrow(
        "FieldCipher.decrypt: not an enc:v1 value"
      );
  });

  test("should refuse to seal what is not text", () => {
    const cipher = createFieldCipher(KEY);
    expect(() => cipher.encrypt(5 as unknown as string)).toThrow(
      "FieldCipher.encrypt: expected a string"
    );
  });

  test.each([
    ["a short key", new Uint8Array(31)],
    ["a long key", new Uint8Array(33)],
    ["a text", "k".repeat(32)],
    ["an array of numbers", Array.from({ length: 32 }, () => 1)],
  ])("should refuse %s", (_, key) => {
    expect(() => createFieldCipher(key as Uint8Array)).toThrow(
      "createFieldCipher: the key must be 32 bytes"
    );
  });

  test("should take a Buffer as the key", () => {
    const cipher = createFieldCipher(Buffer.from(KEY));
    expect(createFieldCipher(KEY).decrypt(cipher.encrypt("b"))).toBe("b");
  });
});

describe("FieldCipher.digest", () => {
  test("should be HMAC-SHA-256 under the HKDF key, bound to the context's length and text", () => {
    const cipher = createFieldCipher(KEY);
    const digestKey = Buffer.from(
      hkdfSync("sha256", KEY, Buffer.alloc(0), "handijit-field-digest-v1", 32)
    );
    const length = Buffer.alloc(4);
    length.writeUInt32BE(Buffer.byteLength("shop_item.pin"));
    const expected = createHmac("sha256", digestKey)
      .update(length)
      .update("shop_item.pin")
      .update("1234")
      .digest("hex");
    expect(cipher.digest("1234", "shop_item.pin")).toBe(expected);
    expect(cipher.digest("1234", "shop_item.pin")).toMatch(/^[0-9a-f]{64}$/);
  });

  test("should be the same for the same value, key and context, and differ otherwise", () => {
    const cipher = createFieldCipher(KEY);
    const base = cipher.digest("1234", "t.pin");
    expect(createFieldCipher(KEY).digest("1234", "t.pin")).toBe(base);
    expect(cipher.digest("1235", "t.pin")).not.toBe(base);
    expect(cipher.digest("1234", "t.pan")).not.toBe(base);
    expect(createFieldCipher(OTHER_KEY).digest("1234", "t.pin")).not.toBe(base);
    // The length prefix keeps "ab" + "c" apart from "a" + "bc".
    expect(cipher.digest("c", "ab")).not.toBe(cipher.digest("bc", "a"));
    // No context is the empty one.
    expect(cipher.digest("x")).toBe(cipher.digest("x", ""));
  });

  test("should refuse a value or context that is not text", () => {
    const cipher = createFieldCipher(KEY);
    expect(() => cipher.digest(1 as unknown as string)).toThrow(
      "FieldCipher.digest: expected a string"
    );
    expect(() => cipher.digest("1", 2 as unknown as string)).toThrow(
      "FieldCipher.digest: expected a string"
    );
  });
});

describe("isEncryptedValue", () => {
  test("should tell an enc:v1 text from anything else", () => {
    expect(isEncryptedValue(createFieldCipher(KEY).encrypt("x"))).toBe(true);
    expect(isEncryptedValue("enc:v1:")).toBe(true);
    expect(isEncryptedValue("enc:v2:x")).toBe(false);
    expect(isEncryptedValue("plain")).toBe(false);
    expect(isEncryptedValue(null)).toBe(false);
    expect(isEncryptedValue(5)).toBe(false);
  });
});

describe("generateFieldKey", () => {
  test("should give 32 random bytes that a cipher takes", () => {
    const key = generateFieldKey();
    expect(key).toBeInstanceOf(Uint8Array);
    expect(key).toHaveLength(32);
    expect(Buffer.from(key).equals(Buffer.from(generateFieldKey()))).toBe(
      false
    );
    const cipher = createFieldCipher(key);
    expect(cipher.decrypt(cipher.encrypt("k"))).toBe("k");
  });
});
