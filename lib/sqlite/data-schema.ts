import type { SqlConnection, Transaction } from "./connection";
import { identifier } from "./connection";
import { migrateModule, moduleSchemaVersion } from "./migrate-module";

/**
 * The common columns of a `main`, `ledger`, `document` or `package` table (data contract
 * §2.1, §2.2), to open its `CREATE TABLE` with:
 *
 * ```sql
 * CREATE TABLE party_account (
 *   ${COMMON_COLUMNS_SQL},
 *   contact_id TEXT NOT NULL REFERENCES party_contact (id),
 *   …
 * );
 * ```
 */
export const COMMON_COLUMNS_SQL = `id TEXT PRIMARY KEY CHECK (length(id) = 36),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT`;

/** The `search` column of a table with search fields (data contract §8.1). */
export const SEARCH_COLUMN_SQL = "search TEXT NOT NULL DEFAULT ''";

/**
 * A unique index over live rows only (data contract §8.4, §9.1): a deleted record's code can be
 * used again. `liveUniqueIndexSql("party_account_code_idx", "party_account", ["code_key"])`.
 */
export const liveUniqueIndexSql = (
  index: string,
  table: string,
  columns: readonly string[]
): string => {
  if (columns.length === 0)
    throw new TypeError("liveUniqueIndexSql: name at least one column");
  return `CREATE UNIQUE INDEX ${identifier(index, "index name")} ON ${identifier(table, "table name")} (${columns
    .map((column) => identifier(column, "column name"))
    .join(", ")}) WHERE deleted_at IS NULL`;
};

const V1 = `
CREATE TABLE data_company (
  ${COMMON_COLUMNS_SQL},
  name TEXT NOT NULL,
  legal_name TEXT,
  tax_office TEXT,
  tax_number TEXT,
  address TEXT,
  phone TEXT,
  email TEXT,
  logo_document_id TEXT,
  time_zone TEXT NOT NULL DEFAULT 'Europe/Istanbul',
  base_currency TEXT NOT NULL DEFAULT 'TRY' CHECK (base_currency = 'TRY')
);
CREATE TABLE data_node (
  node_id TEXT PRIMARY KEY CHECK (length(node_id) = 36),
  created_at TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('new', 'restored', 'moved', 'branch_copy')),
  restored_from_backup TEXT,
  number_prefix TEXT NOT NULL DEFAULT ''
);
CREATE TABLE data_journal (
  seq INTEGER PRIMARY KEY,
  at TEXT NOT NULL,
  actor_user_id TEXT,
  actor_node_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('insert', 'update', 'delete', 'restore', 'purge', 'event')),
  version INTEGER,
  changes TEXT NOT NULL DEFAULT '{}',
  reason TEXT,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE INDEX data_journal_row_idx ON data_journal (table_name, row_id, seq);
CREATE TABLE data_merge_map (
  ${COMMON_COLUMNS_SQL},
  table_name TEXT NOT NULL,
  old_id TEXT NOT NULL,
  new_id TEXT NOT NULL
);
CREATE INDEX data_merge_map_old_idx ON data_merge_map (table_name, old_id);
CREATE TABLE data_tombstone (
  ${COMMON_COLUMNS_SQL},
  table_name TEXT NOT NULL,
  row_id TEXT NOT NULL,
  purged_at TEXT NOT NULL
);
CREATE INDEX data_tombstone_row_idx ON data_tombstone (table_name, row_id);
CREATE TABLE data_sample (
  table_name TEXT NOT NULL,
  row_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (table_name, row_id)
) WITHOUT ROWID;
CREATE TABLE data_sequence (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL CHECK (value >= 0)
) WITHOUT ROWID;
CREATE TABLE data_legacy_map (
  table_name TEXT NOT NULL,
  old_id INTEGER NOT NULL,
  new_id TEXT NOT NULL CHECK (length(new_id) = 36),
  PRIMARY KEY (table_name, old_id)
) WITHOUT ROWID;
CREATE UNIQUE INDEX data_legacy_map_new_idx ON data_legacy_map (new_id);
`;

// 0.5.0: the saved import formats (catalog §6 data row, "kayıtlı biçim profili").
const V2 = `
CREATE TABLE data_import_profile (
  ${COMMON_COLUMNS_SQL},
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  settings TEXT NOT NULL
);
CREATE UNIQUE INDEX data_import_profile_name_idx ON data_import_profile (kind, name_key) WHERE deleted_at IS NULL;
`;

// 0.9.0: the origin of a file moved from 1.x (data contract §10.2 item 1): one row, so an old
// 1.x backup or a branch copy maps onto the same ids.
const V3 = `
CREATE TABLE data_legacy_origin (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  company_id TEXT NOT NULL CHECK (length(company_id) = 36),
  oldest_at TEXT NOT NULL,
  first_depot_at TEXT NOT NULL,
  stable INTEGER NOT NULL CHECK (stable IN (0, 1)),
  source_program TEXT NOT NULL,
  source_version TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
`;

