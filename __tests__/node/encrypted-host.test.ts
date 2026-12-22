import type * as FsModule from "node:fs";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { DataManifest } from "../../lib/index";
import {
  createDataKey,
  openEncryptedCopy,
  openReadOnlyDatabase,
  readRecoveryEnvelope,
  renewRecoveryCode,
  type Migration,
} from "../../lib/node";
import { openEncryptedDatabase } from "../../lib/node/encrypted-database";
import {
  createVaultHost,
  plainTextIn,
  SECRET,
  startVault,
  VAULT_MIGRATIONS,
  vaultFolders,
  type VaultFolders,
  type VaultSummary,
} from "../support/encrypted-fixture";

/** Fails the next call of a function for a path that ends so, as a full disk would. */
const { faults } = vi.hoisted(() => ({
  faults: { write: 0, sync: 0, truncate: 0, link: 0, open: "" },
}));
const full = (): Error =>
  Object.assign(new Error("ENOSPC: no space left on device"), {
    code: "ENOSPC",
  });
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  const failing =
    <A extends unknown[], R>(
      name: "write" | "sync" | "truncate" | "link",
      call: (...input: A) => R
    ) =>
    (...input: A): R => {
      if (faults[name] > 0) {
        faults[name] -= 1;
        if (faults[name] === 0) throw full();
      }
      return call(...input);
    };
  return {
    ...actual,
    writeSync: failing("write", actual.writeSync as never),
    fsyncSync: failing("sync", actual.fsyncSync),
    ftruncateSync: failing("truncate", actual.ftruncateSync),
    linkSync: failing("link", actual.linkSync),
    openSync: (...input: Parameters<typeof actual.openSync>) => {
      if (faults.open !== "" && String(input[0]).endsWith(faults.open)) {
        faults.open = "";
        throw full();
      }
      return actual.openSync(...input);
    },
  };
});

const CREATED = createDataKey();
const KEY = CREATED.dataKey;
const POSIX = process.platform !== "win32";

