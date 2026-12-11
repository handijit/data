import { DatabaseSync } from "node:sqlite";

import { DataError, defineTable } from "../../lib/index";
import type { Row } from "../../lib/index";
import {
  COMMON_COLUMNS_SQL,
  createDataContext,
  createFieldCipher,
  migrateDataTables,
  SEARCH_COLUMN_SQL,
} from "../../lib/sqlite";
import type { DataContext, DataContextOptions } from "../../lib/sqlite";

/** A field key of 32 fixed bytes. */
export const KEY = new Uint8Array(32).fill(7);
/** Another key, for "made with another key" cases. */
export const OTHER_KEY = new Uint8Array(32).fill(9);

/** An item: a main table with search, a business key, sensitive, digest, local, json and blob. */
export const ITEM = defineTable({
  name: "shop_item",
  prefix: "shop_",
  class: "main",
  columns: {
    code: { type: "text" },
    code_key: { type: "text", businessKey: "code" },
    name: { type: "text" },
    note: { type: "text", nullable: true },
    pin: { type: "text", nullable: true, sensitive: true },
    pin_digest: { type: "hash", nullable: true, digestOf: "pin" },
    photo: { type: "blob", nullable: true },
    extra: { type: "json", nullable: true },
    active: { type: "boolean" },
    queue_id: { type: "integer", nullable: true, local: true },
    secret: { type: "text", nullable: true, local: true, sensitive: true },
    secret_digest: {
      type: "hash",
      nullable: true,
      local: true,
      digestOf: "secret",
    },
    parent_id: { type: "id", nullable: true, references: "shop_item" },
  },
  search: ["code", "name", "note"],
});

/** A ledger with a bond column. */
export const MOVE = defineTable({
  name: "shop_move",
  prefix: "shop_",
  class: "ledger",
  columns: {
    item_id: { type: "id", references: "shop_item" },
    amount: { type: "integer", scale: "kurus" },
    reversed_by: { type: "id", nullable: true, link: true },
  },
});

/** A document that becomes final once `number` is set. */
export const DOC = defineTable({
  name: "shop_doc",
  prefix: "shop_",
  class: "document",
  columns: {
    number: { type: "text", nullable: true },
    title: { type: "text" },
    item_type: { type: "text", nullable: true },
    item_id: { type: "id", nullable: true },
  },
  final: "number",
});

/** A table without sensitive columns, for a context without a cipher. */
export const TAG = defineTable({
  name: "shop_tag",
  prefix: "shop_",
  class: "main",
  columns: { label: { type: "text" } },
});

/** An auxiliary table: no common columns. */
export const QUEUE = defineTable({
  name: "shop_queue",
  prefix: "shop_",
  class: "auxiliary",
  columns: { key: { type: "integer" }, label: { type: "text" } },
  key: ["key"],
});

const SHOP_SQL = `
CREATE TABLE shop_item (
  ${COMMON_COLUMNS_SQL},
  code TEXT NOT NULL,
  code_key TEXT NOT NULL,
  name TEXT NOT NULL,
  note TEXT,
  pin TEXT,
  pin_digest TEXT,
  photo BLOB,
  extra TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  queue_id INTEGER,
  secret TEXT,
  secret_digest TEXT,
  parent_id TEXT,
  ${SEARCH_COLUMN_SQL}
);
CREATE UNIQUE INDEX shop_item_code_idx ON shop_item (code_key) WHERE deleted_at IS NULL;
CREATE TABLE shop_move (
  ${COMMON_COLUMNS_SQL},
  item_id TEXT NOT NULL REFERENCES shop_item (id),
  amount INTEGER NOT NULL,
  reversed_by TEXT
);
CREATE TABLE shop_doc (
  ${COMMON_COLUMNS_SQL},
  number TEXT,
  title TEXT NOT NULL,
  item_type TEXT,
  item_id TEXT
);
CREATE TABLE shop_tag (
  ${COMMON_COLUMNS_SQL},
  label TEXT NOT NULL
);
CREATE TABLE shop_queue (
  key INTEGER PRIMARY KEY,
  label TEXT NOT NULL
);
`;

/** A clock the test moves: `time` in milliseconds. */
export type TestClock = { time: number };

/** The default start of a test clock. */
export const START = Date.parse("2026-11-12T10:00:00.000Z");

/** A fresh in-memory file with data's tables, migrated. */
export const openDb = (): DatabaseSync => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrateDataTables(db);
  return db;
};

/** A fresh in-memory file with data's and the shop's tables. */
export const openShopDb = (): DatabaseSync => {
  const db = openDb();
  db.exec(SHOP_SQL);
  return db;
};

/** A file with data's and the shop's tables and a data context over it. */
export const openShop = (
  options: DataContextOptions & { clock?: TestClock } = {}
): { db: DatabaseSync; context: DataContext; clock: TestClock } => {
  const db = openShopDb();
  const { clock: given, ...rest } = options;
  const clock = given ?? { time: START };
  const context = createDataContext(db, {
    cipher: createFieldCipher(KEY),
    now: () => clock.time,
    ...rest,
  });
  return { db, context, clock };
};

/** The `DataError` code a call throws, the error itself otherwise, undefined when none. */
export const codeOf = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error instanceof DataError ? error.code : error;
  }
  return undefined;
};

/** A stored record as a test reads it: its id and version typed, the rest unknown. */
export type Rec = Row & { readonly id: string; readonly version: number };
