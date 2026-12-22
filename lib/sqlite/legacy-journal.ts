import { canonicalJson, toInstant } from "@handijitcom/data";
import type { JsonValue } from "@handijitcom/data";

import type { SqlConnection } from "./connection";
import { identifier } from "./connection";
import type { DataContext } from "./context";
import { jsonValue } from "./journal";
import {
  entryHash,
  GENESIS_HASH,
  newSalt,
  type StoredEntry,
} from "./journal-entry";
import type { LegacyTime } from "./legacy-id";
import { toTime } from "./legacy-id";

/** One row of a 1.x `audit_log`. */
export type LegacyAuditRow = {
  /** The row's integer id: the events are written in this order. */
  id: number;
  /** When it happened (1.x epoch milliseconds). */
  at: LegacyTime;
  /** The 1.x entity (`product`, `document`). */
  entity: string;
  /** The entity's integer id; null when the entry names none. */
  entityId: number | null;
  /** What happened (`create`, `approve`): the event is `<eventPrefix>.<action>`. */
  action: string;
  summary?: string | null;
  /** The 1.x user's integer id; null while users were off. */
  userId?: number | null;
  /** The phone or hand terminal's integer id (1.x v8); null for the computer. */
  deviceId?: number | null;
};

/** Options of `importLegacyJournal`. */
export type ImportLegacyJournalOptions = {
  /**
   * The rows in old id order, or the 1.x table to read them from page by page (`{ table:
   * "audit_log" }`, optionally `pageSize`, default 1 000): constant memory at any size.
   */
  rows: Iterable<LegacyAuditRow> | { table: string; pageSize?: number };
  /** The events' name before the action (`stock.audit`). */
  eventPrefix: string;
  /** The user id an old user id became (`legacyIdOf(db, "app_user", id)`); null for none. */
  actorOf: (userId: number | null, row: LegacyAuditRow) => string | null;
  /** The device id an old device id became; kept in the event as `device_id`. */
  deviceOf: (deviceId: number | null, row: LegacyAuditRow) => string | null;
  /**
   * The table and row the event is about. Default the 1.x entity's name and its id from
   * `data_legacy_map` (`""` when the entry names none or the row was never mapped).
   */
  targetOf?: (row: LegacyAuditRow) => { table: string; rowId: string };
};

/** What `importLegacyJournal` did. */
export type LegacyJournalReport = {
  /** The events written from the 1.x log. */
  count: number;
  /** Of them, those whose instant was moved forward to keep the journal's instants increasing. */
  pushed: number;
  /** The entries the journal held before, chained again after the 1.x events. */
  rechained: number;
  /** The chain's last hash, as `journal.verify()` found it. */
  lastHash: string;
};

const PAGE = 1000;

type AuditRecord = {
  id: number;
  at: number;
  entity: string;
  entity_id: number | null;
  action: string;
  summary: string | null;
  user_id: number | null;
  device_id: number | null;
};

/** The rows of a 1.x audit table, page by page in id order (v5 added users, v8 devices). */
function* auditPages(
  db: SqlConnection,
  table: string,
  pageSize: number
): Generator<LegacyAuditRow> {
  const name = identifier(table, "table name");
  if (!Number.isSafeInteger(pageSize) || pageSize < 1)
    throw new TypeError("importLegacyJournal: pageSize is a positive integer");
  const columns = new Set(
    (db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[]).map(
      (column) => column.name
    )
  );
  const optional = (column: string): string =>
    columns.has(column) ? column : `NULL AS ${column}`;
  const page = db.prepare(
    `SELECT id, at, entity, entity_id, action, ${optional("summary")}, ${optional("user_id")}, ${optional("device_id")}
       FROM ${name} WHERE id > ? ORDER BY id LIMIT ?`
  );
  let after = Number.MIN_SAFE_INTEGER;
  for (;;) {
    const rows = page.all(after, pageSize) as AuditRecord[];
    for (const row of rows)
      yield {
        id: row.id,
        at: row.at,
        entity: row.entity,
        entityId: row.entity_id,
        action: row.action,
        summary: row.summary,
        userId: row.user_id,
        deviceId: row.device_id,
      };
    if (rows.length < pageSize) return;
    after = (rows[rows.length - 1] as AuditRecord).id;
  }
}

