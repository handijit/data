import { describe, expect, test, vi } from "vitest";

import { DATA_TEXTS, DataError, isId, newId } from "../../lib/index";
import {
  createDataContext,
  createFieldCipher,
  createStore,
  isEncryptedValue,
  isSample,
} from "../../lib/sqlite";
import type { WriteEvent } from "../../lib/sqlite";
import { sealerOf } from "../../lib/sqlite/store";
import {
  codeOf,
  DOC,
  ITEM,
  KEY,
  MOVE,
  openShop,
  openShopDb,
  QUEUE,
  TAG,
} from "../support/sqlite-fixtures";
import type { Rec } from "../support/sqlite-fixtures";

type Item = {
  id: string;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  code: string;
  code_key: string;
  name: string;
  note: string | null;
  pin: string | null;
  pin_digest: string | null;
  photo: Uint8Array | null;
  extra: string | null;
  active: number;
  queue_id: number | null;
  secret: string | null;
  secret_digest: string | null;
  parent_id: string | null;
  search: string;
};

const input = (code = "C00001") => ({
  code,
  code_key: code,
  name: "Ayşe Işık",
  active: true,
});

const setup = (options: Parameters<typeof openShop>[0] = {}) => {
  const opened = openShop(options);
  const items = createStore<Item>(opened.context, ITEM);
  const raw = (id: string): Record<string, unknown> =>
    opened.db.prepare("SELECT * FROM shop_item WHERE id = ?").get(id) as Record<
      string,
      unknown
    >;
  return { ...opened, items, raw };
};

const errorOf = (work: () => unknown): DataError => {
  try {
    work();
  } catch (error) {
    return error as DataError;
  }
  throw new Error("expected a throw");
};

describe("createStore", () => {
  test("should refuse a table without common columns", () => {
    expect(() => createStore<Rec>(openShop().context, QUEUE)).toThrow(
      "createStore: shop_queue is a auxiliary table; it has no common columns"
    );
  });

  test("should refuse sensitive columns without a cipher", () => {
    const context = createDataContext(openShopDb(), { cipher: null });
    expect(() => createStore<Rec>(context, ITEM)).toThrow(
      "createStore: shop_item has sensitive columns; the context needs a field cipher"
    );
    // A table without sensitive columns needs none.
    expect(createStore<Rec>(context, TAG).insert({ label: "a" }).label).toBe(
      "a"
    );
  });

  test("should refuse digest columns with a cipher that cannot digest", () => {
    const { encrypt, decrypt } = createFieldCipher(KEY);
    const context = createDataContext(openShopDb(), {
      cipher: { encrypt, decrypt },
    });
    expect(() => createStore<Rec>(context, ITEM)).toThrow(
      "createStore: shop_item has digest columns; the context's field cipher needs digest"
    );
  });

  test("should keep the table it was made for", () => {
    expect(setup().items.table).toBe(ITEM);
  });
});

