import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { DataError } from "../../lib/index";
import {
  checkIntegrity,
  copyDatabaseTo,
  openDatabase,
  openReadOnlyDatabase,
  relieveMemory,
  SchemaTooNewError,
  schemaVersion,
  type Migration,
} from "../../lib/node";

const table = (name: string, version: number): Migration => ({
  version,
  name,
  up: (db) => db.exec(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY, v TEXT)`),
});

describe("openDatabase", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-db-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  describe("connection", () => {
    const open = () => {
      const db = openDatabase({
        path: join(root, "c.db"),
        migrations: [table("t", 1)],
      });
      return { db, prepared: vi.spyOn(db.raw, "prepare") };
    };

    test("prepares a text once, for everyone who writes it", () => {
      const { db, prepared } = open();
      const { connection } = db;
      connection.exec("CREATE TABLE u (a INTEGER)");
      const insert = "INSERT INTO t (v) VALUES (?)";
      expect(connection.prepare(insert).run("a").changes).toBe(1);
      connection.prepare(insert).run("b");
      const read = "SELECT v FROM t ORDER BY id";
      expect(connection.prepare(read).get()).toEqual({ v: "a" });
      expect(connection.prepare(read).all()).toHaveLength(2);
      expect(prepared).toHaveBeenCalledTimes(2);
      db.close();
      expect(() => connection.prepare(read)).toThrow();
    });

    test("a reader of big integers does not change what the others read", () => {
      const { db, prepared } = open();
      const sql = "SELECT 1 AS one";
      type Tuned = { setReadBigInts: (isOn: boolean) => void };
      const plain = db.connection.prepare(sql);
      const big = db.connection.prepare(sql);
      (big as unknown as Tuned).setReadBigInts(true);
      expect(big.get()).toEqual({ one: 1n });
      expect(plain.get()).toEqual({ one: 1 });
      expect(db.connection.prepare(sql).get()).toEqual({ one: 1 });
      (big as unknown as Tuned).setReadBigInts(false);
      expect(big.get()).toEqual({ one: 1 });
      expect(prepared).toHaveBeenCalledTimes(2);
      db.close();
    });

    test("keeps the 500 used last", () => {
      const { db, prepared } = open();
      const ask = (n: number) =>
        db.connection.prepare(`SELECT ${String(n)} AS n`).get();
      for (let n = 0; n < 500; n += 1) ask(n);
      ask(0);
      ask(500);
      expect(prepared).toHaveBeenCalledTimes(501);
      ask(0);
      expect(prepared).toHaveBeenCalledTimes(501);
      ask(1);
      expect(prepared).toHaveBeenCalledTimes(502);
      db.close();
    });
  });

  test("creates the file in WAL mode and runs each migration, moving user_version", () => {
    const path = join(root, "a.db");
    const db = openDatabase({
      path,
      migrations: [table("a", 1), table("b", 2)],
    });
    expect(schemaVersion(db)).toBe(2);
    expect(db.path).toBe(path);
    expect(db.get<{ journal_mode: string }>("PRAGMA journal_mode")).toEqual({
      journal_mode: "wal",
    });
    expect(db.get<{ foreign_keys: number }>("PRAGMA foreign_keys")).toEqual({
      foreign_keys: 1,
    });
    expect(db.run("INSERT INTO a (v) VALUES (?)", "x")).toEqual({
      changes: 1,
      lastId: 1,
    });
    expect(db.all<{ v: string }>("SELECT v FROM a")).toEqual([{ v: "x" }]);
    expect(db.get("SELECT v FROM a WHERE id = 9")).toBeUndefined();
    // One prepared statement per SQL text.
    expect(db.prepare("SELECT v FROM a")).toBe(db.prepare("SELECT v FROM a"));
    db.close();
    db.close();
  });

  test("migrates an existing file forward, after a copy hook that sees the open connection", () => {
    const path = join(root, "a.db");
    openDatabase({ path, migrations: [table("a", 1)] }).close();
    const before = vi.fn((from: number, to: number, db) => {
      copyDatabaseTo(db, join(root, `copy-${String(from)}-${String(to)}.db`));
    });
    const db = openDatabase({
      path,
      migrations: [table("a", 1), table("b", 2), table("c", 3)],
      beforeMigrate: before,
    });
    expect(before).toHaveBeenCalledOnce();
    expect(before.mock.calls[0]?.slice(0, 2)).toEqual([1, 3]);
    const copy = openReadOnlyDatabase(join(root, "copy-1-3.db"));
    expect(schemaVersion(copy)).toBe(1);
    copy.close();
    db.close();
    // A new file is not "migrated": nothing to keep.
    const fresh = vi.fn();
    openDatabase({
      path: join(root, "b.db"),
      migrations: [table("a", 1)],
      beforeMigrate: fresh,
    }).close();
    expect(fresh).not.toHaveBeenCalled();
    // Up to date: no hook either.
    openDatabase({
      path,
      migrations: [table("a", 1), table("b", 2), table("c", 3)],
      beforeMigrate: fresh,
    }).close();
    expect(fresh).not.toHaveBeenCalled();
  });

  test("refuses migrations out of order", () => {
    expect(() =>
      openDatabase({ path: ":memory:", migrations: [table("a", 2)] })
    ).toThrow("Migration a has version 2, expected 1");
  });

  test("refuses a file a newer program wrote, as a DataError with its versions", () => {
    const path = join(root, "a.db");
    openDatabase({ path, migrations: [table("a", 1), table("b", 2)] }).close();
    const error = (() => {
      try {
        openDatabase({ path, migrations: [table("a", 1)] });
      } catch (caught) {
        return caught;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(SchemaTooNewError);
    expect(error).toBeInstanceOf(DataError);
    expect(error).toMatchObject({
      code: "SCHEMA_TOO_NEW",
      fileVersion: 2,
      knownVersion: 1,
      name: "SchemaTooNewError",
    });
  });

  test("a failed migration leaves the file at the last good version", () => {
    const path = join(root, "a.db");
    const broken: Migration = {
      version: 2,
      name: "broken",
      up: (db) => {
        db.exec("CREATE TABLE half (id INTEGER)");
        throw new Error("step failed");
      },
    };
    expect(() =>
      openDatabase({ path, migrations: [table("a", 1), broken] })
    ).toThrow("step failed");
    const db = openDatabase({ path, migrations: [table("a", 1)] });
    expect(schemaVersion(db)).toBe(1);
    expect(
      db.get("SELECT name FROM sqlite_master WHERE name = 'half'")
    ).toBeUndefined();
    db.close();
  });

  // Regression: a file that is not a database failed at its first pragma, outside the guard
  // that closes the connection; the handle stayed open (on Windows it kept the file locked, so
  // it could not be set aside).
  test("closes the connection when a file that is no database fails to open", () => {
    const path = join(root, "junk.db");
    writeFileSync(path, Buffer.alloc(4096, 0x5a));
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    expect(() => openDatabase({ path, migrations: [] })).toThrow();
    expect(close).toHaveBeenCalled();
  });
});

describe("transactions", () => {
  test("nested calls join through savepoints; a failing inner one undoes only itself", () => {
    const db = openDatabase({ path: ":memory:", migrations: [table("t", 1)] });
    db.transaction(() => {
      db.run("INSERT INTO t (v) VALUES ('outer')");
      expect(() =>
        db.transaction(() => {
          db.run("INSERT INTO t (v) VALUES ('inner')");
          throw new Error("inner failed");
        })
      ).toThrow("inner failed");
      db.transaction(() => db.run("INSERT INTO t (v) VALUES ('second')"));
    });
    expect(db.all<{ v: string }>("SELECT v FROM t ORDER BY id")).toEqual([
      { v: "outer" },
      { v: "second" },
    ]);
    expect(() =>
      db.transaction(() => {
        db.run("INSERT INTO t (v) VALUES ('gone')");
        throw new Error("outer failed");
      })
    ).toThrow("outer failed");
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM t")?.n).toBe(2);
    db.close();
  });

  test("a transaction that SQLite already undid reports the first error, not the undo", () => {
    const db = openDatabase({ path: ":memory:", migrations: [] });
    db.raw.exec("CREATE TABLE t (a INTEGER)");
    expect(() =>
      db.transaction(() => {
        db.transaction(() => {
          db.raw.exec("INSERT INTO t VALUES (1)");
          // What SQLite does by itself after a full disk: the whole transaction is gone.
          db.raw.exec("ROLLBACK");
          throw new Error("database or disk is full");
        });
      })
    ).toThrow("database or disk is full");
    expect(db.raw.isTransaction).toBe(false);
    db.close();
  });

  test("an undo that fails itself still reports the work's error", () => {
    const db = openDatabase({ path: ":memory:", migrations: [] });
    db.raw.exec("CREATE TABLE t (a INTEGER)");
    expect(() =>
      db.transaction(() => {
        db.transaction(() => {
          // The savepoint is released behind the helper's back: ROLLBACK TO fails.
          db.raw.exec("RELEASE sp1");
          throw new Error("first");
        });
      })
    ).toThrow("first");
    expect(db.raw.isTransaction).toBe(false);
    db.close();
  });

  test("a COMMIT that fails leaves the next transaction able to start", () => {
    const db = openDatabase({ path: ":memory:", migrations: [] });
    db.raw.exec(`CREATE TABLE p (id INTEGER PRIMARY KEY);
      CREATE TABLE c (p INTEGER REFERENCES p (id) DEFERRABLE INITIALLY DEFERRED)`);
    // The check runs at COMMIT, like a full disk would fail there.
    expect(() =>
      db.transaction(() => db.run("INSERT INTO c VALUES (9)"))
    ).toThrow(/FOREIGN KEY/);
    expect(db.raw.isTransaction).toBe(false);
    db.transaction(() => db.run("INSERT INTO p VALUES (1)"));
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM p")?.n).toBe(1);
    db.close();
  });
});

describe("copies, checks and memory", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-copy-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("copies an open database with what sits in its WAL, to a path with a quote", () => {
    const db = openDatabase({
      path: join(root, "a.db"),
      migrations: [table("t", 1)],
    });
    db.run("INSERT INTO t (v) VALUES ('wal')");
    const target = join(root, "it's.db");
    copyDatabaseTo(db, target);
    const copy = openReadOnlyDatabase(target);
    expect(copy.all("SELECT v FROM t")).toEqual([{ v: "wal" }]);
    expect(checkIntegrity(copy)).toEqual([]);
    expect(checkIntegrity(copy, true)).toEqual([]);
    expect(() => copy.run("INSERT INTO t (v) VALUES ('no')")).toThrow(
      /readonly/
    );
    copy.close();
    relieveMemory(db);
    db.close();
    // A closed connection has nothing to give back.
    expect(() => relieveMemory(db)).not.toThrow();
  });

  test("names the problems of a damaged file", () => {
    const path = join(root, "a.db");
    const db = openDatabase({ path, migrations: [table("t", 1)] });
    db.raw.exec("CREATE INDEX t_v ON t (v)");
    db.transaction(() => {
      for (let index = 0; index < 2000; index += 1)
        db.run("INSERT INTO t (v) VALUES (?)", `value ${String(index)}`);
    });
    db.close();
    // Damage an index on purpose: the table and its index disagree. Node 25+ opens connections
    // in defensive mode, which forbids editing the schema; this one opts out.
    const raw = new DatabaseSync(path, { defensive: false });
    raw.exec("PRAGMA writable_schema = ON");
    raw.exec(
      "UPDATE sqlite_master SET sql = 'CREATE INDEX t_v ON t (id)' WHERE name = 't_v'"
    );
    raw.close();
    const reopened = openDatabase({ path, migrations: [table("t", 1)] });
    expect(checkIntegrity(reopened, true).length).toBeGreaterThan(0);
    reopened.close();
  });
});

describe("durability", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-durable-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("should open with a full sync of the log at every commit and the memory settings", () => {
    const db = openDatabase({ path: join(root, "a.db"), migrations: [] });
    const pragma = (name: string): unknown =>
      Object.values(db.get<Record<string, unknown>>(`PRAGMA ${name}`) ?? {})[0];
    expect(pragma("journal_mode")).toBe("wal");
    // 2 is FULL: a saved record survives a power cut, not only a crash of the program.
    expect(pragma("synchronous")).toBe(2);
    expect(pragma("busy_timeout")).toBe(5000);
    expect(pragma("cache_size")).toBe(-8192);
    // 1 is FILE: large sorts do not stay in memory.
    expect(pragma("temp_store")).toBe(1);
    expect(pragma("mmap_size")).toBe(0);
    db.close();
  });

  test("should keep every committed write when the power is cut before the file is closed", () => {
    const path = join(root, "a.db");
    const db = openDatabase({ path, migrations: [table("t", 1)] });
    db.transaction(() => {
      for (let index = 0; index < 50; index += 1)
        db.run("INSERT INTO t (v) VALUES (?)", `saved ${String(index)}`);
    });
    // What the disk holds at the cut: the file and its write-ahead log, never checkpointed.
    const cut = join(root, "after-cut.db");
    copyFileSync(path, cut);
    copyFileSync(`${path}-wal`, `${cut}-wal`);
    db.close();
    expect(existsSync(`${cut}-wal`)).toBe(true);
    const reopened = openDatabase({ path: cut, migrations: [table("t", 1)] });
    expect(reopened.get<{ n: number }>("SELECT COUNT(*) AS n FROM t")?.n).toBe(
      50
    );
    expect(checkIntegrity(reopened, true)).toEqual([]);
    reopened.close();
  });

  test("should refuse a read of a garbled page as damage", () => {
    const path = join(root, "a.db");
    const db = openDatabase({ path, migrations: [table("t", 1)] });
    for (let index = 0; index < 500; index += 1)
      db.run("INSERT INTO t (v) VALUES (?)", "x".repeat(100));
    db.close();
    const raw = new DatabaseSync(path);
    const { rootpage } = raw
      .prepare("SELECT rootpage FROM sqlite_master WHERE name = 't'")
      .get() as { rootpage: number };
    raw.close();
    // Garbage over the table's root page, as a bad sector would leave it.
    const bytes = readFileSync(path);
    bytes.fill(0xee, (rootpage - 1) * 4096, rootpage * 4096);
    writeFileSync(path, bytes);
    const damaged = openReadOnlyDatabase(path);
    expect(() => checkIntegrity(damaged)).toThrow(
      expect.objectContaining({ errcode: 11 })
    );
    expect(() => damaged.all("SELECT * FROM t")).toThrow(
      "database disk image is malformed"
    );
    damaged.close();
  });
});
