import { createHash } from "node:crypto";
import { brotliCompressSync, brotliDecompressSync, constants } from "node:zlib";

import type { SqlConnection, SqlValue, Transaction } from "./connection";
import { hasTable } from "./connection";
import {
  contentDigest,
  entryHash,
  GENESIS_HASH,
  type StoredEntry,
} from "./journal-entry";

/**
 * Old journal entries in compressed blocks (`data_journal_pack`): an entry takes about a tenth of
 * its row there. A block is `BLOCK` entries that follow each other, column by column. It keeps
 * every field but the two hashes, which follow from the others and the hash the block starts
 * with; the hash it ends with is kept, so an edited, removed or added entry still breaks the
 * chain. A block is written once; only a redaction (KVKK) writes it again.
 */
const BLOCK = 1000;
/** Bits of a block's row filter for each row, and how many of them a row sets: about 1 % false. */
const FILTER_BITS = 10;
const FILTER_HASHES = 7;

/**
 * Made with the first block and by nothing else: a file that is never packed (every plain one) stays
 * as an earlier version knows it.
 */
const TABLE = `
CREATE TABLE IF NOT EXISTS data_journal_pack (
  from_seq INTEGER PRIMARY KEY,
  to_seq INTEGER NOT NULL,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  start_hash TEXT NOT NULL,
  end_hash TEXT NOT NULL,
  tables TEXT NOT NULL,
  purges INTEGER NOT NULL,
  row_filter BLOB NOT NULL,
  body BLOB NOT NULL
)`;

const COLUMNS = [
  "at",
  "actor_user_id",
  "actor_node_id",
  "table_name",
  "row_id",
  "op",
  "version",
  "changes",
  "reason",
  "salt",
] as const;
type PackedEntry = Omit<StoredEntry, "hash" | "prev_hash">;

type Pack = {
  from_seq: number;
  to_seq: number;
  start_hash: string;
  end_hash: string;
  row_filter: Uint8Array;
  body: Uint8Array;
};

const encode = (entries: readonly PackedEntry[]): Uint8Array =>
  brotliCompressSync(
    JSON.stringify(
      COLUMNS.map((column) => entries.map((entry) => entry[column]))
    ),
    {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 9,
        [constants.BROTLI_PARAM_LGWIN]: constants.BROTLI_MAX_WINDOW_BITS,
      },
    }
  );

const decode = ({ body, from_seq: from }: Pack): PackedEntry[] => {
  const columns = JSON.parse(
    brotliDecompressSync(body).toString("utf8")
  ) as unknown[][];
  return (columns[0] as unknown[]).map(
    (_, index) =>
      ({
        seq: from + index,
        ...Object.fromEntries(
          COLUMNS.map((column, place) => [column, columns[place]?.[index]])
        ),
      }) as PackedEntry
  );
};

/** The entries with the hashes they had as rows. */
const chained = (
  pack: Pack,
  entries: readonly PackedEntry[]
): StoredEntry[] => {
  let previous = pack.start_hash;
  return entries.map((entry) => {
    const linked = { ...entry, prev_hash: previous };
    previous = entryHash(linked);
    return { ...linked, hash: previous };
  });
};

const placesOf = (rowId: string, bits: number): number[] => {
  const hash = createHash("sha256").update(rowId, "utf8").digest();
  const start = hash.readUInt32LE(0);
  const step = hash.readUInt32LE(4);
  return Array.from(
    { length: FILTER_HASHES },
    (_, index) => (start + index * step) % bits
  );
};

/** A Bloom filter: which rows a block may be about, so one row's history opens few blocks. */
const filterOf = (rowIds: ReadonlySet<string>): Uint8Array => {
  const filter = new Uint8Array(Math.ceil((rowIds.size * FILTER_BITS) / 8));
  for (const rowId of rowIds)
    for (const place of placesOf(rowId, filter.length * 8))
      filter[place >> 3] = (filter[place >> 3] as number) | (1 << (place & 7));
  return filter;
};
const mayHold = (filter: Uint8Array, rowId: string): boolean =>
  placesOf(rowId, filter.length * 8).every(
    (place) => ((filter[place >> 3] as number) & (1 << (place & 7))) !== 0
  );

