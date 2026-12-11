import { describe, expect, test } from "vitest";

import { sha256Bytes, sha256Hex } from "../../lib/sqlite/hash";

describe("sha256Hex", () => {
  test("should give the known digests of the empty text and of abc", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });

  test("should hash the text as UTF-8", () => {
    expect(sha256Hex("ş")).toBe(Buffer.from(sha256Bytes("ş")).toString("hex"));
    expect(sha256Hex("ş")).not.toBe(sha256Hex("s"));
  });
});

describe("sha256Bytes", () => {
  test("should give 32 bytes, the same digest as the hex form", () => {
    const bytes = sha256Bytes("abc");
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes).toHaveLength(32);
    expect(Buffer.from(bytes).toString("hex")).toBe(sha256Hex("abc"));
  });
});
