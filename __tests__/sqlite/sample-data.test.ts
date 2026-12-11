import { describe, expect, test } from "vitest";

import { createTableRegistry, newId } from "../../lib/index";
import {
  countSamples,
  createStore,
  isSample,
  markSample,
  notSampleSql,
  removeSampleData,
  seedSampleData,
} from "../../lib/sqlite";
import { ITEM, MOVE, openShop, QUEUE, TAG } from "../support/sqlite-fixtures";
import type { Rec } from "../support/sqlite-fixtures";

const item = (code: string) => ({
  code,
  code_key: code,
  name: `Kalem ${code}`,
  active: true,
});

describe("sample data", () => {
  test("should mark every insert of the seeders, in one transaction, and count them", () => {
    const { db, context } = openShop();
    const real = createStore<Rec>(context, ITEM).insert(item("R1"));
    const seen: boolean[] = [];
    seedSampleData(context, [
      (sample) => {
        seen.push(sample.sample);
        const a = createStore<Rec>(sample, ITEM).insert(item("S1"));
        createStore<Rec>(sample, MOVE).insert({ item_id: a.id, amount: 100 });
      },
      (sample) => {
        createStore<Rec>(sample, ITEM).insert(item("S2"));
        createStore<Rec>(sample, TAG).insert({ label: "örnek" });
      },
    ]);
    expect(seen).toEqual([true]);
    expect(countSamples(db)).toEqual({
      shop_item: 2,
      shop_move: 1,
      shop_tag: 1,
    });
    expect(isSample(db, "shop_item", real.id)).toBe(false);
    const counted = db
      .prepare(
        `SELECT COUNT(*) AS n FROM shop_item i WHERE i.deleted_at IS NULL AND ${notSampleSql("shop_item", "i.id")}`
      )
      .get() as { n: number };
    expect(counted.n).toBe(1);
  });

  test("should mark nothing when a seeder fails", () => {
    const { db, context } = openShop();
    expect(() =>
      seedSampleData(context, [
        (sample) => createStore<Rec>(sample, ITEM).insert(item("S1")),
        () => {
          throw new Error("seed failed");
        },
      ])
    ).toThrow("seed failed");
    expect(countSamples(db)).toEqual({});
    expect(createStore<Rec>(context, ITEM).count()).toBe(0);
  });

  test("should mark rows written outside a store, once each", () => {
    const { db, context } = openShop();
    db.exec(
      "INSERT INTO shop_queue (key, label) VALUES (1, 'a'), (2, 'b'), (3, 'c')"
    );
    markSample(context, "shop_queue", ["1", "2"]);
    markSample(context, "shop_queue", ["2"]);
    expect(countSamples(db)).toEqual({ shop_queue: 2 });
    expect(isSample(db, "shop_queue", "2")).toBe(true);
    expect(() => markSample(context, "Shop", ["1"])).toThrow("table name");
  });

  test("should remove sample rows with references first, journal a purge each, and keep real rows", () => {
    const { db, context } = openShop();
    const real = createStore<Rec>(context, ITEM).insert(item("R1"));
    seedSampleData(context, [
      (sample) => {
        const a = createStore<Rec>(sample, ITEM).insert(item("S1"));
        createStore<Rec>(sample, MOVE).insert({ item_id: a.id, amount: 100 });
      },
    ]);
    db.exec("INSERT INTO shop_queue (key, label) VALUES (7, 'q')");
    markSample(context, "shop_queue", ["7"]);
    // An unknown table, removed last and keyed by id.
    db.exec(
      `CREATE TABLE zz_note (id TEXT PRIMARY KEY); INSERT INTO zz_note VALUES ('n1')`
    );
    markSample(context, "zz_note", ["n1", "gone"]);
    const registry = createTableRegistry(ITEM, MOVE, TAG, QUEUE);
    expect(removeSampleData(context, registry)).toEqual({
      shop_move: 1,
      shop_item: 1,
      shop_queue: 1,
      zz_note: 1,
    });
    expect(countSamples(db)).toEqual({});
    expect(
      createStore<Rec>(context, ITEM)
        .list()
        .map((row) => row.id)
    ).toEqual([real.id]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM zz_note").get()).toEqual({
      n: 0,
    });
    const purges = context.journal
      .read()
      .filter((entry) => entry.op === "purge");
    expect(purges.map((entry) => entry.table)).toEqual([
      "shop_move",
      "shop_item",
      "shop_queue",
      "zz_note",
      "zz_note",
    ]);
    expect(purges[0]?.changes).toEqual({ sample: true });
    expect(context.journal.verify()).toMatchObject({ ok: true });
  });

  test("should remove nothing when there is no sample data", () => {
    const { context } = openShop();
    expect(removeSampleData(context, createTableRegistry())).toEqual({});
  });

  test("should check notSampleSql's names", () => {
    expect(notSampleSql("shop_item")).toBe(
      "NOT EXISTS (SELECT 1 FROM data_sample s WHERE s.table_name = 'shop_item' AND s.row_id = id)"
    );
    expect(notSampleSql("shop_item", "c.id")).toContain("s.row_id = c.id");
    expect(() => notSampleSql("shop_item", "id; DROP")).toThrow(
      'notSampleSql: "id; DROP" is not a column'
    );
    expect(() => notSampleSql("x'y")).toThrow("table name");
  });

  test("should tell a row id that was never marked", () => {
    const { db } = openShop();
    expect(isSample(db, "shop_item", newId())).toBe(false);
  });
});