describe("the data host over an encrypted file", () => {
  let folders: VaultFolders;
  beforeEach(() => {
    folders = vaultFolders();
  });
  afterEach(() => {
    Object.assign(faults, {
      write: 0,
      sync: 0,
      truncate: 0,
      link: 0,
      open: "",
    });
    folders.remove();
  });
  const start = (overrides: Parameters<typeof startVault>[2] = {}) =>
    startVault(folders, KEY, overrides);
  /** Opens the files as they are on the disk now, in another folder (what a crash leaves). */
  const afterCrash = () => {
    const other = vaultFolders();
    mkdirSync(other.dataDirectory);
    for (const name of readdirSync(folders.dataDirectory))
      copyFileSync(
        join(folders.dataDirectory, name),
        join(other.dataDirectory, name)
      );
    const again = startVault(other, KEY);
    const found = again.opened.ok ? again.visits() : again.opened;
    const search = again.opened.ok
      ? again.op<number[]>("search", "ziyaret")
      : [];
    const counted = again.opened.ok
      ? again.op<{ visits: number }[]>("all", "SELECT visits FROM counted")
      : [];
    other.remove();
    return { found, search, counted };
  };

  test("should have every answered request on the disk, search and triggers included", () => {
    const { op } = start();
    op("add", 1);
    op("add", 2);
    op(
      "sql",
      "UPDATE visit SET place = -1 WHERE place = 1; UPDATE visit SET place = 1 WHERE place = 2; UPDATE visit SET place = 2 WHERE place = -1"
    );
    expect(afterCrash()).toEqual({
      found: ["v2", "v1"],
      search: expect.arrayContaining([1, 2]) as unknown,
      counted: [{ visits: 2 }],
    });
    // A cascade is in the journal once.
    op("sql", "DELETE FROM visit WHERE id = 'v1'");
    expect(afterCrash().found).toEqual(["v2"]);
  });

  test("should write a record for a change and a whole copy for what a journal cannot carry", () => {
    const { op } = start();
    const copyOf = () => readFileSync(folders.path);
    const isCopied = (work: () => unknown): boolean => {
      const before = copyOf();
      work();
      return !before.equals(copyOf());
    };
    expect(isCopied(() => op("add", 1))).toBe(false);
    expect(isCopied(() => op("all", "SELECT * FROM visit"))).toBe(false);
    expect(
      isCopied(() => op("sql", "INSERT INTO loose_key VALUES ('a', 'x')"))
    ).toBe(false);
    for (const sql of [
      "INSERT INTO loose_key VALUES (NULL, 'x')",
      "UPDATE loose_key SET note = 'y' WHERE id IS NULL",
      "DELETE FROM loose_key WHERE id IS NULL",
      "INSERT INTO keyless VALUES ('a')",
      "UPDATE keyless SET note = 'b'",
      "DELETE FROM keyless",
      'CREATE TABLE "yeni ""tablo""" (a)',
      `INSERT INTO "yeni ""tablo""" VALUES (1)`,
      "PRAGMA user_version = 1; CREATE INDEX visit_note ON visit (note)",
    ])
      expect([sql, isCopied(() => op("sql", sql))]).toEqual([sql, true]);
    // An open transaction is not saved until it ends.
    op("sql", "BEGIN; INSERT INTO keyless VALUES ('c')");
    expect(isCopied(() => op("sql", "COMMIT"))).toBe(true);
    expect(afterCrash().found).toEqual(["v1"]);
  });

  test("should keep what a failed request had committed, as a plain file does", () => {
    const { ask, visits } = start();
    expect(
      ask({ type: "op", channel: "add-then-fail", input: 5 })
    ).toMatchObject({ ok: false, error: { message: "sonra bozuldu" } });
    expect(visits()).toEqual(["v5"]);
    expect(afterCrash().found).toEqual(["v5"]);
  });

  test("should leave no destroyed record in the copy, the journal or the search index", () => {
    const { op } = start();
    op("add", 1);
    op("add", 2);
    const before = statSync(folders.journal).size;
    op("purge", 1);
    expect(statSync(folders.journal).size).toBeLessThan(before);
    const copy = join(folders.root, "bakis.db");
    const plain = openEncryptedCopy(folders.path, KEY);
    const image = Buffer.from(plain.raw.serialize());
    plain.close();
    expect(image.includes(`${SECRET} not 2`)).toBe(true);
    expect(image.includes(`${SECRET} not 1`)).toBe(false);
    // The index holds a word once per prefix; the destroyed one's own word is gone.
    expect(image.includes("iyaret2")).toBe(true);
    expect(image.includes("iyaret1")).toBe(false);
    expect(existsSync(copy)).toBe(false);
  });

  test("should put no readable byte on the disk, whatever happens to the file", () => {
    const { op, tell, ask } = start();
    for (const n of [1, 2, 3]) op("add", n);
    op("purge", 3);
    const copy = join(folders.backupDirectory, "kopya.db");
    mkdirSync(folders.backupDirectory, { recursive: true });
    tell({ type: "copy-to", path: copy });
    // A sort far larger than the page cache.
    op(
      "all",
      `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60000)
       SELECT max(x) AS x FROM (SELECT '${SECRET}' || printf('%0200d', i) AS x FROM n ORDER BY x DESC)`
    );
    ask({
      type: "op",
      channel: "sql",
      input: `INSERT INTO visit VALUES ('${SECRET}')`,
    });
    tell({ type: "replace-with", path: copy, keepPrevious: true });
    expect(plainTextIn(folders.root)).toEqual([]);
    tell({ type: "close" });
    expect(plainTextIn(folders.root)).toEqual([]);
    // Damaged files set aside and their marker hold nothing readable either.
    writeFileSync(folders.journal, "x");
    const damaged = start();
    damaged.tell({ type: "reset" });
    expect(
      plainTextIn(folders.root).filter((path) => !path.includes("bozuk"))
    ).toEqual([]);
    expect(readdirSync(folders.dataDirectory).sort()).toEqual(
      expect.arrayContaining(["veri.db", "veri.db-gunluk", "veri.db.acik"])
    );
  });

  describe("when the disk refuses", () => {
    test("should say so, forget the request in memory too and go on", () => {
      const { op, ask, visits } = start();
      op("add", 1);
      for (const [fault, count] of [
        ["write", 1],
        ["sync", 1],
      ] as const) {
        faults[fault] = count;
        expect(ask({ type: "op", channel: "add", input: 2 })).toMatchObject({
          ok: false,
          error: { code: "DISK_FULL" },
        });
        expect(visits()).toEqual(["v1"]);
        expect(afterCrash().found).toEqual(["v1"]);
      }
      op("add", 2);
      expect(afterCrash().found).toEqual(["v1", "v2"]);
    });

    test("should drop the cut record later when it cannot be cut off at once", () => {
      const { op, ask } = start();
      op("add", 1);
      faults.sync = 1;
      faults.truncate = 1;
      // Written whole, never confirmed: saying "not saved" is all that can be known here.
      expect(ask({ type: "op", channel: "add", input: 2 })).toMatchObject({
        error: { code: "DISK_FULL" },
      });
      op("add", 3);
      expect(afterCrash().found).toContain("v3");
    });

    test("should keep the old copy and its journal when a new copy fails", () => {
      const { op, ask, visits } = start();
      op("add", 1);
      for (const file of [".db.yeni", "-gunluk.yeni"]) {
        faults.open = file;
        expect(ask({ type: "op", channel: "purge", input: 1 })).toMatchObject({
          error: { code: "DISK_FULL" },
        });
        expect(visits()).toEqual(["v1"]);
      }
      faults.write = 2;
      expect(ask({ type: "op", channel: "purge", input: 1 }).ok).toBe(false);
      expect(afterCrash().found).toEqual(["v1"]);
      op("purge", 1);
      expect(afterCrash().found).toEqual([]);
    });

    test("should call the data damaged when the file cannot be opened again either", () => {
      const { op, ask } = start();
      op("add", 1);
      const journal = readFileSync(folders.journal);
      writeFileSync(folders.journal, "x");
      faults.sync = 1;
      expect(ask({ type: "op", channel: "add", input: 2 })).toMatchObject({
        error: { code: "DISK_FULL" },
      });
      expect(ask({ type: "manifest" })).toMatchObject({
        result: { health: "corrupt" },
      });
      // Known as damaged until a backup replaces it, or it is mended and its mark taken away.
      writeFileSync(folders.journal, journal);
      rmSync(`${folders.path}.hasarli`);
      expect(start().visits()).toEqual(["v1"]);
    });

    test("should close even when the clean end cannot be written", () => {
      const { op, tell } = start();
      op("add", 1);
      faults.write = 1;
      tell({ type: "close" });
      expect(start().visits()).toEqual(["v1"]);
    });

    test("should say that what the engine wrote while closing was not saved", () => {
      const { op, ask, host } = start({
        createEngine: ({ db }) => ({
          ops: { all: (sql) => db.all(sql as string) },
          close: () => db.run("INSERT INTO loose_key VALUES ('son', NULL)"),
        }),
      });
      faults.write = 1;
      expect(ask({ type: "close" })).toMatchObject({
        error: { code: "DISK_FULL" },
      });
      expect(host.isOpen()).toBe(false);
      expect(() => op("all", "SELECT 1")).toThrow(/NOT_INITIALISED/);
      const again = start();
      const kept = () => again.op("all", "SELECT id FROM loose_key");
      expect(kept()).toEqual([]);
      again.tell({ type: "close" });
      start({
        createEngine: ({ db }) => ({
          ops: {},
          close: () => db.run("INSERT INTO loose_key VALUES ('son', NULL)"),
        }),
      }).tell({ type: "close" });
      expect(start().op("all", "SELECT id FROM loose_key")).toEqual([
        { id: "son" },
      ]);
    });

    test("should stay open when the engine itself refuses to close", () => {
      let refuse = true;
      const { ask, host } = start({
        createEngine: () => ({
          ops: {},
          close: () => {
            if (refuse) throw new Error("engine is busy");
          },
        }),
      });
      expect(ask({ type: "close" })).toHaveProperty("error");
      expect(host.isOpen()).toBe(true);
      refuse = false;
      expect(ask({ type: "close" })).not.toHaveProperty("error");
      expect(host.isOpen()).toBe(false);
    });

    test("should not leave half a copy for a backup", () => {
      const { tell, ask, op } = start();
      op("add", 1);
      mkdirSync(folders.backupDirectory, { recursive: true });
      const path = join(folders.backupDirectory, "kopya.db");
      faults.write = 2;
      expect(ask({ type: "copy-to", path })).toMatchObject({
        error: { code: "DISK_FULL" },
      });
      expect(existsSync(path)).toBe(false);
      tell({ type: "copy-to", path });
      expect(existsSync(path)).toBe(true);
    });
  });

  test("should migrate, keep an encrypted copy of the old data and refuse a newer file", () => {
    const { op, tell } = start();
    op("add", 1);
    tell({ type: "close" });
    const second: Migration = {
      version: 2,
      name: "second",
      up: (db) => db.exec("ALTER TABLE visit ADD COLUMN place_name TEXT"),
    };
    const migrations = [...VAULT_MIGRATIONS, second];
    // A folder that cannot take the copy stops the migration.
    writeFileSync(folders.backupDirectory, "");
    expect(start({ migrations }).opened.ok).toBe(false);
    rmSync(folders.backupDirectory);
    const upgraded = start({ migrations });
    expect(upgraded.opened).toMatchObject({ result: { schemaVersion: 2 } });
    upgraded.tell({ type: "close" });
    const [name] = readdirSync(folders.backupDirectory);
    expect(name).toMatch(/^surum-1-2-oncesi-.*\.db$/);
    expect(plainTextIn(folders.root)).toEqual([]);
    const before = openEncryptedCopy(
      join(folders.backupDirectory, String(name)),
      KEY
    );
    expect(before.all("SELECT id FROM visit")).toEqual([{ id: "v1" }]);
    before.close();
    expect(start().opened).toMatchObject({
      error: { code: "SCHEMA_TOO_NEW" },
    });
    // A probe's failure to migrate is its own.
    const failing = [
      {
        ...second,
        up: () => {
          throw new Error("adım");
        },
      },
    ];
    expect(() =>
      openEncryptedCopy(join(folders.backupDirectory, String(name)), KEY, [
        ...VAULT_MIGRATIONS,
        ...failing,
      ])
    ).toThrow("adım");
    expect(
      start({
        migrations: [
          ...migrations,
          {
            version: 3,
            name: "third",
            up: () => {
              throw new Error("adım");
            },
          },
        ],
      }).opened
    ).toMatchObject({ error: { message: "adım" } });
    expect(start({ migrations }).visits()).toEqual(["v1"]);
  });

  test("should refuse an image SQLite cannot read as damage", () => {
    // Authentic bytes that are no database: what a fault in memory would have written.
    const { tell, op } = start();
    op("add", 1);
    const serialize = vi
      .spyOn(DatabaseSync.prototype, "serialize")
      .mockReturnValueOnce(new Uint8Array(8192).fill(1));
    mkdirSync(folders.backupDirectory, { recursive: true });
    const path = join(folders.backupDirectory, "kopya.db");
    tell({ type: "copy-to", path });
    serialize.mockRestore();
    expect(() => openEncryptedCopy(path, KEY)).toThrow(/not a database/);
    expect(start().ask({ type: "probe", path, name: "visits" })).toMatchObject({
      error: { code: "DAMAGED_BACKUP" },
    });
  });

  test("should call a change that does not fit damage", () => {
    const { op } = start();
    op("add", 1);
    op("add", 2);
    // Another program wrote the same row into the copy this journal follows.
    const spy = vi
      .spyOn(DatabaseSync.prototype, "applyChangeset")
      .mockReturnValueOnce(false);
    expect(start().opened).toMatchObject({ result: { health: "corrupt" } });
    spy.mockRestore();
  });

  test("should need its key, and refuse a plain file without touching it", () => {
    const host = createVaultHost();
    expect(
      host.answer(1, {
        type: "init",
        dataDirectory: folders.dataDirectory,
        backupDirectory: folders.backupDirectory,
      })
    ).toMatchObject({ error: { code: "ENCRYPTION_KEY_MISSING" } });
    expect(readdirSync(folders.dataDirectory)).toEqual([]);
    const plain = new DatabaseSync(folders.path);
    plain.exec("CREATE TABLE visit (id)");
    plain.close();
    const bytes = readFileSync(folders.path);
    expect(start().opened).toMatchObject({ error: { code: "NOT_ENCRYPTED" } });
    expect(readFileSync(folders.path).equals(bytes)).toBe(true);
  });

  // Guard: a zeroed first sector read as "not encrypted", and a restore over it failed on the
  // header it could not read.
  test.each([
    ["zeroed", (path: string) => writeFileSync(path, Buffer.alloc(8192))],
    ["emptied", (path: string) => writeFileSync(path, "")],
    ["lost beside its journal", (path: string) => rmSync(path)],
  ])("should put a backup in place of a file that was %s", (_, spoil) => {
    const first = start();
    first.op("add", 1);
    mkdirSync(folders.backupDirectory, { recursive: true });
    const backup = join(folders.backupDirectory, "kopya.db");
    first.tell({ type: "copy-to", path: backup });
    first.op("add", 2);
    first.tell({ type: "close" });
    spoil(folders.path);
    const next = start();
    expect(next.opened).toMatchObject({ result: { health: "corrupt" } });
    expect(
      next.ask({ type: "replace-with", path: backup, keepPrevious: true })
    ).toMatchObject({ result: { health: "ok", visits: 1 } });
    expect(
      readdirSync(folders.dataDirectory).some((name) =>
        name.startsWith("veri.db-gunluk.bozuk-")
      )
    ).toBe(true);
  });

  test("should call another key's journal without its copy damage, and start over", () => {
    start().op("add", 1);
    rmSync(folders.path);
    const other = startVault(folders, createDataKey().dataKey);
    expect(other.opened).toMatchObject({ result: { health: "corrupt" } });
    expect(other.ask({ type: "reset" })).toMatchObject({
      result: { health: "ok", visits: 0 },
    });
    other.tell({ type: "close" });
    rmSync(folders.path);
    writeFileSync(folders.journal, "x");
    expect(start().opened).toMatchObject({ result: { health: "corrupt" } });
  });

  test("should carry a renewed recovery code into the files", () => {
    const { op, tell } = start();
    op("add", 1);
    tell({ type: "close" });
    const { dataKey } = renewRecoveryCode(KEY);
    const again = startVault(folders, dataKey);
    expect(again.visits()).toEqual(["v1"]);
    expect(readRecoveryEnvelope(folders.path)).toEqual(dataKey.recovery);
  });

  describe("a restore", () => {
    const backUp = (vault: ReturnType<typeof start>): string => {
      mkdirSync(folders.backupDirectory, { recursive: true });
      const path = join(folders.backupDirectory, "kopya.db");
      expect(vault.tell({ type: "copy-to", path })).toEqual({
        manifest: { visits: 1, schemaVersion: 1, health: "ok" },
        attachments: [],
      });
      return path;
    };

    test("should answer copies and probes from memory", async () => {
      const vault = start();
      vault.op("add", 1);
      const path = backUp(vault);
      const other = join(dirname(path), "b.db");
      const reply = await vault.host.answerCopy(7, {
        type: "copy-to",
        path: other,
      });
      expect(reply).toMatchObject({ id: 7, ok: true });
      expect(vault.tell({ type: "probe", path: other, name: "visits" })).toBe(
        1
      );
      expect(() =>
        openReadOnlyDatabase(other).all("SELECT 1 FROM visit")
      ).toThrow();
    });

    test("should replace the data; the old journal goes with the old copy", () => {
      const vault = start();
      vault.op("add", 1);
      const path = backUp(vault);
      vault.op("add", 2);
      expect(
        vault.tell<DataManifest<VaultSummary>>({ type: "replace-with", path })
      ).toMatchObject({ visits: 1 });
      vault.op("add", 3);
      expect(afterCrash().found).toEqual(["v1", "v3"]);
    });

    test.each([0, 1])(
      "should keep the replaced file whole when no safety copy could be taken (%i)",
      (link) => {
        const vault = start();
        vault.op("add", 1);
        const path = backUp(vault);
        vault.op("add", 2);
        faults.link = link;
        vault.tell({ type: "replace-with", path, keepPrevious: true });
        expect(vault.visits()).toEqual(["v1"]);
        const kept = readdirSync(folders.dataDirectory).filter((name) =>
          name.includes("onceki")
        );
        expect(kept.length).toBe(2);
        const other = vaultFolders();
        mkdirSync(other.dataDirectory);
        for (const name of kept)
          copyFileSync(
            join(folders.dataDirectory, name),
            name.endsWith("-gunluk") ? other.journal : other.path
          );
        expect(startVault(other, KEY).visits()).toEqual(["v1", "v2"]);
        other.remove();
      }
    );

    test("should set a damaged file aside, and one of another key as well", () => {
      let time = 0;
      const now = () => (time += 60_000);
      const vault = start();
      vault.op("add", 1);
      const path = backUp(vault);
      vault.tell({ type: "close" });
      const bytes = readFileSync(folders.path);
      bytes[bytes.length - 1] = (bytes.at(-1) as number) ^ 1;
      writeFileSync(folders.path, bytes);
      const damaged = start({ now });
      expect(damaged.opened).toMatchObject({ result: { health: "corrupt" } });
      damaged.tell({ type: "replace-with", path });
      expect(damaged.visits()).toEqual(["v1"]);
      damaged.tell({ type: "close" });

      const foreign = startVault(folders, createDataKey().dataKey, { now });
      expect(foreign.opened.ok).toBe(false);
      foreign.tell({ type: "reset" });
      expect(foreign.visits()).toEqual([]);
      foreign.tell({ type: "close" });

      const back = start({ now });
      expect(back.opened.ok).toBe(false);
      back.tell({ type: "replace-with", path });
      expect(back.visits()).toEqual(["v1"]);
      const names = readdirSync(folders.dataDirectory);
      expect(names.filter((name) => name.includes("bozuk")).length).toBe(4);
      expect(names.filter((name) => name.includes("onceki")).length).toBe(2);
    });

    test("should finish one that a crash stopped, and drop one that was not whole", () => {
      const vault = start();
      vault.op("add", 1);
      const path = backUp(vault);
      vault.op("add", 2);
      vault.tell({ type: "close" });
      copyFileSync(path, `${folders.path}.gelen`);
      const dropped = start();
      expect(dropped.visits()).toEqual(["v1", "v2"]);
      dropped.tell({ type: "close" });
      copyFileSync(path, `${folders.path}.gelen`);
      rmSync(folders.path);
      const finished = start();
      expect(finished.visits()).toEqual(["v1"]);
    });

    test("should refuse a damaged backup and a plain one, and keep the data", () => {
      const vault = start();
      vault.op("add", 1);
      const path = backUp(vault);
      const bytes = readFileSync(path);
      writeFileSync(path, bytes.subarray(0, bytes.length - 5));
      expect(vault.ask({ type: "replace-with", path })).toMatchObject({
        error: { code: "DAMAGED_BACKUP" },
      });
      writeFileSync(path, "SQLite format 3");
      expect(vault.ask({ type: "replace-with", path })).toMatchObject({
        error: { code: "NOT_ENCRYPTED" },
      });
      expect(vault.visits()).toEqual(["v1"]);
    });
  });

  test("should refuse growth past the largest size and still take the rest", () => {
    mkdirSync(folders.dataDirectory);
    const open = () =>
      openEncryptedDatabase({
        path: folders.path,
        dataKey: KEY,
        migrations: VAULT_MIGRATIONS,
        beforeMigrate: () => undefined,
        maxBytes: 1_000_000,
      });
    const db = open();
    db.run("INSERT INTO visit (id, note) VALUES ('a', zeroblob(900000))");
    db.save();
    db.run("INSERT INTO visit (id, note) VALUES ('b', zeroblob(900000))");
    expect(() => db.save()).toThrow(
      expect.objectContaining({ code: "DATA_TOO_LARGE" })
    );
    db.discard();
    const again = open();
    expect(again.all("SELECT id FROM visit")).toEqual([{ id: "a" }]);
    again.run("DELETE FROM visit");
    again.close();
  });

  test("should serve a program without the change journal's table", () => {
    const { op, tell } = start({
      migrations: [
        {
          version: 1,
          name: "small",
          up: (db) => db.exec("CREATE TABLE small (id INTEGER PRIMARY KEY)"),
        },
      ],
      summarize: () => ({ visits: 0 }),
      createEngine: ({ db }) => ({
        ops: {
          add: () => db.run("INSERT INTO small VALUES (NULL)").lastId,
        },
      }),
    });
    expect(op("add")).toBe(1);
    tell({ type: "close" });
  });

  test("should start over empty", () => {
    const { op, tell, visits } = start();
    op("add", 1);
    tell({ type: "reset" });
    expect(visits()).toEqual([]);
    expect(afterCrash().found).toEqual([]);
  });

  test.runIf(POSIX)("should report a journal it may not write", () => {
    const { op, tell } = start();
    op("add", 1);
    tell({ type: "close" });
    chmodSync(folders.journal, 0o400);
    expect(start().opened).toMatchObject({ error: { code: "READ_ONLY" } });
    expect(statSync(folders.path).mode & 0o077).toBe(0);
    chmodSync(folders.journal, 0o600);
  });

  test("should treat damage SQLite meets in use as a plain file's", () => {
    const { ask, op } = start({
      createEngine: ({ db }) => ({
        ops: {
          break: () => {
            db.run("INSERT INTO keyless VALUES ('kaydedilmedi')");
            throw Object.assign(new Error("malformed"), { errcode: 11 });
          },
        },
      }),
    });
    expect(ask({ type: "op", channel: "break" })).toMatchObject({
      error: { code: "DATA_CORRUPT" },
    });
    expect(() => op("break")).toThrow(/DATA_CORRUPT/);
  });
});
