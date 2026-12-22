import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";

import { canonicalJson } from "@handijitcom/data";
import type { JsonValue } from "@handijitcom/data";

import type { SqlConnection, SqlValue } from "./connection";
import { sha256Hex } from "./hash";

/** What happened to a row (data contract §9.2); `event` is an audit event (`approval.decided`,
 * `view`). */
export type JournalOp =
  "insert" | "update" | "delete" | "restore" | "purge" | "event";

/** One entry to append. */
export type JournalInput = {
  table: string;
  rowId: string;
  op: JournalOp;
  /** The row's version after the change; null for a table without versions or an event. */
  version: number | null;
  /** Per field `[before, after]`, or an event's facts. */
  changes: Readonly<Record<string, unknown>>;
  reason?: string | null;
  /** The node the change came from: a sync passes the source node (echo rule, §11.4). */
  actorNodeId?: string;
  /** Overrides the context's actor (a sync writes for nobody: null). */
  actorUserId?: string | null;
  /** The write's instant (the row's `updated_at`); default the clock's next instant. */
  at?: string;
};

/** A stored entry. */
export type JournalEntry = {
  seq: number;
  at: string;
  actorUserId: string | null;
  actorNodeId: string;
  table: string;
  rowId: string;
  op: JournalOp;
  version: number | null;
  changes: Record<string, JsonValue>;
  reason: string | null;
  prevHash: string;
  hash: string;
};

/** What `verify` found: the chain is whole, or the first entry where it breaks. */
export type JournalVerification =
  | { ok: true; count: number; lastHash: string }
  | { ok: false; seq: number; problem: "hash" | "link" };

/** The change journal of one file (`createJournal`). */
export type Journal = {
  /** Appends an entry to the chain; call it inside the write's transaction. */
  append: (entry: JournalInput) => JournalEntry;
  /** Appends an audit event (`op = 'event'`): `type` such as `approval.decided`, the facts as
   * `data`. */
  event: (input: {
    type: string;
    table: string;
    rowId: string;
    data?: Readonly<Record<string, unknown>>;
    reason?: string | null;
  }) => JournalEntry;
  /** Entries in order, filtered; at most `limit` (default 500) from `after` (a seq). */
  read: (options?: {
    after?: number;
    table?: string;
    rowId?: string;
    limit?: number;
  }) => JournalEntry[];
  /** The rows changed after `after` (up to `upTo`), each once with its last seq: what a sync sends. */
  changedRows: (options: {
    after: number;
    upTo?: number;
  }) => { table: string; rowId: string; seq: number }[];
  /** The last seq (0 when empty). */
  lastSeq: () => number;
  /** Recomputes the chain from the first entry; reports the first break. */
  verify: () => JournalVerification;
  /**
   * Removes the values and the reasons of one row's entries (KVKK disposal, data contract §9.5):
   * each entry's changes become `{"$redacted": <digest>}` and its reason null, and the chain still
   * verifies. The digest was salted and the salt goes too, so a short value cannot be guessed from
   * it. A chain an earlier version began had no salts: the first redaction of such a row writes the
   * chain anew once (a `data.journal_resealed` event says so). Answers how many it redacted.
   */
  redact: (table: string, rowId: string) => number;
};

/** The hash before the first entry. */
export const GENESIS_HASH = "0".repeat(64);
const PAGE = 1000;

/** A journal row as SQLite keeps it. */
export type StoredEntry = {
  seq: number;
  at: string;
  actor_user_id: string | null;
  actor_node_id: string;
  table_name: string;
  row_id: string;
  op: JournalOp;
  version: number | null;
  changes: string;
  reason: string | null;
  prev_hash: string;
  hash: string;
  /** Null: an entry of an earlier version; empty: a redacted one. */
  salt: string | null;
};

/** A value as the journal can hold it in JSON: bytes as base64, big integers as text. */
export const jsonValue = (value: unknown): JsonValue => {
  if (value === undefined || value === null) return null;
  if (value instanceof Uint8Array)
    return { $bytes: Buffer.from(value).toString("base64") };
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(jsonValue);
  if (typeof value === "object") {
    const object: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>))
      object[key] = jsonValue(item);
    return object;
  }
  return value as JsonValue;
};

const REDACTED = /^\{"\$redacted":"([0-9a-f]{64})"\}$/;

/**
 * The digest of an entry's changes: of the text itself, or the one a redaction kept, so a
 * disposed record's values can leave the journal without breaking the chain.
 */
const changesDigest = (changes: string): string =>
  REDACTED.exec(changes)?.[1] ?? sha256Hex(changes);

