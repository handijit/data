import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, test } from "vitest";

import { createTableRegistry, DATA_TABLES } from "../../lib/index";
import {
  countSamples,
  createDataContext,
  createSequences,
  createStore,
  isSampleable,
  markSample,
  migrateDataTables,
  removeSampleData,
  seedSampleData,
} from "../../lib/sqlite";
import type { DataContext, SqlConnection } from "../../lib/sqlite";
import { entryHash } from "../../lib/sqlite/journal";
import type { StoredEntry } from "../../lib/sqlite/journal";
import { ITEM, MOVE, openShop, START } from "../support/sqlite-fixtures";
import type { Rec } from "../support/sqlite-fixtures";

const REGISTRY = createTableRegistry(...Object.values(DATA_TABLES), ITEM, MOVE);
const SERIES = "shop.item";

const item = (code: string) => ({
  code,
  code_key: code,
  name: `Kalem ${code}`,
  active: true,
});

const seqs = (db: SqlConnection, after = 0): string[] =>
  (
    db
      .prepare("SELECT seq FROM data_journal WHERE seq > ? ORDER BY seq")
      .all(after) as {
      seq: number;
    }[]
  ).map((row) => String(row.seq));

/**
 * A sample load as the service engine makes it: the rows through stores, numbered from a series,
 * then every new key of every one-key table marked (the journal's entries and the series too).
 */
const loadSample = (context: DataContext): void => {
  const { db } = context;
  const before = Number(context.journal.lastSeq());
  seedSampleData(context, [
    (sample) => {
      const numbers = createSequences(sample);
      for (let index = 0; index < 3; index += 1) {
        const row = createStore<Rec>(sample, ITEM).insert(
          item(numbers.next(SERIES, { prefix: "K", width: 3 }).text)
        );
        createStore<Rec>(sample, MOVE).insert({ item_id: row.id, amount: 100 });
      }
    },
  ]);
  markSample(context, "data_journal", seqs(db, before));
  markSample(context, "data_sequence", [SERIES]);
};

const verify = (context: DataContext) => context.journal.verify();

describe("sample data and the journal", () => {
  test("should never mark data's bookkeeping, and keep the journal whole through the removal", () => {
    expect(isSampleable("data_journal")).toBe(false);
    expect(isSampleable("data_sample")).toBe(false);
    expect(isSampleable("data_sequence")).toBe(true);
    expect(isSampleable("shop_item")).toBe(true);
    const { db, context } = openShop();
    const real = createStore<Rec>(context, ITEM).insert(item("R1"));
    loadSample(context);
    expect(countSamples(db)).toEqual({
      data_sequence: 1,
      shop_item: 3,
      shop_move: 3,
    });
    const entries = context.journal.lastSeq();
    expect(removeSampleData(context, REGISTRY)).toEqual({
      data_sequence: 1,
      shop_move: 3,
      shop_item: 3,
    });
    // Every entry the load wrote is still there, with a purge per row removed after them.
    expect(context.journal.read({ limit: 100 }).length).toBe(entries + 7);
    expect(verify(context)).toMatchObject({ ok: true });
    expect(
      createStore<Rec>(context, ITEM)
        .list()
        .map((row) => row.id)
    ).toEqual([real.id]);
  });

  test("should drop an older version's marks of the journal and keep its entries", () => {
    const { db, context } = openShop();
    loadSample(context);
    // What an older version left: the load's journal entries marked as sample rows.
    const at = context.now();
    for (const seq of seqs(db))
      db.prepare(
        "INSERT INTO data_sample (table_name, row_id, created_at) VALUES ('data_journal', ?, ?)"
      ).run(seq, at);
    expect(countSamples(db)).not.toHaveProperty("data_journal");
    const entries = context.journal.lastSeq();
    removeSampleData(context, REGISTRY);
    expect(db.prepare("SELECT COUNT(*) AS n FROM data_sample").get()).toEqual({
      n: 0,
    });
    expect(context.journal.read({ limit: 100 }).length).toBe(entries + 7);
    expect(verify(context)).toMatchObject({ ok: true });
  });
});

describe("sample data and its number series", () => {
  const next = (context: DataContext) =>
    createSequences(context).next(SERIES, { prefix: "K", width: 3 }).text;

  test("should start a series the sample started again at 1 when no number was drawn after", () => {
    const { db, context } = openShop();
    loadSample(context);
    expect(
      context.journal
        .read({ table: "data_sequence" })
        .map((entry) => entry.changes)
    ).toEqual([{ event: "data.sample_series", value: 3 }]);
    // Marking it again keeps the value first kept.
    markSample(context, "data_sequence", [SERIES]);
    expect(context.journal.read({ table: "data_sequence" })).toHaveLength(1);
    removeSampleData(context, REGISTRY);
    expect(db.prepare("SELECT COUNT(*) AS n FROM data_sequence").get()).toEqual(
      {
        n: 0,
      }
    );
    expect(next(context)).toBe("K001");
  });

  test("should let a series count on when a real record took a number after the sample", () => {
    const { context } = openShop();
    loadSample(context);
    createStore<Rec>(context, ITEM).insert(item(next(context)));
    expect(removeSampleData(context, REGISTRY)).toMatchObject({
      data_sequence: 0,
    });
    // K004 is the real record's: the next is K005, never a number given before.
    expect(next(context)).toBe("K005");
  });

  test("should decide an older version's series mark by what was written after it", () => {
    const old = (written: boolean): string => {
      const { db, context } = openShop();
      loadSample(context);
      // An older version kept no value: only the mark.
      db.prepare(
        "DELETE FROM data_journal WHERE table_name = 'data_sequence'"
      ).run();
      if (written) createStore<Rec>(context, ITEM).insert(item("R1"));
      removeSampleData(context, REGISTRY);
      return next(context);
    };
    expect(old(false)).toBe("K001");
    expect(old(true)).toBe("K004");
  });

  test("should skip a series mark whose series is gone or was never there", () => {
    const { db, context } = openShop();
    markSample(context, "data_sequence", ["shop.none"]);
    expect(countSamples(db)).toEqual({});
    db.prepare(
      "INSERT INTO data_sample (table_name, row_id, created_at) VALUES ('data_sequence', 'shop.gone', ?)"
    ).run(context.now());
    expect(removeSampleData(context, REGISTRY)).toEqual({ data_sequence: 0 });
  });
});

