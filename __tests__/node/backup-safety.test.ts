import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { basename, join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { DATA_TEXTS, DataError } from "../../lib/index";
import type { AttachmentRef, DataRequest } from "../../lib/index";
import * as archive from "../../lib/node/archive";
import {
  backupFolders,
  backupService,
  damagePart,
  fixtureClient,
  memorySettings,
  type BackupFolders,
} from "../support/backup-fixture";
import { createFixtureHost, SAMPLE_SIZE } from "../support/fixture-engine";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    rename: vi.fn(actual.rename),
    writeFile: vi.fn(actual.writeFile),
  };
});

/** One file of each type a user attaches, with bytes of its own. */
const FILES = {
  "a1.docx": Buffer.from("PK docx"),
  "b2.xlsx": Buffer.from("PK xlsx"),
  "c3.txt": Buffer.from("düz metin"),
  "d4.pdf": Buffer.from("%PDF-1.7"),
  "e5.jpg": Buffer.from([0xff, 0xd8, 0xff, 0x00]),
};
const NAMES = Object.keys(FILES) as (keyof typeof FILES)[];

/** A system's refusal as Node throws it. */
const systemError = (code: string): Error =>
  Object.assign(new Error(code), { code, syscall: "write" });

describe("what a backup may lose, and what a restore may break", () => {
  let folders: BackupFolders;
  let references: (string | AttachmentRef)[];
  beforeEach(() => {
    folders = backupFolders();
    references = [...NAMES];
    mkdirSync(folders.filesDirectory, { recursive: true });
    for (const name of NAMES)
      writeFileSync(join(folders.filesDirectory, name), FILES[name]);
  });
  afterEach(() => folders.remove());

  const client = () =>
    fixtureClient(folders, () =>
      createFixtureHost(undefined, {
        attachments: () => references,
        restore: { capture: () => [], apply: () => undefined },
      })
    );
  const filled = async () => {
    const data = client();
    await data.request({ type: "op", channel: "items:sample" });
    return data;
  };
  const count = (data: ReturnType<typeof client>) =>
    data.request<number>({ type: "op", channel: "items:count" });
  const files = (): string[] => readdirSync(folders.filesDirectory).sort();

  test("carries a file of every type and puts each back byte for byte", async () => {
    const data = await filled();
    const backups = backupService(folders, data);
    const entry = await backups.create("manual");
    expect(entry).not.toHaveProperty("missing");
    expect((await backups.inspect(entry.path)).missing).toEqual([]);
    rmSync(folders.filesDirectory, { recursive: true });
    await backups.restore(entry.path);
    for (const name of NAMES)
      expect(readFileSync(join(folders.filesDirectory, name))).toEqual(
        FILES[name]
      );
    await data.stop();
  });

  // Guard: a program that quit before its backup was done left a copy as large as the data each time.
  test("removes the half copies an ended program left, and nothing else", async () => {
    const id = "505fa1f1-c6a4-48f5-9d67-ee0517b988d3";
    const folder = folders.backupDirectory;
    mkdirSync(folder, { recursive: true });
    const old = new Date(Date.now() - 3_600_000);
    const put = (name: string, time = old): string => {
      writeFileSync(join(folder, name), "yarım");
      utimesSync(join(folder, name), time, time);
      return name;
    };
    const data = await filled();
    const store = memorySettings();
    const backups = backupService(folders, data, { settings: store });
    const whole = await backups.create("automatic");
    await store.set({ lastAutoAt: whole.createdAt });
    const slug = whole.fileName.slice(0, whole.fileName.indexOf("_"));
    const abandoned = [
      put(`.kopya-1797909714470-${id}.db`),
      put(`.kopya-1797909714470-${id}.db-journal`),
      put(`.denetim-1797909714470-${id}.db`),
      put(`${whole.fileName}.yaziliyor`),
    ];
    const kept = [
      whole.fileName,
      // Still being written, by its time.
      put(`.kopya-1797909714471-${id}.db`, new Date()),
      // Not this module's: the user's own files, another program's half archive.
      put(".kopya-notlarim.db"),
      put(`kopya-1797909714470-${id}.db`),
      put(`${slug}-baska_2026-12-22_05-44-08_otomatik.yedek.yaziliyor`),
    ];
    // Neither listed nor restorable while they stand.
    expect((await backups.list()).map((entry) => entry.fileName)).toEqual([
      whole.fileName,
    ]);
    await expect(
      backups.restore(join(folder, abandoned[0] as string))
    ).rejects.toMatchObject({ code: "NOT_A_BACKUP" });

    // At the start, though today's automatic backup is there already.
    expect(await backups.runAutomatic()).toBeNull();
    expect(readdirSync(folder).sort()).toEqual([...kept].sort());
    // A folder of such a name is not a copy.
    mkdirSync(join(folder, `.kopya-1-${id}.db`));
    utimesSync(join(folder, `.kopya-1-${id}.db`), old, old);
    await backups.create("manual");
    expect(existsSync(join(folder, `.kopya-1-${id}.db`))).toBe(true);
    await data.stop();
  });

  // Guard: a file that did not get in was passed over without a word.
  test("names what did not get in: a lost file, an unsafe name, not a thumbnail", async () => {
    references = [
      { name: "a1.docx", label: "Sözleşme.docx" },
      { name: "kayip.xlsx", label: "Fiyatlar.xlsx" },
      { name: "kayip-thumb.jpg", isDerived: true },
      "../disarida.txt",
    ];
    const data = await filled();
    const store = memorySettings();
    const backups = backupService(folders, data, { settings: store });
    const entry = await backups.create("automatic");
    const missing = ["Fiyatlar.xlsx", "../disarida.txt"];
    expect(entry.missing).toEqual(missing);
    expect(store.get().missing).toEqual(missing);
    const read = await backups.inspect(entry.path);
    expect(read.missing).toEqual(missing);
    expect(read.manifest.attachments).toEqual(["a1.docx"]);
    // A chosen place is not the backup folder's state.
    references = [];
    await backups.create("manual", join(folders.root, "masaustu.yedek"));
    expect(store.get().missing).toEqual(missing);
    await backups.create("manual");
    expect(store.get().missing).toEqual([]);
    await data.stop();
  });

  test("names every file when the program gives no attachments folder", async () => {
    const data = await filled();
    const backups = backupService(folders, data, { attachments: undefined });
    expect((await backups.create("manual")).missing).toEqual(NAMES);
    await data.stop();
  });

  test("tells a listed file the archive lacks", async () => {
    const data = await filled();
    const backups = backupService(folders, data);
    const entry = await backups.create("manual");
    const { manifest } = await backups.inspect(entry.path);
    const crafted = join(folders.root, "eksik.yedek");
    const database = join(folders.root, "kopya.db");
    await data.request({ type: "copy-to", path: database });
    await archive.writeArchive(crafted, [
      { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
      { name: "veri.db", path: database },
    ]);
    expect((await backups.inspect(crafted)).missing).toEqual(NAMES);
    await data.stop();
  });

  // Guard: the attachments were written after the data was replaced, so a disk that filled there
  // left the backup's records without their files.
  test("changes nothing when the disk fills while the attachments are written", async () => {
    const data = await filled();
    const backups = backupService(folders, data);
    const entry = await backups.create("manual");
    await data.request({
      type: "op",
      channel: "items:add",
      input: { name: "Yeni" },
    });
    rmSync(join(folders.filesDirectory, "a1.docx"));
    rmSync(join(folders.filesDirectory, "c3.txt"));
    writeFileSync(join(folders.filesDirectory, "b2.xlsx"), "başka");
    const before = files();
    const actual = await vi.importActual<typeof FsPromises>("node:fs/promises");
    vi.mocked(writeFile)
      .mockImplementationOnce(actual.writeFile)
      .mockImplementationOnce(actual.writeFile)
      .mockRejectedValueOnce(systemError("ENOSPC"));
    await expect(backups.restore(entry.path)).rejects.toMatchObject({
      code: "DISK_FULL",
      message: DATA_TEXTS.backup.diskFull,
    });
    expect(files()).toEqual(before);
    expect(await count(data)).toBe(SAMPLE_SIZE + 1);
    // Refused before the safety copy, so no needless backup is left either.
    expect(await backups.list()).toHaveLength(1);
    // Another failure keeps its own code.
    vi.mocked(rename).mockRejectedValueOnce(systemError("EPERM"));
    await expect(backups.restore(entry.path)).rejects.toMatchObject({
      code: "EPERM",
    });
    expect(files()).toEqual(before);
    // With room again, the changed file and the lost ones are the backup's.
    await backups.restore(entry.path);
    for (const name of NAMES)
      expect(readFileSync(join(folders.filesDirectory, name))).toEqual(
        FILES[name]
      );
    expect(files()).toEqual(NAMES);
    await data.stop();
  });

  test("keeps the new files when the process ends during the replacement", async () => {
    const data = await filled();
    const backups = backupService(folders, data);
    const entry = await backups.create("manual");
    rmSync(join(folders.filesDirectory, "a1.docx"));
    writeFileSync(join(folders.filesDirectory, "b2.xlsx"), "başka");
    const ending = backupService(folders, {
      request: <T>(request: DataRequest): Promise<T> =>
        request.type === "replace-with"
          ? Promise.reject(systemError("EIO"))
          : data.request<T>(request),
    });
    await expect(ending.restore(entry.path)).rejects.toMatchObject({
      code: "EIO",
    });
    // The data may already be the backup's: its file stays, the half-placed one goes.
    expect(files()).toEqual(NAMES);
    await data.stop();
  });

  test("tells a cut-short copy from a file that is no backup", async () => {
    const data = await filled();
    const backups = backupService(folders, data);
    const entry = await backups.create("manual");
    const half = join(folders.root, "yarim.yedek");
    writeFileSync(half, readFileSync(entry.path));
    truncateSync(half, Math.floor(entry.size / 2));
    await expect(backups.restore(half)).rejects.toMatchObject({
      code: "DAMAGED_BACKUP",
      message: DATA_TEXTS.backup.cutShortBackup,
    });
    const empty = join(folders.root, "bos.yedek");
    writeFileSync(empty, "");
    await expect(backups.restore(empty)).rejects.toMatchObject({
      code: "NOT_A_BACKUP",
    });
    await expect(
      backups.restore(join(folders.root, "yok.yedek"))
    ).rejects.toMatchObject({
      code: "UNREADABLE_BACKUP",
      message: DATA_TEXTS.backup.unreadableBackup,
    });
    expect(await count(data)).toBe(SAMPLE_SIZE);
    await data.stop();
  });

  // Guard: a full disk while the database was unpacked was called a damaged backup.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps the system's own refusal while a part is unpacked",
    async () => {
      const data = await filled();
      const entry = await backupService(folders, data).create("manual");
      const part = (await archive.readArchiveEntries(entry.path)).get(
        "veri.db"
      );
      const closed = join(folders.root, "kapali");
      mkdirSync(closed);
      chmodSync(closed, 0o500);
      await expect(
        archive.extractArchiveEntry(
          entry.path,
          part as never,
          join(closed, "a.db")
        )
      ).rejects.toMatchObject({ code: "EACCES" });
      chmodSync(closed, 0o700);
      await data.stop();
    }
  );

  test("refuses a newer backup before it takes a safety copy", async () => {
    const data = await filled();
    const backups = backupService(folders, data);
    const entry = await backups.create("manual");
    const newer = backupService(folders, {
      request: <T>(request: DataRequest): Promise<T> =>
        request.type === "check-copy"
          ? Promise.reject(
              Object.assign(new (class extends Error {})("x"), {
                code: "OTHER",
              })
            )
          : data.request<T>(request),
    });
    await expect(newer.restore(entry.path)).rejects.toMatchObject({
      code: "OTHER",
    });
    expect(await backups.list()).toHaveLength(1);
    await data.stop();
  });

  // Guard: the engine's own tables were read only after the data had been replaced, and a newer
  // version's backup then left the program with data it could not open.
  test("asks the engine about a backup's database while the data is still in place", async () => {
    let isNewer = false;
    const data = fixtureClient(folders, () =>
      createFixtureHost(undefined, {
        checkCandidate: (db) => {
          expect(db.get("SELECT COUNT(*) AS n FROM item")).toBeDefined();
          if (isNewer) throw new DataError("newer", "SCHEMA_TOO_NEW");
        },
      })
    );
    await data.request({ type: "op", channel: "items:sample" });
    const backups = backupService(folders, data);
    const entry = await backups.create("manual");
    await data.request({ type: "op", channel: "items:sample" });
    const before = await count(data);
    isNewer = true;
    await expect(backups.restore(entry.path)).rejects.toMatchObject({
      code: "NEWER_BACKUP",
    });
    expect(await backups.listSound()).toEqual([]);
    expect(await count(data)).toBe(before);
    isNewer = false;
    await backups.restore(entry.path);
    expect(await count(data)).toBeLessThan(before);
    await data.stop();
  });

  test("lists the later of two backups taken in the same second first", async () => {
    const data = await filled();
    const backups = backupService(folders, data, {
      now: () => 1_800_000_000_000,
    });
    const first = await backups.create("automatic");
    const second = await backups.create("automatic");
    const third = await backups.create("manual");
    for (const [index, { path }] of [first, second, third].entries())
      utimesSync(path, 1_800_000_000, 1_800_000_000 + index / 10);
    const newestFirst = [third, second, first].map(({ fileName }) => fileName);
    const names = (entries: readonly { fileName: string }[]) =>
      entries.map(({ fileName }) => fileName);
    expect(names(await backups.list())).toEqual(newestFirst);
    expect(names(await backups.listSound())).toEqual(newestFirst);
    await data.stop();
  });

  test("offers the newest sound backups of both folders in place of a damaged file", async () => {
    const usb = join(folders.root, "usb");
    const data = await filled();
    const store = memorySettings({ extraFolder: usb });
    const backups = backupService(folders, data, { settings: store });
    const [oldest, onlyOnUsb, cut, badFile, newest] = [
      await backups.create("manual"),
      await backups.create("manual"),
      await backups.create("manual"),
      await backups.create("manual"),
      await backups.create("manual"),
    ];
    rmSync(onlyOnUsb.path);
    for (const folder of [folders.backupDirectory, usb]) {
      truncateSync(join(folder, cut.fileName), 100);
      damagePart(join(folder, badFile.fileName), "gorseller/a1.docx");
    }
    await data.stop();
    writeFileSync(
      join(folders.dataDirectory, "veri.db"),
      Buffer.alloc(8192, 0)
    );
    const damaged = client();
    expect(await damaged.whenReady()).toMatchObject({ health: "corrupt" });
    const again = backupService(folders, damaged, { settings: store });
    const sound = await again.listSound();
    expect(sound.map(({ fileName }) => fileName)).toEqual([
      newest.fileName,
      onlyOnUsb.fileName,
      oldest.fileName,
    ]);
    expect(await again.listSound(1)).toHaveLength(1);
    // Nothing of the checks is left behind.
    expect(
      readdirSync(folders.backupDirectory).filter((name) =>
        name.startsWith(".")
      )
    ).toEqual([]);
    await again.restore((sound[1] as { path: string }).path);
    expect(await count(damaged)).toBe(SAMPLE_SIZE);
    expect(
      readdirSync(folders.dataDirectory).some((name) =>
        name.startsWith("veri.db.bozuk-")
      )
    ).toBe(true);
    await damaged.stop();
  });

  test("has no sound backup to offer where there is none", async () => {
    const data = await filled();
    expect(await backupService(folders, data).listSound()).toEqual([]);
    expect(existsSync(folders.backupDirectory)).toBe(false);
    expect(basename(folders.backupDirectory)).toBe("yedekler");
    await data.stop();
  });
});
