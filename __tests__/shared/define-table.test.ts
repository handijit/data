import { describe, expect, test } from "vitest";

import {
  columnsOf,
  COMMON_COLUMNS,
  createTableRegistry,
  DATA_TABLES,
  defineTable,
  schemaTable,
} from "../../lib/index";
import type { TableSpec } from "../../lib/index";

const main = (overrides: Partial<TableSpec> = {}): TableSpec => ({
  name: "cari_contact",
  prefix: "cari_",
  class: "main",
  columns: { name: { type: "text" } },
  ...overrides,
});

describe("defineTable", () => {
  test("should freeze a main table with what follows from its class", () => {
    const table = defineTable(
      main({
        columns: {
          code: { type: "text" },
          code_key: { type: "text", businessKey: "code" },
          barcode: { type: "text", nullable: true, businessKey: true },
          name: { type: "text" },
          tckn: { type: "text", nullable: true, sensitive: true },
          pin: { type: "text", sensitive: true },
          pin_digest: { type: "hash", digestOf: "pin" },
          pin_digest_n: { type: "hash", nullable: true, digestOf: "tckn" },
          balance: { type: "integer", scale: "kurus" },
          queue_id: { type: "integer", nullable: true, local: true },
          group_id: { type: "id", nullable: true, references: "cari_group" },
          changed_at: { type: "instant", nullable: true },
        },
        search: ["code", "name"],
        merge: { kind: "latest", column: "changed_at" },
      })
    );
    expect(Object.isFrozen(table)).toBe(true);
    expect(Object.isFrozen(table.columns.name)).toBe(true);
    expect(table).toMatchObject({
      syncable: true,
      commonColumns: true,
      behaviour: "main",
      key: ["id"],
      search: ["code", "name"],
      localColumns: ["queue_id"],
      sensitiveColumns: ["tckn", "pin"],
      linkColumns: [],
    });
    expect(Object.keys(columnsOf(table))).toEqual([
      ...Object.keys(COMMON_COLUMNS),
      ...Object.keys(table.columns),
      "search",
    ]);
  });

  test("should know every class's behaviour, sync and key", () => {
    const ledger = defineTable({
      name: "cari_movement",
      prefix: "cari_",
      class: "ledger",
      columns: {
        amount: { type: "integer", scale: "kurus" },
        reversed_by: { type: "id", nullable: true, link: true },
      },
    });
    expect(ledger).toMatchObject({
      behaviour: "ledger",
      linkColumns: ["reversed_by"],
    });
    const document = defineTable({
      name: "cari_document",
      prefix: "cari_",
      class: "document",
      columns: {
        number: { type: "text", nullable: true },
        cancelled_by: { type: "id", nullable: true, link: true },
      },
      final: "number",
      merge: { kind: "owner-node", column: "number" },
    });
    expect(document.behaviour).toBe("document");
    const packageMain = defineTable({
      name: "paket_lastik_tire",
      prefix: "paket_lastik_",
      class: "package",
      rule: "main",
      columns: { size: { type: "text" } },
    });
    expect(packageMain).toMatchObject({
      behaviour: "main",
      syncable: true,
      commonColumns: true,
    });
    const packageLedger = defineTable({
      name: "paket_lastik_move",
      prefix: "paket_lastik_",
      class: "package",
      rule: "ledger",
      columns: { qty: { type: "integer", scale: "qty4" } },
    });
    expect(packageLedger.behaviour).toBe("ledger");
    const content = defineTable({
      name: "doc_blob",
      prefix: "doc_",
      class: "content",
      columns: { hash: { type: "hash" }, bytes: { type: "blob" } },
    });
    expect(content).toMatchObject({
      key: ["hash"],
      syncable: true,
      commonColumns: false,
      behaviour: "other",
    });
    expect(
      defineTable({
        name: "doc_blob2",
        prefix: "doc_",
        class: "content",
        columns: { hash: { type: "hash" } },
        key: ["hash"],
      }).key
    ).toEqual(["hash"]);
    const reference = defineTable({
      name: "trc_vat",
      prefix: "trc_",
      class: "reference",
      columns: {
        code: { type: "text" },
        valid_from: { type: "date" },
        valid_to: { type: "date" },
      },
      key: ["code", "valid_from"],
    });
    expect(reference).toMatchObject({
      syncable: false,
      key: ["code", "valid_from"],
    });
    const derived = defineTable({
      name: "stock_total",
      prefix: "stock_",
      class: "derived",
      columns: { item_id: { type: "id" }, qty: { type: "integer" } },
      key: ["item_id"],
    });
    expect(derived).toMatchObject({ syncable: false, commonColumns: false });
    expect(Object.keys(columnsOf(derived))).toEqual(["item_id", "qty"]);
    // A table without common columns may have a column named like one.
    expect(
      defineTable({
        name: "data_x",
        prefix: "data_",
        class: "auxiliary",
        columns: { id: { type: "integer" }, version: { type: "integer" } },
        key: ["id"],
      }).key
    ).toEqual(["id"]);
  });

  const broken: [string, TableSpec, string][] = [
    [
      "a bad prefix",
      main({ prefix: "Cari" }),
      "prefix must be letters and digits",
    ],
    [
      "a prefix that is not text",
      main({ prefix: 1 as never }),
      "prefix must be",
    ],
    [
      "a name outside the prefix",
      main({ name: "party_x" }),
      "the name must be lower-case snake_case after the prefix cari_",
    ],
    ["a name that is the prefix", main({ name: "cari_" }), "the name must be"],
    ["an upper-case name", main({ name: "cari_X" }), "the name must be"],
    ["a name that is not text", main({ name: 3 as never }), "the name must be"],
    [
      "an unknown class",
      main({ class: "list" as never }),
      'unknown class "list"',
    ],
    [
      "a package prefix on a main table",
      main({ name: "paket_a_x", prefix: "paket_a_" }),
      'a sector package table has the class "package"',
    ],
    [
      "a package table without its prefix",
      main({ class: "package", rule: "main" }),
      'a sector package table has the class "package"',
    ],
    [
      "a rule outside a package",
      main({ rule: "main" }),
      'a "package" table names its rule',
    ],
    [
      "a package without a rule",
      main({ name: "paket_a_x", prefix: "paket_a_", class: "package" }),
      'a "package" table names its rule',
    ],
    [
      "a package with an unknown rule",
      main({
        name: "paket_a_x",
        prefix: "paket_a_",
        class: "package",
        rule: "list" as never,
      }),
      'rule must be "main" or "ledger"',
    ],
    [
      "a bad column name",
      main({ columns: { Name: { type: "text" } } }),
      "column Name: names are lower-case snake_case",
    ],
    [
      "a search column",
      main({ columns: { search: { type: "text" } } }),
      "the search column comes with search fields; do not declare it",
    ],
    [
      "a firma_id column",
      main({ columns: { firma_id: { type: "id" } } }),
      "no firma_id column: a company is a data file",
    ],
    [
      "a common column",
      main({ columns: { version: { type: "integer" } } }),
      "column version is a common column",
    ],
    [
      "an unknown type",
      main({ columns: { n: { type: "real" as never } } }),
      'column n: unknown type "real"',
    ],
    [
      "a scale on text",
      main({ columns: { n: { type: "text", scale: "kurus" } } }),
      "column n: a scale is one of",
    ],
    [
      "an unknown scale",
      main({ columns: { n: { type: "integer", scale: "usd" as never } } }),
      "column n: a scale is one of",
    ],
    [
      "a sensitive integer",
      main({ columns: { n: { type: "integer", sensitive: true } } }),
      "column n: a sensitive column is text or json",
    ],
    [
      "a local column of an auxiliary table",
      {
        name: "x_q",
        prefix: "x_",
        class: "auxiliary",
        columns: { n: { type: "text", local: true } },
        key: ["n"],
      },
      "only a synced table has local columns",
    ],
    [
      "a bond on a main table",
      main({ columns: { r: { type: "id", nullable: true, link: true } } }),
      "column r: bond columns belong to ledger rows",
    ],
    [
      "a bond that is not nullable",
      {
        name: "x_m",
        prefix: "x_",
        class: "ledger",
        columns: { r: { type: "id", link: true } },
      },
      "a bond column is empty until it is written, so it is nullable",
    ],
    [
      "a reference that is not a table name",
      main({ columns: { g: { type: "id", references: "Group" } } }),
      "column g: references must name a table",
    ],
    [
      "a business key naming no column",
      main({ columns: { k: { type: "text", businessKey: "code" } } }),
      "column k: a business key is a text column",
    ],
    [
      "a business key that is not text",
      main({ columns: { k: { type: "integer", businessKey: true } } }),
      "a business key is a text column",
    ],
    [
      "a sensitive business key",
      main({
        columns: { k: { type: "text", businessKey: true, sensitive: true } },
      }),
      "a business key is a text column",
    ],
    [
      "a local business key",
      main({
        columns: { k: { type: "text", businessKey: true, local: true } },
      }),
      "a business key is a text column",
    ],
    [
      "a business key folding an integer",
      main({
        columns: {
          c: { type: "integer" },
          k: { type: "text", businessKey: "c" },
        },
      }),
      "a business key is a text column",
    ],
    [
      "a business key folding a sensitive column",
      main({
        columns: {
          c: { type: "text", sensitive: true },
          k: { type: "text", businessKey: "c" },
        },
      }),
      "a business key is a text column",
    ],
    [
      "a business key folding a local column",
      main({
        columns: {
          c: { type: "text", local: true },
          k: { type: "text", businessKey: "c" },
        },
      }),
      "a business key is a text column",
    ],
    [
      "a business key folding a business key",
      main({
        columns: {
          c: { type: "text", businessKey: true },
          k: { type: "text", businessKey: "c" },
        },
      }),
      "a business key is a text column",
    ],
    [
      "a digest of no column",
      main({ columns: { d: { type: "hash", digestOf: "pin" } } }),
      "column d: digestOf names the sensitive text column it digests",
    ],
    [
      "a digest of a plain column",
      main({
        columns: {
          pin: { type: "text" },
          d: { type: "hash", digestOf: "pin" },
        },
      }),
      "digestOf names the sensitive text column",
    ],
    [
      "a digest of a sensitive json column",
      main({
        columns: {
          pin: { type: "json", sensitive: true },
          d: { type: "hash", digestOf: "pin" },
        },
      }),
      "digestOf names the sensitive text column",
    ],
    [
      "a digest named by something that is not text",
      main({
        columns: {
          pin: { type: "text", sensitive: true },
          d: { type: "hash", digestOf: 1 as never },
        },
      }),
      "digestOf names the sensitive text column",
    ],
    [
      "a digest that is not a hash",
      main({
        columns: {
          pin: { type: "text", sensitive: true },
          d: { type: "text", digestOf: "pin" },
        },
      }),
      "a digest column is a hash column, neither a bond nor a reference",
    ],
    [
      "a digest that is a reference",
      main({
        columns: {
          pin: { type: "text", sensitive: true },
          d: { type: "hash", digestOf: "pin", references: "x_y" },
        },
      }),
      "a digest column is a hash column",
    ],
    [
      "a digest that is a bond",
      {
        name: "x_m",
        prefix: "x_",
        class: "ledger",
        columns: {
          pin: { type: "text", sensitive: true },
          d: { type: "hash", nullable: true, link: true, digestOf: "pin" },
        },
      },
      "a digest column is a hash column",
    ],
    [
      "a digest local apart from its column",
      main({
        columns: {
          pin: { type: "text", sensitive: true, local: true },
          d: { type: "hash", digestOf: "pin" },
        },
      }),
      "a digest column is local exactly when the column it digests is",
    ],
    [
      "a digest that may not be empty over a column that may",
      main({
        columns: {
          pin: { type: "text", sensitive: true, nullable: true },
          d: { type: "hash", digestOf: "pin" },
        },
      }),
      "its column may be empty, so the digest column is nullable",
    ],
    [
      "a digest in a table without common columns",
      {
        name: "x_c",
        prefix: "x_",
        class: "content",
        columns: {
          hash: { type: "hash" },
          pin: { type: "text", sensitive: true },
          d: { type: "hash", digestOf: "pin" },
        },
      },
      "only tables with common columns keep a digest column",
    ],
    [
      "a search over no column",
      main({ search: ["code"] }),
      "search names code, which is not a column",
    ],
    [
      "a search over a sensitive column",
      main({
        columns: { t: { type: "text", sensitive: true } },
        search: ["t"],
      }),
      "search names t, which is sensitive and never searched",
    ],
    [
      "a search over a local column",
      main({ columns: { t: { type: "text", local: true } }, search: ["t"] }),
      "search names t, which is local",
    ],
    [
      "a search on a table without common columns",
      {
        name: "x_c",
        prefix: "x_",
        class: "content",
        columns: { hash: { type: "hash" }, t: { type: "text" } },
        search: ["t"],
      },
      "only tables with common columns keep a search column the store writes",
    ],
    [
      "final outside a document",
      main({ columns: { n: { type: "text", nullable: true } }, final: "n" }),
      "final belongs to a document table",
    ],
    [
      "final naming a column that is not nullable",
      {
        name: "x_d",
        prefix: "x_",
        class: "document",
        columns: { n: { type: "text" } },
        final: "n",
      },
      "final must name a nullable column, received n",
    ],
    [
      "final naming no column",
      { name: "x_d", prefix: "x_", class: "document", columns: {}, final: "n" },
      "final must name a nullable column, received n",
    ],
    [
      "a key on a main table",
      main({ key: ["name"] }),
      "a table with common columns is keyed by id",
    ],
    [
      "a content table without a hash",
      {
        name: "x_c",
        prefix: "x_",
        class: "content",
        columns: { hash: { type: "text" } },
      },
      'a content table has a "hash" column of type hash',
    ],
    [
      "a content table keyed otherwise",
      {
        name: "x_c",
        prefix: "x_",
        class: "content",
        columns: { hash: { type: "hash" }, n: { type: "text" } },
        key: ["n"],
      },
      "a content table is keyed by hash",
    ],
    [
      "a content table keyed by two columns",
      {
        name: "x_c",
        prefix: "x_",
        class: "content",
        columns: { hash: { type: "hash" }, n: { type: "text" } },
        key: ["hash", "n"],
      },
      "a content table is keyed by hash",
    ],
    [
      "a reference table without code",
      {
        name: "x_r",
        prefix: "x_",
        class: "reference",
        columns: { valid_from: { type: "date" }, valid_to: { type: "date" } },
        key: ["valid_from"],
      },
      "a reference table has code, valid_from and valid_to",
    ],
    [
      "a reference table with a text valid_from",
      {
        name: "x_r",
        prefix: "x_",
        class: "reference",
        columns: {
          code: { type: "text" },
          valid_from: { type: "text" },
          valid_to: { type: "date" },
        },
        key: ["code"],
      },
      "a reference table has code",
    ],
    [
      "a reference table without valid_to",
      {
        name: "x_r",
        prefix: "x_",
        class: "reference",
        columns: { code: { type: "text" }, valid_from: { type: "date" } },
        key: ["code"],
      },
      "a reference table has code",
    ],
    [
      "an auxiliary table without a key",
      {
        name: "x_a",
        prefix: "x_",
        class: "auxiliary",
        columns: { n: { type: "text" } },
      },
      "a table without common columns names its key",
    ],
    [
      "an auxiliary table with an empty key",
      {
        name: "x_a",
        prefix: "x_",
        class: "auxiliary",
        columns: { n: { type: "text" } },
        key: [],
      },
      "a table without common columns names its key",
    ],
    [
      "a key naming no column",
      {
        name: "x_a",
        prefix: "x_",
        class: "auxiliary",
        columns: { n: { type: "text" } },
        key: ["m"],
      },
      "key names m, which is not a column",
    ],
    [
      "a merge rule on a ledger",
      {
        name: "x_m",
        prefix: "x_",
        class: "ledger",
        columns: { n: { type: "text" } },
        merge: { kind: "latest", column: "n" },
      },
      "a merge rule belongs to a table whose rows change",
    ],
    [
      "an unknown merge kind",
      main({ merge: { kind: "first", column: "name" } as never }),
      'merge.kind is "latest" or "owner-node"',
    ],
    [
      "a merge rule naming no column",
      main({ merge: { kind: "latest", column: "at" } }),
      "merge names at, which is not a column",
    ],
  ];

  test.each(broken)("should refuse %s", (_label, spec, message) => {
    expect(() => defineTable(spec)).toThrow(TypeError);
    expect(() => defineTable(spec)).toThrow(message);
  });

  test("should name the table in its refusal", () => {
    expect(() => defineTable(main({ prefix: "X" }))).toThrow(
      'defineTable("cari_contact"): prefix must be letters and digits ending in "_" (catalog §2.6), received "X"'
    );
  });
});