/** The digest of a salted entry's changes and reason together, or the one a redaction kept. */
const contentDigest = ({
  salt,
  changes,
  reason,
}: Pick<StoredEntry, "salt" | "changes" | "reason">): string =>
  (salt === "" && reason === null ? REDACTED.exec(changes)?.[1] : undefined) ??
  sha256Hex(`${String(salt)}\n${canonicalJson({ changes, reason })}`);

/** The salt of a new entry. */
export const newSalt = (): string => randomBytes(16).toString("hex");

/** The chain hash of an entry: the one before it and its fields with its content's digest. */
export const entryHash = (entry: Omit<StoredEntry, "hash">): string => {
  if (entry.salt !== null)
    return sha256Hex(
      `${entry.prev_hash}\n${canonicalJson({
        seq: entry.seq,
        at: entry.at,
        actor_user_id: entry.actor_user_id,
        actor_node_id: entry.actor_node_id,
        table_name: entry.table_name,
        row_id: entry.row_id,
        op: entry.op,
        version: entry.version,
        content: contentDigest(entry),
      })}`
    );
  return sha256Hex(
    `${entry.prev_hash}\n${canonicalJson({
      seq: entry.seq,
      at: entry.at,
      actor_user_id: entry.actor_user_id,
      actor_node_id: entry.actor_node_id,
      table_name: entry.table_name,
      row_id: entry.row_id,
      op: entry.op,
      version: entry.version,
      changes: changesDigest(entry.changes),
      reason: entry.reason,
    })}`
  );
};

/** The journal event a reseal is recorded by, and the row it names: the chain itself. */
export const RESEALED_EVENT = "data.journal_resealed";
const CHAIN_ROW = "chain-salt";

/**
 * Writes an earlier version's chain anew with salted digests; redacted entries get one nobody
 * can test a guess against. A chain that was broken stays broken at the same entry: an edited
 * one gets a hash no entry can have, a wrong link is kept.
 */
const reseal = (db: SqlConnection): number => {
  const page = db.prepare(
    "SELECT * FROM data_journal WHERE seq > ? ORDER BY seq LIMIT ?"
  );
  const update = db.prepare(
    "UPDATE data_journal SET changes = ?, prev_hash = ?, hash = ?, salt = ? WHERE seq = ?"
  );
  let before = GENESIS_HASH;
  let after = GENESIS_HASH;
  let count = 0;
  for (let from = 0; ;) {
    const rows = page.all(from, PAGE) as StoredEntry[];
    for (const { hash, ...row } of rows) {
      const salt = newSalt();
      const redacted = REDACTED.test(row.changes);
      const next = {
        ...row,
        ...(row.salt !== null
          ? {}
          : redacted
            ? {
                changes: `{"$redacted":"${sha256Hex(`${salt}\n${row.changes}`)}"}`,
                salt: "",
              }
            : { salt }),
        prev_hash: row.prev_hash === before ? after : row.prev_hash,
      };
      before = hash;
      after = entryHash(row) === hash ? entryHash(next) : GENESIS_HASH;
      update.run(next.changes, next.prev_hash, after, next.salt, row.seq);
      from = row.seq;
      count += 1;
    }
    if (rows.length < PAGE) return count;
  }
};

const toEntry = (row: StoredEntry): JournalEntry => ({
  seq: row.seq,
  at: row.at,
  actorUserId: row.actor_user_id,
  actorNodeId: row.actor_node_id,
  table: row.table_name,
  rowId: row.row_id,
  op: row.op,
  version: row.version,
  changes: JSON.parse(row.changes) as Record<string, JsonValue>,
  reason: row.reason,
  prevHash: row.prev_hash,
  hash: row.hash,
});

/**
 * The change journal (`data_journal`, data contract §9.2): the audit trail of who changed which
 * field of which row and when, each entry carrying the SHA-256 of the one before, so a removed
 * or edited entry breaks the chain and `verify` names where. One chain per file: approval
 * events and the audit screen use it too. Business history is not written here; it is the owner
 * package's ledger table (catalog Ç39). Each entry's hash covers a salted
 * digest of its changes and reason, so `redact` can take a disposed record's out and the chain
 * holds.
 */
