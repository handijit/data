import { describe, expect, test } from "vitest";

import {
  createSearchIndex,
  openDatabase,
  searchIndexTableSql,
  type Database,
} from "../../lib/node";

const open = (): Database =>
  openDatabase({
    path: ":memory:",
    migrations: [
      {
        version: 1,
        name: "search",
        up: (db) => db.exec(searchIndexTableSql("product_search")),
      },
    ],
  });

describe("createSearchIndex", () => {
  test("should store folded text and find it by Turkish word prefixes, best first", () => {
    const db = open();
    const search = createSearchIndex(db, "product_search");
    expect(search.put(1, "ŞİŞE Kapağı", null, undefined, "")).toBe(
      "sise kapagi"
    );
    search.put(2, "Işık", "Çay bardağı");
    search.put(3, "Kapak");
    expect(search.match("şişe")).toEqual([1]);
    expect(search.match("SISE")).toEqual([1]);
    expect(search.match("isik cay")).toEqual([2]);
    expect(search.match("ka")?.sort()).toEqual([1, 3]);
    expect(search.match("kapa", 1)).toHaveLength(1);
    // Nothing the user typed reads as FTS syntax.
    expect(search.match('kapak" *(')).toEqual([3]);
    db.close();
  });

  test("should replace a record's text when it is indexed again, and forget a removed one", () => {
    const db = open();
    const search = createSearchIndex(db, "product_search");
    search.put(1, "Kalem");
    search.put(1, "Silgi");
    expect(search.match("kalem")).toEqual([]);
    expect(search.match("silgi")).toEqual([1]);
    search.remove(1);
    expect(search.match("silgi")).toEqual([]);
    db.close();
  });

  test("should answer null for a query with nothing searchable, and empty on clear", () => {
    const db = open();
    const search = createSearchIndex(db, "product_search");
    search.put(1, "Kalem");
    search.put(2, "Kalemlik");
    expect(search.match("  -- ")).toBeNull();
    expect(search.match("")).toBeNull();
    search.clear();
    expect(search.match("kalem")).toEqual([]);
    db.close();
  });

  test("should refuse a table name that is not a plain SQL name", () => {
    const db = open();
    expect(() => createSearchIndex(db, "x; DROP TABLE y")).toThrow(
      new TypeError('"x; DROP TABLE y" is not a plain SQL table name')
    );
    expect(() => searchIndexTableSql("1x")).toThrow(TypeError);
    expect(searchIndexTableSql("_a1")).toContain(
      "CREATE VIRTUAL TABLE _a1 USING fts5"
    );
    db.close();
  });
});