describe("schemaTable, DATA_TABLES", () => {
  test("should declare a module's version table", () => {
    expect(schemaTable("party_")).toMatchObject({
      name: "party_schema",
      class: "auxiliary",
      key: ["id"],
      syncable: false,
    });
  });

  test("should declare the package's own tables in a sound registry", () => {
    const registry = createTableRegistry(...Object.values(DATA_TABLES));
    expect(registry.problems()).toEqual([]);
    expect(registry.list().map((table) => table.name)).toEqual([
      "data_schema",
      "data_company",
      "data_node",
      "data_journal",
      "data_merge_map",
      "data_tombstone",
      "data_sample",
      "data_sequence",
      "data_legacy_map",
      "data_legacy_origin",
      "data_import_profile",
    ]);
    expect(registry.syncOrder().map((table) => table.name)).toEqual([
      "data_company",
      "data_merge_map",
      "data_tombstone",
      "data_import_profile",
    ]);
    expect(DATA_TABLES.importProfile.localColumns).toEqual(["watched_folder"]);
    expect(Object.isFrozen(DATA_TABLES)).toBe(true);
  });
});

describe("createTableRegistry", () => {
  const table = (
    name: string,
    columns: TableSpec["columns"] = {},
    cls: TableSpec["class"] = "main"
  ) =>
    defineTable(
      cls === "auxiliary"
        ? {
            name,
            prefix: "x_",
            class: cls,
            columns: { n: { type: "integer" }, ...columns },
            key: ["n"],
          }
        : { name, prefix: "x_", class: cls, columns }
    );

  test("should register, find and list tables, refusing a name twice and an unknown one", () => {
    const a = table("x_a");
    const registry = createTableRegistry(a);
    expect(registry.register(table("x_b"))).toBe(registry);
    expect(registry.has("x_a")).toBe(true);
    expect(registry.has("x_z")).toBe(false);
    expect(registry.get("x_a")).toBe(a);
    expect(() => registry.get("x_z")).toThrow(
      "createTableRegistry: no table named x_z"
    );
    expect(() => registry.register(table("x_a"))).toThrow(
      "createTableRegistry: x_a is registered twice"
    );
    expect(createTableRegistry().list()).toEqual([]);
  });

  test("should order synced tables after what they reference, keeping a cycle in registration order", () => {
    const registry = createTableRegistry(
      table("x_line", {
        doc_id: { type: "id", references: "x_doc" },
        queue: { type: "integer", references: "x_queue" },
      }),
      table("x_doc", {
        party_id: { type: "id", references: "x_party" },
        parent_id: { type: "id", nullable: true, references: "x_doc" },
      }),
      table("x_party"),
      table("x_queue", {}, "auxiliary"),
      table("x_p", { q_id: { type: "id", references: "x_q" } }),
      table("x_q", {
        p_id: { type: "id", references: "x_p" },
        gone: { type: "id", references: "x_none" },
      })
    );
    expect(registry.syncOrder().map((entry) => entry.name)).toEqual([
      "x_party",
      "x_doc",
      "x_line",
      "x_q",
      "x_p",
    ]);
  });

  test("should name a reference to an unregistered table and a local column pointing at a synced one", () => {
    const registry = createTableRegistry(
      table("x_a", {
        b_id: { type: "id", references: "x_b" },
        c_id: { type: "id", nullable: true, local: true, references: "x_c" },
        q_id: {
          type: "integer",
          nullable: true,
          local: true,
          references: "x_q",
        },
        plain: { type: "text" },
      }),
      table("x_c"),
      table("x_q", {}, "auxiliary")
    );
    expect(registry.problems()).toEqual([
      "x_a.b_id references x_b, which is not registered",
      "x_a.c_id is local but points at x_c, which is not auxiliary (data contract §2.6)",
    ]);
  });
});
