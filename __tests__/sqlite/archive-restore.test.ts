import { DatabaseSync } from "node:sqlite";

import { describe, expect, test } from "vitest";

import { DataError, defineTable, newId } from "../../lib/index";
import type { TableDefinition } from "../../lib/index";
import { extractZip, listZip, writeZip } from "../../lib/sheet";
import {
  COMMON_COLUMNS_SQL,
  createDataContext,
  createFieldCipher,
  createStore,
  exportDataArchive,
  isEncryptedValue,
  liveUniqueIndexSql,
  migrateDataTables,
  migrateModule,
  readDataArchive,
  restoreDataArchive,
  SEARCH_COLUMN_SQL,
} from "../../lib/sqlite";
import type {
  ArchiveSchema,
  DataContext,
  DataContextOptions,
  FieldCipher,
} from "../../lib/sqlite";
import { CONTACT, KEY, openContractDb } from "../support/contract-db";

const T0 = Date.parse("2026-11-12T09:00:00.000Z");
const OTHER_KEY = new Uint8Array(32).fill(3);

const ITEM = defineTable({
  name: "test_item",
  prefix: "test_",
  class: "main",
  columns: {
    barcode: { type: "text", nullable: true, businessKey: true },
    code: { type: "text", nullable: true },
    code_key: { type: "text", nullable: true, businessKey: "code" },
    email: { type: "text", nullable: true },
    pin: { type: "text", nullable: true, sensitive: true },
    pin_digest: { type: "hash", nullable: true, digestOf: "pin" },
    parent_id: { type: "id", nullable: true, references: "test_item" },
    other_id: { type: "id", nullable: true, references: "test_item" },
    note: { type: "text", nullable: true },
  },
  search: ["code", "note"],
});

const ENTRY = defineTable({
  name: "test_entry",
  prefix: "test_",
  class: "ledger",
  columns: {
    item_id: { type: "id", references: "test_item" },
    ref: { type: "text", businessKey: true },
    amount: { type: "integer", scale: "kurus" },
    secret: { type: "text", nullable: true, sensitive: true },
    reversed_by: { type: "id", nullable: true, link: true },
  },
});

const DOC = defineTable({
  name: "test_doc",
  prefix: "test_",
  class: "document",
  columns: {
    number: { type: "text", nullable: true },
    final_at: { type: "instant", nullable: true },
    reversed_by: { type: "id", nullable: true, link: true },
  },
  final: "final_at",
});

const BLOB = defineTable({
  name: "test_blob",
  prefix: "test_",
  class: "content",
  columns: { hash: { type: "hash" }, body: { type: "text" } },
});

const CARD = defineTable({
  name: "test_card",
  prefix: "test_",
  class: "main",
  columns: { secret: { type: "text", nullable: true, sensitive: true } },
});

/** The same table as `CARD`, as a program that no longer seals `secret` declares it. */
const OPEN_CARD = defineTable({
  name: "test_card",
  prefix: "test_",
  class: "main",
  columns: { secret: { type: "text", nullable: true } },
});

const TIRE = defineTable({
  name: "paket_lastik_tire",
  prefix: "paket_lastik_",
  class: "package",
  rule: "main",
  columns: { size: { type: "text" } },
});

const SQL = `
CREATE TABLE test_item (
  ${COMMON_COLUMNS_SQL},
  barcode TEXT, code TEXT, code_key TEXT, email TEXT, pin TEXT, pin_digest TEXT,
  parent_id TEXT REFERENCES test_item (id), other_id TEXT REFERENCES test_item (id),
  note TEXT, ${SEARCH_COLUMN_SQL}
);
${liveUniqueIndexSql("test_item_barcode_idx", "test_item", ["barcode"])};
${liveUniqueIndexSql("test_item_code_idx", "test_item", ["code_key"])};
CREATE UNIQUE INDEX test_item_email_idx ON test_item (email);
CREATE TABLE test_entry (
  ${COMMON_COLUMNS_SQL},
  item_id TEXT NOT NULL REFERENCES test_item (id), ref TEXT NOT NULL,
  amount INTEGER NOT NULL, secret TEXT, reversed_by TEXT
);
${liveUniqueIndexSql("test_entry_ref_idx", "test_entry", ["ref"])};
CREATE TABLE test_doc (${COMMON_COLUMNS_SQL}, number TEXT, final_at TEXT, reversed_by TEXT);
CREATE TABLE test_blob (hash TEXT PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE test_card (${COMMON_COLUMNS_SQL}, secret TEXT);
CREATE TABLE paket_lastik_tire (${COMMON_COLUMNS_SQL}, size TEXT NOT NULL);
`;

