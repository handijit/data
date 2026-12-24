import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { copyFile, stat } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { BackupError, DATA_TEXTS, DataError } from "../../lib/index";
import type { DataRequest } from "../../lib/index";
import { createDataClient } from "../../lib/electron";
import {
  createBackupService,
  openDatabase,
  PRIVATE_FILE,
  PRIVATE_FOLDER,
  writeArchive,
  type BackupServiceOptions,
  type DataRequester,
  type BackupSettings,
} from "../../lib/node";
import * as archive from "../../lib/node/archive";
import { listZip, writeZip } from "../../lib/sheet";
import {
  createFixtureHost,
  inProcessPort,
  MIGRATIONS,
  type FixtureHost,
  SAMPLE_SIZE,
  type Summary,
} from "../support/fixture-engine";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    copyFile: vi.fn(actual.copyFile),
    stat: vi.fn(actual.stat),
  };
});

vi.mock("../../lib/node/archive", async (importOriginal) => {
  const actual = await importOriginal<typeof archive>();
  return { ...actual, writeArchive: vi.fn(actual.writeArchive) };
});

const NOW = Date.UTC(2026, 10, 10, 9);
const POSIX = process.platform !== "win32";
const PROGRAM = {
  slug: "deneme-programi",
  productName: "Deneme Programı",
  version: "1.0.0",
};