/**
 * A file an older version's removal broke: the journal entries the load wrote deleted, each
 * with a purge entry of `data_journal` after it.
 */
const breakAsBefore = (context: DataContext): string[] => {
  const { db } = context;
  const marked = seqs(db).slice(2, -1);
  for (const seq of marked) {
    db.prepare("DELETE FROM data_journal WHERE seq = ?").run(Number(seq));
    context.journal.append({
      table: "data_journal",
      rowId: seq,
      op: "purge",
      version: null,
      changes: { sample: true },
    });
  }
  return marked;
};

describe("relinking a chain an earlier removal broke", () => {
  test("should relink once on open, record it, and stay whole through a backup and restore", () => {
    const { db, context } = openShop();
    createStore<Rec>(context, ITEM).insert(item("R1"));
    loadSample(context);
    createStore<Rec>(context, ITEM).insert(item("R2"));
    const removed = breakAsBefore(context);
    createStore<Rec>(context, ITEM).insert(item("R3"));
    const broken = verify(context);
    expect(broken).toMatchObject({ ok: false, problem: "link" });
    const before = db
      .prepare("SELECT hash FROM data_journal ORDER BY seq DESC LIMIT 1")
      .get() as { hash: string };

    const reopened = createDataContext(db, { now: () => START });
    expect(verify(reopened)).toMatchObject({ ok: true });
    const relinks = reopened.journal
      .read({ table: "data_journal", limit: 10_000 })
      .filter((entry) => entry.op === "event");
    expect(relinks.map((entry) => entry.changes)).toEqual([
      {
        event: "data.journal_relinked",
        from: (broken as { seq: number }).seq,
        removed: removed.length,
        lastHash: before.hash,
      },
    ]);
    // Opened again: nothing more to relink.
    const count = reopened.journal.lastSeq();
    createDataContext(db, { now: () => START });
    expect(reopened.journal.lastSeq()).toBe(count);

    // A backup is the file's copy; restored and opened, the chain verifies.
    const folder = mkdtempSync(join(tmpdir(), "data-relink-"));
    try {
      const copy = join(folder, "yedek.db");
      db.exec(`VACUUM INTO '${copy}'`);
      const restored = new DatabaseSync(copy);
      migrateDataTables(restored);
      expect(verify(createDataContext(restored))).toMatchObject({ ok: true });
      restored.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("should leave a chain alone that no sample removal broke", () => {
    const edited = openShop();
    loadSample(edited.context);
    breakAsBefore(edited.context);
    // An entry's own fields changed: not a removal's gap.
    edited.db.exec("UPDATE data_journal SET reason = 'el ile' WHERE seq = 1");
    createDataContext(edited.db, { now: () => START });
    expect(verify(edited.context)).toMatchObject({
      ok: false,
      seq: 1,
      problem: "hash",
    });

    const unnamed = openShop();
    loadSample(unnamed.context);
    breakAsBefore(unnamed.context);
    // A gap the purges do not name.
    unnamed.db.exec(
      "DELETE FROM data_journal WHERE seq = (SELECT MAX(seq) - 1 FROM data_journal)"
    );
    createDataContext(unnamed.db, { now: () => START });
    expect(verify(unnamed.context)).toMatchObject({ ok: false });
    expect(
      unnamed.context.journal
        .read({ table: "data_journal", limit: 10_000 })
        .some((entry) => entry.op === "event")
    ).toBe(false);

    const relinked = openShop();
    loadSample(relinked.context);
    breakAsBefore(relinked.context);
    // A link written anew without a gap, the entry hashing to itself.
    const second = relinked.db
      .prepare("SELECT * FROM data_journal WHERE seq = 2")
      .get() as Omit<StoredEntry, "hash">;
    const forged = { ...second, prev_hash: "f".repeat(64) };
    relinked.db
      .prepare("UPDATE data_journal SET prev_hash = ?, hash = ? WHERE seq = 2")
      .run(forged.prev_hash, entryHash(forged));
    createDataContext(relinked.db, { now: () => START });
    expect(verify(relinked.context)).toMatchObject({
      ok: false,
      seq: 2,
      problem: "link",
    });

    // A purge of a journal entry that left no gap: nothing to relink.
    const whole = openShop();
    loadSample(whole.context);
    whole.context.journal.append({
      table: "data_journal",
      rowId: "99",
      op: "purge",
      version: null,
      changes: { sample: true },
    });
    const last = whole.context.journal.lastSeq();
    createDataContext(whole.db, { now: () => START });
    expect(whole.context.journal.lastSeq()).toBe(last);
    expect(verify(whole.context)).toMatchObject({ ok: true });
  });
});