type OpenOptions = Omit<DataContextOptions, "now" | "cipher"> & {
  key?: Uint8Array;
  cipher?: FieldCipher | null;
  time?: number;
  foreignKeys?: boolean;
};

/** A file with data's tables and the test module, and its context. */
const openFile = ({
  key = KEY,
  time = T0,
  foreignKeys = true,
  ...options
}: OpenOptions = {}): {
  db: DatabaseSync;
  context: DataContext;
  clock: { time: number };
} => {
  const db = new DatabaseSync(":memory:");
  // node:sqlite turns foreign keys on by itself; a source with dangling rows turns them off.
  db.exec(`PRAGMA foreign_keys = ${foreignKeys ? "ON" : "OFF"}`);
  migrateDataTables(db);
  migrateModule(db, { name: "test", steps: [SQL] });
  const clock = { time };
  const context = createDataContext(db, {
    cipher: createFieldCipher(key),
    ...options,
    now: () => clock.time,
  });
  return { db, context, clock };
};

const shortOf = (context: DataContext): string =>
  context.nodeId.slice(-3).toUpperCase();

const codeOf = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error instanceof DataError ? error.code : error;
  }
  return undefined;
};

/** The archive's files as text. */
const filesOf = (zip: Uint8Array): Record<string, string> =>
  Object.fromEntries(
    [...listZip(zip).entries()].map(([name, entry]) => [
      name,
      extractZip(zip, entry).toString("utf8"),
    ])
  );

/** An archive rebuilt after `edit` changed its schema and files. */
const edited = (
  zip: Uint8Array,
  edit: (schema: ArchiveSchema, files: Record<string, string>) => void
): Uint8Array => {
  const files = filesOf(zip);
  const schema = JSON.parse(files["schema.json"] as string) as ArchiveSchema;
  edit(schema, files);
  files["schema.json"] = JSON.stringify(schema);
  return writeZip(
    Object.entries(files).map(([name, text]) => ({
      name,
      data: new TextEncoder().encode(text),
    }))
  );
};

/** Drops a column from one table of an archive (an older program's archive). */
const withoutColumn = (
  zip: Uint8Array,
  table: string,
  column: string
): Uint8Array =>
  edited(zip, (schema, files) => {
    const described = schema.tables[table] as ArchiveSchema["tables"][string];
    const index = described.columns.findIndex((spec) => spec.name === column);
    described.columns.splice(index, 1);
    const file = files[described.file] as string;
    files[described.file] = file
      .split("\r\n")
      .map((line) => {
        if (line === "") return line;
        const cells = readCells(line);
        cells.splice(index, 1);
        return cells.join(",");
      })
      .join("\r\n");
  });

/** The raw cells of one archive CSV line (quoted fields kept quoted). */
const readCells = (line: string): string[] => {
  const cells: string[] = [];
  let at = 0;
  while (at <= line.length) {
    let end = at;
    if (line[at] === '"') {
      end = at + 1;
      for (;;) {
        const close = line.indexOf('"', end);
        if (line[close + 1] === '"') end = close + 2;
        else {
          end = close + 1;
          break;
        }
      }
    } else while (end < line.length && line[end] !== ",") end += 1;
    cells.push(line.slice(at, end));
    at = end + 1;
  }
  return cells;
};

/** A row of a test table as the store gives it back. */
type Rec = {
  id: string;
  version: number;
  updated_at: string;
  [column: string]: unknown;
};

const item = (context: DataContext) => createStore<Rec>(context, ITEM);
const entry = (context: DataContext) => createStore<Rec>(context, ENTRY);
const doc = (context: DataContext) => createStore<Rec>(context, DOC);

