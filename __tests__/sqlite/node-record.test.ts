import { describe, expect, test } from "vitest";

import { isId } from "../../lib/index";
import {
  ensureNode,
  readNode,
  renewNode,
  setNumberPrefix,
} from "../../lib/sqlite";
import type { NodeOrigin } from "../../lib/sqlite";
import { openDb } from "../support/sqlite-fixtures";

const AT = "2026-11-12T10:00:00.000Z";
const now = (): string => AT;

describe("readNode", () => {
  test("should answer null in a file without a node", () => {
    expect(readNode(openDb())).toBeNull();
  });
});

describe("ensureNode", () => {
  test("should make a new node once and read it back afterwards", () => {
    const db = openDb();
    const made = ensureNode(db, now);
    expect(made).toEqual({
      nodeId: made.nodeId,
      createdAt: AT,
      origin: "new",
      restoredFromBackup: null,
      numberPrefix: "",
    });
    expect(isId(made.nodeId)).toBe(true);
    expect(ensureNode(db, () => "2027-01-01T00:00:00.000Z")).toEqual(made);
    expect(readNode(db)).toEqual(made);
  });
});

describe("renewNode", () => {
  test("should replace the node, keep its prefix and record a restore", () => {
    const db = openDb();
    const first = ensureNode(db, now);
    setNumberPrefix(db, "A3");
    const renewed = renewNode(db, {
      origin: "restored",
      restoredFromBackup: "f".repeat(64),
      now,
    });
    expect(renewed.nodeId).not.toBe(first.nodeId);
    expect(renewed).toMatchObject({
      origin: "restored",
      restoredFromBackup: "f".repeat(64),
      numberPrefix: "A3",
    });
    expect(readNode(db)).toEqual(renewed);
    expect(
      (db.prepare("SELECT COUNT(*) AS n FROM data_node").get() as { n: number })
        .n
    ).toBe(1);
  });

  test("should take a new prefix, and none in a file without a node", () => {
    const db = openDb();
    expect(
      renewNode(db, { origin: "branch_copy", now, numberPrefix: "B" })
    ).toMatchObject({ numberPrefix: "B", restoredFromBackup: null });
    expect(renewNode(db, { origin: "moved", now })).toMatchObject({
      numberPrefix: "B",
    });
    expect(renewNode(openDb(), { origin: "new", now }).numberPrefix).toBe("");
  });

  test("should refuse an unknown origin and a bad prefix", () => {
    const db = openDb();
    expect(() =>
      renewNode(db, { origin: "stolen" as NodeOrigin, now })
    ).toThrow('renewNode: unknown origin "stolen"');
    for (const numberPrefix of ["abc", "ABCDE", "A-1"])
      expect(() => renewNode(db, { origin: "new", now, numberPrefix })).toThrow(
        "renewNode: numberPrefix is up to 4 capital letters or digits"
      );
    expect(readNode(db)).toBeNull();
  });
});

describe("setNumberPrefix", () => {
  test("should set up to 4 capital letters or digits, and the empty prefix", () => {
    const db = openDb();
    ensureNode(db, now);
    setNumberPrefix(db, "ZZ99");
    expect(readNode(db)?.numberPrefix).toBe("ZZ99");
    setNumberPrefix(db, "");
    expect(readNode(db)?.numberPrefix).toBe("");
  });

  test.each(["a", "ABCDE", " A", "Ş"])("should refuse %j", (prefix) => {
    expect(() => setNumberPrefix(openDb(), prefix)).toThrow(
      "setNumberPrefix: the prefix is up to 4 capital letters or digits"
    );
  });

  test("should refuse what is not text", () => {
    expect(() => setNumberPrefix(openDb(), 12 as unknown as string)).toThrow(
      TypeError
    );
  });
});
