import type { TableDefinition } from "../tables/define-table";

/** A row as SQLite returns it: column name to value. */
export type Row = Readonly<Record<string, unknown>>;

/** One side of a merge: its row and the node that wrote it. */
export type MergeSide = { row: Row; node: string };

/** A value that lost a merge (data contract §11.5: written to `sync_conflict`, shown to the user). */
export type MergeConflict = {
  field: string;
  kept: unknown;
  lost: unknown;
  keptNode: string;
  lostNode: string;
};

/** What `mergeRows` decided. */
export type MergeResult = {
  /**
   * `same` (nothing to do), `incoming` (only the source changed: its row is written), `local`
   * (only this side changed: kept), `merged` (both changed: a new row, version above both).
   */
  outcome: "same" | "incoming" | "local" | "merged";
  row: Row;
  conflicts: readonly MergeConflict[];
};

/** Options of `mergeRows`. */
export type MergeRowsOptions = {
  table: TableDefinition;
  /** The common ancestor: the row as it was when the two last merged; null when never. */
  base: Row | null;
  local: MergeSide;
  incoming: MergeSide;
  /** The merge's instant, the merged row's `updated_at`. */
  mergedAt: string;
};

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a instanceof Uint8Array && b instanceof Uint8Array)
    return a.length === b.length && a.every((byte, index) => byte === b[index]);
  // A missing column and NULL are the same value.
  return Object.is(a ?? null, b ?? null);
};

// What a merge never compares: the identity and lock columns, the search text (rebuilt from the
// merged fields) and local columns (each node keeps its own).
const SKIPPED: ReadonlySet<string> = new Set([
  "id",
  "version",
  "created_at",
  "updated_at",
  "search",
]);

/** The columns a merge compares: the table's own columns but local ones, and `deleted_at`. */
const mergedColumns = (table: TableDefinition): string[] => [
  ...Object.keys(table.columns).filter(
    (name) => !SKIPPED.has(name) && table.columns[name]?.local !== true
  ),
  "deleted_at",
];

const changedSince = (
  row: Row,
  base: Row | null,
  columns: readonly string[]
): boolean =>
  base === null ||
  columns.some((column) => !sameValue(row[column], base[column]));

/** Whether `a` wins a tie on the same field: the later `updated_at`, then the larger node id. */
const wins = (a: MergeSide, b: MergeSide): boolean => {
  const at = String(a.row.updated_at ?? "");
  const other = String(b.row.updated_at ?? "");
  return at !== other ? at > other : a.node > b.node;
};

/**
 * The three-way merge of a `main` or draft `document` row changed on two nodes (data contract
 * §11.5). Against the common ancestor `base`, a field changed on one side only is taken from
 * that side; a field both sides changed to different values goes to the later `updated_at`
 * (then the larger node id) and the losing value is returned as a conflict. A soft delete wins
 * over a change; the change is returned as a conflict on `deleted_at`. The merged row's
 * `version` is one above both sides and its `updated_at` is `mergedAt`; local columns keep this
 * node's values; `search` is left for the store to rebuild. Nothing is ever dropped silently.
 */