describe("store.insert", () => {
  test("should add a row with its common columns, search, encrypted value and digest", () => {
    const { items, raw, context } = setup();
    const row = items.insert({
      ...input(),
      note: "Şişe",
      pin: "1234",
      photo: new Uint8Array([0, 255]),
      extra: { vip: true, tags: ["a"] },
    });
    expect(isId(row.id)).toBe(true);
    expect(row).toMatchObject({
      version: 1,
      created_at: "2026-11-12T10:00:00.001Z",
      updated_at: "2026-11-12T10:00:00.001Z",
      deleted_at: null,
      code: "C00001",
      name: "Ayşe Işık",
      note: "Şişe",
      pin: "1234",
      active: 1,
      extra: '{"vip":true,"tags":["a"]}',
      queue_id: null,
      search: "c00001 ayse isik sise",
    });
    expect(row.photo).toEqual(new Uint8Array([0, 255]));
    const cipher = createFieldCipher(KEY);
    expect(row.pin_digest).toBe(cipher.digest("1234", "shop_item.pin"));
    const stored = raw(row.id);
    expect(isEncryptedValue(stored.pin)).toBe(true);
    expect(cipher.decrypt(stored.pin as string, "shop_item.pin")).toBe("1234");
    const [entry] = context.journal.read();
    expect(entry).toMatchObject({
      table: "shop_item",
      rowId: row.id,
      op: "insert",
      version: 1,
      at: row.created_at,
      reason: null,
    });
    // The journal holds the sealed value, never the plain one, and not the search text.
    expect(entry?.changes.pin).toEqual([null, stored.pin]);
    expect(JSON.stringify(entry?.changes)).not.toContain("1234");
    expect(entry?.changes).not.toHaveProperty("search");
    expect(entry?.changes).not.toHaveProperty("note_missing");
    expect(entry?.changes.photo).toEqual([null, { $bytes: "AP8=" }]);
  });

  test("should keep a given id and journal the reason, leaving null values out", () => {
    const { items, context } = setup();
    const id = newId();
    const row = items.insert(
      { ...input(), id, pin: null, note: undefined },
      { reason: "Aktarım" }
    );
    expect(row.id).toBe(id);
    expect(row.pin).toBeNull();
    expect(row.pin_digest).toBeNull();
    const [entry] = context.journal.read();
    expect(entry?.reason).toBe("Aktarım");
    expect(Object.keys(entry?.changes ?? {}).sort()).toEqual([
      "active",
      "code",
      "code_key",
      "created_at",
      "name",
      "updated_at",
      "version",
    ]);
  });

  test("should refuse an id that is not a UUIDv7 and columns it does not take", () => {
    const { items } = setup();
    expect(() => items.insert({ ...input(), id: "abc" })).toThrow(
      "shop_item: id must be a UUIDv7"
    );
    for (const column of [
      "version",
      "created_at",
      "updated_at",
      "deleted_at",
      "search",
      "pin_digest",
      "price",
      "toString",
      "__proto__",
    ])
      expect(() =>
        items.insert(
          JSON.parse(JSON.stringify({ ...input(), [column]: 1 })) as Record<
            string,
            unknown
          >
        )
      ).toThrow(`shop_item: ${column} cannot be given on insert`);
    expect(items.count()).toBe(0);
  });

  test("should refuse a sensitive value that is not text before it is written", () => {
    const { items } = setup();
    expect(() => items.insert({ ...input(), pin: 1234 })).toThrow(
      "shop_item: pin is sensitive and takes text (a number was given)"
    );
    expect(() =>
      items.insert({ ...input(), pin: new Uint8Array([1]) })
    ).toThrow(
      "shop_item: pin is sensitive and takes text (a byte array was given)"
    );
    expect(() => items.insert({ ...input(), pin: 5n })).toThrow(
      "(a bigint was given)"
    );
    expect(items.count()).toBe(0);
  });

  test("should call beforeWrite with the plain row, and write nothing when it refuses", () => {
    const events: WriteEvent[] = [];
    const { items, context } = setup({
      beforeWrite: (event) => {
        events.push(event);
        if (event.row.code === "STOP") throw new Error("closed period");
      },
    });
    items.insert({ ...input(), pin: "1234" });
    expect(events[0]).toMatchObject({
      table: ITEM,
      op: "insert",
      previous: null,
      row: { code: "C00001", pin: "1234", active: 1 },
    });
    expect(() => items.insert(input("STOP"))).toThrow("closed period");
    expect(items.count()).toBe(1);
    expect(context.journal.read()).toHaveLength(1);
  });

  test("should mark an insert of a sample context as sample data", () => {
    const { context, db } = setup();
    const sample = createStore<Rec>(context.asSample(), ITEM).insert(
      input("S1")
    );
    const real = createStore<Rec>(context, ITEM).insert(input("R1"));
    expect(isSample(db, "shop_item", sample.id)).toBe(true);
    expect(isSample(db, "shop_item", real.id)).toBe(false);
  });

  test("should undo the row when the journal cannot be written", () => {
    const { items, context, db } = setup();
    db.exec(
      "CREATE TRIGGER no_journal BEFORE INSERT ON data_journal BEGIN SELECT RAISE(ABORT, 'journal full'); END"
    );
    expect(() => items.insert(input())).toThrow("journal full");
    expect(items.count()).toBe(0);
    expect(context.journal.lastSeq()).toBe(0);
  });
});

