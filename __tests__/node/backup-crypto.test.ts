import { Buffer } from "node:buffer";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Writable } from "node:stream";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  createSealer,
  DEFAULT_SCRYPT_COST,
  openSealed,
  SealError,
} from "../../lib/node/backup-crypto";

// scrypt at N = 2^10: the same code path as the default cost, a few milliseconds per key.
const COST = 10;

const reasonOf = async (work: Promise<unknown>): Promise<unknown> => {
  try {
    await work;
  } catch (error) {
    return error instanceof SealError ? error.reason : error;
  }
  return undefined;
};

const openStream = async (
  streams: NodeJS.ReadWriteStream[],
  sealed: Buffer
): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  await pipeline([
    Readable.from([sealed]),
    ...streams,
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk);
        done();
      },
    }),
  ]);
  return Buffer.concat(chunks);
};

describe("SealError", () => {
  test("should carry its reason as message and field", () => {
    const error = new SealError("NEWER");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("SealError");
    expect(error.message).toBe("NEWER");
    expect(error.reason).toBe("NEWER");
  });
});

describe("createSealer and openSealed", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-seal-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("should default to OWASP's scrypt cost of 2^15", () => {
    expect(DEFAULT_SCRYPT_COST).toBe(15);
  });

  test("should seal a file and bytes, record them, and open them with the password", async () => {
    const sealer = await createSealer("gizli parola", COST);
    const source = join(root, "veri.db");
    const plain = Buffer.from("SQLite format 3\0".repeat(500));
    writeFileSync(source, plain);
    await sealer.sealFile(source, join(root, "veri.db.sealed"), "veri.db");
    const photo = Buffer.from([1, 2, 3, 4, 5, 6]);
    const sealedPhoto = sealer.sealBytes(photo, "gorseller/a.jpg");
    expect(sealedPhoto.equals(photo)).toBe(false);

    const description = sealer.describe();
    expect(description).toMatchObject({
      version: 1,
      cipher: "aes-256-gcm",
      compression: "deflate-raw",
      kdf: { name: "scrypt", N: 1024, r: 8, p: 3 },
    });
    expect(Buffer.from(description.kdf.salt, "base64")).toHaveLength(16);
    expect(Object.keys(description.parts).sort()).toEqual([
      "gorseller/a.jpg",
      "veri.db",
    ]);
    // `describe` answers a copy: a later part does not change what was described.
    sealer.sealBytes(photo, "gorseller/b.jpg");
    expect(Object.keys(description.parts)).toHaveLength(2);

    const opener = await openSealed(description, "gizli parola");
    expect(opener.bytes(sealedPhoto, "gorseller/a.jpg")).toEqual(photo);
    const sealedFile = readFileSync(join(root, "veri.db.sealed"));
    expect(await openStream(opener.streams("veri.db"), sealedFile)).toEqual(
      plain
    );
  });

  test("should take the same password in another Unicode form", async () => {
    const sealer = await createSealer("şifre", COST);
    const sealed = sealer.sealBytes(Buffer.from("x"), "p");
    const opener = await openSealed(
      sealer.describe(),
      "şifre".normalize("NFD")
    );
    expect(opener.bytes(sealed, "p").toString()).toBe("x");
  });

  test("should tell a wrong password from a damaged part", async () => {
    const sealer = await createSealer("doğru", COST);
    const sealed = sealer.sealBytes(Buffer.from("fotoğraf"), "p");
    const description = sealer.describe();
    expect(await reasonOf(openSealed(description, "yanlış"))).toBe(
      "WRONG_PASSWORD"
    );
    const opener = await openSealed(description, "doğru");
    const tampered = Buffer.from(sealed);
    tampered[0] = (tampered[0] as number) ^ 0xff;
    expect(() => opener.bytes(tampered, "p")).toThrow(SealError);
    // Parts cannot be swapped: the name is the additional data.
    expect(() => opener.bytes(sealed, "q")).toThrow(SealError);
    // A part the manifest does not list.
    let missing: unknown;
    try {
      opener.streams("yok");
    } catch (error) {
      missing = error;
    }
    expect(missing).toMatchObject({ reason: "DAMAGED" });
  });

  test("should refuse a sealed stream that was tampered with", async () => {
    const sealer = await createSealer("p", COST);
    const source = join(root, "a");
    writeFileSync(source, "veri".repeat(100));
    await sealer.sealFile(source, join(root, "b"), "veri.db");
    const opener = await openSealed(sealer.describe(), "p");
    const sealed = readFileSync(join(root, "b"));
    sealed[2] = (sealed[2] as number) ^ 0x01;
    await expect(openStream(opener.streams("veri.db"), sealed)).rejects.toThrow(
      Error
    );
  });

  test("should name a description it cannot read DAMAGED or NEWER", async () => {
    const sealer = await createSealer("p", COST);
    const good = sealer.describe();
    const variants: [unknown, string][] = [
      [null, "DAMAGED"],
      ["text", "DAMAGED"],
      [{ ...good, version: 2 }, "NEWER"],
      [{ ...good, cipher: "chacha20-poly1305" }, "NEWER"],
      [{ ...good, kdf: null }, "DAMAGED"],
      [{ ...good, kdf: { ...good.kdf, name: "argon2id" } }, "DAMAGED"],
      [{ ...good, kdf: { ...good.kdf, N: 1024.5 } }, "DAMAGED"],
      [{ ...good, kdf: { ...good.kdf, r: "8" } }, "DAMAGED"],
      [{ ...good, kdf: { ...good.kdf, p: null } }, "DAMAGED"],
      [{ ...good, kdf: { ...good.kdf, N: 1 } }, "DAMAGED"],
      [{ ...good, kdf: { ...good.kdf, N: 1000 } }, "DAMAGED"],
      [{ ...good, kdf: { ...good.kdf, r: 0 } }, "DAMAGED"],
      [{ ...good, kdf: { ...good.kdf, p: 0 } }, "DAMAGED"],
      [{ ...good, kdf: { ...good.kdf, p: 17 } }, "DAMAGED"],
      // 128 · 2^20 · 8 bytes: what a crafted backup could make us spend.
      [{ ...good, kdf: { ...good.kdf, N: 2 ** 20 } }, "DAMAGED"],
      [{ ...good, kdf: { ...good.kdf, salt: 7 } }, "DAMAGED"],
      [{ ...good, kdf: { ...good.kdf, salt: "AAAA" } }, "DAMAGED"],
      // No check seal: a key cannot be told right or wrong.
      [{ ...good, check: null }, "DAMAGED"],
      [{ ...good, check: { iv: good.check.iv, tag: "AAAA" } }, "DAMAGED"],
    ];
    for (const [encryption, reason] of variants)
      expect(await reasonOf(openSealed(encryption, "p"))).toBe(reason);
  });

  test("should pass on a key scrypt refuses to derive", async () => {
    const sealer = await createSealer("p", COST);
    const good = sealer.describe();
    // N = 2 with p = 16 needs more than the memory ceiling the key is derived under.
    const error = await reasonOf(
      openSealed({ ...good, kdf: { ...good.kdf, N: 2, r: 1, p: 16 } }, "p")
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(SealError);
  });

  test("should open a description without parts, then find none", async () => {
    const sealer = await createSealer("p", COST);
    const { parts, ...withoutParts } = sealer.describe();
    expect(parts).toEqual({});
    const opener = await openSealed(withoutParts, "p");
    expect(() => opener.bytes(Buffer.alloc(0), "veri.db")).toThrow(SealError);
  });
});
