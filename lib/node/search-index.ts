import { ftsQuery, searchText } from "@handijitcom/data";

import type { Database } from "./database";
import { sqlName } from "./sql-name";

/**
 * A contentless FTS5 table for Turkish-folded search, for a program's migration: the text is
 * folded before it is stored (`searchText`), so `unicode61` only splits words; word prefixes
 * of 1–3 letters are indexed so a search as you type stays fast. A program's 1.x
 * `product_search` table is this table.
 */
export const searchIndexTableSql = (table: string): string =>
  `CREATE VIRTUAL TABLE ${sqlName(table)} USING fts5 (
  text,
  content = '',
  contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '1 2 3'
)`;

/** A search index over one FTS5 table (`searchIndexTableSql`), keyed by the record's rowid. */
type SearchIndex = {
  /** Indexes a record's texts (folded and joined); returns the text it stored. */
  put: (
    rowid: number,
    ...parts: readonly (string | null | undefined)[]
  ) => string;
  remove: (rowid: number) => void;
  /** The rowids matching what the user typed, best first; null when nothing is searchable. */
  match: (query: string, limit?: number) => number[] | null;
  /** Empties the index (before a rebuild). */
  clear: () => void;
};

/** Turkish-folded full-text search over a table made with `searchIndexTableSql`. */
export const createSearchIndex = (
  db: Pick<Database, "all" | "run">,
  table: string
): SearchIndex => {
  const name = sqlName(table);
  /**
   * Taking a row out may leave the connection's last rowid at an id of FTS5's own past 2^53, and
   * node:sqlite then refuses to report the next write that inserts nothing, whoever makes it. A
   * row of a temporary table puts a small number back (made each time: an undone transaction
   * takes the table with it). `all` never reports a rowid.
   */
  const removing = (sql: string, ...params: number[]): void => {
    db.all(sql, ...params);
    db.all(
      "CREATE TEMP TABLE IF NOT EXISTS handijit_rowid (id INTEGER PRIMARY KEY)"
    );
    db.all("INSERT OR REPLACE INTO temp.handijit_rowid VALUES (1)");
  };
  const remove = (rowid: number): void => {
    removing(`DELETE FROM ${name} WHERE rowid = ?`, rowid);
  };
  return {
    put: (rowid, ...parts) => {
      const text = searchText(...parts);
      remove(rowid);
      db.run(`INSERT INTO ${name} (rowid, text) VALUES (?, ?)`, rowid, text);
      return text;
    },
    remove,
    match: (query, limit = 5000) => {
      const fts = ftsQuery(query);
      if (fts === null) return null;
      return db
        .all<{ id: number }>(
          `SELECT rowid AS id FROM ${name} WHERE ${name} MATCH ? ORDER BY rank LIMIT ?`,
          fts,
          limit
        )
        .map((row) => row.id);
    },
    clear: () => {
      removing(`DELETE FROM ${name}`);
    },
  };
};

export type { SearchIndex };
