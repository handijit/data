import { DatabaseSync } from "node:sqlite";

import { describe, expect, test } from "vitest";

import { SchemaTooNewError } from "../../lib/index";
import { hasTable, migrateModule, moduleSchemaVersion } from "../../lib/sqlite";
import type { ModuleStep, SqlConnection } from "../../lib/sqlite";

const STEPS: ModuleStep[] = [
  "CREATE TABLE shop_item (id TEXT PRIMARY KEY, name TEXT NOT NULL)",
  (db: SqlConnection) => {
    db.exec("ALTER TABLE shop_item ADD COLUMN note TEXT");
    db.exec("UPDATE shop_item SET note = 'moved'");
  },
  "CREATE TABLE shop_tag (id TEXT PRIMARY KEY)",
];

const versionRow = (db: DatabaseSync): unknown =>
  db.prepare("SELECT id, version FROM shop_schema").all();

describe("migrateModule", () => {
  test("should run every step on a new file and record the version", () => {
    const db = new DatabaseSync(":memory:");
    expect(migrateModule(db, { name: "shop", steps: STEPS })).toEqual({
      from: 0,
      to: 3,
    });
    expect(hasTable(db, "shop_tag")).toBe(true);
    expect(versionRow(db)).toEqual([{ id: 1, version: 3 }]);
    expect(moduleSchemaVersion(db, "shop")).toBe(3);
  });

  test("should be idempotent and run only the steps after the recorded version", () => {
    const db = new DatabaseSync(":memory:");
    migrateModule(db, { name: "shop", steps: STEPS.slice(0, 1) });
    db.exec("INSERT INTO shop_item (id, name) VALUES ('a', 'Kalem')");
    expect(migrateModule(db, { name: "shop", steps: STEPS })).toEqual({
      from: 1,
      to: 3,
    });
    expect(db.prepare("SELECT note FROM shop_item").get()).toEqual({
      note: "moved",
    });
    expect(migrateModule(db, { name: "shop", steps: STEPS })).toEqual({
      from: 3,
      to: 3,
    });
  });

  test("should refuse tables newer than its steps with SchemaTooNewError and leave them", () => {
    const db = new DatabaseSync(":memory:");
    migrateModule(db, { name: "shop", steps: STEPS });
    let thrown: unknown;
    try {
      migrateModule(db, { name: "shop", steps: STEPS.slice(0, 2) });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SchemaTooNewError);
    expect((thrown as SchemaTooNewError).code).toBe("SCHEMA_TOO_NEW");
    expect(versionRow(db)).toEqual([{ id: 1, version: 3 }]);
  });

  test("should undo every step of the call when one fails", () => {
    const db = new DatabaseSync(":memory:");
    expect(() =>
      migrateModule(db, {
        name: "shop",
        steps: [STEPS[0] as ModuleStep, "CREATE TABLE broken ("],
      })
    ).toThrow();
    expect(hasTable(db, "shop_item")).toBe(false);
    expect(hasTable(db, "shop_schema")).toBe(false);
    expect(db.isTransaction).toBe(false);
  });

  test("should read 0 from a version table without its row", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE shop_schema (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)"
    );
    expect(moduleSchemaVersion(db, "shop")).toBe(0);
    expect(migrateModule(db, { name: "shop", steps: STEPS })).toEqual({
      from: 0,
      to: 3,
    });
  });

  test("should adopt tables a program made before the package existed", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE shop_item (id TEXT PRIMARY KEY, name TEXT NOT NULL); INSERT INTO shop_item VALUES ('a', 'Kalem')"
    );
    const adopt = { version: 1, table: "shop_item", columns: ["id", "name"] };
    expect(moduleSchemaVersion(db, "shop", adopt)).toBe(1);
    expect(migrateModule(db, { name: "shop", steps: STEPS, adopt })).toEqual({
      from: 1,
      to: 3,
    });
    expect(db.prepare("SELECT name, note FROM shop_item").get()).toEqual({
      name: "Kalem",
      note: "moved",
    });
    // Recorded now: the adoption does not run again.
    expect(migrateModule(db, { name: "shop", steps: STEPS, adopt })).toEqual({
      from: 3,
      to: 3,
    });
  });

  test("should adopt without checking columns when none are listed", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE shop_item (id TEXT PRIMARY KEY, name TEXT)");
    expect(
      migrateModule(db, {
        name: "shop",
        steps: STEPS,
        adopt: { version: 1, table: "shop_item" },
      })
    ).toEqual({ from: 1, to: 3 });
  });

  test("should start from 0 when the adopted table is not there", () => {
    const db = new DatabaseSync(":memory:");
    const adopt = { version: 1, table: "shop_item" };
    expect(moduleSchemaVersion(db, "shop", adopt)).toBe(0);
    expect(migrateModule(db, { name: "shop", steps: STEPS, adopt })).toEqual({
      from: 0,
      to: 3,
    });
  });

  test("should refuse to adopt a table that lacks a listed column", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE shop_item (id TEXT PRIMARY KEY)");
    expect(() =>
      migrateModule(db, {
        name: "shop",
        steps: STEPS,
        adopt: { version: 1, table: "shop_item", columns: ["name", "price"] },
      })
    ).toThrow(
      "migrateModule: shop_item exists but lacks name, price; it was not made by the shop migration"
    );
    expect(hasTable(db, "shop_schema")).toBe(false);
  });

  test("should refuse a malformed migration before anything runs", () => {
    const db = new DatabaseSync(":memory:");
    expect(() => migrateModule(db, { name: "Shop", steps: STEPS })).toThrow(
      'migrateModule: name must be lower-case letters, digits and _ (starting with a letter, at most 40), received "Shop"'
    );
    expect(() => migrateModule(db, { name: "shop", steps: [] })).toThrow(
      "migrateModule: shop needs at least one step"
    );
    expect(() =>
      migrateModule(db, {
        name: "shop",
        steps: "CREATE TABLE x (a)" as unknown as ModuleStep[],
      })
    ).toThrow("migrateModule: shop needs at least one step");
    expect(() =>
      migrateModule(db, {
        name: "shop",
        steps: ["CREATE TABLE x (a)", 5 as unknown as ModuleStep],
      })
    ).toThrow("migrateModule: step 2 of shop is neither SQL nor a function");
    expect(() =>
      migrateModule(db, {
        name: "shop",
        steps: STEPS,
        adopt: { version: 1, table: "Shop item" },
      })
    ).toThrow("adopt.table must be lower-case");
    for (const version of [0, 4, 1.5, Number.NaN])
      expect(() =>
        migrateModule(db, {
          name: "shop",
          steps: STEPS,
          adopt: { version, table: "shop_item" },
        })
      ).toThrow(RangeError);
    expect(hasTable(db, "x")).toBe(false);
  });

  test("should run in the transaction helper given", () => {
    const db = new DatabaseSync(":memory:");
    const calls: string[] = [];
    migrateModule(db, {
      name: "shop",
      steps: STEPS,
      transaction: (work) => {
        calls.push("begin");
        const result = work();
        calls.push("end");
        return result;
      },
    });
    expect(calls).toEqual(["begin", "end"]);
  });
});

describe("moduleSchemaVersion", () => {
  test("should check the names it reads", () => {
    const db = new DatabaseSync(":memory:");
    expect(() => moduleSchemaVersion(db, "a-b")).toThrow(
      "moduleSchemaVersion: name must be"
    );
    expect(() =>
      moduleSchemaVersion(db, "shop", { version: 1, table: "x;y" })
    ).toThrow("moduleSchemaVersion: adopt.table must be");
  });
});