export const createJournal = (
  db: SqlConnection,
  {
    now,
    nodeId,
    actor,
  }: { now: () => string; nodeId: string; actor: () => string | null }
): Journal => {
  const last = (): { seq: number; hash: string } =>
    (db
      .prepare("SELECT seq, hash FROM data_journal ORDER BY seq DESC LIMIT 1")
      .get() as { seq: number; hash: string } | undefined) ?? {
      seq: 0,
      hash: GENESIS_HASH,
    };

  const append: Journal["append"] = (input) => {
    const previous = last();
    const entry: Omit<StoredEntry, "hash"> = {
      seq: previous.seq + 1,
      at: input.at ?? now(),
      actor_user_id:
        input.actorUserId === undefined ? actor() : input.actorUserId,
      actor_node_id: input.actorNodeId ?? nodeId,
      table_name: input.table,
      row_id: input.rowId,
      op: input.op,
      version: input.version,
      changes: canonicalJson(
        jsonValue(input.changes) as Record<string, JsonValue>
      ),
      reason: input.reason ?? null,
      prev_hash: previous.hash,
      salt: newSalt(),
    };
    const stored: StoredEntry = { ...entry, hash: entryHash(entry) };
    db.prepare(
      `INSERT INTO data_journal (seq, at, actor_user_id, actor_node_id, table_name, row_id, op, version, changes, reason, prev_hash, hash, salt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      stored.seq,
      stored.at,
      stored.actor_user_id,
      stored.actor_node_id,
      stored.table_name,
      stored.row_id,
      stored.op,
      stored.version,
      stored.changes,
      stored.reason,
      stored.prev_hash,
      stored.hash,
      stored.salt
    );
    return toEntry(stored);
  };

  return {
    append,
    event: ({ type, table, rowId, data = {}, reason = null }) => {
      if (typeof type !== "string" || type === "")
        throw new TypeError("journal.event: name the event type");
      return append({
        table,
        rowId,
        op: "event",
        version: null,
        changes: { event: type, ...data },
        reason,
      });
    },
    read: ({ after = 0, table, rowId, limit = 500 } = {}) => {
      const conditions = ["seq > ?"];
      const params: SqlValue[] = [after];
      if (table !== undefined) {
        conditions.push("table_name = ?");
        params.push(table);
      }
      if (rowId !== undefined) {
        conditions.push("row_id = ?");
        params.push(rowId);
      }
      params.push(limit);
      return (
        db
          .prepare(
            `SELECT * FROM data_journal WHERE ${conditions.join(" AND ")} ORDER BY seq LIMIT ?`
          )
          .all(...params) as StoredEntry[]
      ).map(toEntry);
    },
    changedRows: ({ after, upTo = Number.MAX_SAFE_INTEGER }) =>
      (
        db
          .prepare(
            `SELECT table_name, row_id, MAX(seq) AS seq FROM data_journal
              WHERE seq > ? AND seq <= ? AND op <> 'event'
              GROUP BY table_name, row_id ORDER BY seq`
          )
          .all(after, upTo) as {
          table_name: string;
          row_id: string;
          seq: number;
        }[]
      ).map((row) => ({
        table: row.table_name,
        rowId: row.row_id,
        seq: row.seq,
      })),
    lastSeq: () => last().seq,
    redact: (table, rowId) => {
      const read = (): StoredEntry[] =>
        db
          .prepare(
            "SELECT * FROM data_journal WHERE table_name = ? AND row_id = ? ORDER BY seq"
          )
          .all(table, rowId) as StoredEntry[];
      let rows = read();
      if (rows.some((row) => row.salt === null)) {
        const count = reseal(db);
        append({
          table: "data_journal",
          rowId: CHAIN_ROW,
          op: "event",
          version: null,
          changes: { event: RESEALED_EVENT, count },
          actorUserId: null,
        });
        rows = read();
      }
      const update = db.prepare(
        "UPDATE data_journal SET changes = ?, reason = NULL, salt = '' WHERE seq = ?"
      );
      const open = rows.filter((row) => row.salt !== "");
      for (const row of open)
        update.run(`{"$redacted":"${contentDigest(row)}"}`, row.seq);
      return open.length;
    },
    verify: () => {
      let previousHash = GENESIS_HASH;
      let count = 0;
      let after = 0;
      for (;;) {
        const page = db
          .prepare(
            "SELECT * FROM data_journal WHERE seq > ? ORDER BY seq LIMIT ?"
          )
          .all(after, PAGE) as StoredEntry[];
        for (const row of page) {
          if (row.prev_hash !== previousHash)
            return { ok: false, seq: row.seq, problem: "link" };
          const { hash, ...rest } = row;
          if (entryHash(rest) !== hash)
            return { ok: false, seq: row.seq, problem: "hash" };
          previousHash = hash;
          count += 1;
          after = row.seq;
        }
        if (page.length < PAGE)
          return { ok: true, count, lastHash: previousHash };
      }
    },
  };
};
