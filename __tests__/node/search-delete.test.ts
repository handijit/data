import { DatabaseSync } from "node:sqlite";

import { describe, expect, test } from "vitest";

import { deleteFromSearchIndex } from "../../lib";
import { createSearchIndex, searchIndexTableSql } from "../../lib/node";
import { savepointTransaction } from "../../lib/sqlite";
import type { SqlValue } from "../../lib/sqlite";

const ROWS = 300;

const open = () => {
  const db = new DatabaseSync(":memory:");
  db.exec(searchIndexTableSql("note_search"));
  db.exec("CREATE TABLE note (id INTEGER PRIMARY KEY, text TEXT)");
  const all = <T>(sql: string, ...params: SqlValue[]): T[] =>
    db.prepare(sql).all(...params) as T[];
  const lastRowid = (): bigint => {
    const statement = db.prepare("SELECT last_insert_rowid() AS id");
    statement.setReadBigInts(true);
    return (statement.get() as { id: bigint }).id;
  };
  const fill = (): void => {
    const insert = db.prepare(
      "INSERT INTO note_search (rowid, text) VALUES (?, ?)"
    );
    for (let id = 1; id <= ROWS; id += 1) insert.run(id, `belge ${String(id)}`);
  };
  return { db, all, lastRowid, fill };
};

describe("deleteFromSearchIndex", () => {
  test("should leave a rowid node:sqlite can report, where a plain delete does not", () => {
    // Regression: Node 26 threw "Value is too large to be represented as a JavaScript number" for
    // the delete, and for the next write that inserted nothing.
    const plain = open();
    plain.fill();
    let past = 0;
    for (let id = 1; id <= ROWS; id += 1) {
      plain.all("DELETE FROM note_search WHERE rowid = ?", id);
      if (plain.lastRowid() > BigInt(Number.MAX_SAFE_INTEGER)) past += 1;
    }
    expect(past).toBeGreaterThan(0);

    const { db, all, lastRowid, fill } = open();
    fill();
    const other = db.prepare("UPDATE note SET text = ''");
    for (let id = 1; id <= ROWS; id += 1) {
      deleteFromSearchIndex(all, "DELETE FROM note_search WHERE rowid = ?", id);
      expect(lastRowid()).toBe(1n);
      expect(other.run().changes).toBe(0);
    }
    expect(all("SELECT rowid FROM note_search")).toEqual([]);
  });

  test("should work again after a transaction that took its table back", () => {
    const { db, all, lastRowid, fill } = open();
    fill();
    const undone = new Error("undone");
    expect(() =>
      savepointTransaction(db)(() => {
        deleteFromSearchIndex(all, "DELETE FROM note_search");
        throw undone;
      })
    ).toThrow(undone);
    expect(all("SELECT rowid FROM note_search")).toHaveLength(ROWS);
    deleteFromSearchIndex(all, "DELETE FROM note_search");
    expect(all("SELECT rowid FROM note_search")).toEqual([]);
    expect(lastRowid()).toBe(1n);
  });

  test("should serve a search index whose rows are written again and again", () => {
    const { db, all, fill } = open();
    fill();
    const search = createSearchIndex({ all }, "note_search");
    const other = db.prepare("UPDATE note SET text = ''");
    for (let id = 1; id <= ROWS; id += 1) {
      search.put(id, `Şişe ${String(id)}`);
      other.run();
    }
    expect(search.match("belge")).toEqual([]);
    expect(search.match("şişe")).toHaveLength(ROWS);
    search.clear();
    other.run();
    expect(search.match("şişe")).toEqual([]);
  });
});
