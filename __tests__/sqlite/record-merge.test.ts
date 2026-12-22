import { describe, expect, test } from "vitest";

import { newId } from "../../lib/index";
import {
  createStore,
  mergedId,
  mergeRecords,
  purgeRecord,
} from "../../lib/sqlite";
import {
  codeOf,
  DOC,
  ITEM,
  MOVE,
  openShop,
  QUEUE,
} from "../support/sqlite-fixtures";
import type { Rec } from "../support/sqlite-fixtures";

const item = (code: string, extra: Record<string, unknown> = {}) => ({
  code,
  code_key: code,
  name: `Kalem ${code}`,
  active: true,
  ...extra,
});

describe("mergeRecords", () => {
  const filled = () => {
    const opened = openShop();
    const { context } = opened;
    const items = createStore<Rec>(context, ITEM);
    const from = items.insert(item("A"));
    const to = items.insert(item("B"));
    const moves = createStore<Rec>(context, MOVE);
    const m1 = moves.insert({ item_id: from.id, amount: 100 });
    const m2 = moves.insert({ item_id: from.id, amount: 200 });
    const m3 = moves.insert({ item_id: to.id, amount: 300 });
    const docs = createStore<Rec>(context, DOC);
    const typed = docs.insert({
      title: "Ek",
      item_type: "shop.item",
      item_id: from.id,
    });
    const other = docs.insert({
      title: "Başka",
      item_type: "party.account",
      item_id: from.id,
    });
    return { ...opened, items, from, to, m1, m2, m3, typed, other };
  };

  test("should move every reference, delete the old record and record the merge", () => {
    const { context, db, items, from, to, m1, m2, m3, typed, other } = filled();
    const moved = mergeRecords(context, {
      table: ITEM,
      fromId: from.id,
      toId: to.id,
      references: [
        { table: "shop_move", column: "item_id" },
        {
          table: "shop_doc",
          column: "item_id",
          typeColumn: "item_type",
          type: "shop.item",
        },
      ],
      reason: "Mükerrer kart",
    });
    expect(moved).toEqual({ "shop_move.item_id": 2, "shop_doc.item_id": 1 });
    const pointing = (id: string): unknown =>
      (
        db.prepare("SELECT item_id FROM shop_move WHERE id = ?").get(id) as {
          item_id: string;
        }
      ).item_id;
    expect([pointing(m1.id), pointing(m2.id), pointing(m3.id)]).toEqual([
      to.id,
      to.id,
      to.id,
    ]);
    const docItem = (id: string): unknown =>
      (
        db.prepare("SELECT item_id FROM shop_doc WHERE id = ?").get(id) as {
          item_id: string;
        }
      ).item_id;
    expect(docItem(typed.id)).toBe(to.id);
    expect(docItem(other.id)).toBe(from.id);
    expect(items.get(from.id)).toBeUndefined();
    expect(items.get(from.id, { deleted: true })?.version).toBe(2);
    expect(
      db.prepare("SELECT table_name, old_id, new_id FROM data_merge_map").all()
    ).toEqual([{ table_name: "shop_item", old_id: from.id, new_id: to.id }]);
    const moves = context.journal
      .read({ table: "shop_move" })
      .filter((entry) => entry.op === "update");
    expect(moves).toHaveLength(2);
    expect(moves[0]).toMatchObject({
      version: null,
      reason: "Mükerrer kart",
      changes: { item_id: [from.id, to.id] },
    });
    expect(
      context.journal.read({ table: "shop_item", rowId: from.id }).at(-1)
    ).toMatchObject({ op: "delete", reason: "Mükerrer kart" });
    expect(mergedId(context, "shop_item", from.id)).toBe(to.id);
  });

  test("should merge without a reason, and with no references", () => {
    const { context, from, to, m1 } = filled();
    expect(
      mergeRecords(context, {
        table: ITEM,
        fromId: from.id,
        toId: to.id,
        references: [{ table: "shop_move", column: "item_id" }],
      })
    ).toEqual({ "shop_move.item_id": 2 });
    expect(context.journal.read({ rowId: m1.id }).at(-1)?.reason).toBeNull();
    const again = filled();
    expect(
      mergeRecords(again.context, {
        table: ITEM,
        fromId: again.from.id,
        toId: again.to.id,
        references: [],
      })
    ).toEqual({});
  });

  test("should refuse a record merged into itself, a missing one, and change nothing", () => {
    const { context, from, to, items } = filled();
    expect(() =>
      mergeRecords(context, {
        table: ITEM,
        fromId: from.id,
        toId: from.id,
        references: [],
      })
    ).toThrow("mergeRecords: a record cannot be merged into itself");
    expect(
      codeOf(() =>
        mergeRecords(context, {
          table: ITEM,
          fromId: from.id,
          toId: newId(),
          references: [{ table: "shop_move", column: "item_id" }],
        })
      )
    ).toBe("NOT_FOUND");
    expect(
      codeOf(() =>
        mergeRecords(context, {
          table: ITEM,
          fromId: newId(),
          toId: to.id,
          references: [],
        })
      )
    ).toBe("NOT_FOUND");
    expect(() =>
      mergeRecords(context, {
        table: ITEM,
        fromId: from.id,
        toId: to.id,
        references: [{ table: "shop_move", column: "Item" }],
      })
    ).toThrow("column name");
    expect(items.get(from.id)?.version).toBe(1);
  });
});

