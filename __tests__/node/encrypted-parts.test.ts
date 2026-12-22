import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { databaseOf, databaseParts } from "../../lib/node/encrypted-parts";

const refuse = (detail: string): Error => new Error(`refused: ${detail}`);

/** The parts, kept: each one's memory is given back when the next is asked for. */
const partsOf = (raw: DatabaseSync, size?: number): Uint8Array[] =>
  Array.from(databaseParts(raw, size), (part) => new Uint8Array(part));

const rowsOf = (raw: DatabaseSync, sql: string): unknown[] => {
  const statement = raw.prepare(sql);
  statement.setReadBigInts(true);
  return statement.all();
};

const isAttached = (raw: DatabaseSync): boolean =>
  rowsOf(raw, "PRAGMA database_list").length > 1;

describe("a database in parts", () => {
  let raw: DatabaseSync;
  const opened: DatabaseSync[] = [];
  beforeEach(() => {
    raw = new DatabaseSync(":memory:");
  });
  afterEach(() => {
    for (const each of [raw, ...opened.splice(0)]) each.close();
    vi.restoreAllMocks();
  });

  const read = (parts: Iterable<Uint8Array>): DatabaseSync => {
    const copy = databaseOf(parts, refuse);
    opened.push(copy);
    return copy;
  };

  test("should give back every kind of table, value and row number", () => {
    raw.exec(`
      PRAGMA user_version = 7;
      PRAGMA application_id = 42;
      CREATE TABLE plain (note TEXT, n, amount REAL, whole INTEGER, data BLOB);
      INSERT INTO plain (rowid, note, n, amount, whole, data) VALUES
        (-9223372036854775808, 'ığüşöç', 1.0, 2, 9007199254740993, x'00ff'),
        (5, NULL, '1', NULL, NULL, x''),
        (9223372036854775807, '', 1, 0.1, -1, 'metin');
      CREATE TABLE keyed (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT);
      INSERT INTO keyed VALUES (3, 'üç'), (900, 'gider');
      DELETE FROM keyed WHERE id = 900;
      CREATE TABLE "adı ""tuhaf""" ("order" TEXT PRIMARY KEY, "rowid" TEXT) WITHOUT ROWID;
      INSERT INTO "adı ""tuhaf""" VALUES ('a', 'b');
      CREATE TABLE named (rowid TEXT, note TEXT);
      INSERT INTO named (_rowid_, rowid, note) VALUES (70, 'x', 'y');
      CREATE TABLE taken (rowid TEXT, _rowid_ TEXT, oid TEXT);
      INSERT INTO taken VALUES ('1', '2', '3'), ('4', '5', '6');
      CREATE TABLE summed (a INTEGER, b INTEGER GENERATED ALWAYS AS (a * 2) STORED);
      INSERT INTO summed (a) VALUES (4);
      CREATE TABLE empty (id TEXT PRIMARY KEY);
      CREATE UNIQUE INDEX plain_note ON plain (note) WHERE note <> '';
      CREATE VIEW notes AS SELECT note FROM plain;
      CREATE TRIGGER keyed_added AFTER INSERT ON keyed
        BEGIN INSERT INTO empty VALUES (NEW.note); END;
      ANALYZE;`);
    const copy = read(partsOf(raw));
    for (const sql of [
      "SELECT rowid AS row, *, typeof(n) AS tn, typeof(amount) AS ta, typeof(data) AS td FROM plain",
      "SELECT * FROM keyed",
      'SELECT * FROM "adı ""tuhaf"""',
      "SELECT _rowid_ AS row, * FROM named",
      "SELECT * FROM taken ORDER BY 1",
      "SELECT * FROM summed",
      "SELECT * FROM empty",
      "SELECT * FROM notes",
      "SELECT * FROM sqlite_sequence",
      "PRAGMA user_version",
      "PRAGMA application_id",
      "SELECT type, name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_stat%' ORDER BY type, name",
    ])
      expect([sql, rowsOf(copy, sql)]).toEqual([sql, rowsOf(raw, sql)]);
    // The counter goes on, and the trigger works again.
    copy.exec("INSERT INTO keyed (note) VALUES ('yeni')");
    expect(rowsOf(copy, "SELECT id FROM keyed WHERE note = 'yeni'")).toEqual([
      { id: 901n },
    ]);
    expect(rowsOf(copy, "SELECT * FROM empty")).toEqual([{ id: "yeni" }]);
    expect(isAttached(copy)).toBe(false);
  });

  test("should cut a table over many parts and lose no row", () => {
    raw.exec(`
      CREATE TABLE visit (id INTEGER PRIMARY KEY, note TEXT);
      WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
        INSERT INTO visit SELECT i * 3, hex(randomblob(i % 200)) FROM n;
      CREATE TABLE line (visit INTEGER, n INTEGER, PRIMARY KEY (visit, n)) WITHOUT ROWID;
      INSERT INTO line SELECT id, 1 FROM visit;`);
    const parts = partsOf(raw, 50_000);
    expect(parts.length).toBeGreaterThan(8);
    // About as large as asked: what a part costs in memory is bounded.
    for (const part of parts) expect(part.length).toBeLessThan(150_000);
    const copy = read(parts);
    for (const table of ["visit", "line"])
      expect(rowsOf(copy, `SELECT * FROM ${table}`)).toEqual(
        rowsOf(raw, `SELECT * FROM ${table}`)
      );
    expect(rowsOf(copy, "PRAGMA integrity_check")).toEqual([
      { integrity_check: "ok" },
    ]);
  });

  test("should give a search index back as it was, and leave it guarded", () => {
    raw.exec("CREATE VIRTUAL TABLE words USING fts5 (body, content = '')");
    const put = raw.prepare("INSERT INTO words (rowid, body) VALUES (?, ?)");
    for (let i = 1; i <= 400; i += 1) put.run(i, `kelime${String(i)} ortak`);
    const copy = read(partsOf(raw, 4000));
    const found = "SELECT rowid AS row FROM words WHERE words MATCH ";
    expect(rowsOf(copy, `${found}'kelime7'`)).toEqual([{ row: 7n }]);
    expect(rowsOf(copy, `${found}'ortak'`)).toHaveLength(400);
    copy.exec("INSERT INTO words (rowid, body) VALUES (401, 'sonraki')");
    expect(rowsOf(copy, `${found}'sonraki'`)).toEqual([{ row: 401n }]);
    expect(() => copy.exec("DELETE FROM words_data")).toThrow(
      /may not be modified/
    );
  });

  test("should give back an empty database", () => {
    expect(rowsOf(read(partsOf(raw)), "SELECT * FROM sqlite_schema")).toEqual(
      []
    );
  });

  test("should leave the database usable when a part cannot be made", () => {
    raw.exec("CREATE TABLE a (n); INSERT INTO a VALUES (1)");
    const spy = vi
      .spyOn(DatabaseSync.prototype, "serialize")
      .mockImplementationOnce(() => {
        throw new Error("out of memory");
      });
    expect(() => partsOf(raw)).toThrow("out of memory");
    spy.mockRestore();
    expect(isAttached(raw)).toBe(false);
    expect(partsOf(raw)).toHaveLength(2);
  });

  test("should say so when the writer stops between two parts", () => {
    raw.exec(
      "CREATE TABLE a (n); INSERT INTO a VALUES (randomblob(9000)), (randomblob(9000))"
    );
    const parts = databaseParts(raw, 5000);
    parts.next();
    parts.next();
    expect(() => parts.throw(new Error("ENOSPC"))).toThrow("ENOSPC");
    expect(isAttached(raw)).toBe(false);
  });

  test("should refuse parts that are not all there", () => {
    raw.exec(
      "CREATE TABLE a (n); INSERT INTO a VALUES (randomblob(9000)), (randomblob(9000))"
    );
    const parts = partsOf(raw, 5000);
    expect(() => databaseOf(parts.slice(0, -1), refuse)).toThrow(
      "refused: rows"
    );
    expect(() => databaseOf([], refuse)).toThrow("refused: rows");
  });
});
