import { describe, expect, test } from "vitest";

import { canonicalJson } from "../../lib/index";
import { createJournal, GENESIS_HASH, sha256Hex } from "../../lib/sqlite";
import { jsonValue } from "../../lib/sqlite/journal";
import type { StoredEntry } from "../../lib/sqlite/journal-entry";
import { openDb } from "../support/sqlite-fixtures";

const NODE = "0190f5a4-1234-7000-8000-000000000001";

const setup = (actor: string | null = "user-1") => {
  const db = openDb();
  let time = Date.parse("2026-11-12T10:00:00.000Z");
  const now = (): string => new Date((time += 1000)).toISOString();
  const journal = createJournal(db, { now, nodeId: NODE, actor: () => actor });
  return { db, journal };
};

const row = (db: ReturnType<typeof openDb>, seq: number): StoredEntry =>
  db
    .prepare("SELECT * FROM data_journal WHERE seq = ?")
    .get(seq) as StoredEntry;

describe("createJournal: append", () => {
  test("should chain each entry to the one before with SHA-256(prev_hash + newline + canonical JSON)", () => {
    const { db, journal } = setup();
    const first = journal.append({
      table: "shop_item",
      rowId: "r1",
      op: "insert",
      version: 1,
      changes: { name: [null, "Kalem"] },
    });
    expect(first).toEqual({
      seq: 1,
      at: "2026-11-12T10:00:01.000Z",
      actorUserId: "user-1",
      actorNodeId: NODE,
      table: "shop_item",
      rowId: "r1",
      op: "insert",
      version: 1,
      changes: { name: [null, "Kalem"] },
      reason: null,
      prevHash: GENESIS_HASH,
      hash: first.hash,
    });
    const changes = canonicalJson({ name: [null, "Kalem"] });
    const { salt } = row(db, 1);
    expect(salt).toMatch(/^[0-9a-f]{32}$/);
    expect(first.hash).toBe(
      sha256Hex(
        `${GENESIS_HASH}\n${canonicalJson({
          seq: 1,
          at: first.at,
          actor_user_id: "user-1",
          actor_node_id: NODE,
          table_name: "shop_item",
          row_id: "r1",
          op: "insert",
          version: 1,
          content: sha256Hex(
            `${String(salt)}\n${canonicalJson({ changes, reason: null })}`
          ),
        })}`
      )
    );
    expect(row(db, 1).changes).toBe(changes);
    const second = journal.append({
      table: "shop_item",
      rowId: "r1",
      op: "update",
      version: 2,
      changes: { name: ["Kalem", "Silgi"] },
      reason: "Yanlış ad",
      actorNodeId: "other-node",
      actorUserId: null,
      at: "2026-11-12T11:00:00.000Z",
    });
    expect(second).toMatchObject({
      seq: 2,
      at: "2026-11-12T11:00:00.000Z",
      actorUserId: null,
      actorNodeId: "other-node",
      reason: "Yanlış ad",
      prevHash: first.hash,
    });
    expect(journal.lastSeq()).toBe(2);
    expect(journal.verify()).toEqual({
      ok: true,
      count: 2,
      lastHash: second.hash,
    });
  });

  test("should keep bytes as base64, big integers as text, and null for missing values", () => {
    const { journal } = setup(null);
    const entry = journal.append({
      table: "t",
      rowId: "r",
      op: "update",
      version: 3,
      changes: {
        photo: [null, new Uint8Array([0, 255, 7])],
        big: [9007199254740993n, null],
        nested: { list: [undefined, 1, { inner: new Uint8Array([1]) }] },
        gone: undefined,
        flag: true,
      },
    });
    expect(entry.actorUserId).toBeNull();
    expect(entry.changes).toEqual({
      photo: [null, { $bytes: "AP8H" }],
      big: ["9007199254740993", null],
      nested: { list: [null, 1, { inner: { $bytes: "AQ==" } }] },
      gone: null,
      flag: true,
    });
  });
});