const INSERT = `INSERT INTO data_journal (seq, at, actor_user_id, actor_node_id, table_name, row_id, op, version, changes, reason, prev_hash, hash, salt)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/**
 * Brings a 1.x `audit_log` into the change journal (data contract §10.2): each row, in old id
 * order, becomes an event `<eventPrefix>.<action>` (`stock.audit.approve`) by the user and on the
 * device they map to, with the 1.x facts in the event (`legacy_id`, `legacy_at` the original
 * instant, `legacy_entity`, `legacy_entity_id`, `summary`, `device_id`). The journal's instants
 * only grow: an entry at or before the one ahead of it is moved 1 ms after it (`pushed`), the
 * original staying in `legacy_at`. The 1.x events open the chain from its first hash; entries
 * the journal already held follow them, numbered and chained again (an instant behind the last
 * 1.x event is moved forward the same way). Reads page by page and writes through one prepared
 * statement; ends with `journal.verify()`, and a chain that does not verify undoes it all.
 * Runs in the context's transaction. Make the data context after it when the 1.x clock may
 * have run ahead: a context's clock starts from the journal's last instant when it is made.
 */
export const importLegacyJournal = (
  context: DataContext,
  options: ImportLegacyJournalOptions
): LegacyJournalReport => {
  const { eventPrefix, actorOf, deviceOf, targetOf } = options;
  if (typeof eventPrefix !== "string" || eventPrefix === "")
    throw new TypeError("importLegacyJournal: name the eventPrefix");
  const { db } = context;
  const rows =
    Symbol.iterator in options.rows
      ? options.rows
      : auditPages(db, options.rows.table, options.rows.pageSize ?? PAGE);
  const mapped = db.prepare(
    "SELECT new_id FROM data_legacy_map WHERE table_name = ? AND old_id = ?"
  );
  const defaultTarget = (row: LegacyAuditRow) => ({
    table: row.entity,
    rowId:
      row.entityId === null
        ? ""
        : ((
            mapped.get(row.entity, row.entityId) as
              { new_id: string } | undefined
          )?.new_id ?? ""),
  });
  const target = targetOf ?? defaultTarget;

  return context.transaction(() => {
    const held = (
      db.prepare("SELECT COUNT(*) AS n FROM data_journal").get() as {
        n: number;
      }
    ).n;
    // What the journal held steps aside (negative seqs) and follows the 1.x log.
    if (held > 0) db.exec("UPDATE data_journal SET seq = -seq");
    const insert = db.prepare(INSERT);
    let seq = 0;
    let previousHash = GENESIS_HASH;
    let lastTime = -Infinity;
    let lastId = -Infinity;
    let pushed = 0;
    const nextTime = (time: number): number => {
      lastTime = Math.max(time, lastTime + 1);
      return lastTime;
    };

    for (const row of rows) {
      if (!Number.isSafeInteger(row.id) || row.id <= lastId)
        throw new TypeError(
          `importLegacyJournal: the rows come in increasing old id order; ${String(row.id)} follows ${String(lastId)}`
        );
      if (typeof row.action !== "string" || row.action === "")
        throw new TypeError(
          `importLegacyJournal: audit_log #${String(row.id)} has no action`
        );
      lastId = row.id;
      const original = toTime(
        row.at,
        `importLegacyJournal: audit_log #${String(row.id)} at`
      );
      const { table, rowId } = target(row);
      const time = nextTime(original);
      if (time !== original) pushed += 1;
      seq += 1;
      const entry: Omit<StoredEntry, "hash"> = {
        seq,
        at: toInstant(time),
        actor_user_id: actorOf(row.userId ?? null, row),
        actor_node_id: context.nodeId,
        table_name: table,
        row_id: rowId,
        op: "event",
        version: null,
        changes: canonicalJson(
          jsonValue({
            event: `${eventPrefix}.${row.action}`,
            legacy_id: row.id,
            legacy_at: toInstant(original),
            legacy_entity: row.entity,
            legacy_entity_id: row.entityId,
            summary: row.summary ?? "",
            device_id: deviceOf(row.deviceId ?? null, row),
          }) as Record<string, JsonValue>
        ),
        reason: null,
        prev_hash: previousHash,
        salt: newSalt(),
      };
      previousHash = entryHash(entry);
      insert.run(
        entry.seq,
        entry.at,
        entry.actor_user_id,
        entry.actor_node_id,
        entry.table_name,
        entry.row_id,
        entry.op,
        entry.version,
        entry.changes,
        entry.reason,
        entry.prev_hash,
        previousHash,
        entry.salt
      );
    }
    const count = seq;

    if (held > 0) {
      // -1, -2, … are the entries in their old order; each leaves the negative range as it is
      // chained, so the next page starts where this one stopped.
      const page = db.prepare(
        "SELECT * FROM data_journal WHERE seq < 0 ORDER BY seq DESC LIMIT ?"
      );
      const move = db.prepare(
        "UPDATE data_journal SET seq = ?, at = ?, prev_hash = ?, hash = ? WHERE seq = ?"
      );
      for (;;) {
        const entries = page.all(PAGE) as StoredEntry[];
        if (entries.length === 0) break;
        for (const stored of entries) {
          seq += 1;
          const entry: Omit<StoredEntry, "hash"> = {
            seq,
            at: toInstant(nextTime(Date.parse(stored.at))),
            actor_user_id: stored.actor_user_id,
            actor_node_id: stored.actor_node_id,
            table_name: stored.table_name,
            row_id: stored.row_id,
            op: stored.op,
            version: stored.version,
            changes: stored.changes,
            reason: stored.reason,
            prev_hash: previousHash,
            salt: stored.salt,
          };
          previousHash = entryHash(entry);
          move.run(
            entry.seq,
            entry.at,
            entry.prev_hash,
            previousHash,
            stored.seq
          );
        }
      }
    }

    const verification = context.journal.verify();
    if (!verification.ok)
      throw new Error(
        `importLegacyJournal: the chain does not verify at entry ${String(verification.seq)} (${verification.problem})`
      );
    return { count, pushed, rechained: held, lastHash: verification.lastHash };
  });
};