describe("mergedId", () => {
  test("should follow merges of merges, and answer an id never merged as itself", () => {
    const { context } = openShop();
    const items = createStore<Rec>(context, ITEM);
    const [a, b, c] = ["A", "B", "C"].map((code) => items.insert(item(code)));
    if (a === undefined || b === undefined || c === undefined)
      throw new Error("expected three items");
    mergeRecords(context, {
      table: ITEM,
      fromId: a.id,
      toId: b.id,
      references: [],
    });
    mergeRecords(context, {
      table: ITEM,
      fromId: b.id,
      toId: c.id,
      references: [],
    });
    expect(mergedId(context, "shop_item", a.id)).toBe(c.id);
    expect(mergedId(context, "shop_item", c.id)).toBe(c.id);
    expect(mergedId(context, "shop_tag", a.id)).toBe(a.id);
  });

  test("should stop on a cycle in a damaged merge map", () => {
    const { context, db } = openShop();
    const insert = db.prepare(
      "INSERT INTO data_merge_map (id, created_at, updated_at, table_name, old_id, new_id) VALUES (?, 'a', 'a', 'shop_item', ?, ?)"
    );
    insert.run(newId(), "x", "y");
    insert.run(newId(), "y", "x");
    expect(mergedId(context, "shop_item", "x")).toBe("x");
    // A deleted mapping does not count.
    db.exec("UPDATE data_merge_map SET deleted_at = 'b' WHERE old_id = 'y'");
    expect(mergedId(context, "shop_item", "x")).toBe("y");
  });
});

describe("purgeRecord", () => {
  test("should delete the row, redact its journal, journal a purge and leave a tombstone", () => {
    const { context, db, clock } = openShop();
    const items = createStore<Rec>(context, ITEM);
    const row = items.insert(item("A", { name: "Ayşe Işık", pin: "1234" }));
    items.update(row.id, 1, { note: "Kişisel not" }, { reason: "Ayşe istedi" });
    clock.time += 1000;
    purgeRecord(context, { table: ITEM, id: row.id, reason: "KVKK" });
    expect(items.get(row.id, { deleted: true })).toBeUndefined();
    const entries = context.journal.read({ rowId: row.id });
    expect(entries.map((entry) => entry.op)).toEqual([
      "insert",
      "update",
      "purge",
    ]);
    expect(JSON.stringify(entries)).not.toContain("Ayşe");
    expect(entries[2]).toMatchObject({
      changes: {},
      reason: "KVKK",
      version: null,
    });
    expect(context.journal.verify()).toMatchObject({ ok: true });
    expect(
      db
        .prepare("SELECT table_name, row_id, purged_at FROM data_tombstone")
        .all()
    ).toEqual([
      {
        table_name: "shop_item",
        row_id: row.id,
        purged_at: "2026-11-12T10:00:01.000Z",
      },
    ]);
  });

  test("should anonymize instead", () => {
    const { context, db } = openShop();
    const items = createStore<Rec>(context, ITEM);
    const row = items.insert(item("A", { name: "Ayşe", pin: "1234" }));
    purgeRecord(context, {
      table: ITEM,
      id: row.id,
      anonymize: { name: "Silinmiş kişi", pin: null },
    });
    expect(items.get(row.id)).toMatchObject({
      name: "Silinmiş kişi",
      pin: null,
      version: 2,
      search: expect.not.stringContaining("ayse") as unknown,
      updated_at: "2026-11-12T10:00:00.002Z",
    });
    // A form opened before cannot bring the old values back, nor a search find them.
    expect(() => items.update(row.id, 1, { name: "Ayşe" })).toThrow(
      expect.objectContaining({ code: "VERSION_CONFLICT" })
    );
    expect(JSON.stringify(items.get(row.id))).toContain("silinmis");
    expect(context.journal.read({ rowId: row.id }).at(-1)?.changes).toEqual({
      anonymized: ["name", "pin"],
    });
    expect(
      (
        db.prepare("SELECT COUNT(*) AS n FROM data_tombstone").get() as {
          n: number;
        }
      ).n
    ).toBe(1);
  });

  test("should anonymize a row without common columns, and take a row already gone", () => {
    const { context, db } = openShop();
    db.exec("INSERT INTO shop_queue (key, label) VALUES (3, 'Ayşe')");
    purgeRecord(context, {
      table: QUEUE,
      id: "3",
      anonymize: { label: "Silinmiş" },
    });
    expect(db.prepare("SELECT label FROM shop_queue").all()).toEqual([
      { label: "Silinmiş" },
    ]);
    purgeRecord(context, {
      table: ITEM,
      id: "yok",
      anonymize: { name: "Silinmiş" },
    });
    expect(context.journal.read({ rowId: "yok" })).toHaveLength(1);
  });

  test("should refuse an unknown column and an empty anonymize", () => {
    const { context } = openShop();
    const row = createStore<Rec>(context, ITEM).insert(item("A"));
    expect(() =>
      purgeRecord(context, {
        table: ITEM,
        id: row.id,
        anonymize: { phone: null },
      })
    ).toThrow("purgeRecord: shop_item has no column phone");
    expect(() =>
      purgeRecord(context, {
        table: ITEM,
        id: row.id,
        anonymize: JSON.parse('{"constructor":null}') as Record<string, null>,
      })
    ).toThrow("purgeRecord: shop_item has no column constructor");
    expect(() =>
      purgeRecord(context, { table: ITEM, id: row.id, anonymize: {} })
    ).toThrow("purgeRecord: anonymize names no column");
  });

  test("should leave no tombstone for a table that is not synced", () => {
    const { context, db } = openShop();
    db.exec("INSERT INTO shop_queue (key, label) VALUES (3, 'Ayşe')");
    purgeRecord(context, { table: QUEUE, id: "3" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM shop_queue").get()).toEqual({
      n: 0,
    });
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM data_tombstone").get()
    ).toEqual({ n: 0 });
    expect(context.journal.read().at(-1)).toMatchObject({
      op: "purge",
      table: "shop_queue",
      rowId: "3",
      reason: null,
    });
  });
});
