import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  attachCompanies,
  openDatabase,
  queryCompanies,
  type CompanyFile,
  type Database,
} from "../../lib/node";

const ID_A = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const ID_B = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c";

describe("consolidated reads (data contract §6.5)", () => {
  let root: string;
  let files: CompanyFile[];
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-consolidated-"));
    const company = (id: string, name: string, sales: number[]) => {
      const path = join(root, `${name}.sqlite`);
      const db = new DatabaseSync(path);
      db.exec("CREATE TABLE sale (id INTEGER PRIMARY KEY, amount INTEGER)");
      for (const amount of sales)
        db.prepare("INSERT INTO sale (amount) VALUES (?)").run(amount);
      db.close();
      return { id, name, path };
    };
    files = [company(ID_A, "Merkez", [100, 250]), company(ID_B, "Şube", [75])];
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  describe("queryCompanies", () => {
    test("should run a SELECT on each file and name the company of each row", () => {
      expect(
        queryCompanies<{ amount: number }>({
          files,
          sql: "SELECT amount FROM sale WHERE amount > ? ORDER BY id",
          params: [80],
        })
      ).toEqual([
        { amount: 100, company_id: ID_A, company_name: "Merkez" },
        { amount: 250, company_id: ID_A, company_name: "Merkez" },
      ]);
      expect(
        queryCompanies({
          files,
          sql: "  with t AS (SELECT SUM(amount) AS total FROM sale) SELECT total FROM t",
        })
      ).toEqual([
        { total: 350, company_id: ID_A, company_name: "Merkez" },
        { total: 75, company_id: ID_B, company_name: "Şube" },
      ]);
      expect(queryCompanies({ files: [], sql: "SELECT 1" })).toEqual([]);
    });

    test("should refuse anything but a read, and never write", () => {
      for (const sql of ["DELETE FROM sale", "SELECTED", "PRAGMA x"])
        expect(() => queryCompanies({ files, sql })).toThrow(
          "queryCompanies: only a SELECT reads several companies"
        );
      // A write hidden in a CTE meets the read-only file.
      expect(() =>
        queryCompanies({
          files,
          sql: "WITH x AS (SELECT 1) INSERT INTO sale (amount) SELECT 1 FROM x",
        })
      ).toThrow(/readonly/i);
      expect(
        queryCompanies<{ n: number }>({
          files,
          sql: "SELECT COUNT(*) AS n FROM sale",
        }).map((row) => row.n)
      ).toEqual([2, 1]);
    });
  });

  describe("attachCompanies", () => {
    let open: Database;
    beforeEach(() => {
      open = openDatabase({
        path: join(root, "open.sqlite"),
        migrations: [
          {
            version: 1,
            name: "core",
            up: (db) => db.exec("CREATE TABLE target (amount INTEGER)"),
          },
        ],
      });
    });
    afterEach(() => open.close());

    test("should attach read-only, query each file, join across them and detach", () => {
      const attached = attachCompanies(open, files);
      expect(attached.companies).toEqual([
        { ...files[0], schema: "company_0193a1b2c3d47e5f8a9b0c1d2e3f4a5b" },
        { ...files[1], schema: "company_0193a1b2c3d47e5f8a9b0c1d2e3f4a5c" },
      ]);
      expect(
        attached.queryEach<{ total: number }>(
          (schema) =>
            `SELECT SUM(amount) AS total FROM ${schema}.sale WHERE amount >= ?`,
          [75]
        )
      ).toEqual([
        { total: 350, company_id: ID_A, company_name: "Merkez" },
        { total: 75, company_id: ID_B, company_name: "Şube" },
      ]);
      expect(
        attached.queryEach((schema) => `SELECT id FROM ${schema}.sale LIMIT 0`)
      ).toEqual([]);
      // A join across the attached files, into the open one.
      const [a, b] = attached.companies;
      open.run(
        `INSERT INTO target SELECT x.amount + y.amount FROM ${a?.schema as string}.sale x, ${b?.schema as string}.sale y`
      );
      expect(open.all("SELECT amount FROM target ORDER BY amount")).toEqual([
        { amount: 175 },
        { amount: 325 },
      ]);
      // The attached files cannot be written.
      expect(() => open.run(`DELETE FROM ${a?.schema as string}.sale`)).toThrow(
        /readonly/i
      );
      expect(() =>
        attached.queryEach((schema) => `DELETE FROM ${schema}.sale`)
      ).toThrow("attachCompanies: only a SELECT reads several companies");

      attached.detach();
      expect(open.all("PRAGMA database_list").length).toBe(1);
      attached.detach();
      expect(() => attached.queryEach(() => "SELECT 1")).toThrow(
        "attachCompanies: the files are detached"
      );
    });

    test("should refuse a file that is not a company file before attaching any", () => {
      for (const file of [
        { id: "x", name: "X", path: files[0]?.path as string },
        { id: ID_A, name: "X", path: "" },
        { id: ID_A, name: "X", path: 7 as never },
      ])
        expect(() =>
          attachCompanies(open, [files[1] as CompanyFile, file])
        ).toThrow(/^attachCompanies: .* is not a company file$/);
      expect(open.all("PRAGMA database_list").length).toBe(1);
    });

    test("should detach what it attached when a file cannot be attached, and throw SQLite's error", () => {
      const missing = {
        id: ID_A,
        name: "Yok",
        path: join(root, "yok", "a.sqlite"),
      };
      expect(() =>
        attachCompanies(open, [files[1] as CompanyFile, missing])
      ).toThrow(/unable to open/i);
      expect(open.all("PRAGMA database_list").length).toBe(1);
    });

    test("should throw the attach's own error when the clean-up fails too", () => {
      const attachError = new Error("too many attached databases");
      const run = vi.fn((sql: string) => {
        if (sql.startsWith("ATTACH") && run.mock.calls.length > 1)
          throw attachError;
        if (sql.startsWith("DETACH")) throw new Error("database is locked");
        return { changes: 0, lastId: 0 };
      });
      expect(() =>
        attachCompanies({ run, all: vi.fn() } as never, files)
      ).toThrow(attachError);
      expect(run.mock.calls.map(([sql]) => String(sql).split(" ")[0])).toEqual([
        "ATTACH",
        "ATTACH",
        "DETACH",
      ]);
    });
  });
});
