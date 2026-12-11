import { DatabaseSync } from "node:sqlite";

import { describe, expect, test } from "vitest";

import { idTime, isId } from "../../lib/index";
import {
  fixedId,
  legacyCompanyId,
  legacyId,
  legacyIdOf,
  legacyKeyId,
  migrateDataTables,
} from "../../lib/sqlite";

const OLDEST = Date.parse("2019-03-01T08:00:00.000Z");
const companyId = legacyCompanyId({
  firstDepotCreatedAt: "2019-03-01T08:00:00.000Z",
  oldestCreatedAt: OLDEST,
});

describe("legacyCompanyId", () => {
  test("should derive one id per installation, whichever form the instants come in", () => {
    expect(isId(companyId)).toBe(true);
    expect(idTime(companyId)).toBe(OLDEST);
    expect(
      legacyCompanyId({
        firstDepotCreatedAt: OLDEST,
        oldestCreatedAt: "2019-03-01T08:00:00.000Z",
      })
    ).toBe(companyId);
    expect(
      legacyCompanyId({
        firstDepotCreatedAt: OLDEST + 1,
        oldestCreatedAt: OLDEST,
      })
    ).not.toBe(companyId);
  });

  test("should refuse an instant that is neither epoch milliseconds nor ISO text", () => {
    expect(() =>
      legacyCompanyId({ firstDepotCreatedAt: "dün", oldestCreatedAt: 0 })
    ).toThrow(
      'legacyCompanyId: firstDepotCreatedAt must be epoch milliseconds or an ISO 8601 instant, received "dün"'
    );
    expect(() =>
      legacyCompanyId({ firstDepotCreatedAt: 0, oldestCreatedAt: -1 })
    ).toThrow(TypeError);
    expect(() =>
      legacyCompanyId({ firstDepotCreatedAt: 0.5, oldestCreatedAt: 0 })
    ).toThrow(TypeError);
  });
});

describe("legacyId", () => {
  test("should take the row's created_at, or the oldest instant plus the old id", () => {
    const withTime = legacyId({
      companyId,
      table: "product",
      oldId: 7,
      createdAt: "2020-01-02T03:04:05.006Z",
      oldestAt: OLDEST,
    });
    expect(idTime(withTime)).toBe(Date.parse("2020-01-02T03:04:05.006Z"));
    const withoutTime = legacyId({
      companyId,
      table: "product",
      oldId: 7,
      createdAt: null,
      oldestAt: OLDEST,
    });
    expect(idTime(withoutTime)).toBe(OLDEST + 7);
    // The same random bits: only the table, the company and the old id decide them.
    expect(withTime.slice(14)).toBe(withoutTime.slice(14));
    expect(
      legacyId({
        companyId,
        table: "unit",
        oldId: 7,
        createdAt: null,
        oldestAt: OLDEST,
      })
    ).not.toBe(withoutTime);
  });

  test("should refuse an old id that is not a safe integer", () => {
    for (const oldId of [1.5, Number.NaN, 2 ** 53])
      expect(() =>
        legacyId({
          companyId,
          table: "product",
          oldId,
          createdAt: null,
          oldestAt: OLDEST,
        })
      ).toThrow(
        `legacyId: oldId must be an integer, received ${String(oldId)}`
      );
  });
});

describe("legacyKeyId", () => {
  test("should put the offset after the oldest instant and hash the key", () => {
    const id = legacyKeyId({
      companyId,
      table: "barcode",
      key: "8690000000001",
      oldestAt: "2019-03-01T08:00:00.000Z",
      offset: 0,
    });
    expect(idTime(id)).toBe(OLDEST);
    const later = legacyKeyId({
      companyId,
      table: "barcode",
      key: "8690000000001",
      oldestAt: OLDEST,
      offset: 12,
    });
    expect(idTime(later)).toBe(OLDEST + 12);
    expect(later.slice(14)).toBe(id.slice(14));
  });

  test("should refuse a key that is not text and an offset that is not a whole number from 0", () => {
    expect(() =>
      legacyKeyId({
        companyId,
        table: "barcode",
        key: 5 as unknown as string,
        oldestAt: OLDEST,
        offset: 0,
      })
    ).toThrow("legacyKeyId: key must be a string, received number");
    for (const offset of [-1, 0.5, Number.POSITIVE_INFINITY])
      expect(() =>
        legacyKeyId({
          companyId,
          table: "barcode",
          key: "x",
          oldestAt: OLDEST,
          offset,
        })
      ).toThrow(
        `legacyKeyId: offset must be a whole number of milliseconds from 0, received ${String(offset)}`
      );
  });
});

describe("fixedId", () => {
  test("should give a time-zero id from the entity and the key", () => {
    const id = fixedId("product.unit", "adet");
    expect(isId(id)).toBe(true);
    expect(idTime(id)).toBe(0);
    expect(fixedId("product.unit", "adet")).toBe(id);
    expect(fixedId("product.unit", "kg")).not.toBe(id);
    expect(isId(fixedId("product.unit", ""))).toBe(true);
  });

  test("should refuse an empty entity or a key that is not text", () => {
    const message = "fixedId: entity is a non-empty string and key a string";
    expect(() => fixedId("", "adet")).toThrow(message);
    expect(() => fixedId(1 as unknown as string, "adet")).toThrow(message);
    expect(() => fixedId("product.unit", null as unknown as string)).toThrow(
      message
    );
  });
});

describe("legacyIdOf", () => {
  test("should answer null for 1.x's none and for a row never mapped", () => {
    const db = new DatabaseSync(":memory:");
    migrateDataTables(db);
    expect(legacyIdOf(db, "product", null)).toBeNull();
    expect(legacyIdOf(db, "product", 0)).toBeNull();
    expect(legacyIdOf(db, "product", 3)).toBeNull();
    const id = fixedId("product", "3");
    db.prepare(
      "INSERT INTO data_legacy_map (table_name, old_id, new_id) VALUES (?, ?, ?)"
    ).run("product", 3, id);
    expect(legacyIdOf(db, "product", 3)).toBe(id);
    db.close();
  });
});
