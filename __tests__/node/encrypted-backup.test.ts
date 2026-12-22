import {
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { DataKey, DataRequest } from "../../lib/index";
import {
  createBackupService,
  createDataKey,
  openSealedFile,
  readArchiveEntries,
  readArchiveEntry,
  sealFile,
  writeArchive,
  type BackupServiceOptions,
} from "../../lib/node";
import { memorySettings, PROGRAM } from "../support/backup-fixture";
import {
  plainTextIn,
  SECRET,
  startVault,
  vaultFolders,
  type VaultFolders,
  type VaultSummary,
} from "../support/encrypted-fixture";

const PDF = new TextEncoder().encode(`%PDF ${SECRET}`);

describe("the backups of an encrypted program", () => {
  const all: VaultFolders[] = [];
  beforeEach(() => {
    all.length = 0;
  });
  afterEach(() => {
    for (const folders of all) folders.remove();
  });

  /** A computer: its own key, data and backup service. */
  const computer = (
    created = createDataKey(),
    options: Partial<BackupServiceOptions<VaultSummary>> = {}
  ) => {
    const folders = vaultFolders();
    all.push(folders);
    const vault = startVault(folders, created.dataKey);
    const files = join(folders.dataDirectory, "ekler");
    mkdirSync(files);
    let time = Date.UTC(2026, 11, 22, 9);
    const backups = createBackupService<VaultSummary>({
      data: {
        request: <T>(request: DataRequest) => {
          const reply = vault.host.answer(1, request);
          return reply.ok
            ? Promise.resolve(reply.result as T)
            : Promise.reject(
                Object.assign(new Error(reply.error.message), reply.error)
              );
        },
      },
      backupDirectory: folders.backupDirectory,
      program: PROGRAM,
      extension: "yedek",
      settings: memorySettings(),
      attachments: { directory: files },
      dataKey: () => created.dataKey,
      now: () => (time += 1000),
      ...options,
    });
    const attach = (n: number, name: string, bytes: Uint8Array): void => {
      writeFileSync(join(files, name), bytes);
      vault.op(
        "sql",
        `UPDATE visit SET file = '${name}' WHERE id = 'v${String(n)}'`
      );
    };
    const attached = (name: string): string =>
      Buffer.from(
        openSealedFile(created.dataKey, name, readFileSync(join(files, name)))
      ).toString();
    return { ...created, folders, vault, backups, attach, attached };
  };

  const withData = () => {
    const from = computer();
    from.vault.op("add", 1);
    from.vault.op("add", 2);
    from.attach(1, "a1.pdf", sealFile(from.dataKey, "a1.pdf", PDF));
    // A program that wrote a file plain: it is not carried out plain.
    from.attach(2, "b2.pdf", PDF);
    return from;
  };

  test("should write nothing readable, and say whose backup it is", async () => {
    const from = withData();
    const { path } = await from.backups.create("manual");
    const out = join(from.folders.root, "acik");
    mkdirSync(out);
    const entries = await readArchiveEntries(path);
    expect([...entries.keys()].sort()).toEqual([
      "gorseller/a1.pdf",
      "gorseller/b2.pdf",
      "manifest.json",
      "manifest.sifreli",
      "veri.db",
    ]);
    for (const [name, entry] of entries)
      writeFileSync(
        join(out, name.replace("/", "_")),
        await readArchiveEntry(path, entry)
      );
    expect(plainTextIn(out)).toEqual([]);
    expect(plainTextIn(from.folders.backupDirectory)).toEqual([]);
    const plain = JSON.parse(
      readFileSync(join(out, "manifest.json"), "utf8")
    ) as object;
    expect(Object.keys(plain).sort()).toEqual([
      "createdAt",
      "kind",
      "productName",
      "program",
      "recovery",
      "version",
    ]);
    expect(await from.backups.inspect(path)).toMatchObject({
      legacy: false,
      manifest: { visits: 2, attachments: ["a1.pdf", "b2.pdf"] },
    });
    expect(readdirSync(from.folders.backupDirectory).length).toBe(1);
  });

  test("should restore on the same computer without a code", async () => {
    const from = withData();
    const { path } = await from.backups.create("manual");
    from.vault.op("add", 3);
    writeFileSync(join(from.folders.dataDirectory, "ekler", "a1.pdf"), "x");
    await from.backups.restore(path);
    expect(from.vault.visits()).toEqual(["v1", "v2"]);
    expect(from.attached("a1.pdf")).toBe(`%PDF ${SECRET}`);
    expect(from.attached("b2.pdf")).toBe(`%PDF ${SECRET}`);
    expect(
      (await from.backups.list()).map((entry) => entry.kind).sort()
    ).toEqual(["before-restore", "manual"]);
    await from.backups.reset();
    expect(from.vault.visits()).toEqual([]);
  });

  test("should open on another computer with the printed code only, and stay under its key", async () => {
    const from = withData();
    const { path } = await from.backups.create("manual");
    const to = computer();
    to.vault.op("add", 8);
    const refusal = async (recoveryCode?: string) =>
      (
        (await to.backups
          .restore(path, recoveryCode === undefined ? {} : { recoveryCode })
          .catch((error: unknown) => error)) as { code: string }
      ).code;
    expect(await refusal()).toBe("RECOVERY_CODE_NEEDED");
    expect(await refusal(to.recoveryCode)).toBe("RECOVERY_CODE_WRONG");
    expect(await refusal("ABCD")).toBe("RECOVERY_CODE_MISTYPED");
    expect(to.vault.visits()).toEqual(["v8"]);

    const { recoveryCode } = from;
    expect(await to.backups.inspect(path, { recoveryCode })).toMatchObject({
      manifest: { visits: 2 },
    });
    const seen: unknown[] = [];
    await to.backups.restore(path, {
      recoveryCode,
      verify: (databasePath) => {
        seen.push(
          to.vault.tell({ type: "probe", path: databasePath, name: "visits" })
        );
        return Promise.resolve();
      },
    });
    expect(seen).toEqual([2]);
    expect(to.vault.visits()).toEqual(["v1", "v2"]);
    expect(to.vault.op("search", "ziyaret2")).toEqual([2]);
    expect(to.attached("a1.pdf")).toBe(`%PDF ${SECRET}`);
    expect(to.attached("b2.pdf")).toBe(`%PDF ${SECRET}`);
    expect(plainTextIn(to.folders.root)).toEqual([]);
    // Its own next backup opens with its own code.
    const next = await to.backups.create("manual");
    expect(
      await computer().backups.inspect(next.path, {
        recoveryCode: to.recoveryCode,
      })
    ).toMatchObject({ manifest: { visits: 2 } });
  });

  test("should refuse what is not this program's encrypted backup", async () => {
    const from = withData();
    const { path } = await from.backups.create("manual");
    const other = computer(from, {
      program: { ...PROGRAM, slug: "baska" },
    });
    await expect(other.backups.inspect(path)).rejects.toMatchObject({
      code: "WRONG_PROGRAM",
    });
    const plain = join(from.folders.root, "duz.yedek");
    await writeArchive(
      plain,
      [
        {
          name: "manifest.json",
          data: Buffer.from(JSON.stringify({ program: PROGRAM.slug })),
        },
        { name: "veri.db", data: PDF },
      ],
      { when: new Date(0) }
    );
    await expect(from.backups.inspect(plain)).rejects.toMatchObject({
      code: "NOT_A_BACKUP",
    });
    await expect(
      from.backups.restore(path, { upgrade: () => Promise.resolve() })
    ).rejects.toThrow(TypeError);
  });

  test("should find a damaged attachment before anything changes", async () => {
    const from = withData();
    from.attach(1, "a1.pdf", PDF);
    const { path } = await from.backups.create("manual");
    // Sealed for another name: whole in the zip, but not this attachment.
    const crafted = join(from.folders.root, "crafted.yedek");
    const parts = [];
    for (const [name, entry] of await readArchiveEntries(path))
      parts.push({
        name,
        data: name.endsWith("a1.pdf")
          ? sealFile(from.dataKey, "c3.pdf", PDF)
          : await readArchiveEntry(path, entry),
        stored: true,
      });
    await writeArchive(crafted, parts);
    from.vault.op("add", 3);
    await expect(from.backups.restore(crafted)).rejects.toMatchObject({
      code: "DAMAGED_BACKUP",
    });
    expect(from.vault.visits().length).toBe(3);
  });

  // Guard: a sealed file damaged on the disk went into the backup, and the whole backup was then
  // refused at its restore.
  test("should name an attachment that does not open, and stay restorable without it", async () => {
    const from = withData();
    from.attach(1, "a1.pdf", sealFile(from.dataKey, "c3.pdf", PDF));
    const { path, missing } = await from.backups.create("manual");
    expect(missing).toEqual(["a1.pdf"]);
    await expect(from.backups.restore(path)).resolves.toMatchObject({
      health: "ok",
    });
  });

  test("should list the backups that open with this computer's key", async () => {
    const from = withData();
    const { fileName } = await from.backups.create("manual");
    expect(
      (await from.backups.listSound()).map((entry) => entry.fileName)
    ).toEqual([fileName]);
  });

  test("should offer, check and open a backup by its code where there is no key", async () => {
    const from = withData();
    const { path, fileName } = await from.backups.create("manual");
    const cut = await from.backups.create("manual");
    truncateSync(cut.path, 100);
    let key: DataKey | null = null;
    const to = computer(createDataKey(), {
      dataKey: () => key,
      backupDirectory: from.folders.backupDirectory,
    });
    expect(
      (await to.backups.listSound()).map((entry) => entry.fileName)
    ).toEqual([fileName]);
    await expect(to.backups.inspect(path)).rejects.toMatchObject({
      code: "RECOVERY_CODE_NEEDED",
    });
    await expect(
      to.backups.inspect(path, { recoveryCode: to.recoveryCode })
    ).rejects.toMatchObject({ code: "RECOVERY_CODE_WRONG" });
    await expect(to.backups.create("manual")).rejects.toMatchObject({
      code: "ENCRYPTION_KEY_MISSING",
    });
    const { recoveryCode } = from;
    const opened = await to.backups.inspect(path, { recoveryCode });
    expect(opened).toMatchObject({ manifest: { visits: 2 } });
    key = opened.dataKey as DataKey;
    expect(Buffer.from(key.key).equals(from.dataKey.key)).toBe(true);
    await expect(to.backups.inspect(path)).resolves.toMatchObject({
      dataKey: key,
    });
  });

  test("should pass a key store's failure on as it is", async () => {
    const dataKey = vi.fn<() => Promise<DataKey>>(() =>
      Promise.reject(new Error("anahtar deposu kapalı"))
    );
    const { backups, folders } = computer(createDataKey(), { dataKey });
    await expect(backups.create("manual")).rejects.toThrow("anahtar deposu");
    await expect(backups.inspect(folders.path)).rejects.toThrow(
      "anahtar deposu"
    );
    expect(statSync(folders.path).size).toBeGreaterThan(0);
    expect(readdirSync(folders.backupDirectory)).toEqual([]);
  });
});