describe("jsonValue", () => {
  test("should map each kind of value to its JSON form", () => {
    expect(jsonValue(undefined)).toBeNull();
    expect(jsonValue(null)).toBeNull();
    expect(jsonValue("ş")).toBe("ş");
    expect(jsonValue(-0)).toBe(-0);
    expect(jsonValue(12n)).toBe("12");
    expect(jsonValue(new Uint8Array())).toEqual({ $bytes: "" });
    expect(jsonValue([1, [2n]])).toEqual([1, ["2"]]);
    expect(jsonValue({ a: { b: null } })).toEqual({ a: { b: null } });
  });
});

describe("createJournal: event", () => {
  test("should append an audit event with its type and facts, without a version", () => {
    const { journal } = setup();
    expect(
      journal.event({
        type: "approval.decided",
        table: "shop_doc",
        rowId: "d1",
        data: { decision: "approved" },
        reason: "Uygun",
      })
    ).toMatchObject({
      op: "event",
      version: null,
      changes: { event: "approval.decided", decision: "approved" },
      reason: "Uygun",
    });
    expect(
      journal.event({ type: "view", table: "shop_doc", rowId: "d1" })
    ).toMatchObject({ changes: { event: "view" }, reason: null });
  });

  test("should refuse an event without a type", () => {
    const { journal } = setup();
    for (const type of ["", 5])
      expect(() =>
        journal.event({ type: type as string, table: "t", rowId: "r" })
      ).toThrow("journal.event: name the event type");
    expect(journal.lastSeq()).toBe(0);
  });
});