describe("store values", () => {
  test("should store booleans as 0 and 1, bigints and bytes as they are", () => {
    const { items } = setup();
    const row = items.insert({ ...input(), active: false, queue_id: 9n });
    expect(row.active).toBe(0);
    expect(row.queue_id).toBe(9);
  });

  test("should write JSON for a json column, and take text as JSON already", () => {
    const { items } = setup();
    const cases: [unknown, string][] = [
      [{ a: 1, skip: undefined }, '{"a":1}'],
      [[1, "x", null], '[1,"x",null]'],
      [true, "true"],
      [12.5, "12.5"],
      ['{"raw":1}', '{"raw":1}'],
      [new Date("2026-01-02T03:04:05.000Z"), '"2026-01-02T03:04:05.000Z"'],
      [Object.assign(Object.create(null) as object, { n: 1 }), '{"n":1}'],
      [{ toJSON: () => ({ made: 1 }) }, '{"made":1}'],
    ];
    cases.forEach(([extra, text], index) => {
      expect(items.insert({ ...input(`J${String(index)}`), extra }).extra).toBe(
        text
      );
    });
  });

  test.each([
    ["a bigint", 1n, "a bigint has no JSON form"],
    ["bytes", new Uint8Array([1]), "a byte array has no JSON form"],
    ["an ArrayBuffer", new ArrayBuffer(1), "a byte array has no JSON form"],
    [
      "a nested Buffer",
      { b: Buffer.from("x") },
      "a byte array has no JSON form",
    ],
    [
      "an invalid Date",
      new Date(Number.NaN),
      "an invalid Date has no JSON form",
    ],
    ["NaN", Number.NaN, "NaN has no JSON form (a finite number is needed)"],
    ["Infinity", [-Infinity], "-Infinity has no JSON form"],
    ["a function", { f: () => 1 }, "a function has no JSON form"],
    ["a symbol", [Symbol("s")], "a symbol has no JSON form"],
    ["a Map", { m: new Map([[1, 2]]) }, "a Map has no JSON form"],
    ["a class instance", [new (class Point {})()], "a Point has no JSON form"],
    [
      "an object without a constructor",
      Object.create(Object.create(null) as object) as object,
      "an object that is not plain has no JSON form",
    ],
    ["undefined in an array", [1, undefined], "undefined has no JSON form"],
    [
      "a toJSON that gives a Set",
      { toJSON: () => new Set([1]) },
      "a Set has no JSON form",
    ],
    [
      "a toJSON that gives undefined",
      { toJSON: () => undefined },
      "undefined has no JSON form",
    ],
  ])(
    "should refuse %s in a json column, naming the column",
    (_, extra, reason) => {
      const { items } = setup();
      expect(() => items.insert({ ...input(), extra })).toThrow(
        `column extra: ${reason}`
      );
      expect(items.count()).toBe(0);
    }
  );

  test("should refuse an object, a function or a symbol in any other column", () => {
    const { items } = setup();
    expect(() => items.insert({ ...input(), note: { a: 1 } })).toThrow(
      "column note: an object is stored only in a json column"
    );
    expect(() => items.insert({ ...input(), note: new Date() })).toThrow(
      "column note: an object is stored only in a json column"
    );
    expect(() => items.insert({ ...input(), note: () => 1 })).toThrow(
      "column note: a function cannot be stored"
    );
    expect(() => items.insert({ ...input(), note: Symbol("s") })).toThrow(
      "column note: a symbol cannot be stored"
    );
  });
});

