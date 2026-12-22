import { DatabaseSync } from "node:sqlite";

import { describe, expect, test } from "vitest";

import { hasTable, identifier, savepointTransaction } from "../../lib/sqlite";
import type { SqlConnection } from "../../lib/sqlite";

const table = (): DatabaseSync => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE t (v INTEGER)");
  return db;
};

const values = (db: DatabaseSync): number[] =>
  (db.prepare("SELECT v FROM t ORDER BY v").all() as { v: number }[]).map(
    (row) => row.v
  );

describe("savepointTransaction", () => {
  test("should commit the work and answer its result", () => {
    const db = table();
    const transaction = savepointTransaction(db);
    expect(
      transaction(() => {
        db.exec("INSERT INTO t VALUES (1)");
        return "done";
      })
    ).toBe("done");
    expect(values(db)).toEqual([1]);
    expect(db.isTransaction).toBe(false);
  });

  test("should undo the work of a throw and rethrow the work's error", () => {
    const db = table();
    const transaction = savepointTransaction(db);
    const failure = new Error("refused");
    expect(() =>
      transaction(() => {
        db.exec("INSERT INTO t VALUES (1)");
        throw failure;
      })
    ).toThrow(failure);
    expect(values(db)).toEqual([]);
    expect(db.isTransaction).toBe(false);
  });

  test("should nest: an inner failure undoes only the inner work", () => {
    const db = table();
    const transaction = savepointTransaction(db);
    transaction(() => {
      db.exec("INSERT INTO t VALUES (1)");
      expect(() =>
        transaction(() => {
          db.exec("INSERT INTO t VALUES (2)");
          throw new Error("inner");
        })
      ).toThrow("inner");
      transaction(() => db.exec("INSERT INTO t VALUES (3)"));
    });
    expect(values(db)).toEqual([1, 3]);
  });

  test("should work inside a transaction the host opened", () => {
    const db = table();
    const transaction = savepointTransaction(db, "host_sp");
    db.exec("BEGIN");
    transaction(() => db.exec("INSERT INTO t VALUES (5)"));
    expect(db.isTransaction).toBe(true);
    db.exec("ROLLBACK");
    expect(values(db)).toEqual([]);
  });

  test("should undo work whose end is refused, and leave no transaction open", () => {
    const db = table();
    db.exec(
      "CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id INTEGER REFERENCES parent DEFERRABLE INITIALLY DEFERRED)"
    );
    const transaction = savepointTransaction(db);
    expect(() =>
      transaction(() =>
        transaction(() => db.exec("INSERT INTO child VALUES (1)"))
      )
    ).toThrow(/FOREIGN KEY constraint failed/);
    expect(db.isTransaction).toBe(false);
    expect(db.prepare("SELECT id FROM child").all()).toEqual([]);
  });

  test("should rethrow the work's error when undoing fails too", () => {
    const executed: string[] = [];
    const db: SqlConnection = {
      prepare: () => {
        throw new Error("unused");
      },
      exec: (sql) => {
        executed.push(sql);
        if (sql.startsWith("ROLLBACK")) throw new Error("already rolled back");
      },
    };
    const failure = new Error("disk full");
    expect(() =>
      savepointTransaction(db)(() => {
        throw failure;
      })
    ).toThrow(failure);
    expect(executed).toEqual([
      "SAVEPOINT data_sp",
      "ROLLBACK TO data_sp; RELEASE data_sp",
    ]);
  });

  test.each(["", "Data", "1sp", "sp;DROP", "a".repeat(41)])(
    "should refuse the savepoint name %j",
    (name) => {
      expect(() => savepointTransaction(table(), name)).toThrow(TypeError);
    }
  );

  test("should accept a name of 40 characters", () => {
    expect(typeof savepointTransaction(table(), "a".repeat(40))).toBe(
      "function"
    );
  });
});

describe("identifier", () => {
  test("should answer a plain lower-case name", () => {
    expect(identifier("shop_item")).toBe("shop_item");
    expect(identifier("_x9")).toBe("_x9");
    expect(identifier("a".repeat(63))).toBe("a".repeat(63));
  });

  test.each(["", "Item", "9a", "a-b", "a b", "a".repeat(64), "x;--"])(
    "should refuse %j",
    (name) => {
      expect(() => identifier(name, "table name")).toThrow(
        `${JSON.stringify(name)} is not a plain lower-case SQL table name`
      );
    }
  );

  test("should refuse what is not a string, naming a plain name by default", () => {
    expect(() => identifier(5 as unknown as string)).toThrow(
      "5 is not a plain lower-case SQL name"
    );
  });
});

describe("hasTable", () => {
  test("should tell a table from a missing one and from an index or view", () => {
    const db = table();
    db.exec("CREATE INDEX t_v ON t (v); CREATE VIEW w AS SELECT v FROM t");
    expect(hasTable(db, "t")).toBe(true);
    expect(hasTable(db, "missing")).toBe(false);
    expect(hasTable(db, "t_v")).toBe(false);
    expect(hasTable(db, "w")).toBe(false);
  });
});
