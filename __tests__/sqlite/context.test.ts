import { describe, expect, test, vi } from "vitest";

import { DATA_TEXTS, isId } from "../../lib/index";
import {
  createDataContext,
  createFieldCipher,
  createStore,
  readNode,
  savepointTransaction,
} from "../../lib/sqlite";
import type { Transaction } from "../../lib/sqlite";
import { ITEM, KEY, openDb, openShopDb, TAG } from "../support/sqlite-fixtures";
import type { Rec } from "../support/sqlite-fixtures";

const AT = Date.parse("2026-11-12T10:00:00.000Z");

describe("createDataContext", () => {
  test("should make the file's node and give defaults", () => {
    const db = openDb();
    vi.useFakeTimers();
    vi.setSystemTime(AT);
    const context = createDataContext(db);
    expect(isId(context.nodeId)).toBe(true);
    expect(readNode(db)?.nodeId).toBe(context.nodeId);
    expect(context.actor()).toBeNull();
    expect(context.cipher).toBeNull();
    expect(context.sample).toBe(false);
    expect(context.texts).toEqual(DATA_TEXTS.store);
    expect(context.beforeWrite({} as never)).toBeUndefined();
    // The node took the first instant; each answer is 1 ms after the one before.
    expect(readNode(db)?.createdAt).toBe("2026-11-12T10:00:00.000Z");
    expect(context.now()).toBe("2026-11-12T10:00:00.001Z");
    expect(context.now()).toBe("2026-11-12T10:00:00.002Z");
    expect(context.db).toBe(db);
  });

  test("should keep the node of a file that has one", () => {
    const db = openDb();
    const first = createDataContext(db, { now: () => AT });
    expect(createDataContext(db, { now: () => AT }).nodeId).toBe(first.nodeId);
  });

  test("should seed the clock after the journal's last instant, so time never goes back in the file", () => {
    const db = openShopDb();
    const later = Date.parse("2026-12-01T00:00:00.000Z");
    const first = createDataContext(db, { now: () => later });
    createStore<Rec>(first, TAG).insert({ label: "a" });
    expect(first.journal.read()[0]?.at).toBe("2026-12-01T00:00:00.001Z");
    // The computer's clock was turned back a month.
    const reopened = createDataContext(db, { now: () => AT });
    expect(reopened.now()).toBe("2026-12-01T00:00:00.002Z");
    const tag = createStore<Rec>(reopened, TAG).insert({ label: "b" });
    expect(tag.created_at).toBe("2026-12-01T00:00:00.003Z");
  });

  test("should pass the actor, cipher, transaction, hook and texts on", () => {
    const db = openShopDb();
    const cipher = createFieldCipher(KEY);
    const inner = savepointTransaction(db);
    let calls = 0;
    const transaction: Transaction = (work) => {
      calls += 1;
      return inner(work);
    };
    const beforeWrite = vi.fn();
    const context = createDataContext(db, {
      actor: () => "user-7",
      cipher,
      transaction,
      now: () => AT,
      beforeWrite,
      texts: { notFound: "Yok" },
    });
    expect(calls).toBe(1);
    expect(context.actor()).toBe("user-7");
    expect(context.cipher).toBe(cipher);
    expect(context.transaction).toBe(transaction);
    expect(context.texts).toEqual({ ...DATA_TEXTS.store, notFound: "Yok" });
    const row = createStore<Rec>(context, ITEM).insert({
      code: "A",
      code_key: "A",
      name: "Kalem",
      active: true,
    });
    expect(beforeWrite).toHaveBeenCalledTimes(1);
    expect(context.journal.read()[0]).toMatchObject({
      actorUserId: "user-7",
      actorNodeId: context.nodeId,
      rowId: row.id,
    });
  });

  test("should give a sample context once and keep it", () => {
    const context = createDataContext(openDb(), { now: () => AT });
    const sample = context.asSample();
    expect(sample.sample).toBe(true);
    expect(sample.asSample()).toBe(sample);
    expect(sample.nodeId).toBe(context.nodeId);
    expect(sample.now).toBe(context.now);
    expect(context.asSample()).not.toBe(sample);
    expect(context.sample).toBe(false);
  });
});
