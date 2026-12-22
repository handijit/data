import { deleteFromSearchIndex, ftsQuery, searchText } from "@handijitcom/data";
import type { SqlValue } from "@handijitcom/data/sqlite";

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

/** What the index asks of a connection: `openDatabase`'s answer fits as it is. */
type SearchIndexReader = {
  all: <T>(sql: string, ...params: SqlValue[]) => T[];
};

/** Turkish-folded full-text search over a table made with `searchIndexTableSql`. */
export const createSearchIndex = (
  db: SearchIndexReader,
  table: string
): SearchIndex => {
  const name = sqlName(table);
  const remove = (rowid: number): void => {
    deleteFromSearchIndex(db.all, `DELETE FROM ${name} WHERE rowid = ?`, rowid);
  };
  return {
    put: (rowid, ...parts) => {
      const text = searchText(...parts);
      remove(rowid);
      db.all(`INSERT INTO ${name} (rowid, text) VALUES (?, ?)`, rowid, text);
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
      deleteFromSearchIndex(db.all, `DELETE FROM ${name}`);
    },
  };
};

export type { SearchIndex };
