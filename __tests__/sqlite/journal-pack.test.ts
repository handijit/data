import { brotliCompressSync } from "node:zlib";

import { describe, expect, test } from "vitest";

import {
  createJournal,
  packedEntries,
  packJournal,
  savepointTransaction,
} from "../../lib/sqlite";
import { openDb } from "../support/sqlite-fixtures";

const NODE = "0190f5a4-1234-7000-8000-000000000001";
const LATER = "2027-06-01T00:00:00.000Z";
const LONG = "Kontrol muayenesi yapıldı, ilaç değişikliği önerildi. ";

/** A journal of `count` entries over 40 rows of two tables, one a second. */
const setup = (count: number) => {
  const db = openDb();
  const transaction = savepointTransaction(db);
  let time = Date.parse("2026-11-12T10:00:00.000Z");
  const now = (): string => new Date((time += 1000)).toISOString();
  const journal = createJournal(db, { now, nodeId: NODE, actor: () => null });
  transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const rowId = `r${String(index % 40)}`;
      const table = index % 2 === 0 ? "clinic_note" : "clinic_visit";
      if (index % 500 === 499)
        journal.append({
          table,
          rowId,
          op: "purge",
          version: null,
          changes: {},
          reason: "KVKK",
        });
      else if (index % 100 === 7) journal.event({ type: "view", table, rowId });
      else
        journal.append({
          table,
          rowId,
          op: index < 40 ? "insert" : "update",
          version: Math.floor(index / 40) + 1,
          changes: { body: [null, `${LONG}${String(index)}`] },
          reason: index % 9 === 0 ? "düzeltme" : null,
        });
    }
  });
  const pack = (before = LATER, limit = 100): number =>
    packJournal(db, transaction, { before, limit });
  const countOf = (table: string): number =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { db, journal, transaction, pack, countOf };
};
/** A block that holds no entry. */
const EMPTY = brotliCompressSync(
  JSON.stringify(Array.from({ length: 10 }, () => []))
).toString("hex");
const ALL = { limit: Number.MAX_SAFE_INTEGER };