describe("exportDataArchive: content and package tables", () => {
  test("should key a content table by its hash and keep a package table's rule", () => {
    const source = openFile();
    source.db
      .prepare("INSERT INTO test_blob (hash, body) VALUES (?, ?)")
      .run("a".repeat(64), "içerik");
    createStore(source.context, TIRE).insert({ size: "205/55R16" });
    const zip = exportDataArchive(source.context, [BLOB, TIRE]);
    const { schema } = readDataArchive(zip);
    expect(schema.tables.test_blob).toEqual({
      class: "content",
      file: "tables/test_blob.csv",
      rows: 1,
      columns: [
        { name: "hash", type: "hash", nullable: false },
        { name: "body", type: "text", nullable: false },
      ],
    });
    expect(schema.tables.paket_lastik_tire).toMatchObject({
      class: "package",
      rule: "main",
    });

    const target = openFile({ time: T0 + 60_000 });
    expect(restoreDataArchive(target.context, zip, [BLOB, TIRE])).toEqual({
      inserted: { test_blob: 1, paket_lastik_tire: 1 },
      unchanged: 0,
      linked: 0,
      conflicts: [],
      unknownTables: [],
    });
    const [journaled] = target.context.journal.read({ table: "test_blob" });
    expect(journaled).toMatchObject({
      op: "insert",
      rowId: "a".repeat(64),
      version: null,
      changes: { body: [null, "içerik"] },
    });
    expect(
      restoreDataArchive(target.context, zip, [BLOB, TIRE]).unchanged
    ).toBe(2);
  });
});

describe("exportDataArchive: module versions", () => {
  test("should leave out a version table that holds no version yet", () => {
    const source = openFile();
    source.db.exec(
      "CREATE TABLE extra_schema (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)"
    );
    expect(
      readDataArchive(exportDataArchive(source.context, [])).schema.schemas
    ).toEqual({ data: 4, test: 1 });
  });
});

describe("readDataArchive: the archive's CSV", () => {
  test("should read a trailing empty field at the very end of the text as NULL", () => {
    const schema: ArchiveSchema = {
      format: 1,
      created_at: new Date(T0).toISOString(),
      company_id: null,
      node_id: newId(),
      schemas: {},
      tables: {
        test_card: {
          class: "main",
          file: "tables/test_card.csv",
          rows: 1,
          columns: [
            { name: "a", type: "integer", nullable: true },
            { name: "b", type: "text", nullable: true },
          ],
        },
      },
    };
    const zip = writeZip([
      {
        name: "schema.json",
        data: new TextEncoder().encode(JSON.stringify(schema)),
      },
      {
        name: "tables/test_card.csv",
        data: new TextEncoder().encode('"a","b"\r\n5,'),
      },
    ]);
    expect(readDataArchive(zip).rows.test_card).toEqual([{ a: 5, b: null }]);
  });
});

