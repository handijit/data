import { describe, expect, test } from "vitest";

import { DATA_TEXTS, defineTable, newId } from "../../lib/index";
import type { Row, TableDefinition } from "../../lib/index";
import {
  applyKeyedRows,
  createStore,
  isEncryptedValue,
  undoKeyedEntry,
} from "../../lib/sqlite";
import type { KeyedUndoEntry, Store } from "../../lib/sqlite";
import { ITEM, MOVE, openShop, TAG } from "../support/sqlite-fixtures";

type Keyed = Row & { readonly id: string; readonly version: number };

const setup = () => {
  const opened = openShop();
  const items = createStore<Keyed>(opened.context, ITEM);
  const add = (code: string, extra: Record<string, unknown> = {}): Keyed =>
    items.insert({
      code,
      code_key: code,
      name: `Kalem ${code}`,
      active: true,
      ...extra,
    });
  return { ...opened, items, add };
};

/** A store that answers like createStore's but was made elsewhere: it has no sealer. */
const foreign = (store: Store<Keyed>): Store<Keyed> => ({ ...store });

describe("applyKeyedRows: preview", () => {
  test("should report what each row would do without writing", () => {
    const { items, add, context } = setup();
    const a = add("A");
    add("B");
    const before = context.journal.lastSeq();
    const { report, undo } = applyKeyedRows(items, {
      key: "code_key",
      apply: false,
      rows: [
        { code_key: "A", name: "Yeni ad" },
        { code_key: "B", name: "Kalem B" },
        { code_key: "C", code: "C", name: "Yeni", active: true },
        { code_key: "  ", name: "boş" },
        { code_key: "A", name: "tekrar" },
      ],
    });
    expect(report).toEqual({
      createCount: 1,
      updateCount: 1,
      errorCount: 2,
      unchangedCount: 1,
      skipCount: 0,
      rows: [
        { index: 0, key: "A", action: "update", id: a.id },
        { index: 1, key: "B", action: "unchanged", id: expect.any(String) },
        { index: 2, key: "C", action: "create", id: null },
        {
          index: 3,
          key: "",
          action: "error",
          id: null,
          reason: DATA_TEXTS.importer.keyMissing,
        },
        {
          index: 4,
          key: "A",
          action: "error",
          id: null,
          reason: DATA_TEXTS.importer.keyRepeated,
        },
      ],
    });
    expect(undo).toEqual([]);
    expect(context.journal.lastSeq()).toBe(before);
    expect(items.require(a.id).name).toBe("Kalem A");
  });
});

describe("applyKeyedRows: apply and undo", () => {
  test("should update what differs and add what is missing, through the store, and take it back", () => {
    const { items, add, context } = setup();
    const a = add("A", { pin: "1111", note: "eski" });
    const { report, undo } = applyKeyedRows(items, {
      key: ["code_key"],
      apply: true,
      reason: "Liste",
      rows: [
        { code_key: "A", name: "Yeni ad", pin: "2222", note: undefined },
        { code_key: "N", code: "N", name: "Yeni kalem", active: 1 },
      ],
    });
    expect(report).toMatchObject({ createCount: 1, updateCount: 1 });
    const added = report.rows[1]?.id as string;
    expect(items.require(a.id)).toMatchObject({
      version: 2,
      name: "Yeni ad",
      pin: "2222",
      note: "eski",
    });
    expect(context.journal.read({ rowId: a.id }).at(-1)?.reason).toBe("Liste");
    expect(undo).toHaveLength(2);
    const [updated, created] = undo as [KeyedUndoEntry, KeyedUndoEntry];
    expect(updated).toMatchObject({
      id: 1,
      table: "shop_item",
      recordId: a.id,
      action: "update",
      version: 2,
      sealed: ["pin"],
    });
    expect(updated.previous?.name).toBe("Kalem A");
    // The previous sensitive value is kept sealed, never in plain.
    expect(isEncryptedValue(updated.previous?.pin)).toBe(true);
    expect(JSON.stringify(undo)).not.toContain("1111");
    expect(created).toEqual({
      id: 2,
      table: "shop_item",
      recordId: added,
      action: "create",
      version: 1,
    });

    expect(undoKeyedEntry(items, created, { reason: "Geri al" })).toEqual({
      done: 1,
      skipped: [],
    });
    expect(items.get(added)).toBeUndefined();
    expect(undoKeyedEntry(items, updated)).toEqual({ done: 1, skipped: [] });
    expect(items.require(a.id)).toMatchObject({
      version: 3,
      name: "Kalem A",
      pin: "1111",
    });
  });

  test("should keep a previous value of null sealed as null and open it again", () => {
    const { items, add } = setup();
    const a = add("A");
    const { undo } = applyKeyedRows(items, {
      key: "code_key",
      apply: true,
      rows: [{ code_key: "A", pin: "9" }],
    });
    expect(undo[0]?.previous).toEqual({ pin: null });
    undoKeyedEntry(items, undo[0] as KeyedUndoEntry);
    expect(items.require(a.id).pin).toBeNull();
  });

  test("should skip a step whose record changed or was deleted since", () => {
    const { items, add } = setup();
    const a = add("A");
    const { undo } = applyKeyedRows(items, {
      key: "code_key",
      apply: true,
      rows: [
        { code_key: "A", name: "İçe" },
        { code_key: "Z", code: "Z", name: "Z", active: true },
      ],
    });
    items.update(a.id, 2, { name: "Elle" });
    items.remove(undo[1]?.recordId as string, 1);
    const changed = { id: 1, reason: DATA_TEXTS.importer.changedSince };
    expect(undoKeyedEntry(items, undo[0] as KeyedUndoEntry)).toEqual({
      done: 0,
      skipped: [changed],
    });
    expect(
      undoKeyedEntry(items, undo[1] as KeyedUndoEntry, {
        texts: { changedSince: "Değişmiş" },
      })
    ).toEqual({ done: 0, skipped: [{ id: 2, reason: "Değişmiş" }] });
    expect(items.require(a.id).name).toBe("Elle");
  });

  test("should undo an update without sealed values through any store", () => {
    const { items, add } = setup();
    const a = add("A");
    const { undo } = applyKeyedRows(items, {
      key: "code_key",
      apply: true,
      rows: [{ code_key: "A", name: "B" }],
    });
    expect(undo[0]).not.toHaveProperty("sealed");
    expect(
      undoKeyedEntry(foreign(items), {
        ...(undo[0] as KeyedUndoEntry),
        sealed: [],
      })
    ).toEqual({ done: 1, skipped: [] });
    expect(items.require(a.id).name).toBe("Kalem A");
  });

  test("should refuse a step of another table and sealed values a store cannot open", () => {
    const { items, add } = setup();
    const a = add("A", { pin: "1" });
    const { undo } = applyKeyedRows(items, {
      key: "code_key",
      apply: true,
      rows: [{ code_key: "A", pin: "2" }],
    });
    const step = undo[0] as KeyedUndoEntry;
    expect(() => undoKeyedEntry(items, { ...step, table: "shop_tag" })).toThrow(
      "undoKeyedEntry: the step is for shop_tag, not shop_item"
    );
    expect(() => undoKeyedEntry(foreign(items), step)).toThrow(
      "undoKeyedEntry: the step holds sealed values and the store cannot open them; use a store createStore made"
    );
    expect(items.require(a.id).pin).toBe("2");
  });
});