/** Whether the file has blocks. */
export const isPacked = (db: SqlConnection): boolean =>
  hasTable(db, "data_journal_pack");

/** The blocks a question may find something in, in order. */
const packsOf = function* (
  db: SqlConnection,
  { after = 0, upTo, since, table, rowId, op }: PackedQuery
): Generator<Pack> {
  if (!isPacked(db)) return;
  const conditions = ["to_seq > ?"];
  const params: SqlValue[] = [];
  const add = (condition: string, value: SqlValue | undefined): void => {
    if (value === undefined) return;
    conditions.push(condition);
    params.push(value);
  };
  add("from_seq <= ?", upTo);
  add("last_at >= ?", since);
  add("EXISTS (SELECT 1 FROM json_each(tables) WHERE value = ?)", table);
  if (op === "purge") conditions.push("purges > 0");
  const next = db.prepare(
    `SELECT from_seq, to_seq, start_hash, end_hash, row_filter, body FROM data_journal_pack
      WHERE ${conditions.join(" AND ")} ORDER BY from_seq LIMIT 1`
  );
  // One at a time: all of them together may be a large part of the file.
  for (let from = after; ;) {
    const pack = next.get(from, ...params) as Pack | undefined;
    if (pack === undefined) return;
    if (rowId === undefined || mayHold(pack.row_filter, rowId)) yield pack;
    from = pack.to_seq;
  }
};

/** What to find among the packed entries; every part narrows. */
export type PackedQuery = {
  /** After this seq. */
  after?: number | undefined;
  upTo?: number | undefined;
  /** From this instant on. */
  since?: string | undefined;
  table?: string | undefined;
  rowId?: string | undefined;
  op?: "purge" | undefined;
};

/** The packed entries that fit, in order and as they were as rows. */
export const packedEntries = function* (
  db: SqlConnection,
  query: PackedQuery = {}
): Generator<StoredEntry> {
  const { after = 0, upTo = Infinity, since = "", table, rowId, op } = query;
  for (const pack of packsOf(db, query))
    for (const entry of chained(pack, decode(pack)))
      if (
        entry.seq > after &&
        entry.seq <= upTo &&
        entry.at >= since &&
        (table === undefined || entry.table_name === table) &&
        (rowId === undefined || entry.row_id === rowId) &&
        (op === undefined || entry.op === op)
      )
        yield entry;
};

/** Takes the values and reasons of a row's packed entries out (`Journal.redact`). */
export const redactPacked = (
  db: SqlConnection,
  table: string,
  rowId: string
): number => {
  let count = 0;
  for (const pack of packsOf(db, { table, rowId })) {
    const before = count;
    const entries = decode(pack).map((entry) => {
      if (
        entry.table_name !== table ||
        entry.row_id !== rowId ||
        entry.salt === ""
      )
        return entry;
      count += 1;
      return {
        ...entry,
        changes: `{"$redacted":"${contentDigest(entry)}"}`,
        reason: null,
        salt: "",
      };
    });
    if (count > before)
      db.prepare(
        "UPDATE data_journal_pack SET body = ? WHERE from_seq = ?"
      ).run(encode(entries), pack.from_seq);
  }
  return count;
};

/** What `verifyPacks` found: where the chain stands after the blocks, or the first broken one. */
type PacksVerification =
  | { ok: true; count: number; lastSeq: number; lastHash: string }
  | { ok: false; seq: number; problem: "hash" | "link" };

const endOf = (
  pack: Pack
): { hash: string | undefined; count: number } | null => {
  try {
    const entries = chained(pack, decode(pack));
    return { hash: entries.at(-1)?.hash, count: entries.length };
  } catch {
    // What does not decompress was changed.
    return null;
  }
};