describe("createJournal: read and changedRows", () => {
  const filled = () => {
    const opened = setup();
    const { journal } = opened;
    const add = (table: string, rowId: string, op: "insert" | "update") =>
      journal.append({ table, rowId, op, version: 1, changes: {} });
    add("a", "1", "insert");
    add("a", "2", "insert");
    add("b", "1", "insert");
    add("a", "1", "update");
    journal.event({ type: "view", table: "a", rowId: "2" });
    return opened;
  };

  test("should read in order, filtered by table, row, a seq to start after and a limit", () => {
    const { journal } = filled();
    expect(journal.read().map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(journal.read({ table: "a" }).map((entry) => entry.seq)).toEqual([
      1, 2, 4, 5,
    ]);
    expect(
      journal.read({ table: "a", rowId: "1" }).map((entry) => entry.seq)
    ).toEqual([1, 4]);
    expect(journal.read({ rowId: "1" }).map((entry) => entry.seq)).toEqual([
      1, 3, 4,
    ]);
    expect(
      journal.read({ after: 2, limit: 2 }).map((entry) => entry.seq)
    ).toEqual([3, 4]);
  });

  test("should list each changed row once with its last seq, events left out", () => {
    const { journal } = filled();
    expect(journal.changedRows({ after: 0 })).toEqual([
      { table: "a", rowId: "2", seq: 2 },
      { table: "b", rowId: "1", seq: 3 },
      { table: "a", rowId: "1", seq: 4 },
    ]);
    expect(journal.changedRows({ after: 1, upTo: 3 })).toEqual([
      { table: "a", rowId: "2", seq: 2 },
      { table: "b", rowId: "1", seq: 3 },
    ]);
    expect(journal.changedRows({ after: 5 })).toEqual([]);
  });
});

describe("createJournal: verify", () => {
  test("should answer an empty journal as whole from the genesis hash", () => {
    expect(setup().journal.verify()).toEqual({
      ok: true,
      count: 0,
      lastHash: GENESIS_HASH,
    });
  });

  test("should name an edited entry as a broken hash", () => {
    const { db, journal } = setup();
    for (let i = 0; i < 3; i += 1)
      journal.append({
        table: "t",
        rowId: String(i),
        op: "insert",
        version: 1,
        changes: { v: [null, i] },
      });
    db.prepare("UPDATE data_journal SET changes = ? WHERE seq = 2").run(
      '{"v":[null,99]}'
    );
    expect(journal.verify()).toEqual({ ok: false, seq: 2, problem: "hash" });
  });

  test("should name a removed entry as a broken link", () => {
    const { db, journal } = setup();
    for (let i = 0; i < 3; i += 1)
      journal.append({
        table: "t",
        rowId: String(i),
        op: "insert",
        version: 1,
        changes: {},
      });
    db.exec("DELETE FROM data_journal WHERE seq = 2");
    expect(journal.verify()).toEqual({ ok: false, seq: 3, problem: "link" });
  });

  test("should name an edited reason as a broken hash", () => {
    const { db, journal } = setup();
    journal.append({
      table: "t",
      rowId: "1",
      op: "insert",
      version: 1,
      changes: {},
    });
    db.exec(`UPDATE data_journal SET reason = 'x' WHERE seq = 1`);
    expect(journal.verify()).toEqual({ ok: false, seq: 1, problem: "hash" });
  });

  test("should page through more than one page of entries", () => {
    const { db, journal } = setup();
    db.exec("BEGIN");
    for (let i = 0; i < 1001; i += 1)
      journal.append({
        table: "t",
        rowId: String(i),
        op: "insert",
        version: 1,
        changes: {},
      });
    db.exec("COMMIT");
    const verified = journal.verify();
    expect(verified).toEqual({
      ok: true,
      count: 1001,
      lastHash: row(db, 1001).hash,
    });
  });
});

describe("createJournal: redact", () => {
  test("should replace a row's values with their digest and keep the chain whole", () => {
    const { db, journal } = setup();
    journal.append({
      table: "shop_item",
      rowId: "r1",
      op: "insert",
      version: 1,
      changes: { name: [null, "Ayşe"] },
    });
    journal.append({
      table: "shop_item",
      rowId: "r2",
      op: "insert",
      version: 1,
      changes: { name: [null, "Ali"] },
    });
    journal.append({
      table: "shop_item",
      rowId: "r1",
      op: "update",
      version: 2,
      changes: { name: ["Ayşe", "Ayşe Işık"] },
      reason: "Ayşe Hanım aradı",
    });
    const { salt, changes: original } = row(db, 1);
    expect(journal.redact("shop_item", "r1")).toBe(2);
    expect(row(db, 1)).toMatchObject({
      changes: `{"$redacted":"${sha256Hex(`${String(salt)}\n${canonicalJson({ changes: original, reason: null })}`)}"}`,
      salt: "",
    });
    expect(row(db, 3).reason).toBeNull();
    expect(
      JSON.stringify(db.prepare("SELECT * FROM data_journal").all())
    ).not.toMatch(/Ayşe|Hanım/);
    expect(journal.read({ rowId: "r1" })[1]?.changes).toEqual({
      $redacted: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    });
    expect(row(db, 2).changes).toBe('{"name":[null,"Ali"]}');
    expect(journal.verify()).toMatchObject({ ok: true, count: 3 });
    // A second redaction finds nothing left to take out.
    expect(journal.redact("shop_item", "r1")).toBe(0);
    expect(journal.redact("shop_item", "missing")).toBe(0);
    expect(journal.verify()).toMatchObject({ ok: true, count: 3 });
  });

  /** The chain an earlier version wrote: no salts, plain digests of the changes. */
  const earlier = () => {
    const opened = setup();
    const { db } = opened;
    const insert = db.prepare(
      `INSERT INTO data_journal (seq, at, actor_user_id, actor_node_id, table_name, row_id, op, version, changes, reason, prev_hash, hash)
       VALUES (?, ?, NULL, ?, 'party_contact', ?, 'update', 1, ?, ?, ?, ?)`
    );
    let previous = GENESIS_HASH;
    const add = (rowId: string, changes: string, reason: string | null) => {
      const seq = opened.journal.lastSeq() + 1;
      const at = new Date(Date.UTC(2026, 10, 1, 0, 0, seq)).toISOString();
      const digest =
        /^\{"\$redacted":"(.*)"\}$/.exec(changes)?.[1] ?? sha256Hex(changes);
      const hash = sha256Hex(
        `${previous}\n${canonicalJson({
          seq,
          at,
          actor_user_id: null,
          actor_node_id: NODE,
          table_name: "party_contact",
          row_id: rowId,
          op: "update",
          version: 1,
          changes: digest,
          reason,
        })}`
      );
      insert.run(seq, at, NODE, rowId, changes, reason, previous, hash);
      previous = hash;
      return { digest, hash };
    };
    return { ...opened, add };
  };
  const stored = (db: ReturnType<typeof openDb>): string =>
    JSON.stringify(db.prepare("SELECT * FROM data_journal").all());

  test("should write an earlier version's chain anew once, leaving nothing to test a guess against", () => {
    const { db, journal, add } = earlier();
    const phone = add("p1", '{"phone":[null,"5321112233"]}', "Ayşe aradı");
    const other = add("p2", '{"phone":[null,"5329998877"]}', "Kalan sebep");
    // Redacted by the earlier version: its digest tells a short value to whoever guesses.
    const guessable = sha256Hex('{"phone":[null,"5320000000"]}');
    const redacted = add("p3", `{"$redacted":"${guessable}"}`, null);
    // A long file: the rewriting pages through it.
    db.exec("BEGIN");
    for (let n = 0; n < 1000; n += 1) add("p4", "{}", null);
    db.exec("COMMIT");
    journal.append({
      table: "party_contact",
      rowId: "p5",
      op: "insert",
      version: 1,
      changes: { name: [null, "Yeni"] },
    });
    expect(journal.verify()).toMatchObject({ ok: true, count: 1004 });

    expect(journal.redact("party_contact", "p1")).toBe(1);
    expect(journal.verify()).toMatchObject({ ok: true, count: 1005 });
    expect(journal.read({ rowId: "p2" })[0]).toMatchObject({
      changes: { phone: [null, "5329998877"] },
      reason: "Kalan sebep",
    });
    const text = stored(db);
    for (const trace of [
      "5321112233",
      "Ayşe",
      phone.digest,
      phone.hash,
      other.hash,
      guessable,
      redacted.hash,
    ])
      expect(text).not.toContain(trace);
    expect(journal.read({ table: "data_journal" })).toMatchObject([
      {
        op: "event",
        actorUserId: null,
        changes: { event: "data.journal_resealed", count: 1004 },
      },
    ]);
    // Once: the next redaction finds salts everywhere.
    expect(journal.redact("party_contact", "p3")).toBe(0);
    expect(journal.redact("party_contact", "p2")).toBe(1);
    expect(journal.read({ table: "data_journal" })).toHaveLength(1);
    expect(journal.verify()).toMatchObject({ ok: true });
  });

  test("should leave a chain someone broke broken at the same entry", () => {
    for (const [change, problem, seq] of [
      ["UPDATE data_journal SET reason = 'el ile' WHERE seq = 2", "hash", 2],
      ["DELETE FROM data_journal WHERE seq = 2", "link", 3],
    ] as const) {
      const { db, journal, add } = earlier();
      for (const id of ["p1", "p2", "p3", "p1"]) add(id, "{}", null);
      db.exec(change);
      expect(journal.verify()).toEqual({ ok: false, seq, problem });
      journal.redact("party_contact", "p1");
      expect(journal.verify()).toEqual({ ok: false, seq, problem });
    }
  });

  test("should not take an edited redacted entry for whole", () => {
    const { db, journal } = setup();
    journal.append({
      table: "t",
      rowId: "r",
      op: "insert",
      version: 1,
      changes: { a: 1 },
      reason: "x",
    });
    journal.redact("t", "r");
    expect(journal.verify().ok).toBe(true);
    db.exec("UPDATE data_journal SET reason = 'sonradan'");
    expect(journal.verify()).toEqual({ ok: false, seq: 1, problem: "hash" });
  });
});