describe("applyKeyedRows: options", () => {
  test("should skip existing or missing records when told to", () => {
    const { items, add } = setup();
    const a = add("A");
    const { report, undo } = applyKeyedRows(items, {
      key: "code_key",
      apply: true,
      existing: "skip",
      missing: "skip",
      rows: [{ code_key: "A", name: "X" }, { code_key: "Q" }],
    });
    expect(report).toMatchObject({ skipCount: 2, createCount: 0 });
    expect(report.rows).toEqual([
      { index: 0, key: "A", action: "skip", id: a.id },
      { index: 1, key: "Q", action: "skip", id: null },
    ]);
    expect(undo).toEqual([]);
  });

  test("should make a missing record an error when told to, with the caller's sentence", () => {
    const { items } = setup();
    const { report } = applyKeyedRows(items, {
      key: "code_key",
      apply: true,
      missing: "error",
      texts: { keyNotFound: "Yok" },
      rows: [{ code_key: "Q" }],
    });
    expect(report.rows).toEqual([
      { index: 0, key: "Q", action: "error", id: null, reason: "Yok" },
    ]);
    expect(items.count()).toBe(0);
  });

  test("should find by several key columns and show them joined", () => {
    const { items, add } = setup();
    const a = add("A", { note: "2026-01" });
    add("A2", { note: "2026-02", name: "Kalem A" });
    const { report } = applyKeyedRows(items, {
      key: ["name", "note"],
      apply: false,
      rows: [
        { name: "Kalem A", note: "2026-01", active: false },
        { name: "Kalem A", note: null },
      ],
    });
    expect(report.rows).toEqual([
      { index: 0, key: "Kalem A / 2026-01", action: "update", id: a.id },
      {
        index: 1,
        key: "Kalem A / ",
        action: "error",
        id: null,
        reason: DATA_TEXTS.importer.keyMissing,
      },
    ]);
  });

  test("should empty a field a row gives as null", () => {
    const { items, add } = setup();
    const a = add("A", { note: "eski" });
    const { report } = applyKeyedRows(items, {
      key: "code_key",
      apply: true,
      rows: [{ code_key: "A", note: null }],
    });
    expect(report.updateCount).toBe(1);
    expect(items.require(a.id).note).toBeNull();
  });

  test("should refuse a key that finds more than one record", () => {
    const { items, add } = setup();
    add("A", { note: "x" });
    add("B", { note: "x" });
    const { report } = applyKeyedRows(items, {
      key: "note",
      apply: true,
      rows: [{ note: "x", name: "Y" }],
    });
    expect(report.rows[0]).toMatchObject({
      action: "error",
      reason: DATA_TEXTS.importer.keyAmbiguous,
    });
  });

  test("should take two spellings of one key that find one record as a repeat", () => {
    const { context } = openShop();
    const COUNTER = defineTable({
      name: "shop_counter",
      prefix: "shop_",
      class: "main",
      columns: {
        number: { type: "integer" },
        reading: { type: "integer", nullable: true },
        flag: { type: "boolean", nullable: true },
        extra: { type: "json", nullable: true },
      },
    });
    context.db.exec(
      "CREATE TABLE shop_counter (id TEXT PRIMARY KEY, version INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, number INTEGER NOT NULL, reading INTEGER, flag INTEGER, extra TEXT)"
    );
    const counters = createStore<Keyed>(context, COUNTER);
    const five = counters.insert({ number: 5, flag: true, extra: { a: 1 } });
    const { report } = applyKeyedRows(counters, {
      key: "number",
      apply: false,
      rows: [
        { number: 5n, flag: true, extra: { a: 1 } },
        { number: 5 },
        { number: true },
      ],
    });
    expect(report.rows).toEqual([
      { index: 0, key: "5", action: "unchanged", id: five.id },
      {
        index: 1,
        key: "5",
        action: "error",
        id: null,
        reason: DATA_TEXTS.importer.keyRepeated,
      },
      { index: 2, key: "true", action: "create", id: null },
    ]);
    // A changed json value is an update.
    expect(
      applyKeyedRows(counters, {
        key: "number",
        apply: false,
        rows: [{ number: 5, extra: { a: 2 }, flag: false }],
      }).report.updateCount
    ).toBe(1);
  });

  test("should refuse what a keyed import cannot do", () => {
    const { items } = setup();
    const refusals: [Parameters<typeof applyKeyedRows>[1], string][] = [
      [
        { key: [], rows: [], apply: false },
        "applyKeyedRows: name the key column",
      ],
      [
        { key: "price", rows: [], apply: false },
        "applyKeyedRows: price is not a column of shop_item",
      ],
      [
        { key: "id", rows: [], apply: false },
        "applyKeyedRows: id is not a column of shop_item",
      ],
      [
        { key: "constructor", rows: [], apply: false },
        "applyKeyedRows: constructor is not a column of shop_item",
      ],
      [
        { key: "pin", rows: [], apply: false },
        "applyKeyedRows: pin is encrypted and cannot find a record",
      ],
      [
        { key: "code_key", rows: [{ code_key: "A", price: 1 }], apply: false },
        "applyKeyedRows: price is not a column of shop_item",
      ],
      [
        {
          key: "code_key",
          rows: [{ code_key: "A", version: 1 }],
          apply: false,
        },
        "applyKeyedRows: version is not a column of shop_item",
      ],
      [
        {
          key: "code_key",
          rows: [{ code_key: "A", photo: new Uint8Array() }],
          apply: false,
        },
        "applyKeyedRows: photo is a blob column; a keyed import does not write it",
      ],
      [
        {
          key: "code_key",
          rows: [{ code_key: "A", pin_digest: "x" }],
          apply: false,
        },
        "applyKeyedRows: pin_digest is a digest column; a keyed import does not write it",
      ],
      [
        {
          key: "code_key",
          rows: [{ code_key: "A", queue_id: 1 }],
          apply: false,
        },
        "applyKeyedRows: queue_id is a local column; a keyed import does not write it",
      ],
      [
        { key: "code_key", rows: [{ code_key: { a: 1 } }], apply: false },
        "applyKeyedRows: the key column code_key holds an object",
      ],
      [
        { key: "code_key", rows: [{ code_key: () => 1 }], apply: false },
        "applyKeyedRows: the key column code_key holds an object",
      ],
    ];
    for (const [options, message] of refusals)
      expect(() => applyKeyedRows(items, options)).toThrow(message);
  });

  test("should refuse a bond column", () => {
    const { context } = setup();
    const moves = createStore<Keyed>(context, MOVE as TableDefinition);
    expect(() =>
      applyKeyedRows(moves, {
        key: "item_id",
        apply: false,
        rows: [{ item_id: newId(), reversed_by: newId() }],
      })
    ).toThrow(
      "applyKeyedRows: reversed_by is a bond column; a keyed import does not write it"
    );
  });

  test("should refuse sensitive values through a store that cannot seal them", () => {
    const { items } = setup();
    expect(() =>
      applyKeyedRows(foreign(items), {
        key: "code_key",
        apply: false,
        rows: [{ code_key: "A", pin: "1" }],
      })
    ).toThrow(
      "applyKeyedRows: shop_item has sensitive columns and the store cannot keep their previous values sealed; use a store createStore made"
    );
    // Without sensitive values in the rows any store will do.
    const tags = createStore<Keyed>(setup().context, TAG);
    expect(
      applyKeyedRows(foreign(tags), {
        key: "label",
        apply: true,
        rows: [{ label: "a" }],
      }).report.createCount
    ).toBe(1);
  });
});
