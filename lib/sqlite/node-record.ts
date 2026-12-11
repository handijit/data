import { newId } from "@handijitcom/data";

import type { SqlConnection } from "./connection";

/** How this installation came to be (data contract §6.2, §12.3). */
export type NodeOrigin = "new" | "restored" | "moved" | "branch_copy";

/** This installation's row in `data_node`. */
export type NodeRecord = {
  nodeId: string;
  createdAt: string;
  origin: NodeOrigin;
  /** The digest of the backup manifest a restore came from; null otherwise. */
  restoredFromBackup: string | null;
  /** Put before every number this node gives (`A` → `AC00001`); empty for none. */
  numberPrefix: string;
};

type StoredNode = {
  node_id: string;
  created_at: string;
  origin: NodeOrigin;
  restored_from_backup: string | null;
  number_prefix: string;
};

const ORIGINS: ReadonlySet<string> = new Set<NodeOrigin>([
  "new",
  "restored",
  "moved",
  "branch_copy",
]);
const NUMBER_PREFIX = /^[A-Z0-9]{0,4}$/;

/** This installation's node, or null in a file that has none yet. */
export const readNode = (db: SqlConnection): NodeRecord | null => {
  const row = db.prepare("SELECT * FROM data_node LIMIT 1").get() as
    StoredNode | undefined;
  return row === undefined
    ? null
    : {
        nodeId: row.node_id,
        createdAt: row.created_at,
        origin: row.origin,
        restoredFromBackup: row.restored_from_backup,
        numberPrefix: row.number_prefix,
      };
};

/**
 * Gives the file a new node id (data contract §12.3): a new company file, a restore of a paired
 * file, a branch copy. The old row goes: there is one node per file. The sync package clears
 * its own pairing state; this only renews the identity.
 */
export const renewNode = (
  db: SqlConnection,
  {
    origin,
    restoredFromBackup = null,
    now,
    numberPrefix,
  }: {
    origin: NodeOrigin;
    restoredFromBackup?: string | null;
    now: () => string;
    numberPrefix?: string;
  }
): NodeRecord => {
  if (!ORIGINS.has(origin))
    throw new TypeError(`renewNode: unknown origin ${JSON.stringify(origin)}`);
  const prefix = numberPrefix ?? readNode(db)?.numberPrefix ?? "";
  if (!NUMBER_PREFIX.test(prefix))
    throw new TypeError(
      "renewNode: numberPrefix is up to 4 capital letters or digits"
    );
  const record: NodeRecord = {
    nodeId: newId(),
    createdAt: now(),
    origin,
    restoredFromBackup,
    numberPrefix: prefix,
  };
  db.exec("DELETE FROM data_node");
  db.prepare(
    "INSERT INTO data_node (node_id, created_at, origin, restored_from_backup, number_prefix) VALUES (?, ?, ?, ?, ?)"
  ).run(
    record.nodeId,
    record.createdAt,
    record.origin,
    record.restoredFromBackup,
    record.numberPrefix
  );
  return record;
};

/** This installation's node, made (`origin: "new"`) when the file has none. */
export const ensureNode = (db: SqlConnection, now: () => string): NodeRecord =>
  readNode(db) ?? renewNode(db, { origin: "new", now });

/**
 * Sets the prefix this node puts before the numbers it gives (data contract §11.5: series are
 * per node, so two branches never give one number). Up to 4 capital letters or digits.
 */
export const setNumberPrefix = (db: SqlConnection, prefix: string): void => {
  if (typeof prefix !== "string" || !NUMBER_PREFIX.test(prefix))
    throw new TypeError(
      "setNumberPrefix: the prefix is up to 4 capital letters or digits"
    );
  db.prepare("UPDATE data_node SET number_prefix = ?").run(prefix);
};
