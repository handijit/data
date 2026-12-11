import { DatabaseSync } from "node:sqlite";

import { describe, expect, test } from "vitest";

import { DATA_TEXTS, DataError } from "../../lib/index";
import { createTree } from "../../lib/sqlite";

/**
 *        a
 *      /   \
 *     b     c
 *     |     |
 *     d   (e, deleted)
 *           |
 *           f
 */
const setup = () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE cat (id TEXT PRIMARY KEY, parent_id TEXT, deleted_at TEXT);
           INSERT INTO cat VALUES ('a', NULL, NULL), ('b', 'a', NULL), ('c', 'a', NULL),
             ('d', 'b', NULL), ('e', 'c', 'gone'), ('f', 'e', NULL)`);
  return db;
};

describe("createTree", () => {
  test("should answer ancestors, path, depth and descendants of live rows", () => {
    const tree = createTree(setup(), { table: "cat" });
    expect(tree.ancestors("d")).toEqual(["a", "b"]);
    expect(tree.path("d")).toEqual(["a", "b", "d"]);
    expect(tree.depth("d")).toBe(2);
    expect(tree.depth("a")).toBe(0);
    expect(tree.ancestors("a")).toEqual([]);
    expect(tree.descendants("a")).toEqual(["b", "c", "d"]);
    expect(tree.descendants("d")).toEqual([]);
    // Under a deleted record the walk stops.
    expect(tree.ancestors("f")).toEqual([]);
    expect(tree.ancestors("missing")).toEqual([]);
  });

  test("should include deleted rows when told to, with other column names", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE loc (code TEXT PRIMARY KEY, up TEXT);
             INSERT INTO loc VALUES ('a', NULL), ('b', 'a'), ('c', 'b')`);
    const tree = createTree(db, {
      table: "loc",
      parentColumn: "up",
      idColumn: "code",
      liveOnly: false,
    });
    expect(tree.path("c")).toEqual(["a", "b", "c"]);
    expect(tree.descendants("a")).toEqual(["b", "c"]);
    const withDeleted = createTree(setup(), { table: "cat", liveOnly: false });
    expect(withDeleted.ancestors("f")).toEqual(["a", "c", "e"]);
    expect(withDeleted.descendants("c")).toEqual(["e", "f"]);
  });

  test("should tell when a parent would make a cycle", () => {
    const tree = createTree(setup(), { table: "cat" });
    expect(tree.wouldCycle("b", "b")).toBe(true);
    expect(tree.wouldCycle("a", "d")).toBe(true);
    expect(tree.wouldCycle("d", "c")).toBe(false);
    expect(tree.wouldCycle("a", null)).toBe(false);
    expect(() => tree.assertParent("d", "c")).not.toThrow();
    expect(() => tree.assertParent("d", null)).not.toThrow();
    let thrown: unknown;
    try {
      tree.assertParent("a", "b");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(DataError);
    expect(thrown).toMatchObject({
      code: "TREE_CYCLE",
      message: DATA_TEXTS.store.treeCycle,
    });
    expect(() =>
      createTree(setup(), { table: "cat", cycleText: "Döngü" }).assertParent(
        "a",
        "a"
      )
    ).toThrow("Döngü");
  });

  test("should stop on a cycle a damaged file holds instead of looping", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE cat (id TEXT PRIMARY KEY, parent_id TEXT, deleted_at TEXT);
             INSERT INTO cat VALUES ('x', 'y', NULL), ('y', 'x', NULL)`);
    const tree = createTree(db, { table: "cat" });
    expect(tree.ancestors("x").length).toBeLessThanOrEqual(1000);
    expect(new Set(tree.ancestors("x"))).toEqual(new Set(["x", "y"]));
    expect(tree.descendants("x")).toEqual(["y", "x"]);
  });

  test("should refuse names that are not plain", () => {
    const db = setup();
    expect(() => createTree(db, { table: "Cat" })).toThrow("table name");
    expect(() => createTree(db, { table: "cat", parentColumn: "p;" })).toThrow(
      "column name"
    );
    expect(() => createTree(db, { table: "cat", idColumn: "ID" })).toThrow(
      "column name"
    );
  });
});
