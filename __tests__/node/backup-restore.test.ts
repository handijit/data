import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { BackupError, DATA_TEXTS } from "../../lib/index";
import type { DataRequest } from "../../lib/index";
import { createBackupService } from "../../lib/node";
import { listZip } from "../../lib/sheet";
import {
  backupFolders,
  backupService,
  damagePart,
  fixtureClient,
  memoryPassword,
  memorySettings,
  PROGRAM,
  withManifest,
  flipped,
  rewriteBackup,
  type BackupFolders,
} from "../support/backup-fixture";
import { SAMPLE_SIZE } from "../support/fixture-engine";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    mkdir: vi.fn(actual.mkdir),
    rename: vi.fn(actual.rename),
  };
});

const PHOTO = "a1b2.jpg";
const PHOTO_BYTES = Buffer.from("jpeg-bytes ".repeat(40));

const fsError = (code: string): Error =>
  Object.assign(new Error(`${code}: refused`), { code });

describe("the backup service's password, reset and failures", () => {
  let folders: BackupFolders;
  beforeEach(() => {
    folders = backupFolders();
  });
  afterEach(() => folders.remove());

  const count = (data: ReturnType<typeof fixtureClient>) =>
    data.request<number>({ type: "op", channel: "items:count" });

  /** Sample data with one photo on disk. */
  const filled = async () => {
    const data = fixtureClient(folders);
    await data.request({ type: "op", channel: "items:sample" });
    mkdirSync(folders.filesDirectory, { recursive: true });
    writeFileSync(join(folders.filesDirectory, PHOTO), PHOTO_BYTES);
    await data.request({
      type: "op",
      channel: "items:set-image",
      input: { id: 1, image: PHOTO },
    });
    return data;
  };

  const leftovers = (): string[] =>
    readdirSync(folders.backupDirectory).filter((name) => name.startsWith("."));

  test("should seal every part but the manifest under the password, and open it with that password only", async () => {
    const data = await filled();
    const password = memoryPassword();
    const backups = backupService(folders, data, { password });
    expect(await backups.hasPassword()).toBe(false);
    await backups.setPassword("Gizli Söz");
    expect(await backups.hasPassword()).toBe(true);
    const entry = await backups.create("manual");
    const zip = readFileSync(entry.path);
    const parts = listZip(zip);
    expect([...parts.keys()]).toEqual([
      "manifest.json",
      "veri.db",
      `gorseller/${PHOTO}`,
    ]);
    // Sealed parts are stored as they are: ciphertext does not compress.
    expect(parts.get("veri.db")?.method).toBe(0);
    expect(parts.get(`gorseller/${PHOTO}`)?.method).toBe(0);
    expect(zip.includes(Buffer.from("SQLite format 3"))).toBe(false);
    const inspected = await backups.inspect(entry.path);
    expect(inspected.encrypted).toBe(true);
    expect(inspected.manifest.encryption).toMatchObject({
      version: 1,
      cipher: "aes-256-gcm",
      kdf: { name: "scrypt", N: 1024, r: 8, p: 3 },
    });

    await data.request({
      type: "op",
      channel: "items:add",
      input: { name: "Yeni" },
    });
    for (const missing of [undefined, ""])
      await expect(
        backups.restore(
          entry.path,
          missing === undefined ? {} : { password: missing }
        )
      ).rejects.toMatchObject({
        code: "PASSWORD_REQUIRED",
        message: DATA_TEXTS.backup.passwordRequired,
      });
    const wrong = await backups
      .restore(entry.path, { password: "gizli söz" })
      .catch((error: unknown) => error);
    expect(wrong).toBeInstanceOf(BackupError);
    expect(wrong).toMatchObject({
      code: "WRONG_PASSWORD",
      message: DATA_TEXTS.backup.wrongPassword,
    });
    expect(await count(data)).toBe(SAMPLE_SIZE + 1);

    writeFileSync(join(folders.filesDirectory, PHOTO), "başka");
    await expect(
      backups.restore(entry.path, { password: "Gizli Söz" })
    ).resolves.toMatchObject({ items: SAMPLE_SIZE, health: "ok" });
    expect(await count(data)).toBe(SAMPLE_SIZE);
    expect(readFileSync(join(folders.filesDirectory, PHOTO))).toEqual(
      PHOTO_BYTES
    );
    // The safety copy before the restore was sealed too.
    const safety = (await backups.list()).find(
      (item) => item.kind === "before-restore"
    );
    expect((await backups.inspect(safety?.path as string)).encrypted).toBe(
      true
    );
    expect(leftovers()).toEqual([]);

    await backups.setPassword(null);
    expect(await backups.hasPassword()).toBe(false);
    expect(
      (await backups.inspect((await backups.create("manual")).path)).encrypted
    ).toBe(false);
    await data.stop();
  });

  test("should take an empty stored password for none, and refuse an empty new one or a missing store", async () => {
    const data = fixtureClient(folders);
    const backups = backupService(folders, data, {
      password: memoryPassword(""),
    });
    expect(await backups.hasPassword()).toBe(false);
    await expect(backups.setPassword("")).rejects.toThrow(
      "A backup password cannot be empty; pass null to remove it"
    );
    const without = backupService(folders, data);
    expect(await without.hasPassword()).toBe(false);
    await expect(without.setPassword("x")).rejects.toThrow(
      "This backup service has no password store: pass the password option"
    );
    // A store whose `get` answers asynchronously.
    const asynchronous = backupService(folders, data, {
      password: { ...memoryPassword(), get: () => Promise.resolve("p") },
    });
    expect(await asynchronous.hasPassword()).toBe(true);
    await data.stop();
  });

  test("should name a sealed backup from a newer format NEWER_BACKUP and a broken seal DAMAGED_BACKUP, before anything changes", async () => {
    const data = await filled();
    const backups = backupService(folders, data, {
      password: memoryPassword("p"),
    });
    const entry = await backups.create("manual");
    const target = (name: string) => join(folders.root, name);
    const newer = withManifest(
      entry.path,
      target("newer.yedek"),
      (manifest) => ({
        ...manifest,
        encryption: {
          ...(manifest.encryption as object),
          version: 2,
        },
      })
    );
    await expect(
      backups.restore(newer, { password: "p" })
    ).rejects.toMatchObject({
      code: "NEWER_BACKUP",
      message: DATA_TEXTS.backup.newerBackup,
    });
    const crafted = withManifest(
      entry.path,
      target("kdf.yedek"),
      (manifest) => ({
        ...manifest,
        encryption: {
          ...(manifest.encryption as object),
          kdf: { name: "scrypt", salt: "", N: 2 ** 30, r: 8, p: 1 },
        },
      })
    );
    await expect(
      backups.restore(crafted, { password: "p" })
    ).rejects.toMatchObject({ code: "DAMAGED_BACKUP" });
    const unlisted = withManifest(
      entry.path,
      target("parts.yedek"),
      (manifest) => ({
        ...manifest,
        encryption: { ...(manifest.encryption as object), parts: {} },
      })
    );
    await expect(
      backups.restore(unlisted, { password: "p" })
    ).rejects.toMatchObject({
      code: "DAMAGED_BACKUP",
      message: DATA_TEXTS.backup.damagedBackup,
    });

    // A sealed photo whose bytes changed, its CRC made to match: only the seal finds it.
    const photo = `gorseller/${PHOTO}`;
    const resealed = rewriteBackup(entry.path, target("photo.yedek"), (part) =>
      part.name === photo ? flipped(part.data) : part.data
    );
    await expect(
      backups.restore(resealed, { password: "p" })
    ).rejects.toMatchObject({ code: "DAMAGED_BACKUP" });
    // A photo the seal's list does not name.
    const unnamed = withManifest(
      entry.path,
      target("unnamed.yedek"),
      (manifest) => {
        const encryption = manifest.encryption as {
          parts: Record<string, unknown>;
        };
        return {
          ...manifest,
          encryption: {
            ...encryption,
            parts: { "veri.db": encryption.parts["veri.db"] },
          },
        };
      }
    );
    await expect(
      backups.restore(unnamed, { password: "p" })
    ).rejects.toMatchObject({ code: "DAMAGED_BACKUP" });

    // A sealed database whose bytes changed.
    const tampered = target("tampered.yedek");
    writeFileSync(tampered, readFileSync(entry.path));
    damagePart(tampered, "veri.db");
    await data.request({
      type: "op",
      channel: "items:add",
      input: { name: "Yeni" },
    });
    await expect(
      backups.restore(tampered, { password: "p" })
    ).rejects.toMatchObject({ code: "DAMAGED_BACKUP" });
    expect(await count(data)).toBe(SAMPLE_SIZE + 1);
    expect(leftovers()).toEqual([]);
    await data.stop();
  });

  test("should back sound data up before a reset, and reset damaged data without a copy", async () => {
    const data = await filled();
    const backups = backupService(folders, data);
    await expect(backups.reset()).resolves.toMatchObject({
      items: 0,
      health: "ok",
    });
    expect((await backups.list()).map((entry) => entry.kind)).toEqual([
      "before-reset",
    ]);
    const kept = (await backups.list())[0];
    expect((await backups.inspect(kept?.path as string)).manifest.items).toBe(
      SAMPLE_SIZE
    );
    await data.stop();

    writeFileSync(
      join(folders.dataDirectory, "veri.db"),
      Buffer.alloc(4096, 0x5a)
    );
    const damaged = fixtureClient(folders);
    const again = backupService(folders, damaged);
    await expect(damaged.whenReady()).resolves.toMatchObject({
      health: "corrupt",
    });
    await expect(again.reset()).resolves.toMatchObject({ health: "ok" });
    expect(await again.list()).toHaveLength(1);
    await damaged.stop();
  });

  test("should keep the replaced file aside when the data's manifest cannot be read", async () => {
    const data = await filled();
    const backups = backupService(folders, data);
    const entry = await backups.create("manual");
    const blind = backupService(folders, {
      request: <T>(request: DataRequest): Promise<T> =>
        request.type === "manifest"
          ? Promise.reject(new Error("host gone"))
          : data.request<T>(request),
    });
    await expect(blind.restore(entry.path)).resolves.toMatchObject({
      items: SAMPLE_SIZE,
    });
    expect(
      readdirSync(folders.dataDirectory).some((name) =>
        name.includes(".onceki-")
      )
    ).toBe(true);
    expect((await backups.list()).map((item) => item.kind)).not.toContain(
      "before-restore"
    );
    await data.stop();
  });

  test("should leave the data as it was when the replace fails half way", async () => {
    const data = await filled();
    const backups = backupService(folders, data);
    const entry = await backups.create("manual");
    await data.request({
      type: "op",
      channel: "items:add",
      input: { name: "Yeni" },
    });
    const failing = backupService(folders, {
      request: <T>(request: DataRequest): Promise<T> =>
        request.type === "replace-with"
          ? Promise.reject(fsError("EIO"))
          : data.request<T>(request),
    });
    await expect(failing.restore(entry.path)).rejects.toMatchObject({
      code: "EIO",
    });
    expect(await count(data)).toBe(SAMPLE_SIZE + 1);
    expect(leftovers()).toEqual([]);
    await data.stop();
  });

  test("should pass a read-only folder's error on and leave no half backup", async () => {
    const data = await filled();
    const backups = backupService(folders, data);
    vi.mocked(mkdir).mockRejectedValueOnce(fsError("EACCES"));
    await expect(backups.create("manual")).rejects.toMatchObject({
      code: "EACCES",
    });
    expect(existsSync(folders.backupDirectory)).toBe(false);
    // The folder exists but refuses the rename of the finished archive.
    vi.mocked(rename).mockRejectedValueOnce(fsError("EROFS"));
    await expect(backups.create("manual")).rejects.toMatchObject({
      code: "EROFS",
    });
    expect(readdirSync(folders.backupDirectory)).toEqual([]);
    // A second folder that is read-only is reported, the backup itself stays.
    const store = memorySettings({ extraFolder: join(folders.root, "usb") });
    const copying = backupService(folders, data, { settings: store });
    vi.mocked(mkdir)
      .mockImplementationOnce(vi.mocked(mkdir).getMockImplementation() as never)
      .mockRejectedValueOnce(fsError("EROFS"));
    const entry = await copying.create("manual");
    expect(existsSync(entry.path)).toBe(true);
    expect(store.get().extraFolderError).toBe(
      DATA_TEXTS.backup.extraFolderFailed("EROFS")
    );
    await data.stop();
  });

  test("should leave out an attachment the program's own check refuses", async () => {
    const data = await filled();
    const strict = backupService(folders, data, {
      attachments: {
        directory: folders.filesDirectory,
        isSafe: (name) => name !== PHOTO,
      },
    });
    const entry = await strict.create("manual");
    expect([...listZip(readFileSync(entry.path)).keys()]).toEqual([
      "manifest.json",
      "veri.db",
    ]);
    expect((await strict.inspect(entry.path)).manifest.attachments).toEqual([]);
    await data.stop();
  });

  test("should name the backup with the computer's clock when no clock is given", async () => {
    const data = await filled();
    const before = Date.now();
    const entry = await createBackupService({
      data,
      backupDirectory: folders.backupDirectory,
      program: PROGRAM,
      extension: "yedek",
      settings: memorySettings(),
    }).create("manual");
    expect(entry.createdAt).toBeGreaterThanOrEqual(before);
    expect(entry.createdAt).toBeLessThanOrEqual(Date.now());
    await data.stop();
  });
});
