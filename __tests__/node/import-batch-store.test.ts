import { describe, expect, test } from "vitest";

import type { ImportUndoEntry } from "../../lib/index";
import {
  createImportBatchStore,
  createImportSnapshotStore,
  importBatchTableSql,
  importSnapshotTableSql,
  openDatabase,
  type Database,
} from "../../lib/node";

const open = (batch?: string, keys?: string): Database =>
  openDatabase({
    path: ":memory:",
    migrations: [
      {
        version: 1,
        name: "imports",
        up: (db) => {
          db.exec(importBatchTableSql(batch));
          db.exec(importSnapshotTableSql(keys, batch));
        },
      },
    ],
  });

const batch = (at: number, undo: ImportUndoEntry[] = []) => ({
  kind: "products",
  fileName: "liste.xlsx",
  at,
  createdCount: 2,
  updatedCount: 1,
  undo,
});

describe("createImportBatchStore", () => {
  test("should keep a batch with its undo steps and read it back", () => {
    const db = open();
    const store = createImportBatchStore(db);
    const undo: ImportUndoEntry[] = [
      { table: "product", id: 4 },
      { table: "product", id: 5, previous: { name: "Eski" } },
    ];
    const id = store.insert(batch(1000, undo));
    expect(id).toBe(1);
    expect(store.get(id)).toEqual({ kind: "products", undo, undoneAt: null });
    expect(store.get(99)).toBeUndefined();
    db.close();
  });

  test("should mark a batch undone and keep only the steps a partial undo left", () => {
    const db = open();
    const store = createImportBatchStore(db);
    const id = store.insert(
      batch(1000, [
        { table: "product", id: 4 },
        { table: "product", id: 5 },
      ])
    );
    store.keepUndo(id, [{ table: "product", id: 5 }]);
    expect(store.get(id)?.undo).toEqual([{ table: "product", id: 5 }]);
    store.markUndone(id, 2000);
    expect(store.get(id)?.undoneAt).toBe(2000);
    db.close();
  });

  test("should list the newest batches first, up to the limit", () => {
    const db = open();
    const store = createImportBatchStore(db);
    store.insert(batch(1000));
    store.insert(batch(3000));
    store.insert(batch(3000));
    expect(store.list().map((row) => row.id)).toEqual([3, 2, 1]);
    expect(store.list(1)).toEqual([
      {
        id: 3,
        kind: "products",
        fileName: "liste.xlsx",
        at: 3000,
        createdCount: 2,
        updatedCount: 1,
        undoneAt: null,
      },
    ]);
    db.close();
  });

  test("should work in a table of the program's own name", () => {
    const db = open("loads", "load_keys");
    const store = createImportBatchStore(db, { table: "loads" });
    const id = store.insert(batch(1));
    expect(store.list()[0]?.id).toBe(id);
    expect(() => createImportBatchStore(db, { table: "a b" })).toThrow(
      TypeError
    );
    db.close();
  });
});

describe("createImportSnapshotStore", () => {
  const setup = () => {
    const db = open();
    const batches = createImportBatchStore(db);
    const snapshots = createImportSnapshotStore(db);
    return { db, batches, snapshots };
  };

  test("should compare a list with the latest batch of its source that is not undone", () => {
    const { db, batches, snapshots } = setup();
    expect(snapshots.previous("bank-1")).toBeUndefined();
    expect(snapshots.missing("bank-1", ["a"])).toEqual([]);
    const first = batches.insert(batch(1000));
    snapshots.record(first, "bank-1", ["a", "b", "c", "b"]);
    expect(snapshots.previous("bank-1")).toEqual({
      batchId: first,
      keys: ["a", "b", "c"],
    });
    expect(snapshots.missing("bank-1", ["c", "a", "d"])).toEqual(["b"]);
    // Another source is its own list.
    expect(snapshots.previous("bank-2")).toBeUndefined();
    const second = batches.insert(batch(2000));
    snapshots.record(second, "bank-1", []);
    // An empty list still counts as the latest one.
    expect(snapshots.previous("bank-1")).toEqual({ batchId: second, keys: [] });
    batches.markUndone(second, 3000);
    expect(snapshots.previous("bank-1")?.batchId).toBe(first);
    db.close();
  });

  test("should take the later batch of two at the same time", () => {
    const { db, batches, snapshots } = setup();
    const first = batches.insert(batch(1000));
    const second = batches.insert(batch(1000));
    snapshots.record(first, "s", ["a"]);
    snapshots.record(second, "s", ["b"]);
    expect(snapshots.previous("s")).toEqual({ batchId: second, keys: ["b"] });
    db.close();
  });

  test("should refuse a source, a key or a batch id of the wrong kind", () => {
    const { db, snapshots } = setup();
    for (const source of ["", 7 as unknown as string])
      expect(() => snapshots.previous(source)).toThrow(
        "import snapshot: name the source (a non-empty key)"
      );
    expect(() => snapshots.record(1, "", ["a"])).toThrow(TypeError);
    for (const keys of [[""], [3], "a"] as unknown as string[][])
      expect(() => snapshots.missing("s", keys)).toThrow(
        "import snapshot: a row key is a non-empty text"
      );
    expect(() => snapshots.record(1.5, "s", ["a"])).toThrow(
      "import snapshot: a batch id is an integer"
    );
    db.close();
  });

  test("should work in tables of the program's own names", () => {
    const db = open("loads", "load_keys");
    const batches = createImportBatchStore(db, { table: "loads" });
    const snapshots = createImportSnapshotStore(db, {
      table: "load_keys",
      batchTable: "loads",
    });
    const id = batches.insert(batch(1));
    snapshots.record(id, "s", ["k"]);
    expect(snapshots.previous("s")).toEqual({ batchId: id, keys: ["k"] });
    expect(importSnapshotTableSql()).toContain(
      "REFERENCES import_batch (id) ON DELETE CASCADE"
    );
    db.close();
  });
});

describe("createImportBatchStore with text ids", () => {
  test("should keep a step that names a record by its UUIDv7", () => {
    const db = open();
    const store = createImportBatchStore<{ table: string; id: string }>(db);
    const undo = [
      { table: "party_contact", id: "0193a3c4-7e21-7a3b-9c4d-000000000001" },
    ];
    const id = store.insert({ ...batch(1000), undo });
    expect(store.get(id)?.undo).toEqual(undo);
    db.close();
  });
});