describe("packJournal", () => {
  test("should answer everything as before, from far fewer bytes", () => {
    const { db, journal, pack, countOf } = setup(3500);
    const questions = () => ({
      all: journal.read(ALL),
      page: journal.read({ after: 990, limit: 20 }),
      few: journal.read({ limit: 3 }),
      row: journal.read({ table: "clinic_note", rowId: "r6", ...ALL }),
      byRow: journal.read({ rowId: "r7", ...ALL }),
      table: journal.read({ table: "clinic_visit", ...ALL }),
      none: journal.read({ table: "clinic_other", ...ALL }),
      reason: journal.read({ reason: "düzeltme", ...ALL }),
      since: journal.read({ since: "2026-11-12T10:30:00.000Z", ...ALL }),
      changed: journal.changedRows({ after: 0 }),
      changedSome: journal.changedRows({ after: 1500, upTo: 1510 }),
      changedLast: journal.changedRows({ after: 3490 }),
      last: journal.lastSeq(),
      verified: journal.verify(),
    });
    const before = questions();
    expect(before.verified).toMatchObject({ ok: true, count: 3500 });
    // The last thousand stay rows, so an entry always finds the one before it.
    expect(pack()).toBe(2000);
    expect(countOf("data_journal")).toBe(1500);
    expect(countOf("data_journal_pack")).toBe(2);
    expect(questions()).toEqual(before);
    expect(
      [...packedEntries(db, { op: "purge" })].map((entry) => entry.seq)
    ).toEqual([500, 1000, 1500, 2000]);
    const { bytes } = db
      .prepare("SELECT SUM(length(body)) AS bytes FROM data_journal_pack")
      .get() as { bytes: number };
    expect(bytes / 2000).toBeLessThan(60);
    expect(pack()).toBe(0);
    journal.event({ type: "view", table: "clinic_note", rowId: "r1" });
    expect(journal.verify()).toMatchObject({ ok: true, count: 3501 });
  });

  test("should pack only what is old, and a few blocks at a time", () => {
    const { pack, countOf } = setup(4200);
    expect(pack("2026-11-12T10:00:00.000Z")).toBe(0);
    // Its first entry is old, its last is not.
    expect(pack("2026-11-12T10:10:00.000Z")).toBe(0);
    expect(pack("2026-11-12T10:20:00.000Z")).toBe(1000);
    expect(pack(LATER, 1)).toBe(1000);
    expect(pack(LATER, 0)).toBe(0);
    expect(pack()).toBe(1000);
    expect(countOf("data_journal")).toBe(1200);
  });

  test("should leave a chain that does not verify as it is", () => {
    for (const break_ of [
      "UPDATE data_journal SET changes = '{}' WHERE seq = 1200",
      "UPDATE data_journal SET prev_hash = hash WHERE seq = 1200",
      "DELETE FROM data_journal WHERE seq = 1200",
      "UPDATE data_journal SET salt = NULL WHERE seq = 1200",
    ]) {
      const { db, journal, pack } = setup(3500);
      db.exec(break_);
      const before = journal.verify();
      expect(before.ok).toBe(false);
      expect(pack()).toBe(1000);
      expect([break_, journal.verify()]).toEqual([break_, before]);
    }
    const { db, pack } = setup(2500);
    db.exec("DELETE FROM data_journal WHERE seq <= 1000");
    expect(pack()).toBe(0);
  });

  test("should name the block an edit, a loss or a swap broke", () => {
    const cases: [string, object][] = [
      [
        "UPDATE data_journal_pack SET body = (SELECT body FROM data_journal_pack WHERE from_seq = 1) WHERE from_seq = 1001",
        { seq: 1001, problem: "hash" },
      ],
      [
        "UPDATE data_journal_pack SET body = x'00' WHERE from_seq = 1",
        { seq: 1, problem: "hash" },
      ],
      [
        `UPDATE data_journal_pack SET body = x'${EMPTY}' WHERE from_seq = 1`,
        { seq: 1, problem: "hash" },
      ],
      [
        "UPDATE data_journal_pack SET to_seq = 999 WHERE from_seq = 1",
        { seq: 1, problem: "hash" },
      ],
      [
        "UPDATE data_journal_pack SET end_hash = start_hash WHERE from_seq = 1001",
        { seq: 1001, problem: "hash" },
      ],
      [
        "UPDATE data_journal_pack SET start_hash = end_hash WHERE from_seq = 1001",
        { seq: 1001, problem: "link" },
      ],
      [
        "DELETE FROM data_journal_pack WHERE from_seq = 1",
        { seq: 1001, problem: "link" },
      ],
      [
        "DELETE FROM data_journal_pack WHERE from_seq = 1001",
        { seq: 2001, problem: "link" },
      ],
    ];
    for (const [sql, found] of cases) {
      const { db, journal, pack } = setup(3000);
      pack();
      db.exec(sql);
      expect([sql, journal.verify()]).toEqual([sql, { ok: false, ...found }]);
    }
  });

  test("should take a destroyed record's values out of the blocks too", () => {
    const { db, journal, pack } = setup(3500);
    pack();
    const about = { table: "clinic_note", rowId: "r6", ...ALL };
    const before = journal.read(about);
    expect(journal.redact("clinic_note", "r6")).toBe(before.length);
    const after = journal.read(about);
    expect(after.map((entry) => entry.hash)).toEqual(
      before.map((entry) => entry.hash)
    );
    for (const entry of after) {
      expect(Object.keys(entry.changes)).toEqual(["$redacted"]);
      expect(entry.reason).toBeNull();
    }
    // Nothing is left to guess from: the salts are gone as well.
    expect(
      [...packedEntries(db, { rowId: "r6" })].every((row) => row.salt === "")
    ).toBe(true);
    expect(journal.verify()).toMatchObject({ ok: true, count: 3500 });
    expect(journal.redact("clinic_note", "r6")).toBe(0);
    // A row of that id in another table keeps its own.
    expect(journal.redact("clinic_visit", "r6")).toBe(0);
    expect(journal.read({ rowId: "r8" })[0]?.changes).toHaveProperty("body");
  });

  test("should have nothing to do in a file that has no journal", () => {
    const { db, journal, pack } = setup(2100);
    expect([...packedEntries(db)]).toEqual([]);
    db.exec("ALTER TABLE data_journal RENAME TO other");
    expect(pack()).toBe(0);
    db.exec("ALTER TABLE other RENAME TO data_journal");
    expect(journal.verify()).toMatchObject({ ok: true, count: 2100 });
  });
});