/** Recomputes the chain through the blocks. */
export const verifyPacks = (db: SqlConnection): PacksVerification => {
  let lastSeq = 0;
  let lastHash = GENESIS_HASH;
  for (const pack of packsOf(db, {})) {
    const { from_seq: seq, to_seq: to } = pack;
    if (seq !== lastSeq + 1 || pack.start_hash !== lastHash)
      return { ok: false, seq, problem: "link" };
    const end = endOf(pack);
    if (end?.hash !== pack.end_hash || end.count !== to - seq + 1)
      return { ok: false, seq, problem: "hash" };
    lastSeq = to;
    lastHash = pack.end_hash;
  }
  return { ok: true, count: lastSeq, lastSeq, lastHash };
};

/** Whether these rows follow `last` without a gap and each hashes to itself. */
const isWhole = (
  rows: readonly StoredEntry[],
  last: { seq: number; hash: string }
): boolean => {
  let { seq, hash } = last;
  return rows.every(({ hash: stored, ...row }) => {
    const fits =
      row.salt !== null &&
      row.seq === seq + 1 &&
      row.prev_hash === hash &&
      entryHash(row) === stored;
    ({ seq } = row);
    hash = stored;
    return fits;
  });
};

/**
 * Packs the oldest entries, a block at a time and at most `limit` blocks: those written before
 * `before` (an instant), never the last `BLOCK`. The chain stops being packed at an entry that
 * does not verify, or that an earlier version wrote without a salt: it stays as it is, for `verify`
 * to name. Answers how many entries were packed.
 */
export const packJournal = (
  db: SqlConnection,
  transaction: Transaction,
  { before, limit }: { before: string; limit: number }
): number => {
  if (!hasTable(db, "data_journal")) return 0;
  const lastBlock = () =>
    isPacked(db)
      ? (db
          .prepare(
            "SELECT to_seq AS seq, end_hash AS hash FROM data_journal_pack ORDER BY from_seq DESC LIMIT 1"
          )
          .get() as { seq: number; hash: string } | undefined)
      : undefined;
  const rowsAfter = db.prepare(
    "SELECT * FROM data_journal WHERE seq > ? ORDER BY seq LIMIT ?"
  );
  const isRecent = db.prepare(
    "SELECT 1 FROM data_journal WHERE seq >= ? LIMIT 1"
  );
  let packed = 0;
  for (let count = 0; count < limit; count += 1) {
    const last = lastBlock() ?? {
      seq: 0,
      hash: GENESIS_HASH,
    };
    // Cheap first: this is asked at every rest.
    if (isRecent.get(last.seq + 2 * BLOCK) === undefined) break;
    const first = (rowsAfter.all(last.seq, 1) as StoredEntry[])[0];
    if (first === undefined || first.at >= before) break;
    const rows = rowsAfter.all(last.seq, BLOCK) as StoredEntry[];
    const instants = rows.map((row) => row.at).toSorted();
    if ((instants.at(-1) as string) >= before || !isWhole(rows, last)) break;
    const end = rows.at(-1) as StoredEntry;
    transaction(() => {
      db.exec(TABLE);
      db.prepare(
        `INSERT INTO data_journal_pack (from_seq, to_seq, first_at, last_at, start_hash, end_hash, tables, purges, row_filter, body)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        last.seq + 1,
        end.seq,
        instants[0] as string,
        instants.at(-1) as string,
        last.hash,
        end.hash,
        JSON.stringify([...new Set(rows.map((row) => row.table_name))]),
        rows.filter((row) => row.op === "purge").length,
        filterOf(new Set(rows.map((row) => row.row_id))),
        encode(rows)
      );
      db.prepare("DELETE FROM data_journal WHERE seq <= ?").run(end.seq);
    });
    packed += rows.length;
  }
  return packed;
};
