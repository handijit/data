import { describe, expect, test } from "vitest";

import { createSequences, setNumberPrefix } from "../../lib/sqlite";
import { openShop } from "../support/sqlite-fixtures";

describe("createSequences", () => {
  test("should give 1, 2, 3 per series and format them", () => {
    const { context } = openShop();
    const sequences = createSequences(context);
    expect(sequences.peek("party.contact")).toBe(0);
    expect(sequences.next("party.contact", { prefix: "C", width: 5 })).toEqual({
      value: 1,
      text: "C00001",
    });
    expect(sequences.next("party.contact")).toEqual({ value: 2, text: "2" });
    expect(sequences.next("commercialdocument.invoice.2026")).toEqual({
      value: 1,
      text: "1",
    });
    expect(sequences.peek("party.contact")).toBe(2);
  });

  test("should put the node's number prefix first unless told not to", () => {
    const { db, context } = openShop();
    setNumberPrefix(db, "A");
    const sequences = createSequences(context);
    expect(sequences.next("k", { prefix: "C", width: 3 }).text).toBe("AC001");
    expect(sequences.format(7, { prefix: "F", node: false })).toBe("F7");
    expect(sequences.format(123456, { width: 2 })).toBe("A123456");
  });

  test("should answer without a node prefix in a file whose node row is gone", () => {
    const { db, context } = openShop();
    db.exec("DELETE FROM data_node");
    expect(createSequences(context).format(1, { prefix: "X" })).toBe("X1");
  });

  test("should give a number again when the write that used it fails (no gaps)", () => {
    const { context } = openShop();
    const sequences = createSequences(context);
    expect(() =>
      context.transaction(() => {
        sequences.next("receipt");
        throw new Error("the document was refused");
      })
    ).toThrow("the document was refused");
    expect(sequences.next("receipt").value).toBe(1);
  });

  test("should move a series forward, never back", () => {
    const { context } = openShop();
    const sequences = createSequences(context);
    sequences.ensureAtLeast("counter", 41);
    expect(sequences.next("counter").value).toBe(42);
    sequences.ensureAtLeast("counter", 10);
    expect(sequences.peek("counter")).toBe(42);
    sequences.ensureAtLeast("fresh", 0);
    expect(sequences.next("fresh").value).toBe(1);
  });

  test("should refuse bad keys, values and widths", () => {
    const sequences = createSequences(openShop().context);
    for (const key of ["", "Party", "1abc", "a b", "a".repeat(81), 5])
      expect(() => sequences.next(key as string)).toThrow(
        "is not a series key"
      );
    expect(() => sequences.peek("A")).toThrow("is not a series key");
    expect(() => sequences.ensureAtLeast("BAD", 1)).toThrow(
      "is not a series key"
    );
    for (const value of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])
      expect(() => sequences.ensureAtLeast("k", value)).toThrow(
        "sequences: value is a whole number from 0"
      );
    for (const width of [0, 19, 1.5])
      expect(() => sequences.format(1, { width })).toThrow(
        "sequences: width is 1 to 18"
      );
    expect(sequences.format(1, { width: 18, node: false })).toBe(
      "000000000000000001"
    );
  });
});
