import type { SqlConnection, Transaction } from "./connection";
import type { Journal } from "./journal";
import { entryHash, GENESIS_HASH, type StoredEntry } from "./journal-entry";

/** The journal event a relink is recorded by (`relinkSampleRemoval`). */
export const RELINKED_EVENT = "data.journal_relinked";
/** The row the relink event names: the chain itself. */
const CHAIN_ROW = "chain";

/**
 * Relinks a journal an earlier sample removal broke. Before data 2.6 a sample load could mark
 * the journal entries it wrote as sample rows, and the removal deleted them, each recorded by a
 * later `purge` entry of `data_journal`; the entry after such a gap still names a removed entry's
 * hash. When every gap of the chain is entries those purges name and every entry left still
 * hashes to itself, each link from the first gap is written anew and a `data.journal_relinked`
 * event records it: the first relinked seq, how many entries the gaps held and the chain's last
 * hash before. Anything else (an edited entry, a gap no purge names) is left as it is, for
 * `verify` to report. Runs once when a file opens (`createDataContext`): a file without such
 * purges, or relinked already, costs two indexed lookups. Answers whether it relinked.
 */
export const relinkSampleRemoval = (
  db: SqlConnection,
  journal: () => Journal,
  transaction: Transaction
): boolean => {
  const found = (sql: string, ...params: string[]): boolean =>
    db.prepare(sql).get(...params) !== undefined;
  if (
    !found(
      "SELECT 1 AS found FROM data_journal WHERE table_name = 'data_journal' AND op = 'purge' LIMIT 1"
    ) ||
    found(
      "SELECT 1 AS found FROM data_journal WHERE table_name = 'data_journal' AND row_id = ? AND op = 'event' LIMIT 1",
      CHAIN_ROW
    )
  )
    return false;
  const removed = new Set(
    (
      db
        .prepare(
          "SELECT row_id FROM data_journal WHERE table_name = 'data_journal' AND op = 'purge'"
        )
        .all() as { row_id: string }[]
    ).map((row) => Number(row.row_id))
  );
  const rows = db
    .prepare("SELECT * FROM data_journal ORDER BY seq")
    .all() as StoredEntry[];
  const links: { seq: number; prevHash: string; hash: string }[] = [];
  let stored = { seq: 0, hash: GENESIS_HASH };
  let relinked = GENESIS_HASH;
  let gaps = 0;
  for (const row of rows) {
    const { hash, ...rest } = row;
    if (entryHash(rest) !== hash) return false;
    if (row.prev_hash !== stored.hash) {
      if (row.seq === stored.seq + 1) return false;
      for (let seq = stored.seq + 1; seq < row.seq; seq += 1)
        if (!removed.has(seq)) return false;
      gaps += row.seq - stored.seq - 1;
    }
    if (gaps > 0) {
      const next = entryHash({ ...rest, prev_hash: relinked });
      links.push({ seq: row.seq, prevHash: relinked, hash: next });
      relinked = next;
    } else relinked = hash;
    stored = { seq: row.seq, hash };
  }
  if (links.length === 0) return false;
  transaction(() => {
    const update = db.prepare(
      "UPDATE data_journal SET prev_hash = ?, hash = ? WHERE seq = ?"
    );
    for (const link of links) update.run(link.prevHash, link.hash, link.seq);
    journal().event({
      type: RELINKED_EVENT,
      table: "data_journal",
      rowId: CHAIN_ROW,
      data: {
        from: (links[0] as { seq: number }).seq,
        removed: gaps,
        lastHash: stored.hash,
      },
    });
  });
  return true;
};