describe("the backup service", () => {
  let root: string;
  let dataDirectory: string;
  let backupDirectory: string;
  let filesDirectory: string;
  let time: number;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-backup-"));
    dataDirectory = join(root, "veri");
    backupDirectory = join(root, "yedekler");
    filesDirectory = join(dataDirectory, "files");
    time = NOW;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const client = (host?: () => FixtureHost) =>
    createDataClient({
      spawn: () => inProcessPort(host?.()),
      init: { type: "init", dataDirectory, backupDirectory },
      logger: { warn: vi.fn(), error: vi.fn() },
      timeoutMs: 10_000,
    });
  const settings = (initial: Partial<BackupSettings> = {}) => {
    let value: BackupSettings = {
      autoEnabled: true,
      keepAuto: 2,
      extraFolder: null,
      lastAutoAt: null,
      extraFolderError: null,
      ...initial,
    };
    return {
      get: () => value,
      set: (patch: Partial<BackupSettings>) => {
        value = { ...value, ...patch };
        return Promise.resolve(value);
      },
    };
  };
  const service = (
    data: DataRequester,
    options: Partial<BackupServiceOptions<Summary>> = {}
  ) =>
    createBackupService<Summary>({
      data,
      backupDirectory,
      program: PROGRAM,
      extension: "yedek",
      settings: settings(),
      attachments: { directory: filesDirectory },
      // Each backup a second apart: their file names carry the second.
      now: () => (time += 1000),
      ...options,
    });
  const count = (data: ReturnType<typeof client>) =>
    data.request<number>({ type: "op", channel: "items:count" });

  test("backs up everything into one file and restores it, keeping a copy of what it replaced", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    await data.request({
      type: "op",
      channel: "items:set-image",
      input: { id: 1, image: "0a1b.jpg" },
    });
    await data.request({
      type: "op",
      channel: "items:set-image",
      input: { id: 2, image: "eksik.jpg" },
    });
    mkdirSync(filesDirectory, { recursive: true });
    writeFileSync(join(filesDirectory, "0a1b.jpg"), "jpeg-bytes");
    const store = settings({ extraFolder: join(root, "usb") });
    const backups = service(data, { settings: store });
    const entry = await backups.create("manual");
    expect(entry).toMatchObject({ kind: "manual" });
    expect(entry.fileName).toMatch(
      /^deneme-programi_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_elle\.yedek$/
    );
    expect([...listZip(readFileSync(entry.path)).keys()]).toEqual([
      "manifest.json",
      "veri.db",
      "gorseller/0a1b.jpg",
    ]);
    expect(existsSync(join(root, "usb", entry.fileName))).toBe(true);
    expect(readdirSync(join(root, "usb"))).toEqual([entry.fileName]);
    const { manifest } = await backups.inspect(entry.path);
    expect(manifest).toMatchObject({
      program: "deneme-programi",
      productName: "Deneme Programı",
      version: "1.0.0",
      items: SAMPLE_SIZE,
      kind: "elle",
      schemaVersion: 1,
      health: "ok",
      attachments: ["0a1b.jpg"],
    });

    await data.request({ type: "reset" });
    rmSync(filesDirectory, { recursive: true });
    expect(await count(data)).toBe(0);
    await expect(backups.restore(entry.path)).resolves.toMatchObject({
      items: SAMPLE_SIZE,
      health: "ok",
    });
    expect(await count(data)).toBe(SAMPLE_SIZE);
    expect(readFileSync(join(filesDirectory, "0a1b.jpg"), "utf8")).toBe(
      "jpeg-bytes"
    );
    expect((await backups.list()).map((item) => item.kind)).toContain(
      "before-restore"
    );
    expect(backups.directory).toBe(backupDirectory);
    await data.stop();
  });

  test("two backups started in the same millisecond each write a whole file of their own", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    // The clock stands still: both backups are named by the same second and millisecond.
    const backups = service(data, { now: () => time });
    const [first, second, third] = await Promise.all([
      backups.create("manual"),
      backups.create("manual"),
      backups.create("automatic"),
    ]);
    const names = [first, second, third].map((entry) => entry.fileName);
    expect(new Set(names).size).toBe(3);
    expect(second.fileName).toMatch(/_2_elle\.yedek$/);
    for (const entry of [first, second, third])
      await expect(backups.inspect(entry.path)).resolves.toMatchObject({
        manifest: { createdAt: NOW },
      });
    expect(
      (await backups.list()).map((entry) => entry.fileName).sort()
    ).toEqual([...names].sort());
    // Nothing of the copies taken on the way is left behind.
    expect(
      readdirSync(backupDirectory).filter((name) => name.startsWith("."))
    ).toEqual([]);
    // A backup that fails does not stop the one queued after it.
    let fail = true;
    const flaky = service(
      {
        request: <T>(request: DataRequest) => {
          if (request.type === "copy-to" && fail) {
            fail = false;
            return Promise.reject(new Error("disk"));
          }
          return data.request<T>(request);
        },
      },
      { now: () => time }
    );
    const [lost, kept] = await Promise.allSettled([
      flaky.create("manual"),
      flaky.create("manual"),
    ]);
    expect(lost.status).toBe("rejected");
    expect(kept).toMatchObject({ status: "fulfilled" });
    await data.stop();
  });

  test("takes a backup to a chosen path without copying it to the second folder", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    const store = settings({ extraFolder: join(root, "usb") });
    const target = join(root, "masaustu.yedek");
    const entry = await service(data, { settings: store }).create(
      "manual",
      target
    );
    expect(entry).toMatchObject({
      path: target,
      fileName: "masaustu.yedek",
    });
    expect(existsSync(join(root, "usb"))).toBe(false);
    await data.stop();
  });

  test("a service without attachments backs up and restores the database alone", async () => {
    const data = client();
    await data.request({
      type: "op",
      channel: "items:add",
      input: { name: "A", image: "aa.jpg" },
    });
    const backups = service(data, { attachments: undefined });
    const entry = await backups.create("manual");
    expect([...listZip(readFileSync(entry.path)).keys()]).toEqual([
      "manifest.json",
      "veri.db",
    ]);
    await expect(backups.restore(entry.path)).resolves.toMatchObject({
      items: 1,
    });
    await data.stop();
  });

  test("refuses a file that is not a backup of this program", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    const backups = service(data);
    const write = (name: string, bytes: Uint8Array | string): string => {
      const path = join(root, name);
      writeFileSync(path, bytes);
      return path;
    };
    const refusals = [
      write("a.yedek", "not a zip"),
      write(
        "b.yedek",
        writeZip([{ name: "veri.db", data: new Uint8Array(1) }])
      ),
      write(
        "c.yedek",
        writeZip([{ name: "manifest.json", data: Buffer.from("{}") }])
      ),
      write(
        "d.yedek",
        writeZip([
          { name: "manifest.json", data: Buffer.from("{") },
          { name: "veri.db", data: new Uint8Array(1) },
        ])
      ),
      write(
        "e.yedek",
        writeZip([
          { name: "manifest.json", data: Buffer.from("null") },
          { name: "veri.db", data: new Uint8Array(1) },
        ])
      ),
    ];
    for (const path of refusals) {
      const error = await backups
        .inspect(path)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(BackupError);
      expect(error).toMatchObject({
        code: "NOT_A_BACKUP",
        message: DATA_TEXTS.backup.notABackup,
      });
    }
    const foreign = await service(data, {
      program: { slug: "kuafor-programi", productName: "Kuaför", version: "1" },
    }).create("manual");
    await expect(backups.inspect(foreign.path)).rejects.toMatchObject({
      code: "WRONG_PROGRAM",
      message: DATA_TEXTS.backup.wrongProgram("Kuaför"),
    });
    const nameless = await service(data, {
      program: { slug: "adsiz", productName: "", version: "1" },
    }).create("manual");
    await expect(backups.inspect(nameless.path)).rejects.toThrow("“adsiz”");
    // A program that accepts its sibling engine's backups opens them.
    await expect(
      service(data, {
        accept: (manifest) =>
          ["deneme-programi", "kuafor-programi"].includes(manifest.program),
      }).inspect(foreign.path)
    ).resolves.toMatchObject({ manifest: { program: "kuafor-programi" } });
    await data.stop();
  });

  test("reads a backup taken before the package, whose manifest lists images", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    const backups = service(data);
    const entry = await backups.create("manual");
    const parts = listZip(readFileSync(entry.path));
    expect(parts.has("veri.db")).toBe(true);
    // Rebuild it the way the program wrote it: `images`, not `attachments`.
    const { manifest } = await backups.inspect(entry.path);
    const { attachments, ...legacy } = manifest;
    expect(attachments).toEqual([]);
    const database = join(root, "legacy.db");
    await data.request({ type: "copy-to", path: database });
    const old = join(root, "eski.yedek");
    await writeArchive(old, [
      {
        name: "manifest.json",
        data: Buffer.from(JSON.stringify({ ...legacy, images: ["aa.jpg", 7] })),
      },
      { name: "veri.db", path: database },
      { name: "gorseller/aa.jpg", data: Buffer.from("photo") },
    ]);
    expect((await backups.inspect(old)).manifest.attachments).toEqual([
      "aa.jpg",
    ]);
    await backups.restore(old);
    expect(readFileSync(join(filesDirectory, "aa.jpg"), "utf8")).toBe("photo");
    // Neither list: no attachments.
    const bare = join(root, "bare.yedek");
    await writeArchive(bare, [
      { name: "manifest.json", data: Buffer.from(JSON.stringify(legacy)) },
      { name: "veri.db", path: database },
    ]);
    expect((await backups.inspect(bare)).manifest.attachments).toEqual([]);
    await data.stop();
  });

  test("never writes an attachment whose name is a path", async () => {
    const data = client();
    await data.request({
      type: "op",
      channel: "items:add",
      input: { name: "A" },
    });
    const backups = service(data);
    const entry = await backups.create("manual");
    const { manifest } = await backups.inspect(entry.path);
    const database = join(root, "c.db");
    await data.request({ type: "copy-to", path: database });
    const crafted = join(root, "crafted.yedek");
    await writeArchive(crafted, [
      {
        name: "manifest.json",
        data: Buffer.from(
          JSON.stringify({
            ...manifest,
            attachments: ["../../kotu.txt", "yok.jpg"],
          })
        ),
      },
      { name: "veri.db", path: database },
      { name: "gorseller/../../kotu.txt", data: Buffer.from("x") },
    ]);
    await backups.restore(crafted);
    expect(existsSync(join(root, "kotu.txt"))).toBe(false);
    expect(existsSync(join(dataDirectory, "kotu.txt"))).toBe(false);
    await data.stop();
  });

  // Review 0.2, finding 5 of the program: a check the program supplies refuses a backup
  // before anything changes (there: a backup without users, restored by a non-administrator).
  test("lets a program refuse a backup's database before anything changes", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    const backups = service(data);
    const withoutUsers = await backups.create("manual");
    await data.request({ type: "op", channel: "users:add", input: "Ayşe" });
    const mustKeepUsers = async (path: string): Promise<void> => {
      if (
        !(await data.request<boolean>({
          type: "probe",
          path,
          name: "has-users",
        }))
      )
        throw new BackupError(
          "Yalnızca yönetici geri yükleyebilir.",
          "REFUSED"
        );
    };
    await expect(
      backups.restore(withoutUsers.path, { verify: mustKeepUsers })
    ).rejects.toMatchObject({ code: "REFUSED" });
    expect((await backups.list()).map((entry) => entry.kind)).not.toContain(
      "before-restore"
    );
    const withUsers = await backups.create("manual");
    await expect(
      backups.restore(withUsers.path, { verify: mustKeepUsers })
    ).resolves.toMatchObject({ items: SAMPLE_SIZE });
    await data.stop();
  });

  // Regression: the program took any error whose message held the word "version" for a backup
  // from a newer program. The data host's code decides now.
  test.each([
    ["1.4.0", "2.0.0", "OLDER_BACKUP", DATA_TEXTS.backup.olderBackup],
    ["1.9.9", "1.10.0", "OLDER_BACKUP", DATA_TEXTS.backup.olderBackup],
    ["2.0.0", "2.0.0", "NEWER_BACKUP", DATA_TEXTS.backup.newerBackup],
    ["2.1.0", "2.0.9", "NEWER_BACKUP", DATA_TEXTS.backup.newerBackup],
    [undefined, "2.0.0", "NEWER_BACKUP", DATA_TEXTS.backup.newerBackup],
    ["1.4.0", "deneme", "NEWER_BACKUP", DATA_TEXTS.backup.newerBackup],
  ])(
    "says of a refused backup of version %s in %s that it is %s",
    async (taken, version, code, message) => {
      const data = client();
      await data.request({ type: "op", channel: "items:sample" });
      const backups = service(data, {
        program: { ...PROGRAM, version },
      });
      const entry = await backups.create("manual");
      const { manifest } = await backups.inspect(entry.path);
      const other = join(root, "other.db");
      openDatabase({
        path: other,
        migrations: [
          ...MIGRATIONS,
          { version: 2, name: "next", up: () => undefined },
        ],
      }).close();
      const file = join(root, "other.yedek");
      await writeArchive(file, [
        {
          name: "manifest.json",
          data: Buffer.from(JSON.stringify({ ...manifest, version: taken })),
        },
        { name: "veri.db", path: other },
      ]);
      await expect(backups.restore(file)).rejects.toMatchObject({
        code,
        message,
      });
      await data.stop();
    }
  );

  test("names a backup from a newer program by its code, not by a word in a message", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    const backups = service(data);
    const entry = await backups.create("manual");
    const { manifest } = await backups.inspect(entry.path);
    const newer = join(root, "newer.db");
    openDatabase({
      path: newer,
      migrations: [
        ...MIGRATIONS,
        { version: 2, name: "next", up: () => undefined },
      ],
    }).close();
    const fromNewer = join(root, "newer.yedek");
    await writeArchive(fromNewer, [
      { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
      { name: "veri.db", path: newer },
    ]);
    await expect(backups.restore(fromNewer)).rejects.toMatchObject({
      code: "NEWER_BACKUP",
      message: DATA_TEXTS.backup.newerBackup,
    });
    const versioned = await backups
      .restore(entry.path, {
        verify: () =>
          Promise.reject(new Error("The version check of the program failed")),
      })
      .catch((caught: unknown) => caught);
    expect(versioned).not.toBeInstanceOf(BackupError);
    expect(versioned).toMatchObject({
      message: "The version check of the program failed",
    });
    await data.stop();
  });

  test("a backup whose database is damaged is refused with the backup's sentence", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    const backups = service(data);
    const entry = await backups.create("manual");
    const { manifest } = await backups.inspect(entry.path);
    const junk = join(root, "junk.db");
    writeFileSync(junk, Buffer.alloc(8192, 0x5a));
    const damaged = join(root, "damaged.yedek");
    await writeArchive(damaged, [
      { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
      { name: "veri.db", path: junk },
    ]);
    const error = await backups
      .restore(damaged)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BackupError);
    expect(error).toMatchObject({
      code: "DAMAGED_BACKUP",
      message: DATA_TEXTS.backup.damagedBackup,
    });
    expect(await count(data)).toBe(SAMPLE_SIZE);
    // A part that does not inflate is damaged too.
    const bytes = readFileSync(entry.path);
    const part = listZip(bytes).get("veri.db");
    if (part === undefined) throw new Error("missing");
    bytes.fill(0x5a, part.localOffset + 80, part.localOffset + 400);
    writeFileSync(join(root, "broken.yedek"), bytes);
    await expect(
      backups.restore(join(root, "broken.yedek"))
    ).rejects.toMatchObject({
      code: "DAMAGED_BACKUP",
    });
    // Other errors of the data process pass as they are.
    const failing = service(
      {
        request: <T>(request: { type: string }) =>
          request.type === "replace-with"
            ? Promise.reject(new DataError("Kayıt yok.", "OTHER"))
            : data.request<T>(request as never),
      },
      { settings: settings() }
    );
    await expect(failing.restore(entry.path)).rejects.toMatchObject({
      code: "OTHER",
    });
    await data.stop();
  });

  test("a full disk while extracting is named as such", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    const backups = service(data);
    const entry = await backups.create("manual");
    const extract = vi
      .spyOn(archive, "extractArchiveEntry")
      .mockRejectedValueOnce(
        Object.assign(new Error("ENOSPC"), { code: "ENOSPC" })
      );
    await expect(backups.restore(entry.path)).rejects.toMatchObject({
      code: "DISK_FULL",
      message: DATA_TEXTS.backup.diskFull,
    });
    extract.mockRestore();
    await data.stop();
  });

  test("fails with a sentence on a full disk and leaves no half backup", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    const backups = service(data);
    const kept = await backups.create("manual");
    // The disk fills while the archive is written: part of it lands, then ENOSPC.
    vi.mocked(writeArchive).mockImplementationOnce(async (target) => {
      writeFileSync(target, Buffer.alloc(100));
      return Promise.reject(
        Object.assign(new Error("ENOSPC: no space left on device, write"), {
          code: "ENOSPC",
        })
      );
    });
    const failure = await backups
      .create("manual")
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BackupError);
    expect(failure).toMatchObject({
      code: "DISK_FULL",
      message: DATA_TEXTS.backup.backupDiskFull,
    });
    expect(readdirSync(backupDirectory)).toEqual([kept.fileName]);
    // An archive whose size on disk is not what was written is no backup either.
    vi.mocked(writeArchive).mockImplementationOnce(async (target) => {
      writeFileSync(target, Buffer.alloc(10));
      return Promise.resolve(99);
    });
    await expect(backups.create("manual")).rejects.toMatchObject({
      code: "DISK_FULL",
    });
    // Too large for a zip without ZIP64.
    vi.mocked(writeArchive).mockRejectedValueOnce(
      new archive.ArchiveTooLargeError("too large")
    );
    await expect(backups.create("manual")).rejects.toMatchObject({
      code: "TOO_LARGE",
      message: DATA_TEXTS.backup.backupTooLarge,
    });
    // Anything else passes as it is.
    vi.mocked(writeArchive).mockRejectedValueOnce(new Error("odd"));
    await expect(backups.create("manual")).rejects.toThrow("odd");
    expect(readdirSync(backupDirectory)).toEqual([kept.fileName]);
    expect(await count(data)).toBe(SAMPLE_SIZE);
    await data.stop();
  });

  test("restoring over a damaged file needs no copy of it first", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    const good = await service(data).create("manual");
    await data.stop();
    const handle = new DatabaseSync(join(dataDirectory, "veri.db"));
    handle.close();
    writeFileSync(join(dataDirectory, "veri.db"), Buffer.alloc(4096, 0x5a));
    // The damaged file cannot be read, so the restore hooks get nothing to carry over.
    const apply = vi.fn();
    const again = client(() =>
      createFixtureHost(undefined, {
        restore: { capture: () => [], apply },
      })
    );
    const restoring = service(again);
    await expect(again.whenReady()).resolves.toMatchObject({
      health: "corrupt",
    });
    await expect(restoring.restore(good.path)).resolves.toMatchObject({
      health: "ok",
      items: SAMPLE_SIZE,
    });
    expect((await restoring.list()).map((entry) => entry.kind)).not.toContain(
      "before-restore"
    );
    expect(apply).toHaveBeenCalledWith(expect.anything(), undefined, NOW);
    await again.stop();
  });

  test("a safety copy that cannot be taken does not block the restore; the old file stays aside", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    const backups = service(data);
    const good = await backups.create("manual");
    vi.mocked(writeArchive).mockRejectedValueOnce(
      Object.assign(new Error("ENOSPC"), { code: "ENOSPC" })
    );
    await expect(backups.restore(good.path)).resolves.toMatchObject({
      items: SAMPLE_SIZE,
    });
    expect(
      readdirSync(dataDirectory).some((name) => name.includes(".onceki-"))
    ).toBe(true);
    await data.stop();
  });

  test("takes one automatic backup a day, only when there is data, and keeps the newest few", async () => {
    const data = client();
    const store = settings();
    const backups = service(data, {
      settings: store,
      now: () => time,
      shouldBackUp: (manifest) => manifest.items > 0,
    });
    expect(await backups.runAutomatic()).toBeNull();
    await data.request({ type: "op", channel: "items:sample" });
    expect(await backups.runAutomatic()).toMatchObject({ kind: "automatic" });
    time += 3_600_000;
    expect(await backups.runAutomatic()).toBeNull();
    for (let day = 1; day <= 3; day += 1) {
      time += 24 * 3_600_000;
      await backups.runAutomatic();
    }
    expect(
      (await backups.list()).filter((item) => item.kind === "automatic")
    ).toHaveLength(2);
    await store.set({ autoEnabled: false });
    time += 48 * 3_600_000;
    expect(await backups.runAutomatic()).toBeNull();
    await data.stop();
  });

  test("no automatic backup of a damaged file", async () => {
    const data = client();
    await data.whenReady();
    await data.stop();
    writeFileSync(join(dataDirectory, "veri.db"), Buffer.alloc(4096, 0x5a));
    const again = client();
    expect(await service(again).runAutomatic()).toBeNull();
    await again.stop();
  });

  test("a clock that ran ahead stops neither the automatic backup nor keeps the new one from staying", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    const store = settings({ keepAuto: 1, lastAutoAt: NOW + 30 * 86_400_000 });
    const backups = service(data, { settings: store });
    // A backup named a month ahead (taken while the clock was wrong).
    mkdirSync(backupDirectory, { recursive: true });
    const future = join(
      backupDirectory,
      "deneme-programi_2026-12-12_09-00-00_otomatik.yedek"
    );
    writeFileSync(future, "x");
    const taken = await backups.runAutomatic();
    expect(taken).not.toBeNull();
    expect(await backups.runAutomatic()).toBeNull();
    time += 21 * 3_600_000;
    const third = await backups.runAutomatic();
    const names = (await backups.list()).map((entry) => entry.fileName);
    // The newest real one stays, the older real one rotates out, the future one is not touched.
    expect(names).toContain(third?.fileName);
    expect(names).not.toContain(taken?.fileName);
    expect(existsSync(future)).toBe(true);
    await data.stop();
  });

  test("an empty file is not listed, and a failing second folder is reported and rotated", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    mkdirSync(backupDirectory, { recursive: true });
    writeFileSync(
      join(backupDirectory, "deneme-programi_2026-11-01_09-00-00_elle.yedek"),
      ""
    );
    writeFileSync(join(backupDirectory, "baska.txt"), "x");
    const extra = join(root, "usb");
    const store = settings({
      keepAuto: 1,
      extraFolder: join(root, "yok", "\0"),
    });
    const backups = service(data, { settings: store });
    expect(await backups.list()).toEqual([]);
    await backups.create("automatic");
    expect(store.get().extraFolderError).toBe(
      DATA_TEXTS.backup.extraFolderFailed("ERR_INVALID_ARG_VALUE")
    );
    await store.set({ extraFolder: extra });
    await backups.create("automatic");
    expect(store.get().extraFolderError).toBeNull();
    time += 5000;
    await backups.create("automatic");
    expect(readdirSync(extra)).toHaveLength(1);
    await data.stop();
  });

  // Regression: the second copy was written under its final name; a drive pulled out mid-copy
  // left a broken file that looked whole (and rotation could keep it over a good one).
  test("a second copy cut short leaves no file that looks like a backup", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    const extra = join(root, "usb");
    const store = settings({ extraFolder: extra });
    const backups = service(data, { settings: store });
    vi.mocked(copyFile).mockImplementationOnce(async (_from, to) => {
      writeFileSync(String(to), "half");
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    });
    await backups.create("manual");
    expect(readdirSync(extra)).toEqual([]);
    expect(store.get().extraFolderError).toBe(
      DATA_TEXTS.backup.extraFolderFailed("EIO")
    );
    // A failure without a code says "hata".
    vi.mocked(copyFile).mockRejectedValueOnce("odd");
    await backups.create("manual");
    expect(store.get().extraFolderError).toBe(
      DATA_TEXTS.backup.extraFolderFailed("hata")
    );
    await data.stop();
  });

  test("lists by the time in the name, else the file's, and reads unknown kinds as manual", async () => {
    const data = client();
    await data.whenReady();
    mkdirSync(backupDirectory, { recursive: true });
    writeFileSync(join(backupDirectory, "elle-kopyalanan.yedek"), "x");
    writeFileSync(
      join(
        backupDirectory,
        "deneme-programi_2026-11-02_10-00-00_sifirlama-oncesi.yedek"
      ),
      "x"
    );
    writeFileSync(
      join(
        backupDirectory,
        "deneme-programi_2026-11-02_10-00-00_geri-yukleme-oncesi.yedek"
      ),
      "x"
    );
    // Written in the same instant too: the name decides.
    for (const name of readdirSync(backupDirectory))
      if (name.startsWith("deneme"))
        utimesSync(join(backupDirectory, name), 1_800_000_000, 1_800_000_000);
    const listed = await service(data).list();
    expect(
      listed.map((entry) => [entry.kind, entry.fileName.slice(0, 10)])
    ).toEqual([
      ["manual", "elle-kopya"],
      ["before-reset", "deneme-pro"],
      ["before-restore", "deneme-pro"],
    ]);
    expect(listed[1]?.createdAt).toBe(
      new Date(2026, 10, 2, 10, 0, 0).getTime()
    );
    // Missing folder: nothing.
    expect(
      await service(data, { backupDirectory: join(root, "yok") }).list()
    ).toEqual([]);
    await data.stop();
  });

  test("a file removed between listing and reading it is skipped", async () => {
    const data = client();
    await data.whenReady();
    mkdirSync(backupDirectory, { recursive: true });
    writeFileSync(join(backupDirectory, "a_elle.yedek"), "x");
    vi.mocked(stat).mockRejectedValueOnce(
      Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    );
    expect(await service(data).list()).toEqual([]);
    await data.stop();
  });

  test("takes the program's names for kinds, parts and texts", async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    const backups = service(data, {
      extension: "backup",
      kindNames: { manual: "manual" },
      archiveNames: { database: "data.db", manifest: "about.json" },
      attachments: {
        directory: filesDirectory,
        archivePrefix: "photos/",
        isSafe: () => true,
      },
      texts: { notABackup: "Not a backup." },
    });
    const entry = await backups.create("manual");
    expect(entry.fileName).toMatch(/_manual\.backup$/);
    expect([...listZip(readFileSync(entry.path)).keys()]).toEqual([
      "about.json",
      "data.db",
    ]);
    writeFileSync(join(root, "x.backup"), "x");
    await expect(backups.inspect(join(root, "x.backup"))).rejects.toThrow(
      "Not a backup."
    );
    await data.stop();
  });

  test.skipIf(!POSIX)(
    "keeps the backups and their folder the user's own",
    async () => {
      const data = client();
      await data.request({ type: "op", channel: "items:sample" });
      const entry = await service(data).create("manual");
      expect(statSync(entry.path).mode & 0o777).toBe(PRIVATE_FILE);
      expect(statSync(backupDirectory).mode & 0o777).toBe(PRIVATE_FOLDER);
      await data.stop();
    }
  );
});
