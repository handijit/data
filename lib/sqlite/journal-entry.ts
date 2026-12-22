import { randomBytes } from "node:crypto";

import { canonicalJson } from "@handijitcom/data";

import { sha256Hex } from "./hash";

/** What happened to a row (data contract §9.2); `event` is an audit event (`approval.decided`,
 * `view`). */
export type JournalOp =
  "insert" | "update" | "delete" | "restore" | "purge" | "event";

/** The hash before the first entry. */
export const GENESIS_HASH = "0".repeat(64);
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

/** What a redaction leaves of an entry's changes. */
export const REDACTED = /^\{"\$redacted":"([0-9a-f]{64})"\}$/;

/**
 * The digest of an entry's changes: of the text itself, or the one a redaction kept, so a
 * disposed record's values can leave the journal without breaking the chain.
 */
const changesDigest = (changes: string): string =>
  REDACTED.exec(changes)?.[1] ?? sha256Hex(changes);

/** The digest of a salted entry's changes and reason together, or the one a redaction kept. */
export const contentDigest = ({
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