describe("restoreDataArchive: business keys and renames", () => {
  test("should rename a taken barcode and a taken code with a counter, and count the renamed records unchanged afterwards", () => {
    const source = openFile();
    const short = shortOf(source.context);
    item(source.context).insert({ barcode: "869", note: "kalem" });
    item(source.context).insert({ code: "K", code_key: "K" });
    // A record without its code: its folded key stays empty.
    item(source.context).insert({ note: "kodsuz" });
    const zip = exportDataArchive(source.context, [ITEM]);

    const target = openFile({ time: T0 + 1000 });
    const own = item(target.context);
    own.insert({ barcode: "869" });
    own.insert({ code: "K", code_key: "K" });
    own.insert({ code: `K-${short}`, code_key: `K-${short}` });
    const result = restoreDataArchive(target.context, zip, [ITEM]);
    expect(result.inserted).toEqual({ test_item: 3 });
    expect(result.conflicts).toEqual([
      {
        table: "test_item",
        id: expect.any(String) as string,
        reason: "renamed",
        keys: [{ column: "barcode", from: "869", to: `869-${short}` }],
      },
      {
        table: "test_item",
        id: expect.any(String) as string,
        reason: "renamed",
        keys: [{ column: "code", from: "K", to: `K-${short}-2` }],
      },
    ]);
    expect(
      target.db
        .prepare(
          "SELECT code, code_key, search FROM test_item WHERE code LIKE ? ORDER BY code"
        )
        .all(`K-${short}-2`)
    ).toEqual([
      {
        code: `K-${short}-2`,
        code_key: `K-${short}-2`,
        search: `k ${short.toLowerCase()} 2`,
      },
    ]);
    expect(
      target.db
        .prepare("SELECT code_key, search FROM test_item WHERE note = ?")
        .get("kodsuz")
    ).toEqual({ code_key: null, search: "kodsuz" });
    const events = target.context.journal
      .read({ table: "test_item" })
      .filter((journaled) => journaled.op === "event");
    expect(events).toHaveLength(2);

    const again = restoreDataArchive(target.context, zip, [ITEM]);
    expect(again).toMatchObject({
      inserted: { test_item: 0 },
      unchanged: 3,
      conflicts: [],
    });
  });

  test("should count as unchanged a record the source renamed when it took it from this file", () => {
    const home = openFile();
    const record = item(home.context).insert({ code: "K", code_key: "K" });
    const away = openFile({ key: KEY, time: T0 + 1000 });
    item(away.context).insert({ code: "K", code_key: "K" });
    restoreDataArchive(away.context, exportDataArchive(home.context, [ITEM]), [
      ITEM,
    ]);
    expect(item(away.context).require(record.id).code).toBe(
      `K-${shortOf(home.context)}`
    );
    const back = restoreDataArchive(
      home.context,
      exportDataArchive(away.context, [ITEM]),
      [ITEM]
    );
    // The away file's own "K" is renamed here; the record that went away and came back is not.
    expect(back).toMatchObject({
      inserted: { test_item: 1 },
      unchanged: 1,
      conflicts: [
        {
          reason: "renamed",
          keys: [
            { column: "code", from: "K", to: `K-${shortOf(away.context)}` },
          ],
        },
      ],
    });
    expect(item(home.context).require(record.id).code).toBe("K");
  });

  test("should list a different record whose key is empty without guessing a rename", () => {
    const source = openFile();
    const record = item(source.context).insert({ code: "A", code_key: "A" });
    const target = openFile({ time: T0 + 1000 });
    item(target.context).insert({ id: record.id, note: "boş kod" });
    const result = restoreDataArchive(
      target.context,
      exportDataArchive(source.context, [ITEM]),
      [ITEM]
    );
    expect(result.conflicts).toEqual([
      { table: "test_item", id: record.id, reason: "different" },
    ]);
    const [event] = target.context.journal
      .read({ table: "test_item" })
      .filter((journaled) => journaled.op === "event");
    expect(event).toMatchObject({
      rowId: record.id,
      reason: target.context.texts.archiveRestored,
      changes: {
        event: "data.archive_conflict",
        conflict: "different",
        sourceNode: source.context.nodeId,
        values: { code: "A", code_key: "A", note: null, search: "a" },
      },
    });
  });

  test("should rethrow a failure that is not a taken unique value, writing nothing", () => {
    const source = openFile();
    item(source.context).insert({ code: "A", code_key: "A" });
    const zip = exportDataArchive(source.context, [ITEM]);
    const refusing = openFile({
      beforeWrite: () => {
        throw new DataError("Dönem kapalı.", "PERIOD_LOCKED");
      },
    });
    expect(
      codeOf(() => restoreDataArchive(refusing.context, zip, [ITEM]))
    ).toBe("PERIOD_LOCKED");
    expect(
      refusing.db.prepare("SELECT COUNT(*) AS n FROM test_item").get()
    ).toEqual({ n: 0 });
  });
});

