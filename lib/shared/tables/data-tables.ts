import type { TableDefinition } from "./define-table";
import { defineTable } from "./define-table";

/**
 * The version table every package's module migration keeps (`<prefix>schema`, auxiliary):
 * one row, `id = 1`, with the version of the package's tables.
 */
export const schemaTable = (prefix: string): TableDefinition =>
  defineTable({
    name: `${prefix}schema`,
    prefix,
    class: "auxiliary",
    columns: { id: { type: "integer" }, version: { type: "integer" } },
    key: ["id"],
    description: "The version of the package's tables (module migration).",
  });

const PREFIX = "data_";

/**
 * The tables `@handijitcom/data` owns (data contract §1.1), as `migrateDataTables` makes them.
 * Register them first: `createTableRegistry(...Object.values(DATA_TABLES), …)`. The calls are
 * marked pure, so a page that never reads them does not bundle the declarations.
 */
export const DATA_TABLES = /* @__PURE__ */ Object.freeze({
  schema: /* @__PURE__ */ schemaTable(PREFIX),
  company: /* @__PURE__ */ defineTable({
    name: "data_company",
    prefix: PREFIX,
    class: "main",
    columns: {
      name: { type: "text", specName: "firma_adi" },
      legal_name: { type: "text", nullable: true, specName: "unvan" },
      tax_office: { type: "text", nullable: true, specName: "vergi_dairesi" },
      tax_number: { type: "text", nullable: true, specName: "vergi_no" },
      address: { type: "text", nullable: true, specName: "adres" },
      district: { type: "text", nullable: true, specName: "ilce" },
      city: { type: "text", nullable: true, specName: "il" },
      postal_code: { type: "text", nullable: true, specName: "posta_kodu" },
      first_name: { type: "text", nullable: true, specName: "ad" },
      last_name: { type: "text", nullable: true, specName: "soyad" },
      phone: { type: "text", nullable: true, specName: "telefon" },
      email: { type: "text", nullable: true, specName: "eposta" },
      logo_document_id: { type: "id", nullable: true, specName: "logo" },
      time_zone: { type: "text", specName: "saat_dilimi" },
      base_currency: { type: "text", specName: "ana_para_birimi" },
    },
    description:
      "The company this data file is (one row; synced to its branches).",
  }),
  companyLogo: /* @__PURE__ */ defineTable({
    name: "data_company_logo",
    prefix: PREFIX,
    class: "auxiliary",
    columns: {
      id: { type: "integer" },
      mime: { type: "text" },
      bytes: { type: "blob" },
      updated_at: { type: "instant" },
    },
    key: ["id"],
    description:
      "The company's logo as a printout embeds it: the image's bytes and type (one row).",
  }),
  node: /* @__PURE__ */ defineTable({
    name: "data_node",
    prefix: PREFIX,
    class: "auxiliary",
    columns: {
      node_id: { type: "id" },
      created_at: { type: "instant" },
      origin: { type: "text" },
      restored_from_backup: { type: "text", nullable: true },
      number_prefix: { type: "text" },
    },
    key: ["node_id"],
    description:
      "This installation: its node id, how it came to be, its number prefix.",
  }),
  journal: /* @__PURE__ */ defineTable({
    name: "data_journal",
    prefix: PREFIX,
    class: "auxiliary",
    columns: {
      seq: { type: "integer" },
      at: { type: "instant" },
      actor_user_id: { type: "text", nullable: true },
      actor_node_id: { type: "id" },
      table_name: { type: "text" },
      row_id: { type: "text" },
      op: { type: "text" },
      version: { type: "integer", nullable: true },
      changes: { type: "json" },
      reason: { type: "text", nullable: true },
      prev_hash: { type: "hash" },
      hash: { type: "hash" },
      salt: { type: "text", nullable: true },
    },
    key: ["seq"],
    description:
      "The audit trail: who changed what and when, in a SHA-256 hash chain.",
  }),
  mergeMap: /* @__PURE__ */ defineTable({
    name: "data_merge_map",
    prefix: PREFIX,
    class: "ledger",
    columns: {
      table_name: { type: "text" },
      old_id: { type: "id" },
      new_id: { type: "id" },
    },
    description:
      "Two records merged into one: the old id and the id that replaced it.",
  }),
  tombstone: /* @__PURE__ */ defineTable({
    name: "data_tombstone",
    prefix: PREFIX,
    class: "ledger",
    columns: {
      table_name: { type: "text" },
      row_id: { type: "text" },
      purged_at: { type: "instant" },
    },
    description:
      "A record destroyed (KVKK disposal): the sync destroys it on every node.",
  }),
  sample: /* @__PURE__ */ defineTable({
    name: "data_sample",
    prefix: PREFIX,
    class: "auxiliary",
    columns: {
      table_name: { type: "text" },
      row_id: { type: "text" },
      created_at: { type: "instant" },
    },
    key: ["table_name", "row_id"],
    description:
      "The sample records, which counts may skip and one command removes.",
  }),
  sequence: /* @__PURE__ */ defineTable({
    name: "data_sequence",
    prefix: PREFIX,
    class: "auxiliary",
    columns: { key: { type: "text" }, value: { type: "integer" } },
    key: ["key"],
    description:
      "Number series (document numbers, codes), gapless within a transaction.",
  }),
  legacyMap: /* @__PURE__ */ defineTable({
    name: "data_legacy_map",
    prefix: PREFIX,
    class: "auxiliary",
    columns: {
      table_name: { type: "text" },
      old_id: { type: "integer" },
      new_id: { type: "id" },
    },
    key: ["table_name", "old_id"],
    description:
      "Integer ids of a 1.x file and the UUIDv7s they became (data contract §10.2).",
  }),
  legacyOrigin: /* @__PURE__ */ defineTable({
    name: "data_legacy_origin",
    prefix: PREFIX,
    class: "auxiliary",
    columns: {
      id: { type: "integer" },
      company_id: { type: "id" },
      oldest_at: { type: "instant" },
      first_depot_at: { type: "instant" },
      stable: { type: "boolean" },
      source_program: { type: "text" },
      source_version: { type: "text" },
      recorded_at: { type: "instant" },
    },
    key: ["id"],
    description:
      "The origin of a file moved from 1.x: its company id and the two instants it is derived from (one row).",
  }),
  importProfile: /* @__PURE__ */ defineTable({
    name: "data_import_profile",
    prefix: PREFIX,
    class: "main",
    columns: {
      kind: { type: "text" },
      name: { type: "text" },
      name_key: { type: "text", businessKey: "name" },
      settings: { type: "json" },
      // The folder is a path of this installation (data contract §2.6): never synced.
      watched_folder: { type: "text", nullable: true, local: true },
    },
    description:
      "Saved import formats: how a recurring file is read and mapped (synced to branches), and the folder this installation watches for it (local).",
  }),
});
