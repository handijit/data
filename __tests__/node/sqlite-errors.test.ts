import { DatabaseSync } from "node:sqlite";

import { describe, expect, test } from "vitest";

import { isCorruption, isDiskFull, isReadOnly } from "../../lib/node";
import { isOutOfMemory } from "../../lib/node/sqlite-errors";

const sqlite = (errcode: number): Error =>
  Object.assign(new Error("sqlite"), { errcode });
const system = (code: unknown): Error =>
  Object.assign(new Error("system"), { code });

describe("SQLite and file system errors", () => {
  test("should know damage by SQLite's primary code, extended codes included", () => {
    expect(isCorruption(sqlite(11))).toBe(true);
    // SQLITE_CORRUPT_VTAB (267) and SQLITE_NOTADB (26).
    expect(isCorruption(sqlite(267))).toBe(true);
    expect(isCorruption(sqlite(26))).toBe(true);
    expect(isCorruption(sqlite(13))).toBe(false);
    expect(isCorruption(new Error("malformed"))).toBe(false);
    expect(isCorruption({ errcode: 11 })).toBe(false);
    expect(isCorruption(Object.assign(new Error("x"), { errcode: "11" }))).toBe(
      false
    );
  });

  test("should know a full disk by SQLite's code or the file system's ENOSPC", () => {
    expect(isDiskFull(sqlite(13))).toBe(true);
    expect(isDiskFull(system("ENOSPC"))).toBe(true);
    expect(isDiskFull(system("EIO"))).toBe(false);
    expect(isDiskFull(null)).toBe(false);
  });

  test("should know a place that may not be written", () => {
    // SQLITE_READONLY and SQLITE_READONLY_DBMOVED (1032).
    expect(isReadOnly(sqlite(8))).toBe(true);
    expect(isReadOnly(sqlite(1032))).toBe(true);
    for (const code of ["EACCES", "EPERM", "EROFS"])
      expect(isReadOnly(system(code))).toBe(true);
    expect(isReadOnly(system("ENOENT"))).toBe(false);
    expect(isReadOnly("EACCES")).toBe(false);
  });

  test("should know memory that did not suffice", () => {
    expect(isOutOfMemory(sqlite(7))).toBe(true);
    expect(isOutOfMemory(system("ERR_MEMORY_ALLOCATION_FAILED"))).toBe(true);
    expect(
      isOutOfMemory(new RangeError("Array buffer allocation failed"))
    ).toBe(true);
    expect(isOutOfMemory(new RangeError("Invalid array length"))).toBe(false);
    expect(isOutOfMemory(new Error("allocation failed"))).toBe(false);
  });

  test("should read the codes node:sqlite really throws", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA query_only = ON");
    let caught: unknown;
    try {
      db.exec("CREATE TABLE t (a)");
    } catch (error) {
      caught = error;
    }
    db.close();
    expect(isReadOnly(caught)).toBe(true);
    expect(isCorruption(caught)).toBe(false);
  });
});