describe("restoreDataArchive: rows left out", () => {
  test("should leave out a row whose undeclared unique value is taken, and the rows that point at it", () => {
    const source = openFile();
    const parent = item(source.context).insert({ email: "a@x.com" });
    const child = item(source.context).insert({ parent_id: parent.id });
    const row = entry(source.context).insert({
      item_id: parent.id,
      ref: "R1",
      amount: 100,
    });
    const zip = exportDataArchive(source.context, [ITEM, ENTRY]);
    const target = openFile({ time: T0 + 1000 });
    item(target.context).insert({ email: "a@x.com" });
    const result = restoreDataArchive(target.context, zip, [ITEM, ENTRY]);
    const on = { table: "test_item", id: parent.id };
    expect(result).toEqual({
      inserted: { test_item: 0, test_entry: 0 },
      unchanged: 0,
      linked: 0,
      conflicts: [
        { table: "test_item", id: parent.id, reason: "unique" },
        { table: "test_item", id: child.id, reason: "dependent", on },
        { table: "test_entry", id: row.id, reason: "dependent", on },
      ],
      unknownTables: [],
    });
  });

  test("should take another pass when rows were added ahead of the record they point at", () => {
    const source = openFile({ foreignKeys: false });
    const parentId = newId();
    const childId = newId();
    // Archive order is insertion order: the grandchild, then the child, then the parent.
    const grandchild = item(source.context).insert({
      parent_id: childId,
      other_id: childId,
    });
    item(source.context).insert({ id: childId, parent_id: parentId });
    item(source.context).insert({ id: parentId, email: "a@x.com" });
    const loose = item(source.context).insert({ note: "bağımsız" });
    const zip = exportDataArchive(source.context, [ITEM]);

    const target = openFile({ time: T0 + 1000 });
    item(target.context).insert({ email: "a@x.com" });
    const seen: string[] = [];
    const watched = createDataContext(target.db, {
      cipher: createFieldCipher(KEY),
      beforeWrite: (event) => seen.push(String(event.row.id)),
    });
    const result = restoreDataArchive(watched, zip, [ITEM]);
    expect(result.inserted).toEqual({ test_item: 1 });
    expect(result.conflicts).toEqual([
      {
        table: "test_item",
        id: grandchild.id,
        reason: "dependent",
        on: { table: "test_item", id: childId },
      },
      {
        table: "test_item",
        id: childId,
        reason: "dependent",
        on: { table: "test_item", id: parentId },
      },
      { table: "test_item", id: parentId, reason: "unique" },
    ]);
    expect(item(target.context).get(loose.id)?.note).toBe("bağımsız");
    expect(item(target.context).get(grandchild.id)).toBeUndefined();
    // The first pass wrote the grandchild and the child, met the taken parent, and was undone.
    expect(seen).toEqual([
      grandchild.id,
      childId,
      parentId,
      loose.id,
      loose.id,
    ]);
  });

  test("should refuse a row that points at a record neither the archive nor the file gives", () => {
    const source = openFile({ foreignKeys: false });
    const missing = newId();
    const orphan = item(source.context).insert({ parent_id: missing });
    const zip = exportDataArchive(source.context, [ITEM, ENTRY]);
    const target = openFile({ time: T0 + 1000 });
    let caught: unknown;
    try {
      restoreDataArchive(target.context, zip, [ITEM, ENTRY]);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      code: "ARCHIVE_REFERENCE",
      message: target.context.texts.archiveReference,
      details: { table: "test_item", id: orphan.id, references: "test_item" },
    });
    expect(
      target.db.prepare("SELECT COUNT(*) AS n FROM test_item").get()
    ).toEqual({ n: 0 });
  });

  test("should not blame the restore for a dangling row the file already held", () => {
    const target = openFile({ time: T0 + 1000 });
    target.db.exec("PRAGMA foreign_keys = OFF");
    const dangling = item(target.context).insert({ parent_id: newId() });
    target.db.exec("PRAGMA foreign_keys = ON");
    const source = openFile();
    item(source.context).insert({ note: "yeni" });
    const result = restoreDataArchive(
      target.context,
      exportDataArchive(source.context, [ITEM]),
      [ITEM]
    );
    expect(result.inserted).toEqual({ test_item: 1 });
    expect(item(target.context).get(dangling.id)?.id).toBe(dangling.id);
  });

  test("should skip a declared table the archive does not hold", () => {
    const source = openFile();
    item(source.context).insert({ note: "tek" });
    const target = openFile({ time: T0 + 1000 });
    expect(
      restoreDataArchive(
        target.context,
        exportDataArchive(source.context, [ITEM]),
        [ITEM, ENTRY, DOC]
      ).inserted
    ).toEqual({ test_item: 1 });
  });
});