export const mergeRows = ({
  table,
  base,
  local,
  incoming,
  mergedAt,
}: MergeRowsOptions): MergeResult => {
  if (table.behaviour !== "main" && table.behaviour !== "document")
    throw new TypeError(
      `mergeRows: ${table.name} is not a table whose rows change (use compareLedgerRows)`
    );
  if (local.row.id !== incoming.row.id)
    throw new TypeError("mergeRows: the two rows are not the same record");
  const columns = mergedColumns(table);
  const localChanged = changedSince(local.row, base, columns);
  const incomingChanged = changedSince(incoming.row, base, columns);
  const differ = columns.some(
    (column) => !sameValue(local.row[column], incoming.row[column])
  );
  if (!differ) return { outcome: "same", row: local.row, conflicts: [] };
  if (base !== null && !localChanged) {
    const row: Record<string, unknown> = { ...incoming.row };
    for (const column of table.localColumns)
      row[column] = local.row[column] ?? null;
    return { outcome: "incoming", row, conflicts: [] };
  }
  if (base !== null && !incomingChanged)
    return { outcome: "local", row: local.row, conflicts: [] };

  const row: Record<string, unknown> = { ...local.row };
  const conflicts: MergeConflict[] = [];
  const incomingWins = wins(incoming, local);
  for (const column of columns) {
    if (column === "deleted_at") continue;
    const mine = local.row[column] ?? null;
    const theirs = incoming.row[column] ?? null;
    if (sameValue(mine, theirs)) continue;
    const before = base === null ? undefined : (base[column] ?? null);
    if (base !== null && sameValue(mine, before)) row[column] = theirs;
    else if (base !== null && sameValue(theirs, before)) row[column] = mine;
    else {
      const [winner, loser] = incomingWins
        ? [incoming, local]
        : [local, incoming];
      const [kept, lost] = incomingWins ? [theirs, mine] : [mine, theirs];
      row[column] = kept;
      conflicts.push({
        field: column,
        kept,
        lost,
        keptNode: winner.node,
        lostNode: loser.node,
      });
    }
  }

  const mineDeleted = (local.row.deleted_at ?? null) as string | null;
  const theirsDeleted = (incoming.row.deleted_at ?? null) as string | null;
  if (mineDeleted !== null || theirsDeleted !== null) {
    const deletedAt =
      mineDeleted !== null && theirsDeleted !== null
        ? mineDeleted < theirsDeleted
          ? mineDeleted
          : theirsDeleted
        : (mineDeleted ?? theirsDeleted);
    row.deleted_at = deletedAt;
    if ((mineDeleted === null) !== (theirsDeleted === null)) {
      const [deleter, changer] =
        mineDeleted !== null ? [local, incoming] : [incoming, local];
      conflicts.push({
        field: "deleted_at",
        kept: deletedAt,
        lost: null,
        keptNode: deleter.node,
        lostNode: changer.node,
      });
    }
  } else row.deleted_at = null;

  row.version =
    Math.max(Number(local.row.version), Number(incoming.row.version)) + 1;
  row.updated_at = mergedAt;
  return { outcome: "merged", row, conflicts };
};

/** What `compareLedgerRows` found. */
export type LedgerComparison =
  /** The same row: nothing to do. */
  | { outcome: "same" }
  /** The same content; bond columns that differ, with the value that wins (`row`). */
  | { outcome: "links"; row: Row; conflicts: readonly MergeConflict[] }
  /** Different content under one id: an integrity error, the package is refused. */
  | { outcome: "differs"; fields: readonly string[] };

/**
 * A ledger row (or a final document) that arrives with an id already here (data contract
 * §11.5): content compared without the bond columns, `version` and `updated_at`. The same
 * content is `same` or, when a bond column (`reversed_by`) differs, `links` with the winning
 * value (the later `updated_at`, then the larger node id); two different non-empty bonds (a
 * double reversal) also come back as a conflict for the user to settle. The row's `version` is
 * the larger of the two, and one past the local row's when the local bond changes (§2.1: a
 * bond written is a write); its `updated_at` is the winning side's. Different content is
 * `differs`: a ledger row never changes.
 */
export const compareLedgerRows = (
  table: TableDefinition,
  local: MergeSide,
  incoming: MergeSide
): LedgerComparison => {
  const links = new Set(table.linkColumns);
  const content = Object.keys(table.columns).filter(
    (name) =>
      !links.has(name) &&
      table.columns[name]?.local !== true &&
      name !== "search"
  );
  const differing = [...content, "deleted_at", "created_at"].filter(
    (column) => !sameValue(local.row[column], incoming.row[column])
  );
  if (differing.length > 0) return { outcome: "differs", fields: differing };
  const changedLinks = table.linkColumns.filter(
    (column) => !sameValue(local.row[column], incoming.row[column])
  );
  if (changedLinks.length === 0) return { outcome: "same" };
  const incomingWins = wins(incoming, local);
  const row: Record<string, unknown> = { ...local.row };
  const conflicts: MergeConflict[] = [];
  for (const column of changedLinks) {
    const mine = local.row[column] ?? null;
    const theirs = incoming.row[column] ?? null;
    if (mine === null || theirs === null) {
      row[column] = mine ?? theirs;
      continue;
    }
    const [winner, loser] = incomingWins
      ? [incoming, local]
      : [local, incoming];
    row[column] = winner.row[column];
    conflicts.push({
      field: column,
      kept: winner.row[column],
      lost: loser.row[column],
      keptNode: winner.node,
      lostNode: loser.node,
    });
  }
  const [newer] = incomingWins ? [incoming] : [local];
  // Writing a bond counts as a write (§2.1): a row whose bond changes here is past both sides.
  const localVersion = Number(local.row.version);
  const changesLocal = changedLinks.some(
    (column) => !sameValue(local.row[column], row[column])
  );
  row.version = Math.max(
    changesLocal ? localVersion + 1 : localVersion,
    Number(incoming.row.version)
  );
  row.updated_at = newer.row.updated_at;
  return { outcome: "links", row, conflicts };
};