// 0.9.2: the folder an installation watches for a saved import format (bookkeeping engine
// `imports.watchFolder.set`); a local column (data contract §2.6), so it is never synced.
const V4 = `
ALTER TABLE data_import_profile ADD COLUMN watched_folder TEXT;
`;

// 2.2.0: the company's logo as a printout embeds it: one row, the image's bytes and type.
const V5 = `
CREATE TABLE data_company_logo (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mime TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp')),
  bytes BLOB NOT NULL,
  updated_at TEXT NOT NULL
);
`;

// 2.4.0: an SVG logo too. SQLite cannot change a CHECK in place: the
// table is made anew with the wider check and its row carried over.
const V6 = `
CREATE TABLE data_company_logo_v6 (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mime TEXT NOT NULL CHECK (mime IN ('image/png', 'image/jpeg', 'image/webp', 'image/svg+xml')),
  bytes BLOB NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO data_company_logo_v6 (id, mime, bytes, updated_at)
  SELECT id, mime, bytes, updated_at FROM data_company_logo;
DROP TABLE data_company_logo;
ALTER TABLE data_company_logo_v6 RENAME TO data_company_logo;
`;

// 2.5.0: the company's address in the parts an e-invoice names (district and province, postal
// code) and, for a sole proprietorship identified by its owner's TCKN, the owner's first and last
// name (GİB's UBL-TR schema requires both).
const V7 = `
ALTER TABLE data_company ADD COLUMN district TEXT;
ALTER TABLE data_company ADD COLUMN city TEXT;
ALTER TABLE data_company ADD COLUMN postal_code TEXT;
ALTER TABLE data_company ADD COLUMN first_name TEXT;
ALTER TABLE data_company ADD COLUMN last_name TEXT;
`;

// 2.8.0: what a journal entry says is hashed with a random salt of its own, so nothing left after
// a redaction tells it, not even to someone who guesses. NULL: an entry of an earlier version.
const V8 = `
ALTER TABLE data_journal ADD COLUMN salt TEXT;
`;

// 2.16.0: the journal read by day (the "İşlem günlüğü" report) without reading all of it.
const V9 = `
CREATE INDEX data_journal_time_idx ON data_journal (table_name, at);
`;

/**
 * What an audit event of the journal is (`journal.event`'s `type`), null for a row's own change, as
 * SQL over `data_journal` or its alias. `data_journal_time_idx` holds it, so a list that leaves
 * some types out is read and counted from the index alone:
 *
 * ```ts
 * `SELECT COUNT(*) FROM data_journal j WHERE j.table_name = 'party_account'
 *   AND COALESCE(${journalEventSql("j")}, '') NOT IN ('party.account.settled')`;
 * ```
 */
export const journalEventSql = (alias = "data_journal"): string => {
  const row = identifier(alias, "table alias");
  return `CASE WHEN ${row}.op = 'event' THEN ${row}.changes ->> '$.event' END`;
};

// 2.20.0: the index by day also says which event an entry is (`journalEventSql`; an index names
// its own columns alone, without the table).
const V10 = `
DROP INDEX data_journal_time_idx;
CREATE INDEX data_journal_time_idx ON data_journal
  (table_name, at, CASE WHEN op = 'event' THEN changes ->> '$.event' END);
`;

/** The steps of `@handijitcom/data`'s own tables (`DATA_TABLES`), for `migrateModule`. */
export const DATA_SCHEMA_STEPS: readonly string[] = [
  V1,
  V2,
  V3,
  V4,
  V5,
  V6,
  V7,
  V8,
  V9,
  V10,
];

/** SQLite's `SQLITE_READONLY`, with any extended code. */
const isReadOnlyFile = (error: unknown): boolean =>
  error instanceof Error &&
  "errcode" in error &&
  typeof error.errcode === "number" &&
  (error.errcode & 0xff) === 8;

/** The version whose later steps only make reading faster: a file is whole without them. */
const WHOLE_VERSION = 8;

/**
 * Makes or brings up `@handijitcom/data`'s own tables (`data_company`, `data_node`,
 * `data_journal`, `data_merge_map`, `data_tombstone`, `data_sample`, `data_sequence`,
 * `data_legacy_map`, `data_import_profile`, `data_legacy_origin`; version in `data_schema`). The first module migration of a program's
 * chain: every other package's store writes the journal.
 *
 * A file that may not be written (a read-only disk) and lacks only an index is opened as it is
 * (2.16); the index is made the next time the file can be written.
 */
export const migrateDataTables = (
  db: SqlConnection,
  options: { transaction?: Transaction } = {}
): { from: number; to: number } => {
  try {
    return migrateModule(db, {
      name: "data",
      steps: DATA_SCHEMA_STEPS,
      ...(options.transaction === undefined
        ? {}
        : { transaction: options.transaction }),
    });
  } catch (error) {
    if (!isReadOnlyFile(error)) throw error;
    const held = moduleSchemaVersion(db, "data");
    if (held < WHOLE_VERSION) throw error;
    return { from: held, to: held };
  }
};