describe("restoreDataArchive: ledger rows and final documents (§11.5)", () => {
  const ledgerPair = () => {
    const source = openFile();
    const record = item(source.context).insert({ note: "cari" });
    const row = entry(source.context).insert({
      item_id: record.id,
      ref: "R1",
      amount: 100,
      secret: "gizli",
    });
    const target = openFile({ time: T0 + 1000 });
    restoreDataArchive(
      target.context,
      exportDataArchive(source.context, [ITEM, ENTRY]),
      [ITEM, ENTRY]
    );
    return { source, target, record, row };
  };

  test("should merge a bond the archive wrote since, past the file's version", () => {
    const { source, target, record, row } = ledgerPair();
    source.clock.time = T0 + 5000;
    const reversal = entry(source.context).insert({
      item_id: record.id,
      ref: "R2",
      amount: -100,
    });
    entry(source.context).link(row.id, "reversed_by", reversal.id);
    const result = restoreDataArchive(
      target.context,
      exportDataArchive(source.context, [ITEM, ENTRY]),
      [ITEM, ENTRY]
    );
    expect(result).toMatchObject({
      inserted: { test_item: 0, test_entry: 1 },
      unchanged: 1,
      linked: 1,
      conflicts: [],
    });
    expect(entry(target.context).require(row.id)).toMatchObject({
      reversed_by: reversal.id,
      version: 2,
      updated_at: entry(source.context).require(row.id).updated_at,
    });
    const update = target.context.journal
      .read({ table: "test_entry" })
      .find((journaled) => journaled.op === "update");
    expect(update).toMatchObject({
      rowId: row.id,
      version: 2,
      changes: { reversed_by: [null, reversal.id] },
    });
  });

  test("should keep the later of two different bonds and list the double reversal", () => {
    const later = ledgerPair();
    later.target.clock.time = T0 + 9000;
    const own = entry(later.target.context).insert({
      item_id: later.record.id,
      ref: "MINE",
      amount: -100,
    });
    entry(later.target.context).link(later.row.id, "reversed_by", own.id);
    later.source.clock.time = T0 + 5000;
    const theirs = entry(later.source.context).insert({
      item_id: later.record.id,
      ref: "THEIRS",
      amount: -100,
    });
    entry(later.source.context).link(later.row.id, "reversed_by", theirs.id);
    const kept = restoreDataArchive(
      later.target.context,
      exportDataArchive(later.source.context, [ITEM, ENTRY]),
      [ITEM, ENTRY]
    );
    expect(kept).toMatchObject({ unchanged: 2, linked: 0 });
    expect(kept.conflicts).toEqual([
      {
        table: "test_entry",
        id: later.row.id,
        reason: "link",
        columns: ["reversed_by"],
      },
    ]);
    expect(entry(later.target.context).require(later.row.id).reversed_by).toBe(
      own.id
    );

    const earlier = ledgerPair();
    earlier.target.clock.time = T0 + 2000;
    const mine = entry(earlier.target.context).insert({
      item_id: earlier.record.id,
      ref: "MINE",
      amount: -100,
    });
    entry(earlier.target.context).link(earlier.row.id, "reversed_by", mine.id);
    earlier.source.clock.time = T0 + 9000;
    const winner = entry(earlier.source.context).insert({
      item_id: earlier.record.id,
      ref: "THEIRS",
      amount: -100,
    });
    entry(earlier.source.context).link(
      earlier.row.id,
      "reversed_by",
      winner.id
    );
    const taken = restoreDataArchive(
      earlier.target.context,
      exportDataArchive(earlier.source.context, [ITEM, ENTRY]),
      [ITEM, ENTRY]
    );
    expect(taken).toMatchObject({ linked: 1 });
    expect(taken.conflicts).toHaveLength(1);
    expect(entry(earlier.target.context).require(earlier.row.id)).toMatchObject(
      { reversed_by: winner.id, version: 3 }
    );
  });

  test("should compare sensitive ledger values opened, so a plain archive taken twice is unchanged", () => {
    const { source, target } = ledgerPair();
    const plain = exportDataArchive(source.context, [ITEM, ENTRY], {
      plainSensitive: true,
    });
    expect(
      restoreDataArchive(target.context, plain, [ITEM, ENTRY])
    ).toMatchObject({ unchanged: 2, linked: 0, conflicts: [] });
  });

  test("should refuse different content under a ledger row's id, naming the fields", () => {
    const { source, target, row } = ledgerPair();
    target.db
      .prepare("UPDATE test_entry SET amount = 999 WHERE id = ?")
      .run(row.id);
    let caught: unknown;
    try {
      restoreDataArchive(
        target.context,
        exportDataArchive(source.context, [ITEM, ENTRY]),
        [ITEM, ENTRY]
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      code: "ARCHIVE_LEDGER_CHANGED",
      details: { table: "test_entry", id: row.id, fields: ["amount"] },
    });
  });

  test("should count a ledger row renamed on an earlier restore as the same row, unless its content changed too", () => {
    const source = openFile();
    const record = item(source.context).insert({ note: "cari" });
    const row = entry(source.context).insert({
      item_id: record.id,
      ref: "R1",
      amount: 100,
    });
    const zip = exportDataArchive(source.context, [ITEM, ENTRY]);
    const target = openFile({ time: T0 + 1000 });
    restoreDataArchive(target.context, zip, [ITEM]);
    entry(target.context).insert({ item_id: record.id, ref: "R1", amount: 5 });
    const first = restoreDataArchive(target.context, zip, [ITEM, ENTRY]);
    expect(first.conflicts).toEqual([
      {
        table: "test_entry",
        id: row.id,
        reason: "renamed",
        keys: [
          { column: "ref", from: "R1", to: `R1-${shortOf(source.context)}` },
        ],
      },
    ]);
    expect(
      restoreDataArchive(target.context, zip, [ITEM, ENTRY])
    ).toMatchObject({ unchanged: 2, conflicts: [] });
    target.db
      .prepare("UPDATE test_entry SET amount = 7 WHERE id = ?")
      .run(row.id);
    expect(
      codeOf(() => restoreDataArchive(target.context, zip, [ITEM, ENTRY]))
    ).toBe("ARCHIVE_LEDGER_CHANGED");
  });

  test("should meet a document final on both sides as a ledger row, and a draft as a record", () => {
    const source = openFile();
    const final = doc(source.context).insert({ number: "A-1" });
    doc(source.context).update(final.id, 1, {
      final_at: new Date(T0).toISOString(),
    });
    const draft = doc(source.context).insert({ number: "A-2" });
    const target = openFile({ time: T0 + 1000 });
    const zip = exportDataArchive(source.context, [DOC]);
    restoreDataArchive(target.context, zip, [DOC]);
    expect(restoreDataArchive(target.context, zip, [DOC])).toMatchObject({
      unchanged: 2,
      conflicts: [],
    });
    // The source links the final document and finalises the draft.
    source.clock.time = T0 + 5000;
    doc(source.context).link(final.id, "reversed_by", draft.id);
    doc(source.context).update(draft.id, 1, {
      final_at: new Date(T0 + 5000).toISOString(),
    });
    const next = restoreDataArchive(
      target.context,
      exportDataArchive(source.context, [DOC]),
      [DOC]
    );
    expect(next).toMatchObject({
      linked: 1,
      unchanged: 0,
      conflicts: [{ table: "test_doc", id: draft.id, reason: "different" }],
    });
    // An archive without the final column (an older program's): the final document is a record.
    const older = withoutColumn(
      exportDataArchive(source.context, [DOC]),
      "test_doc",
      "final_at"
    );
    expect(restoreDataArchive(target.context, older, [DOC]).unchanged).toBe(1);
  });
});