describe("store reads", () => {
  const filled = () => {
    const opened = setup();
    const { items, clock } = opened;
    const a = items.insert({ ...input("A"), pin: "1" });
    clock.time += 1000;
    const b = items.insert(input("B"));
    clock.time += 1000;
    const c = items.insert(input("C"));
    items.remove(b.id, 1);
    return { ...opened, a, b, c };
  };

  test("should get a live row, a deleted one only when asked, and require one", () => {
    const { items, a, b } = filled();
    expect(items.get(a.id)?.pin).toBe("1");
    expect(items.get(b.id)).toBeUndefined();
    expect(items.get(b.id, { deleted: true })?.deleted_at).not.toBeNull();
    expect(items.get(newId())).toBeUndefined();
    expect(items.require(a.id).code).toBe("A");
    expect(items.require(b.id, { deleted: true }).code).toBe("B");
    const error = errorOf(() => items.require(b.id));
    expect(error).toBeInstanceOf(DataError);
    expect(error.code).toBe("NOT_FOUND");
    expect(error.message).toBe(DATA_TEXTS.store.notFound);
  });

  test("should list and count live, deleted or all rows with a condition and a page", () => {
    const { items, a, b, c } = filled();
    const ids = (rows: Item[]): string[] => rows.map((row) => row.id);
    expect(ids(items.list())).toEqual([a.id, c.id]);
    expect(ids(items.list({ deleted: "only" }))).toEqual([b.id]);
    expect(ids(items.list({ deleted: "include" }))).toEqual([a.id, b.id, c.id]);
    expect(
      ids(
        items.list({ where: "code > ?", params: ["A"], orderBy: "code DESC" })
      )
    ).toEqual([c.id]);
    expect(
      ids(items.list({ deleted: "include", limit: 1, offset: 1 }))
    ).toEqual([b.id]);
    expect(ids(items.list({ limit: 1 }))).toEqual([a.id]);
    expect(items.list()[0]?.pin).toBe("1");
    expect(items.count()).toBe(2);
    expect(items.count({ deleted: "only" })).toBe(1);
    expect(items.count({ deleted: "include" })).toBe(3);
    expect(items.count({ where: "code = ?", params: ["C"] })).toBe(1);
  });

  test("should refuse to open a sensitive value the context's key cannot read", () => {
    const { items, db, a } = filled();
    db.prepare("UPDATE shop_item SET pin = ? WHERE id = ?").run(
      createFieldCipher(new Uint8Array(32)).encrypt("1", "shop_item.pin"),
      a.id
    );
    expect(codeOf(() => items.get(a.id))).toBe("FIELD_UNREADABLE");
    db.prepare("UPDATE shop_item SET pin = 'plain' WHERE id = ?").run(a.id);
    const error = errorOf(() => items.list());
    expect(error.code).toBe("FIELD_UNREADABLE");
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  test("should answer an unreadable value with the context's sentence", () => {
    const { db, context } = setup({ texts: { fieldUnreadable: "Açılamadı" } });
    const items = createStore<Rec>(context, ITEM);
    const row = items.insert(input());
    db.prepare("UPDATE shop_item SET pin = 'x' WHERE id = ?").run(row.id);
    expect(errorOf(() => items.get(row.id)).message).toBe("Açılamadı");
  });
});

describe("store.update", () => {
  test("should change fields under the optimistic lock and journal before and after", () => {
    const { items, context, clock, raw } = setup();
    const row = items.insert({ ...input(), pin: "1234" });
    clock.time += 60_000;
    const updated = items.update(
      row.id,
      1,
      { name: "Ali Öz", note: "Yeni", pin: "9999" },
      { reason: "Düzeltme" }
    );
    expect(updated).toMatchObject({
      version: 2,
      name: "Ali Öz",
      note: "Yeni",
      pin: "9999",
      created_at: row.created_at,
      updated_at: "2026-11-12T10:01:00.000Z",
      search: "c00001 ali oz yeni",
      pin_digest: createFieldCipher(KEY).digest("9999", "shop_item.pin"),
    });
    expect(isEncryptedValue(raw(row.id).pin)).toBe(true);
    const entry = context.journal.read().at(-1);
    expect(entry).toMatchObject({
      op: "update",
      version: 2,
      at: updated.updated_at,
      reason: "Düzeltme",
    });
    expect(entry?.changes.name).toEqual(["Ayşe Işık", "Ali Öz"]);
    expect(entry?.changes.note).toEqual([null, "Yeni"]);
    expect(entry?.changes).not.toHaveProperty("search");
    expect(JSON.stringify(entry?.changes)).not.toContain("9999");
    expect(items.get(row.id)).toEqual(updated);
  });

  test("should write nothing for a patch that changes nothing", () => {
    const { items, context } = setup();
    const row = items.insert({
      ...input(),
      photo: new Uint8Array([1, 2]),
      extra: { a: 1 },
    });
    const same = items.update(row.id, 1, {
      name: "Ayşe Işık",
      active: true,
      photo: new Uint8Array([1, 2]),
      extra: { a: 1 },
      note: null,
    });
    expect(same).toEqual(row);
    expect(context.journal.read()).toHaveLength(1);
  });

  test("should tell bytes of another length or content apart", () => {
    const { items } = setup();
    const row = items.insert({ ...input(), photo: new Uint8Array([1, 2]) });
    expect(
      items.update(row.id, 1, { photo: new Uint8Array([1, 3]) }).version
    ).toBe(2);
    expect(
      items.update(row.id, 2, { photo: new Uint8Array([1, 3, 0]) }).version
    ).toBe(3);
    expect(items.update(row.id, 3, { photo: null }).photo).toBeNull();
  });

  test("should keep the search text when a change folds to the same", () => {
    const { items, context } = setup();
    const row = items.insert(input());
    const updated = items.update(row.id, 1, { name: "AYŞE IŞIK" });
    expect(updated.search).toBe(row.search);
    expect(context.journal.read().at(-1)?.changes).toEqual({
      name: ["Ayşe Işık", "AYŞE IŞIK"],
    });
    // A field outside the search leaves it alone.
    expect(items.update(row.id, 2, { active: false }).search).toBe(row.search);
  });

  test("should empty the digest with its sensitive column", () => {
    const { items } = setup();
    const row = items.insert({ ...input(), pin: "1234" });
    expect(items.update(row.id, 1, { pin: null })).toMatchObject({
      pin: null,
      pin_digest: null,
    });
  });

  test("should refuse a stale version with the current one, and the other refusals", () => {
    const { items } = setup();
    const row = items.insert(input());
    items.update(row.id, 1, { name: "B" });
    const conflict = errorOf(() => items.update(row.id, 1, { name: "C" }));
    expect(conflict.code).toBe("VERSION_CONFLICT");
    expect(conflict.message).toBe(DATA_TEXTS.store.versionConflict);
    expect(conflict.details).toEqual({ currentVersion: 2 });
    expect(codeOf(() => items.update(newId(), 1, { name: "C" }))).toBe(
      "NOT_FOUND"
    );
    items.remove(row.id, 2);
    expect(codeOf(() => items.update(row.id, 3, { name: "C" }))).toBe(
      "DELETED"
    );
    for (const version of [0, 1.5, Number.NaN, "1"])
      expect(() =>
        items.update(row.id, version as number, { name: "C" })
      ).toThrow("shop_item: version must be a whole number from 1");
  });

  test("should refuse own, local, bond, digest and unknown columns", () => {
    const { items } = setup();
    const row = items.insert(input());
    for (const column of [
      "id",
      "version",
      "search",
      "queue_id",
      "secret",
      "pin_digest",
      "price",
      "constructor",
    ])
      expect(() => items.update(row.id, 1, { [column]: 1 })).toThrow(
        `shop_item: ${column} cannot be updated`
      );
    const moves = createStore<Rec>(setup().context, MOVE);
    expect(() => moves.update(newId(), 1, { reversed_by: newId() })).toThrow(
      "shop_move: reversed_by cannot be updated"
    );
  });

  test("should refuse to change a ledger row", () => {
    const { context, items } = setup();
    const item = items.insert(input());
    const moves = createStore<Rec>(context, MOVE);
    const move = moves.insert({ item_id: item.id, amount: -1500 });
    expect(() => moves.update(move.id, 1, { amount: 1 })).toThrow(
      "shop_move is a ledger: its rows never change; write a reversing row"
    );
    expect(() => moves.remove(move.id, 1)).toThrow("is a ledger");
  });
});

describe("documents", () => {
  test("should change a draft and refuse a final document", () => {
    const { context } = setup();
    const docs = createStore<Rec>(context, DOC);
    const doc = docs.insert({ title: "Taslak" });
    expect(docs.update(doc.id, 1, { title: "Fatura" }).version).toBe(2);
    const final = docs.update(doc.id, 2, { number: "F0001" });
    expect(final.number).toBe("F0001");
    const error = errorOf(() => docs.update(doc.id, 3, { title: "X" }));
    expect(error.code).toBe("DOCUMENT_FINAL");
    expect(error.message).toBe(DATA_TEXTS.store.documentFinal);
    expect(codeOf(() => docs.remove(doc.id, 3))).toBe("DOCUMENT_FINAL");
    // A draft can be deleted and brought back.
    const draft = docs.insert({ title: "İkinci" });
    expect(docs.remove(draft.id, 1).deleted_at).not.toBeNull();
    expect(docs.restore(draft.id, 2).deleted_at).toBeNull();
  });

  test("should refuse to restore a final document someone deleted by hand", () => {
    const { context, db } = setup();
    const docs = createStore<Rec>(context, DOC);
    const doc = docs.insert({ title: "X", number: "F1" });
    db.prepare("UPDATE shop_doc SET deleted_at = updated_at WHERE id = ?").run(
      doc.id
    );
    expect(codeOf(() => docs.restore(doc.id, 1))).toBe("DOCUMENT_FINAL");
  });
});

describe("store.remove and store.restore", () => {
  test("should soft delete with deleted_at equal to updated_at, and bring the row back", () => {
    const { items, context, clock } = setup();
    const row = items.insert(input());
    clock.time += 5000;
    const removed = items.remove(row.id, 1, { reason: "Mükerrer" });
    expect(removed).toMatchObject({
      version: 2,
      deleted_at: "2026-11-12T10:00:05.000Z",
      updated_at: "2026-11-12T10:00:05.000Z",
    });
    expect(context.journal.read().at(-1)).toMatchObject({
      op: "delete",
      version: 2,
      reason: "Mükerrer",
      changes: { deleted_at: [null, "2026-11-12T10:00:05.000Z"] },
    });
    expect(codeOf(() => items.remove(row.id, 2))).toBe("DELETED");
    const restored = items.restore(row.id, 2);
    expect(restored).toMatchObject({ version: 3, deleted_at: null });
    expect(context.journal.read().at(-1)).toMatchObject({
      op: "restore",
      reason: null,
    });
    const notDeleted = errorOf(() => items.restore(row.id, 3));
    expect(notDeleted.code).toBe("NOT_DELETED");
    expect(notDeleted.message).toBe(DATA_TEXTS.store.notDeleted);
    expect(codeOf(() => items.restore(newId(), 1))).toBe("NOT_FOUND");
    expect(codeOf(() => items.restore(row.id, 1))).toBe("VERSION_CONFLICT");
  });

  test("should free a deleted record's code for a new record", () => {
    const { items } = setup();
    const row = items.insert(input("K1"));
    expect(() => items.insert(input("K1"))).toThrow(/UNIQUE constraint/);
    items.remove(row.id, 1);
    expect(items.insert(input("K1")).code).toBe("K1");
    expect(() => items.restore(row.id, 2)).toThrow(/UNIQUE constraint/);
  });

  test("should tell the hook what is deleted and restored", () => {
    const events: WriteEvent[] = [];
    const { items } = setup({ beforeWrite: (event) => events.push(event) });
    const row = items.insert(input());
    items.remove(row.id, 1);
    items.restore(row.id, 2);
    expect(events.map((event) => event.op)).toEqual([
      "insert",
      "delete",
      "restore",
    ]);
    expect(events[1]?.row.deleted_at).toBe("2026-11-12T10:00:00.002Z");
    expect(events[1]?.previous?.deleted_at).toBeNull();
    expect(events[2]?.row.deleted_at).toBeNull();
  });
});

describe("store.setLocal", () => {
  test("should write local columns without moving version or updated_at", () => {
    const { items, context, clock, raw } = setup();
    const row = items.insert(input());
    clock.time += 1000;
    const local = items.setLocal(row.id, { queue_id: 4, secret: "parola" });
    expect(local).toMatchObject({
      version: 1,
      updated_at: row.updated_at,
      queue_id: 4,
      secret: "parola",
      secret_digest: createFieldCipher(KEY).digest(
        "parola",
        "shop_item.secret"
      ),
    });
    expect(isEncryptedValue(raw(row.id).secret)).toBe(true);
    const entry = context.journal.read().at(-1);
    expect(entry).toMatchObject({ op: "update", version: 1 });
    expect(entry?.at).not.toBe(row.updated_at);
    expect(JSON.stringify(entry?.changes)).not.toContain("parola");
    // Nothing changes, nothing is written.
    expect(items.setLocal(row.id, { queue_id: 4 })).toEqual(local);
    expect(context.journal.read()).toHaveLength(2);
    // A deleted row keeps its local columns writable.
    items.remove(row.id, 1);
    expect(items.setLocal(row.id, { queue_id: null }).queue_id).toBeNull();
  });

  test("should refuse what is not local, a local digest and a missing row", () => {
    const { items } = setup();
    const row = items.insert(input());
    for (const column of ["name", "version", "secret_digest", "nope"])
      expect(() => items.setLocal(row.id, { [column]: 1 })).toThrow(
        `shop_item: ${column} cannot be set as a local column`
      );
    expect(codeOf(() => items.setLocal(newId(), { queue_id: 1 }))).toBe(
      "NOT_FOUND"
    );
  });

  test("should give the hook the row with the local change", () => {
    const hook = vi.fn();
    const { items } = setup({ beforeWrite: hook });
    const row = items.insert(input());
    items.setLocal(row.id, { secret: "s" });
    expect(hook).toHaveBeenLastCalledWith(
      expect.objectContaining({
        op: "local",
        row: expect.objectContaining({
          secret: "s",
          secret_digest: createFieldCipher(KEY).digest("s", "shop_item.secret"),
        }) as unknown,
      })
    );
  });
});

describe("store.link", () => {
  test("should write a ledger row's bond column once, moving its version", () => {
    const { context, items, clock } = setup();
    const item = items.insert(input());
    const moves = createStore<Rec>(context, MOVE);
    const move = moves.insert({ item_id: item.id, amount: -1500 });
    const reverse = moves.insert({ item_id: item.id, amount: 1500 });
    clock.time += 1000;
    const linked = moves.link(move.id, "reversed_by", reverse.id, {
      reason: "İade",
    });
    expect(linked).toMatchObject({
      version: 2,
      reversed_by: reverse.id,
      updated_at: "2026-11-12T10:00:01.000Z",
    });
    expect(context.journal.read().at(-1)).toMatchObject({
      op: "update",
      version: 2,
      reason: "İade",
      changes: { reversed_by: [null, reverse.id] },
    });
    // The same value again writes nothing.
    expect(moves.link(move.id, "reversed_by", reverse.id)).toEqual(linked);
    expect(moves.link(move.id, "reversed_by", null).reversed_by).toBeNull();
  });

  test("should refuse a column that is not a bond and a missing row", () => {
    const moves = createStore<Rec>(setup().context, MOVE);
    expect(() => moves.link(newId(), "amount", 1)).toThrow(
      "shop_move: amount is not a bond column"
    );
    expect(codeOf(() => moves.link(newId(), "reversed_by", null))).toBe(
      "NOT_FOUND"
    );
  });
});

describe("sealerOf", () => {
  test("should seal and open a store's sensitive values, and know only its stores", () => {
    const { items } = setup();
    const sealer = sealerOf(items);
    if (sealer === undefined) throw new Error("expected a sealer");
    const sealed = sealer.seal("pin", "1234");
    expect(isEncryptedValue(sealed)).toBe(true);
    expect(sealer.open("pin", sealed as string)).toBe("1234");
    expect(sealer.seal("pin", null)).toBeNull();
    expect(sealer.seal("name", "plain")).toBe("plain");
    expect(sealer.open("pin", null)).toBeNull();
    expect(sealerOf({})).toBeUndefined();
    expect(sealerOf({ ...items })).toBeUndefined();
  });
});
