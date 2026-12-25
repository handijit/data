import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, onTestFinished, test } from "vitest";

import {
  COMMON_COLUMNS_SQL,
  createDataContext,
  DATA_SCHEMA_STEPS,
  hasTable,
  journalEventSql,
  liveUniqueIndexSql,
  migrateDataTables,
  moduleSchemaVersion,
  savepointTransaction,
  SEARCH_COLUMN_SQL,
} from "../../lib/sqlite";

const DATA_TABLE_NAMES = [
  "data_company",
  "data_node",
  "data_journal",
  "data_merge_map",
  "data_tombstone",
  "data_sample",
  "data_sequence",
  "data_legacy_map",
  "data_import_profile",
  "data_legacy_origin",
  "data_company_logo",
];

describe("COMMON_COLUMNS_SQL and SEARCH_COLUMN_SQL", () => {
  test("should make the common columns with their checks and the search column", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE t (${COMMON_COLUMNS_SQL}, ${SEARCH_COLUMN_SQL})`);
    const columns = db.prepare("PRAGMA table_info(t)").all() as {
      name: string;
      notnull: number;
      dflt_value: string | null;
    }[];
    expect(columns.map((column) => column.name)).toEqual([
      "id",
      "version",
      "created_at",
      "updated_at",
      "deleted_at",
      "search",
    ]);
    expect(columns.find((column) => column.name === "search")).toMatchObject({
      notnull: 1,
      dflt_value: "''",
    });
    const insert = db.prepare(
      "INSERT INTO t (id, version, created_at, updated_at) VALUES (?, ?, 'a', 'a')"
    );
    expect(() => insert.run("short", 1)).toThrow(/CHECK constraint/);
    expect(() => insert.run("0".repeat(36), 0)).toThrow(/CHECK constraint/);
    insert.run("0".repeat(36), 1);
    expect(db.prepare("SELECT version, search FROM t").get()).toEqual({
      version: 1,
      search: "",
    });
  });
});

describe("liveUniqueIndexSql", () => {
  test("should make a unique index over live rows only", () => {
    const sql = liveUniqueIndexSql("t_code_idx", "t", ["code_key", "kind"]);
    expect(sql).toBe(
      "CREATE UNIQUE INDEX t_code_idx ON t (code_key, kind) WHERE deleted_at IS NULL"
    );
    const db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE t (code_key TEXT, kind TEXT, deleted_at TEXT); " + sql
    );
    db.exec("INSERT INTO t VALUES ('A', 'x', 'gone'), ('A', 'x', NULL)");
    expect(() => db.exec("INSERT INTO t VALUES ('A', 'x', NULL)")).toThrow(
      /UNIQUE constraint/
    );
  });

  test("should refuse no column and names that are not plain", () => {
    expect(() => liveUniqueIndexSql("i", "t", [])).toThrow(
      "liveUniqueIndexSql: name at least one column"
    );
    expect(() => liveUniqueIndexSql("I", "t", ["a"])).toThrow("index name");
    expect(() => liveUniqueIndexSql("i", "t;", ["a"])).toThrow("table name");
    expect(() => liveUniqueIndexSql("i", "t", ["a b"])).toThrow("column name");
  });
});

describe("migrateDataTables", () => {
  test("should make every data table at the latest version, and do nothing the second time", () => {
    const db = new DatabaseSync(":memory:");
    expect(migrateDataTables(db)).toEqual({
      from: 0,
      to: DATA_SCHEMA_STEPS.length,
    });
    for (const name of DATA_TABLE_NAMES) expect(hasTable(db, name)).toBe(true);
    expect(moduleSchemaVersion(db, "data")).toBe(10);
    expect(migrateDataTables(db)).toEqual({ from: 10, to: 10 });
    const profile = (
      db.prepare("PRAGMA table_info(data_import_profile)").all() as {
        name: string;
      }[]
    ).map((column) => column.name);
    expect(profile).toContain("watched_folder");
  });

  test("should bring an older file up step by step", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(DATA_SCHEMA_STEPS[0] as string);
    db.exec(
      "CREATE TABLE data_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL); INSERT INTO data_schema VALUES (1, 1)"
    );
    expect(migrateDataTables(db)).toEqual({ from: 1, to: 10 });
    expect(hasTable(db, "data_legacy_origin")).toBe(true);
  });

  /** A file on the disk at an earlier version, opened again for reading only. */
  const readOnlyAt = (version: number): DatabaseSync => {
    const folder = mkdtempSync(join(tmpdir(), "data-schema-"));
    const path = join(folder, "a.db");
    const made = new DatabaseSync(path);
    for (const step of DATA_SCHEMA_STEPS.slice(0, version)) made.exec(step);
    made.exec(
      `CREATE TABLE data_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL); INSERT INTO data_schema VALUES (1, ${String(version)})`
    );
    made.close();
    const db = new DatabaseSync(path, { readOnly: true });
    onTestFinished(() => {
      db.close();
      rmSync(folder, { recursive: true, force: true });
    });
    return db;
  };

  // 2.16.0: the journal's index by day.
  test("should open a file that cannot be written and lacks only an index", () => {
    const db = readOnlyAt(8);
    expect(migrateDataTables(db)).toEqual({ from: 8, to: 8 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM data_journal").get()).toEqual({
      n: 0,
    });
  });

  test("should refuse a file that cannot be written and lacks a column, and any other fault", () => {
    expect(() => migrateDataTables(readOnlyAt(7))).toThrow(/readonly/);
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE data_company (id TEXT)");
    expect(() => migrateDataTables(db)).toThrow(/already exists/);
  });

  test("should read the journal of a few days by the index", () => {
    const db = new DatabaseSync(":memory:");
    migrateDataTables(db);
    const plan = (sql: string): string =>
      db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map((row) => String(row["detail"]))
        .join(" ");
    const read =
      "SELECT j.seq AS id, j.at AS at, j.reason FROM data_journal j WHERE j.table_name IN ('party_contact', 'party_account')";
    const day = `FROM (${read}) AS r WHERE r.at >= '2026-12-01' AND r.at < '2026-12-08'`;
    expect(plan(`SELECT COUNT(*) ${day}`)).toContain(
      "COVERING INDEX data_journal_time_idx (table_name=? AND at>? AND at<?)"
    );
    expect(plan(`SELECT * ${day} ORDER BY r.id DESC LIMIT 50`)).toContain(
      "INDEX data_journal_time_idx (table_name=? AND at>? AND at<?)"
    );
    // Without the events of a type: still the index alone.
    expect(
      plan(
        `SELECT COUNT(*) FROM data_journal j WHERE j.table_name IN ('party_contact', 'party_account')
           AND COALESCE(${journalEventSql("j")}, '') NOT IN ('party.account.settled')`
      )
    ).toContain("COVERING INDEX data_journal_time_idx (table_name=?)");
    // A record's own history keeps its index.
    expect(
      plan(
        "SELECT * FROM data_journal WHERE table_name = 'party_contact' AND row_id = 'x' ORDER BY seq"
      )
    ).toContain("INDEX data_journal_row_idx (table_name=? AND row_id=?)");
  });

  // 2.20.0: the index by day says which event an entry is.
  test("should tell an event's type, and not a changed column of that name, in an older file too", () => {
    const db = new DatabaseSync(":memory:");
    for (const step of DATA_SCHEMA_STEPS.slice(0, 9)) db.exec(step);
    db.exec(
      "CREATE TABLE data_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL); INSERT INTO data_schema VALUES (1, 9)"
    );
    const context = createDataContext(db);
    context.journal.event({ type: "card.merged", table: "t", rowId: "1" });
    context.journal.append({
      table: "t",
      rowId: "1",
      op: "update",
      version: 2,
      changes: { event: ["start", "stop"] },
    });
    expect(migrateDataTables(db)).toEqual({ from: 9, to: 10 });
    context.journal.event({ type: "card.settled", table: "t", rowId: "1" });
    const types = (sql: string): unknown[] =>
      db
        .prepare(sql)
        .all()
        .map((row) => row["type"]);
    expect(
      types(
        `SELECT ${journalEventSql()} AS type FROM data_journal ORDER BY seq`
      )
    ).toEqual(["card.merged", null, "card.settled"]);
    expect(() => journalEventSql("j;")).toThrow("table alias");
  });

  // 2.4.0: the logo table takes an SVG; a logo kept before stays.
  test("should keep a 2.2 file's logo when its table is made anew for SVG", () => {
    const db = new DatabaseSync(":memory:");
    for (const step of DATA_SCHEMA_STEPS.slice(0, 5)) db.exec(step);
    db.exec(
      "CREATE TABLE data_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL); INSERT INTO data_schema VALUES (1, 5)"
    );
    db.prepare(
      "INSERT INTO data_company_logo (id, mime, bytes, updated_at) VALUES (1, 'image/png', ?, 'x')"
    ).run(Uint8Array.from([1, 2, 3]));
    expect(migrateDataTables(db)).toEqual({ from: 5, to: 10 });
    expect(
      db
        .prepare("SELECT mime, length(bytes) AS size FROM data_company_logo")
        .get()
    ).toEqual({ mime: "image/png", size: 3 });
    db.prepare("UPDATE data_company_logo SET mime = 'image/svg+xml'").run();
  });

  // 2.5.0: the company's district, province, postal code and owner's names; its row stays.
  test("should give a 2.4 file's company the e-invoice address and owner columns", () => {
    const db = new DatabaseSync(":memory:");
    for (const step of DATA_SCHEMA_STEPS.slice(0, 6)) db.exec(step);
    db.exec(
      "CREATE TABLE data_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL); INSERT INTO data_schema VALUES (1, 6)"
    );
    db.prepare(
      "INSERT INTO data_company (id, version, created_at, updated_at, name) VALUES ('01900000-0000-7000-8000-000000000001', 1, 'x', 'x', 'Usta Oto')"
    ).run();
    expect(migrateDataTables(db)).toEqual({ from: 6, to: 10 });
    expect(
      db
        .prepare(
          "SELECT name, district, city, postal_code, first_name, last_name FROM data_company"
        )
        .get()
    ).toEqual({
      name: "Usta Oto",
      district: null,
      city: null,
      postal_code: null,
      first_name: null,
      last_name: null,
    });
  });

  test("should run in the host's transaction helper when given one", () => {
    const db = new DatabaseSync(":memory:");
    let calls = 0;
    const host = savepointTransaction(db, "host");
    migrateDataTables(db, {
      transaction: (work) => {
        calls += 1;
        return host(work);
      },
    });
    expect(calls).toBe(1);
    expect(hasTable(db, "data_journal")).toBe(true);
  });

  test("should keep the constraints of the node, the journal and the company", () => {
    const db = new DatabaseSync(":memory:");
    migrateDataTables(db);
    expect(() =>
      db.exec(
        `INSERT INTO data_node (node_id, created_at, origin) VALUES ('${"0".repeat(36)}', 'a', 'stolen')`
      )
    ).toThrow(/CHECK constraint/);
    expect(() =>
      db.exec(
        "INSERT INTO data_journal (seq, at, actor_node_id, table_name, row_id, op, prev_hash, hash) VALUES (1, 'a', 'n', 't', 'r', 'drop', 'p', 'h')"
      )
    ).toThrow(/CHECK constraint/);
    expect(() =>
      db.exec(
        `INSERT INTO data_company (id, created_at, updated_at, name, base_currency) VALUES ('${"0".repeat(36)}', 'a', 'a', 'X', 'EUR')`
      )
    ).toThrow(/CHECK constraint/);
    expect(() =>
      db.exec("INSERT INTO data_sequence (key, value) VALUES ('k', -1)")
    ).toThrow(/CHECK constraint/);
  });
});