describe("restoreDataArchive: sensitive values and digest columns (§13)", () => {
  test("should rebuild each digest with the file's own cipher and leave an empty one empty", () => {
    const source = openFile();
    const sealed = item(source.context).insert({ pin: "1234" });
    const empty = item(source.context).insert({ note: "pinsiz" });
    const plain = exportDataArchive(source.context, [ITEM], {
      plainSensitive: true,
    });
    const target = openFile({ key: OTHER_KEY, time: T0 + 1000 });
    restoreDataArchive(target.context, plain, [ITEM]);
    const digest = createFieldCipher(OTHER_KEY).digest("1234", "test_item.pin");
    expect(
      target.db
        .prepare("SELECT id, pin, pin_digest FROM test_item ORDER BY rowid")
        .all()
    ).toEqual([
      {
        id: sealed.id,
        pin: expect.stringMatching(/^enc:v1:/) as string,
        pin_digest: digest,
      },
      { id: empty.id, pin: null, pin_digest: null },
    ]);
  });

  test("should refuse a folded key or a digest that comes without its column", () => {
    const source = openFile();
    item(source.context).insert({ code: "A", code_key: "A", pin: "1" });
    const zip = exportDataArchive(source.context, [ITEM]);
    const target = openFile({ time: T0 + 1000 });
    for (const [column, rebuilt] of [
      ["code", "code_key"],
      ["pin", "pin_digest"],
    ] as const) {
      let caught: unknown;
      try {
        restoreDataArchive(
          target.context,
          withoutColumn(zip, "test_item", column),
          [ITEM]
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({
        code: "ARCHIVE_INVALID",
        details: { table: "test_item", column: rebuilt },
      });
    }
  });

  test("should take an older archive without a key's column and leave the key unbuilt", () => {
    const source = openFile();
    const record = item(source.context).insert({ note: "eski" });
    const zip = withoutColumn(
      withoutColumn(
        exportDataArchive(source.context, [ITEM]),
        "test_item",
        "code_key"
      ),
      "test_item",
      "code"
    );
    const target = openFile({ time: T0 + 1000 });
    expect(restoreDataArchive(target.context, zip, [ITEM]).inserted).toEqual({
      test_item: 1,
    });
    expect(item(target.context).require(record.id)).toMatchObject({
      code: null,
      code_key: null,
      search: "eski",
    });
  });

  test("should need a cipher with digest for a table with digest columns", () => {
    const source = openFile();
    item(source.context).insert({ pin: "1" });
    const zip = exportDataArchive(source.context, [ITEM]);
    const { encrypt, decrypt } = createFieldCipher(KEY);
    const target = openFile({ cipher: { encrypt, decrypt }, time: T0 + 1000 });
    expect(() => restoreDataArchive(target.context, zip, [ITEM])).toThrow(
      "restoreDataArchive: digest columns need the context's field cipher with digest"
    );
  });

  test("should open a sealed value for a column the program no longer seals", () => {
    const source = openFile();
    const cards = createStore<Rec>(source.context, CARD);
    const full = cards.insert({ secret: "açık" });
    const none = cards.insert({ secret: null });
    const zip = exportDataArchive(source.context, [CARD]);
    const target = openFile({ time: T0 + 1000 });
    restoreDataArchive(target.context, zip, [OPEN_CARD]);
    expect(
      target.db.prepare("SELECT id, secret FROM test_card ORDER BY rowid").all()
    ).toEqual([
      { id: full.id, secret: "açık" },
      { id: none.id, secret: null },
    ]);
    const bare = openFile({ cipher: null, time: T0 + 1000 });
    expect(() => restoreDataArchive(bare.context, zip, [OPEN_CARD])).toThrow(
      "restoreDataArchive: sensitive values need the context's field cipher"
    );
  });

  test("should seal or check a sensitive value the archive does not label, and refuse a number or plain text labelled sealed", () => {
    const { context: source } = openContractDb();
    createStore(source, CONTACT).insert({
      code: "C1",
      code_key: "C1",
      name: "Ada",
      tckn: "10000000146",
      active: true,
    });
    const label = (zip: Uint8Array, value?: "encrypted" | "plain") =>
      edited(zip, (schema) => {
        const column = schema.tables.cari_contact?.columns.find(
          (spec) => spec.name === "tckn"
        ) as ArchiveSchema["tables"][string]["columns"][number];
        if (value === undefined) delete column.sensitive;
        else column.sensitive = value;
      });
    const sealed = exportDataArchive(source, [CONTACT]);
    const plain = exportDataArchive(source, [CONTACT], {
      plainSensitive: true,
    });
    for (const zip of [label(sealed), label(plain)]) {
      const { context, db } = openContractDb();
      restoreDataArchive(context, zip, [CONTACT]);
      const { tckn } = db.prepare("SELECT tckn FROM cari_contact").get() as {
        tckn: string;
      };
      expect(isEncryptedValue(tckn)).toBe(true);
      expect(createStore(context, CONTACT).list()[0]?.tckn).toBe("10000000146");
    }
    const numbered = edited(sealed, (_schema, files) => {
      files["tables/cari_contact.csv"] = (
        files["tables/cari_contact.csv"] as string
      ).replace(/"enc:v1:[^"]*"/, "123");
    });
    const { context } = openContractDb();
    for (const zip of [numbered, label(plain, "encrypted")]) {
      let caught: unknown;
      try {
        restoreDataArchive(context, zip, [CONTACT]);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({
        code: "ARCHIVE_INVALID",
        details: { table: "cari_contact", column: "tckn" },
      });
    }
  });

  test("should list a record whose sealed value the file can no longer open as different", () => {
    const source = openFile();
    const record = item(source.context).insert({ pin: "1234" });
    const zip = exportDataArchive(source.context, [ITEM]);
    const target = openFile({ time: T0 + 1000 });
    restoreDataArchive(target.context, zip, [ITEM]);
    target.db
      .prepare("UPDATE test_item SET pin = ? WHERE id = ?")
      .run(
        createFieldCipher(OTHER_KEY).encrypt("1234", "test_item.pin"),
        record.id
      );
    expect(restoreDataArchive(target.context, zip, [ITEM]).conflicts).toEqual([
      { table: "test_item", id: record.id, reason: "different" },
    ]);
  });
});

describe("restoreDataArchive: declarations", () => {
  test("should restore through a table list holding tables that do not sync", () => {
    const derived: TableDefinition = defineTable({
      name: "test_total",
      prefix: "test_",
      class: "derived",
      columns: { total: { type: "integer" } },
      key: ["total"],
    });
    const source = openFile();
    item(source.context).insert({ note: "x" });
    const target = openFile({ time: T0 + 1000 });
    expect(
      restoreDataArchive(
        target.context,
        exportDataArchive(source.context, [derived, ITEM]),
        [derived, ITEM]
      ).inserted
    ).toEqual({ test_item: 1 });
  });
});
