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

import { DATA_TEXTS } from "../../lib/index";
import type { DataRequest } from "../../lib/index";
import { createBackupService } from "../../lib/node";
import { extractZip, listZip, writeZip } from "../../lib/sheet";
import {
  backupFolders,
  backupService,
  fixtureClient,
  memorySettings,
  PROGRAM,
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

describe("the backup service's reset and failures", () => {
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

  test("should refuse a backup 1.0.0 sealed with a password as damaged and keep the data as it was", async () => {
    const data = await filled();
    const backups = backupService(folders, data);
    const entry = await backups.create("manual");
    const zip = readFileSync(entry.path);
    const manifest = JSON.parse(
      extractZip(zip, listZip(zip).get("manifest.json") as never).toString(
        "utf8"
      )
    ) as Record<string, unknown>;
    const sealed = join(folders.root, "muhurlu.yedek");
    writeFileSync(
      sealed,
      writeZip([
        {
          name: "manifest.json",
          data: new TextEncoder().encode(
            JSON.stringify({ ...manifest, encryption: { version: 1 } })
          ),
        },
        // What 1.0.0 wrote: AES-256-GCM ciphertext, no SQLite header.
        { name: "veri.db", data: new Uint8Array(8192).fill(0xa7) },
      ])
    );
    await expect(backups.restore(sealed)).rejects.toMatchObject({
      code: "DAMAGED_BACKUP",
    });
    // The full check before the swap finds it; the data stays as it was.
    await expect(count(data)).resolves.toBe(SAMPLE_SIZE);
    await data.stop();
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
