import { DatabaseSync } from "node:sqlite";

import { defineTable } from "../../lib/index";
import {
  COMMON_COLUMNS_SQL,
  createDataContext,
  createFieldCipher,
  liveUniqueIndexSql,
  migrateDataTables,
  migrateModule,
  SEARCH_COLUMN_SQL,
} from "../../lib/sqlite";
import type { DataContext, DataContextOptions } from "../../lib/sqlite";

/** The field key of the test files: 32 fixed bytes. */
export const KEY = new Uint8Array(32).fill(7);

/** A contact card (a `main` table): a business key, a sensitive column, bytes, json, locals. */
export const CONTACT = defineTable({
  name: "cari_contact",
  prefix: "cari_",
  class: "main",
  columns: {
    code: { type: "text" },
    code_key: { type: "text", businessKey: "code" },
    name: { type: "text" },
    tckn: { type: "text", nullable: true, sensitive: true },
    active: { type: "boolean" },
    extra: { type: "json", nullable: true },
    photo: { type: "blob", nullable: true },
    pin_hash: { type: "text", nullable: true, local: true },
    queue_id: { type: "integer", nullable: true, local: true },
  },
  search: ["code", "name"],
});

/** A contact's movement (a `ledger` table): an amount in kuruş and its bond column. */
export const MOVEMENT = defineTable({
  name: "cari_movement",
  prefix: "cari_",
  class: "ledger",
  columns: {
    contact_id: { type: "id", references: "cari_contact" },
    amount: { type: "integer", scale: "kurus" },
    note: { type: "text", nullable: true },
    reversed_by: { type: "id", nullable: true, link: true },
  },
  search: ["note"],
});

/** A numbered document: a draft until `finalized_at` is set. */
export const DOCUMENT = defineTable({
  name: "cari_document",
  prefix: "cari_",
  class: "document",
  columns: {
    number: { type: "text", nullable: true },
    finalized_at: { type: "instant", nullable: true },
    reversed_by: { type: "id", nullable: true, link: true },
  },
  final: "finalized_at",
});

/** The `cari` module's one migration step: the three tables above. */
export const CARI_STEPS = [
  `CREATE TABLE cari_contact (
     ${COMMON_COLUMNS_SQL},
     code TEXT NOT NULL,
     code_key TEXT NOT NULL,
     name TEXT NOT NULL,
     tckn TEXT,
     active INTEGER NOT NULL CHECK (active IN (0, 1)),
     extra TEXT,
     photo BLOB,
     pin_hash TEXT,
     queue_id INTEGER,
     ${SEARCH_COLUMN_SQL}
   );
   ${liveUniqueIndexSql("cari_contact_code_idx", "cari_contact", ["code_key"])};
   CREATE TABLE cari_movement (
     ${COMMON_COLUMNS_SQL},
     contact_id TEXT NOT NULL REFERENCES cari_contact (id),
     amount INTEGER NOT NULL,
     note TEXT,
     reversed_by TEXT,
     ${SEARCH_COLUMN_SQL}
   );
   CREATE TABLE cari_document (
     ${COMMON_COLUMNS_SQL},
     number TEXT,
     finalized_at TEXT,
     reversed_by TEXT
   );`,
];

/** Options of `openContractDb`. */
export type ContractDbOptions = Omit<DataContextOptions, "now"> & {
  /** The clock the context reads, in milliseconds; tests move `time`. */
  clock?: { time: number };
};

/**
 * An in-memory file with data's tables and the `cari` module migrated, and its data context
 * (the field cipher under `KEY` unless one is given).
 */
export const openContractDb = (
  options: ContractDbOptions = {}
): {
  db: DatabaseSync;
  context: DataContext;
  clock: { time: number };
} => {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrateDataTables(db);
  migrateModule(db, { name: "cari", steps: CARI_STEPS });
  const { clock = { time: Date.parse("2026-11-12T09:00:00.000Z") }, ...rest } =
    options;
  const context = createDataContext(db, {
    cipher: createFieldCipher(KEY),
    ...rest,
    now: () => clock.time,
  });
  return { db, context, clock };
};
