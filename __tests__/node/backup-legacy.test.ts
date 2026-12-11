import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { BackupError, DATA_TEXTS } from "../../lib/index";
import { createDataClient } from "../../lib/electron";
import {
  createBackupService,
  type BackupServiceOptions,
  type DataRequester,
  type LegacyAttachment,
} from "../../lib/node";
import { writeZip } from "../../lib/sheet";
import {
  inProcessPort,
  SAMPLE_SIZE,
  type Summary,
} from "../support/fixture-engine";

const PHOTO = "a1b2c3.jpg";
const PHOTO_BYTES = Buffer.from(
  Array.from({ length: 2000 }, (_, index) => (index * 11) % 256)
);

// The fixture program's schema is version 1 and its manifest names no `schemas`: to this
// service its backups are what a program's 1.x backups are, a schema at or below 21.
describe("restoring a 1.x backup through an upgrade", () => {
  let root: string;
  let dataDirectory: string;
  let backupDirectory: string;
  let filesDirectory: string;
  let time: number;
  let stored: string | null;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-legacy-"));
    dataDirectory = join(root, "veri");
    backupDirectory = join(root, "yedekler");
    filesDirectory = join(dataDirectory, "files");
    time = Date.UTC(2026, 10, 13, 9);
    stored = null;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const client = () =>
    createDataClient({
      spawn: () => inProcessPort(),
      init: { type: "init", dataDirectory, backupDirectory },
      logger: { warn: vi.fn(), error: vi.fn() },
      timeoutMs: 10_000,
    });
  const service = (
    data: DataRequester,
    options: Partial<BackupServiceOptions<Summary>> = {}
  ) =>
    createBackupService<Summary>({
      data,
      backupDirectory,
      program: { slug: "deneme", productName: "Deneme", version: "2.0.0" },
      extension: "yedek",
      settings: {
        get: () => ({
          autoEnabled: true,
          keepAuto: 2,
          extraFolder: null,
          lastAutoAt: null,
          extraFolderError: null,
        }),
        set: () => Promise.resolve(),
      },
      attachments: { directory: filesDirectory, manifestKey: "images" },
      password: {
        get: () => stored,
        set: (password) => {
          stored = password;
          return Promise.resolve();
        },
        cost: 10,
      },
      now: () => (time += 1000),
      ...options,
    });
  const withPhoto = async (data: ReturnType<typeof client>) => {
    await data.request({ type: "op", channel: "items:sample" });
    mkdirSync(filesDirectory, { recursive: true });
    writeFileSync(join(filesDirectory, PHOTO), PHOTO_BYTES);
    await data.request({
      type: "op",
      channel: "items:set-image",
      input: { id: 1, image: PHOTO },
    });
  };
  /** An upgrade that adds a row to the temporary file, as a real one rebuilds every table. */
  const upgradeAdding =
    (seen: {
      path?: string;
      attachments?: LegacyAttachment[];
      bytes?: Buffer[];
    }) =>
    (
      databasePath: string,
      context: { legacyAttachments: readonly LegacyAttachment[] }
    ) => {
      seen.path = databasePath;
      seen.attachments = [...context.legacyAttachments];
      seen.bytes = context.legacyAttachments.map((file) =>
        readFileSync(file.path)
      );
      const db = new DatabaseSync(databasePath);
      db.exec("INSERT INTO item (name, at) VALUES ('yükseltildi', 1)");
      db.close();
      return Promise.resolve();
    };
  const leftovers = (): string[] =>
    readdirSync(backupDirectory).filter((name) =>
      name.startsWith(".geri-yukleme")
    );

  test("inspect knows a 1.x manifest; restore upgrades it in a folder of its own and replaces the data only then", async () => {
    const data = client();
    await withPhoto(data);
    const backups = service(data);
    const old = await backups.create("manual");
    expect((await backups.inspect(old.path)).legacy).toBe(true);
    await data.request({
      type: "op",
      channel: "items:add",
      input: { name: "Yeni" },
    });
    rmSync(join(filesDirectory, PHOTO));

    const seen: Parameters<typeof upgradeAdding>[0] = {};
    await expect(
      backups.restore(old.path, { upgrade: upgradeAdding(seen) })
    ).resolves.toMatchObject({ health: "ok", items: SAMPLE_SIZE + 1 });
    expect(dirname(seen.path as string)).toMatch(/\.geri-yukleme-\d+$/);
    expect(seen.attachments?.map((file) => file.name)).toEqual([PHOTO]);
    expect(seen.bytes).toEqual([PHOTO_BYTES]);
    // The photos went where the upgrade put them; the old folder gets none of them.
    expect(existsSync(join(filesDirectory, PHOTO))).toBe(false);
    expect(leftovers()).toEqual([]);
    // The data before it was backed up first, as for any restore.
    expect((await backups.list()).map((entry) => entry.kind)).toContain(
      "before-restore"
    );
    await data.stop();
  });

  test("an encrypted 1.x backup is opened with its password, its photos too", async () => {
    const data = client();
    await withPhoto(data);
    const backups = service(data);
    await backups.setPassword("eski parola");
    const old = await backups.create("manual");
    await expect(
      backups.restore(old.path, { upgrade: () => Promise.resolve() })
    ).rejects.toMatchObject({ code: "PASSWORD_REQUIRED" });
    const seen: Parameters<typeof upgradeAdding>[0] = {};
    await expect(
      backups.restore(old.path, {
        password: "eski parola",
        upgrade: upgradeAdding(seen),
      })
    ).resolves.toMatchObject({ items: SAMPLE_SIZE + 1 });
    expect(seen.bytes).toEqual([PHOTO_BYTES]);
    await data.stop();
  });

  test("an upgrade that fails leaves the data as it was: UPGRADE_FAILED with its cause, or its own BackupError", async () => {
    const data = client();
    await withPhoto(data);
    const backups = service(data);
    const old = await backups.create("manual");
    await data.request({
      type: "op",
      channel: "items:add",
      input: { name: "Yeni" },
    });
    const before = (await backups.list()).length;

    const cause = new Error("v14 adımı durdu");
    const failed = await backups
      .restore(old.path, { upgrade: () => Promise.reject(cause) })
      .catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(BackupError);
    expect(failed).toMatchObject({
      code: "UPGRADE_FAILED",
      message: DATA_TEXTS.backup.upgradeFailed,
      cause,
    });
    await expect(
      backups.restore(old.path, {
        upgrade: () =>
          Promise.reject(new BackupError("Başka kurulum.", "REFUSED")),
      })
    ).rejects.toMatchObject({ code: "REFUSED", message: "Başka kurulum." });
    await expect(
      data.request({ type: "op", channel: "items:count" })
    ).resolves.toBe(SAMPLE_SIZE + 1);
    // No safety copy was needed: nothing was replaced.
    expect((await backups.list()).length).toBe(before);
    expect(leftovers()).toEqual([]);
    await data.stop();
  });

  test("a backup above the 1.x schema, or one naming its schemas, is restored as it is", async () => {
    const data = client();
    await withPhoto(data);
    const backups = service(data);
    const old = await backups.create("manual");
    rmSync(join(filesDirectory, PHOTO));
    const upgrade = vi.fn(() => Promise.resolve());
    await expect(
      backups.restore(old.path, { upgrade, legacyUpTo: 0 })
    ).resolves.toMatchObject({ items: SAMPLE_SIZE });
    expect(upgrade).not.toHaveBeenCalled();
    expect(readFileSync(join(filesDirectory, PHOTO))).toEqual(PHOTO_BYTES);

    // A 2.0 manifest names every package's schema.
    const zip = readFileSync(old.path);
    const { listZip, extractZip } = await import("../../lib/sheet");
    const parts = [...listZip(zip).values()].map((entry) => ({
      name: entry.name,
      data: extractZip(zip, entry) as Uint8Array,
    }));
    const manifest = JSON.parse(
      Buffer.from(
        parts.find((part) => part.name === "manifest.json")?.data as Uint8Array
      ).toString("utf8")
    ) as Record<string, unknown>;
    const modern = join(root, "modern.yedek");
    writeFileSync(
      modern,
      writeZip(
        parts.map((part) =>
          part.name === "manifest.json"
            ? {
                name: part.name,
                data: new TextEncoder().encode(
                  JSON.stringify({ ...manifest, schemas: { data: 3 } })
                ),
              }
            : part
        )
      )
    );
    expect((await backups.inspect(modern)).legacy).toBe(false);
    await expect(backups.restore(modern, { upgrade })).resolves.toMatchObject({
      items: SAMPLE_SIZE,
    });
    expect(upgrade).not.toHaveBeenCalled();

    // A manifest without a schema version is not taken for a 1.x one.
    const unversioned = join(root, "unversioned.yedek");
    const { schemaVersion, ...rest } = manifest;
    expect(schemaVersion).toBe(1);
    writeFileSync(
      unversioned,
      writeZip(
        parts.map((part) =>
          part.name === "manifest.json"
            ? {
                name: part.name,
                data: new TextEncoder().encode(JSON.stringify(rest)),
              }
            : part
        )
      )
    );
    expect((await backups.inspect(unversioned)).legacy).toBe(false);

    // Only safe names the archive holds are taken out for the upgrade.
    const odd = join(root, "odd.yedek");
    writeFileSync(
      odd,
      writeZip(
        parts.map((part) =>
          part.name === "manifest.json"
            ? {
                name: part.name,
                data: new TextEncoder().encode(
                  JSON.stringify({
                    ...manifest,
                    images: ["../kacak.jpg", "yok.jpg", PHOTO],
                  })
                ),
              }
            : part
        )
      )
    );
    const seen: Parameters<typeof upgradeAdding>[0] = {};
    await backups.restore(odd, { upgrade: upgradeAdding(seen) });
    expect(seen.attachments?.map((file) => file.name)).toEqual([PHOTO]);
    await data.stop();
  });

  test("a 1.x backup whose database SQLite cannot read is damaged, before the upgrade sees it", async () => {
    const data = client();
    await withPhoto(data);
    const backups = service(data);
    const broken = join(root, "bozuk.yedek");
    writeFileSync(
      broken,
      writeZip([
        {
          name: "manifest.json",
          data: new TextEncoder().encode(
            JSON.stringify({ program: "deneme", schemaVersion: 21, images: [] })
          ),
        },
        { name: "veri.db", data: new Uint8Array(4096).fill(7) },
      ])
    );
    const upgrade = vi.fn(() => Promise.resolve());
    await expect(backups.restore(broken, { upgrade })).rejects.toMatchObject({
      code: "DAMAGED_BACKUP",
    });
    expect(upgrade).not.toHaveBeenCalled();
    expect(leftovers()).toEqual([]);
    await data.stop();
  });
});
