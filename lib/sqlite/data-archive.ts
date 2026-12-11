import { Buffer } from "node:buffer";

import {
  collisionKey,
  columnsOf,
  compareLedgerRows,
  DATA_TEXTS,
  DataError,
  isId,
  nodeShortName,
  SchemaTooNewError,
  searchText,
  uniqueKey,
} from "@handijitcom/data";
import type {
  ColumnType,
  ScaleName,
  TableClass,
  TableDefinition,
} from "@handijitcom/data";
import { extractZip, listZip, writeZip } from "@handijitcom/data/sheet";

import type { SqlValue } from "./connection";
import { identifier } from "./connection";
import type { DataContext } from "./context";
import { isEncryptedValue } from "./field-cipher";

/** One column as the archive's `schema.json` describes it (data contract §12.4). */
export type ArchiveColumn = {
  name: string;
  type: ColumnType;
  nullable: boolean;
  /** A scaled whole number's scale (data contract §4.1). */
  scale?: ScaleName;
  /** The table its id points at. */
  references?: string;
  /** A sensitive column: kept as the file holds it (`encrypted`) or opened (`plain`). */
  sensitive?: "encrypted" | "plain";
};

/** One table of the archive: its class, its columns and its CSV file. */
export type ArchiveTable = {
  class: TableClass;
  rule?: "main" | "ledger";
  file: string;
  rows: number;
  columns: ArchiveColumn[];
};

/** The archive's `schema.json`: what a reader needs to take every value back exactly. */
export type ArchiveSchema = {
  format: 1;
  created_at: string;
  company_id: string | null;
  node_id: string;
  /** Each module's schema version (`<name>_schema`), so a newer archive is refused. */
  schemas: Record<string, number>;
  tables: Record<string, ArchiveTable>;
};

/** An archive read back: its schema and each table's rows, values typed by their columns. */
export type DataArchive = {
  schema: ArchiveSchema;
  rows: Record<string, Record<string, SqlValue>[]>;
};

/** A business key a restored record got instead of the one another record holds. */
export type ArchiveRenamedKey = { column: string; from: string; to: string };

/**
 * A record of the archive that met a record of the file (data contract §11.5), recorded in the
 * journal too (an `event` of type `data.archive_conflict` on the record, with the source node
 * and the archive's values), so nothing is lost silently:
 *
 * - `renamed`: its unique business key was taken by another record; it was added with the
 *   key made distinct (`keys`), for the user to merge the two records or correct the code.
 * - `different`: the file holds the same record (the same UUIDv7, §2.3) with other values. The
 *   file's record stays: the three-way merge of §11.5 needs the common ancestor a sync keeps,
 *   which an archive has not; the event keeps the archive's differing values.
 * - `unique`: a unique column no declaration names a business key was taken; the record was
 *   left out, the event keeps its values.
 * - `dependent`: the record points (a declared `references` column) at a record left out
 *   (`unique` or `dependent`), named in `on`; it was left out too, the event keeps its values.
 * - `link`: the same ledger row (or final document) holds another non-empty bond (`reversed_by`)
 *   than the archive's, a double reversal (§11.5): the bond of the later `updated_at` (then the
 *   larger node id) is kept, the event keeps both for the user to close the extra one with a
 *   reversal.
 */
export type ArchiveConflict =
  | { table: string; id: string; reason: "renamed"; keys: ArchiveRenamedKey[] }
  | { table: string; id: string; reason: "different" | "unique" }
  | {
      table: string;
      id: string;
      reason: "dependent";
      on: { table: string; id: string };
    }
  | { table: string; id: string; reason: "link"; columns: string[] };

/** What a restore did: rows added per table, rows already there, records that met others. */
export type ArchiveRestore = {
  inserted: Record<string, number>;
  /**
   * Rows the file already held as the archive does: the same values, a record the unique key
   * rule renamed on an earlier restore, or a ledger row the file has bonded since.
   */
  unchanged: number;
  /**
   * Ledger rows (and final documents) whose bond column (`reversed_by`) the archive's later
   * value filled in (§11.5: the bond merges last writer wins), with its `version` and
   * `updated_at`.
   */
  linked: number;
  conflicts: ArchiveConflict[];
  /** Archive tables this program does not declare: left out, never guessed. */
  unknownTables: string[];
};

/** The program's table declarations: a list, or its registry (`createTableRegistry`). */
type Tables =
  readonly TableDefinition[] | { syncOrder: () => readonly TableDefinition[] };

const SCHEMA_FILE = "schema.json";
const CRLF = "\r\n";

/**
 * The tables the archive holds (data contract §12.4): main, ledger, document, content and
 * package ones, a registry's in its sync order (each after the tables it references).
 */
const archived = (tables: Tables): readonly TableDefinition[] =>
  Array.isArray(tables)
    ? (tables as readonly TableDefinition[]).filter((table) => table.syncable)
    : (tables as { syncOrder: () => readonly TableDefinition[] }).syncOrder();

/** The columns that travel: every column but local ones (data contract §2.6). */
const travelling = (table: TableDefinition): [string, ColumnType][] =>
  Object.entries(columnsOf(table))
    .filter(([, spec]) => spec.local !== true)
    .map(([name, spec]) => [name, spec.type]);

/** A synced row's key: its id, or a content row's digest (data contract §1). */
const keyOf = (table: TableDefinition): string =>
  table.commonColumns ? "id" : "hash";

/** The module schema versions the file holds (`<name>_schema`, id 1). */
const schemaVersions = (context: DataContext): Record<string, number> => {
  const names = context.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB '*_schema' ORDER BY name"
    )
    .all() as { name: string }[];
  const versions: Record<string, number> = {};
  for (const { name } of names) {
    const row = context.db
      .prepare(
        `SELECT version FROM ${identifier(name, "table name")} WHERE id = 1`
      )
      .get() as { version: number } | undefined;
    if (row !== undefined)
      versions[name.slice(0, -"_schema".length)] = row.version;
  }
  return versions;
};

/** A CSV field: text always quoted (so `""` is an empty text and nothing is NULL), bytes as base64. */
const field = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "bigint")
    return String(value);
  const text =
    value instanceof Uint8Array
      ? Buffer.from(value).toString("base64")
      : String(value);
  return `"${text.replaceAll('"', '""')}"`;
};

/**
 * Parses the archive's own CSV: RFC 4180 with `,`, CRLF or LF; a quoted field is text (an
 * empty one is ""), an empty unquoted field is NULL, an unquoted one is a number.
 */
const parseArchiveCsv = (
  text: string
): (string | { raw: string } | null)[][] => {
  const rows: (string | { raw: string } | null)[][] = [];
  let row: (string | { raw: string } | null)[] = [];
  let at = 0;
  const bad = (): never => {
    throw new TypeError("not an archive CSV");
  };
  while (at < text.length) {
    if (text[at] === '"') {
      let value = "";
      at += 1;
      for (;;) {
        const close = text.indexOf('"', at);
        if (close === -1) bad();
        value += text.slice(at, close);
        if (text[close + 1] === '"') {
          value += '"';
          at = close + 2;
        } else {
          at = close + 1;
          break;
        }
      }
      row.push(value);
    } else {
      let end = at;
      while (end < text.length && !",\r\n".includes(text[end] as string))
        end += 1;
      const raw = text.slice(at, end);
      row.push(raw === "" ? null : { raw });
      at = end;
    }
    const next = text[at];
    if (next === ",") {
      at += 1;
      if (at === text.length) row.push(null);
    } else if (next === "\r" || next === "\n") {
      at += next === "\r" && text[at + 1] === "\n" ? 2 : 1;
      rows.push(row);
      row = [];
    } else if (next !== undefined) bad();
  }
  if (row.length > 0) rows.push(row);
  return rows;
};

const typed = (
  cell: string | { raw: string } | null,
  column: ArchiveColumn
): SqlValue => {
  if (cell === null) return null;
  if (typeof cell === "object") {
    if (!/^-?\d+$/.test(cell.raw)) throw new TypeError("not an archive number");
    const big = BigInt(cell.raw);
    return big >= BigInt(Number.MIN_SAFE_INTEGER) &&
      big <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(big)
      : big;
  }
  return column.type === "blob"
    ? new Uint8Array(Buffer.from(cell, "base64"))
    : cell;
};

/**
 * The open-format full archive (data contract §12.4, §4.4, "açık biçimli arşiv"):
 * one zip with `schema.json` (each table's class, each column's type, scale, reference and
 * whether it is sensitive, each module's schema version) and `tables/<table>.csv` per main,
 * ledger, document, content and package table, business-history ledgers included. Values are
 * raw: whole numbers as they are stored (no decimal point, `,` between fields), text quoted,
 * NULL empty, bytes base64. Derived, auxiliary and reference tables and local columns stay out.
 * Sensitive values stay encrypted unless `plainSensitive` (a user allowed to see them, warned);
 * the cipher of the context opens them then. Never limited by the subscription (data contract
 * §11.9): an export is not a write.
 */
export const exportDataArchive = (
  context: DataContext,
  tables: Tables,
  {
    plainSensitive = false,
    now = new Date(),
  }: { plainSensitive?: boolean; now?: Date } = {}
): Uint8Array => {
  if (plainSensitive && context.cipher === null)
    throw new TypeError(
      "exportDataArchive: plainSensitive needs the context's field cipher"
    );
  const company = context.db
    .prepare("SELECT id FROM data_company LIMIT 1")
    .get() as { id: string } | undefined;
  const schema: ArchiveSchema = {
    format: 1,
    created_at: now.toISOString(),
    company_id: company?.id ?? null,
    node_id: context.nodeId,
    schemas: schemaVersions(context),
    tables: {},
  };
  const files: { name: string; data: Uint8Array }[] = [];
  for (const table of archived(tables)) {
    const name = identifier(table.name, "table name");
    const columns = travelling(table);
    const sensitive = new Set(table.sensitiveColumns);
    const rows = context.db
      .prepare(
        `SELECT ${columns.map(([column]) => column).join(", ")} FROM ${name} ORDER BY rowid`
      )
      .all() as Record<string, unknown>[];
    const lines = [columns.map(([column]) => field(column)).join(",")];
    for (const row of rows)
      lines.push(
        columns
          .map(([column]) => {
            const value = row[column];
            return plainSensitive &&
              sensitive.has(column) &&
              typeof value === "string"
              ? field(
                  (
                    context.cipher as NonNullable<DataContext["cipher"]>
                  ).decrypt(value, `${name}.${column}`)
                )
              : field(value);
          })
          .join(",")
      );
    const file = `tables/${name}.csv`;
    files.push({
      name: file,
      data: new TextEncoder().encode(lines.join(CRLF) + CRLF),
    });
    schema.tables[name] = {
      class: table.class,
      ...(table.rule === undefined ? {} : { rule: table.rule }),
      file,
      rows: rows.length,
      columns: columns.map(([column, type]) => {
        const spec = columnsOf(table)[
          column
        ] as TableDefinition["columns"][string];
        return {
          name: column,
          type,
          nullable: spec.nullable === true,
          ...(spec.scale === undefined ? {} : { scale: spec.scale }),
          ...(spec.references === undefined
            ? {}
            : { references: spec.references }),
          ...(sensitive.has(column)
            ? {
                sensitive: plainSensitive
                  ? ("plain" as const)
                  : ("encrypted" as const),
              }
            : {}),
        };
      }),
    };
  }
  files.unshift({
    name: SCHEMA_FILE,
    data: new TextEncoder().encode(`${JSON.stringify(schema, null, 2)}\n`),
  });
  return writeZip(files, now);
};

/**
 * Reads an archive made by `exportDataArchive`: its schema and each table's rows, every value
 * typed by its column (a whole number past the safe range as a bigint, bytes from base64). A
 * file that is not such an archive throws `DataError` (`ARCHIVE_INVALID`).
 */
export const readDataArchive = (
  bytes: Uint8Array,
  texts: { archiveInvalid: string } = DATA_TEXTS.store
): DataArchive => {
  try {
    const entries = listZip(bytes);
    const text = (name: string): string => {
      const entry = entries.get(name);
      if (entry === undefined) throw new TypeError(`no ${name}`);
      return extractZip(bytes, entry).toString("utf8");
    };
    const schema = JSON.parse(text(SCHEMA_FILE)) as ArchiveSchema;
    if (
      schema.format !== 1 ||
      !isId(schema.node_id) ||
      typeof schema.tables !== "object" ||
      schema.tables === null
    )
      throw new TypeError("not format 1");
    const rows: DataArchive["rows"] = {};
    for (const [name, table] of Object.entries(schema.tables)) {
      const [header, ...lines] = parseArchiveCsv(text(table.file));
      const names = table.columns.map((column) => column.name);
      if (
        JSON.stringify(header) !== JSON.stringify(names) ||
        lines.length !== table.rows
      )
        throw new TypeError(`${name} does not match its schema`);
      rows[name] = lines.map((line) => {
        if (line.length !== names.length)
          throw new TypeError(`${name}: a short row`);
        return Object.fromEntries(
          table.columns.map((column, index) => [
            column.name,
            typed(line[index] ?? null, column),
          ])
        );
      });
    }
    return { schema, rows };
  } catch (error) {
    throw new DataError(texts.archiveInvalid, "ARCHIVE_INVALID", {
      cause: error,
    });
  }
};

const isUniqueViolation = (error: unknown): boolean =>
  error instanceof Error &&
  "errcode" in error &&
  // SQLITE_CONSTRAINT_UNIQUE (https://www.sqlite.org/rescode.html); a taken key was read first.
  error.errcode === 2067;

const same = (a: unknown, b: unknown): boolean =>
  a instanceof Uint8Array && b instanceof Uint8Array
    ? Buffer.from(a).equals(Buffer.from(b))
    : Object.is(a, b);

/** The event a restore records for a record that met another (`ArchiveConflict`). */
const CONFLICT_EVENT = "data.archive_conflict";

/** A record an archive row points at (a declared `references` column). */
type ArchiveReference = { table: string; id: string };

/** An added row's declared reference. */
type ArchivePointer = { table: string; id: string; on: ArchiveReference };

/** The rows a pass left out, per table and id: the record each points at, or `null` (`unique`). */
type ArchiveLeftOut = Map<string, Map<string, ArchiveReference | null>>;

/** A pass added rows that point at rows it left out after them; the next leaves all of them out. */
class Unsettled extends Error {
  constructor(readonly leftOut: ArchiveLeftOut) {
    super("restoreDataArchive: rows to leave out on the next pass");
  }
}

/** One `PRAGMA foreign_key_check` row (https://www.sqlite.org/pragma.html#pragma_foreign_key_check). */
type ForeignKeyViolation = { rowid: number; parent: string };

/**
 * Takes an archive back into the same engine's file (data contract §12.4): every row with its
 * own id, version and instants, in one transaction, the tables in sync order (references
 * deferred to the commit), each added row journaled (`insert`, reason "Arşivden geri
 * yüklendi") after the context's write hook allowed it. A row the file already holds exactly is
 * left as it is. A record that meets another follows the unique key rule of §11.5: one whose
 * business key (`businessKey`) another record holds is added with the key made distinct
 * (`<key>-<source node's short name>`, `collisionKey`, `nodeShortName`); every meeting is listed
 * in `conflicts` and recorded in the journal (`ArchiveConflict`); nothing of the file is
 * overwritten. A record that points (a declared `references` column) at a record left out is
 * left out too (`dependent`), wherever it stands: when a pass added rows before the record they
 * point at was left out (a tree's child ahead of its parent, a reference cycle), the restore runs
 * once more with those rows and every row pointing at them in turn left out from the start, each
 * left-out row keeping its reason (in a cycle the row whose unique value is taken stays `unique`
 * and the other points at it); only the last pass is written (the write hook sees each pass). The
 * folded key column and `search` are rebuilt from the values, never taken from the archive, so
 * a forged key cannot slip past the live unique index; so is a digest column (`digestOf`), with
 * the file's own cipher, so a lookup still finds a value moved from a file of another field key
 * (a `plainSensitive` archive). A folded key or a digest without the column it is made of is
 * `ARCHIVE_INVALID`. A record renamed on an earlier restore counts as unchanged, so
 * a rename is recorded once; the other meetings are listed and recorded on every restore. That
 * holds both ways and for ledger rows too: the file keeps `<key>-<source node>` for the
 * archive's `<key>`, or the archive (taken back from a node that renamed this file's record)
 * gives `<key>-<this node>` for the file's `<key>`; the file keeps its own key.
 *
 * Ledger rows (and documents final on both sides) follow the ledger rule of §11.5: content is
 * compared without the bond columns (`reversed_by`), `version` and `updated_at`; the same
 * content is unchanged, a bond merges last writer wins (`linked`; two different bonds also as a
 * `link` conflict; the row's `version` past the file's, the journal at the file's clock);
 * different content under one id is an integrity error: the restore is
 * refused with `DataError` (`ARCHIVE_LEDGER_CHANGED`, `details.table`/`id`/`fields`) and
 * nothing is written. A row that still points at a record neither the archive nor the file
 * gives (a reference the declaration does not name, or a damaged archive) refuses the restore
 * with `DataError` (`ARCHIVE_REFERENCE`, `details.table`/`id`/`references`) before the commit.
 *
 * Sensitive values follow the program's declaration, never the archive's label (data contract
 * §13): a column the program declares sensitive is stored only sealed with the file's field
 * key: a value the archive gives in plain is encrypted, a sealed one must open with the file's
 * key; a column it does not declare sensitive is stored plain (a sealed value is opened). A
 * sealed value the file's key cannot open (an archive of another company file) throws
 * `DataError` (`ARCHIVE_KEY_MISMATCH`) before anything is written; plain text where the archive
 * says the value is sealed, or a number in a sensitive column, is `ARCHIVE_INVALID`. An archive
 * of a newer schema throws `SchemaTooNewError`; a column the declaration does not have is
 * `ARCHIVE_INVALID`; a table with sensitive values and no field cipher in the context throws
 * `TypeError`.
 */
export const restoreDataArchive = (
  context: DataContext,
  bytes: Uint8Array,
  tables: Tables
): ArchiveRestore => {
  const { texts } = context;
  const archive = readDataArchive(bytes, texts);
  const versions = schemaVersions(context);
  for (const [module, version] of Object.entries(archive.schema.schemas)) {
    const known = versions[module];
    if (known !== undefined && version > known)
      throw new SchemaTooNewError(version, known, `${module} archive`);
  }
  const declared = archived(tables);
  const sourceNode = archive.schema.node_id;
  const short = nodeShortName(sourceNode);
  const ownShort = nodeShortName(context.nodeId);
  /** One pass in one transaction; throws `Unsettled` when an added row points at a left-out one. */
  const restoreOnce = (settled: ArchiveLeftOut): ArchiveRestore => {
    const result: ArchiveRestore = {
      inserted: {},
      unchanged: 0,
      linked: 0,
      conflicts: [],
      unknownTables: Object.keys(archive.schema.tables).filter(
        (name) => !declared.some((table) => table.name === name)
      ),
    };
    /** The ids left out per table (`unique`, `dependent`), so the rows that point at them follow. */
    const leftOut: ArchiveLeftOut = new Map();
    /** The rows added per table, for the reference check before the commit. */
    const added: { table: string; key: string; ids: Set<string> }[] = [];
    /** Each declared reference of an added row, so one pointing at a row left out later is seen. */
    const pointers: ArchivePointer[] = [];
    context.transaction(() => {
      context.db.exec("PRAGMA defer_foreign_keys = ON");
      for (const table of declared) {
        const described = archive.schema.tables[table.name];
        if (described === undefined) continue;
        const name = identifier(table.name, "table name");
        const allowed = new Map(travelling(table));
        for (const column of described.columns)
          if (allowed.get(column.name) !== column.type)
            throw new DataError(texts.archiveInvalid, "ARCHIVE_INVALID", {
              details: { table: table.name, column: column.name },
            });
        // A folded key or a digest travels only with the column it is made of: it is rebuilt,
        // never taken.
        const given = new Set(described.columns.map((column) => column.name));
        for (const [column, spec] of Object.entries(table.columns))
          if (
            given.has(column) &&
            ((typeof spec.businessKey === "string" &&
              !given.has(spec.businessKey)) ||
              (spec.digestOf !== undefined && !given.has(spec.digestOf)))
          )
            throw new DataError(texts.archiveInvalid, "ARCHIVE_INVALID", {
              details: { table: table.name, column },
            });
        const key = keyOf(table);
        const sensitive = new Set(table.sensitiveColumns);
        const labels = new Map(
          described.columns.map((column) => [column.name, column.sensitive])
        );
        if (
          context.cipher === null &&
          described.columns.some(
            (column) =>
              sensitive.has(column.name) || column.sensitive === "encrypted"
          )
        )
          throw new TypeError(
            "restoreDataArchive: sensitive values need the context's field cipher"
          );
        const cipher = context.cipher as NonNullable<DataContext["cipher"]>;
        /** The digest columns (`digestOf`) whose sensitive column the archive gives. */
        const digests = Object.entries(table.columns).flatMap(
          ([column, spec]) =>
            spec.digestOf !== undefined && given.has(spec.digestOf)
              ? [{ column, source: spec.digestOf }]
              : []
        );
        if (digests.length > 0 && typeof cipher.digest !== "function")
          throw new TypeError(
            "restoreDataArchive: digest columns need the context's field cipher with digest"
          );
        /** A sealed value opened with the file's key, or the refusal naming where. */
        const open = (column: string, value: string): string => {
          try {
            return cipher.decrypt(value, `${name}.${column}`);
          } catch {
            throw new DataError(
              texts.archiveKeyMismatch,
              "ARCHIVE_KEY_MISMATCH",
              { details: { table: table.name, column } }
            );
          }
        };
        /** A sensitive value to compare: opened, or as stored when the file's own is unreadable. */
        const opened = (column: string, value: unknown): unknown => {
          if (typeof value !== "string") return value;
          try {
            return cipher.decrypt(value, `${name}.${column}`);
          } catch {
            return value;
          }
        };
        const invalid = (column: string): never => {
          throw new DataError(texts.archiveInvalid, "ARCHIVE_INVALID", {
            details: { table: table.name, column },
          });
        };
        /** A value as the file keeps it: the declaration decides what is sealed (§13). */
        const stored = (column: string, value: SqlValue): SqlValue => {
          const label = labels.get(column);
          if (!sensitive.has(column))
            return label === "encrypted" && typeof value === "string"
              ? open(column, value)
              : value;
          if (value === null) return null;
          if (typeof value !== "string") return invalid(column);
          if (label !== "plain" && isEncryptedValue(value)) {
            open(column, value);
            return value;
          }
          if (label === "encrypted") return invalid(column);
          return cipher.encrypt(value, `${name}.${column}`);
        };
        /** The business keys: each key column and the text column it is made of. */
        const businessKeys = Object.entries(table.columns).flatMap(
          ([column, spec]) =>
            spec.businessKey === undefined
              ? []
              : [
                  {
                    column,
                    source:
                      spec.businessKey === true ? column : spec.businessKey,
                  },
                ]
        );
        const searchOf = (row: Record<string, SqlValue>): string =>
          searchText(
            ...table.search.map((column) =>
              row[column] === null || row[column] === undefined
                ? null
                : String(row[column])
            )
          );
        /**
         * The derived values rebuilt from the row's own: each folded key, each digest (with the
         * file's cipher, from the value as the file now keeps it: sealed) and `search`.
         */
        const derive = (row: Record<string, SqlValue>): void => {
          for (const { column, source } of businessKeys)
            if (column !== source && source in row)
              row[column] =
                row[source] === null ? null : uniqueKey(String(row[source]));
          // Every archived row has each described column, so a digest's column is always there.
          for (const { column, source } of digests)
            row[column] =
              row[source] === null
                ? null
                : (cipher.digest as NonNullable<typeof cipher.digest>)(
                    open(source, row[source] as string),
                    `${name}.${source}`
                  );
          if (table.search.length > 0) row.search = searchOf(row);
        };
        /** Whether `renamed` is `original` as the unique key rule renamed it for a node. */
        const renamedFrom = (
          renamed: unknown,
          original: unknown,
          node: string
        ): boolean => {
          if (typeof renamed !== "string" || typeof original !== "string")
            return false;
          const distinct = collisionKey(original, node);
          return (
            renamed === distinct ||
            (renamed.startsWith(`${distinct}-`) &&
              /^[1-9]\d*$/.test(renamed.slice(distinct.length + 1)))
          );
        };
        /**
         * The archived row with each business key an earlier restore renamed set back to the
         * file's (and its folded key and `search` rebuilt), or `null` when none was: the file
         * renamed the archive's record (`<key>-<source node>`), or the source renamed this
         * file's record when it took it in (`<key>-<this node>`) and now sends it back.
         */
        const withoutRenames = (
          existing: Record<string, unknown>,
          row: Record<string, SqlValue>
        ): Record<string, SqlValue> | null => {
          const renamed = businessKeys.filter(
            ({ source }) =>
              renamedFrom(existing[source], row[source], short) ||
              renamedFrom(row[source], existing[source], ownShort)
          );
          if (renamed.length === 0) return null;
          const candidate = { ...row };
          for (const { source } of renamed)
            candidate[source] = existing[source] as string;
          derive(candidate);
          return candidate;
        };
        /** The declared references: a row pointing at a left-out record is left out too. */
        const references = Object.entries(table.columns).flatMap(
          ([column, spec]) =>
            spec.references === undefined
              ? []
              : [{ column, table: spec.references }]
        );
        const tableLeftOut = new Map<string, ArchiveReference | null>();
        leftOut.set(table.name, tableLeftOut);
        const addedIds = new Set<string>();
        added.push({ table: table.name, key: keyOf(table), ids: addedIds });
        /** A row with sensitive values opened, for a comparison. */
        const plainOf = (
          row: Record<string, unknown>
        ): Record<string, unknown> =>
          Object.fromEntries(
            Object.entries(row).map(([column, value]) => [
              column,
              sensitive.has(column) ? opened(column, value) : value,
            ])
          );
        const record = (
          id: string,
          conflict: string,
          data: Record<string, unknown>
        ): void => {
          context.journal.event({
            type: CONFLICT_EVENT,
            table: table.name,
            rowId: id,
            data: { conflict, sourceNode, ...data },
            reason: texts.archiveRestored,
          });
        };
        const insert = (row: Record<string, SqlValue>, id: string): void => {
          context.transaction(() => {
            context.beforeWrite({ table, op: "insert", row, previous: null });
            const names = Object.keys(row);
            context.db
              .prepare(
                `INSERT INTO ${name} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`
              )
              .run(...names.map((column) => row[column] as SqlValue));
            const changes: Record<string, [null, unknown]> = {};
            for (const column of names)
              if (column !== "search" && column !== key && row[column] !== null)
                changes[column] = [null, row[column]];
            context.journal.append({
              table: table.name,
              rowId: id,
              op: "insert",
              version: typeof row.version === "number" ? row.version : null,
              changes,
              reason: texts.archiveRestored,
            });
          });
        };
        /** Whether a record of the file holds this value in the column. */
        const taken = (column: string, value: SqlValue): boolean =>
          context.db
            .prepare(`SELECT 1 FROM ${name} WHERE ${column} = ? LIMIT 1`)
            .get(value) !== undefined;
        /**
         * A ledger row (or a document final on both sides) the file holds under its id (§11.5):
         * the same content is unchanged, a bond merges last writer wins, other content refuses
         * the restore.
         */
        const meetLedger = (
          existing: Record<string, unknown>,
          row: Record<string, SqlValue>,
          id: string
        ): void => {
          const mine = plainOf(existing);
          const compare = (theirs: Record<string, SqlValue>) =>
            compareLedgerRows(
              table,
              { row: mine, node: context.nodeId },
              { row: { ...mine, ...plainOf(theirs) }, node: sourceNode }
            );
          let comparison = compare(row);
          // A row an earlier restore renamed (the unique key rule) is the same row.
          if (comparison.outcome === "differs") {
            const candidate = withoutRenames(existing, row);
            const again = candidate === null ? null : compare(candidate);
            if (again !== null && again.outcome !== "differs")
              comparison = again;
          }
          if (comparison.outcome === "differs")
            throw new DataError(
              texts.archiveLedgerChanged,
              "ARCHIVE_LEDGER_CHANGED",
              {
                details: {
                  table: table.name,
                  id,
                  fields: [...comparison.fields],
                },
              }
            );
          if (comparison.outcome === "same") {
            result.unchanged += 1;
            return;
          }
          const merged = comparison.row;
          const changes: Record<string, SqlValue> = {};
          for (const column of table.linkColumns)
            if (!same(existing[column], merged[column]))
              changes[column] = merged[column] as SqlValue;
          if (comparison.conflicts.length > 0) {
            result.conflicts.push({
              table: table.name,
              id,
              reason: "link",
              columns: comparison.conflicts.map((conflict) => conflict.field),
            });
            record(id, "link", { conflicts: comparison.conflicts });
          }
          if (Object.keys(changes).length === 0) {
            result.unchanged += 1;
            return;
          }
          const version = merged.version as number;
          const updatedAt = merged.updated_at as string;
          context.transaction(() => {
            context.beforeWrite({
              table,
              op: "link",
              row: { ...mine, ...changes, version, updated_at: updatedAt },
              previous: mine,
            });
            const columns = Object.keys(changes);
            context.db
              .prepare(
                `UPDATE ${name} SET ${columns.map((column) => `${column} = ?`).join(", ")}, version = ?, updated_at = ? WHERE ${key} = ?`
              )
              .run(
                ...columns.map((column) => changes[column] as SqlValue),
                version,
                updatedAt,
                id
              );
            context.journal.append({
              table: table.name,
              rowId: id,
              op: "update",
              version,
              changes: Object.fromEntries(
                columns.map((column) => [
                  column,
                  [existing[column], changes[column]],
                ])
              ),
              reason: texts.archiveRestored,
            });
          });
          result.linked += 1;
        };
        /** Whether a document row is final (its `final` column set). */
        const isFinal = (row: Record<string, unknown>): boolean =>
          table.final !== undefined &&
          row[table.final] !== null &&
          row[table.final] !== undefined;
        let inserted = 0;
        for (const archivedRow of archive.rows[table.name] as Record<
          string,
          SqlValue
        >[]) {
          const row: Record<string, SqlValue> = {};
          for (const [column, value] of Object.entries(archivedRow))
            row[column] = stored(column, value);
          derive(row);
          const id = String(row[key]);
          const existing = context.db
            .prepare(`SELECT * FROM ${name} WHERE ${key} = ?`)
            .get(row[key] as SqlValue) as Record<string, unknown> | undefined;
          if (existing !== undefined) {
            if (
              table.behaviour === "ledger" ||
              (isFinal(existing) && isFinal(row))
            ) {
              meetLedger(existing, row, id);
              continue;
            }
            const differingFrom = (candidate: Record<string, SqlValue>) =>
              Object.keys(candidate).filter((column) =>
                sensitive.has(column)
                  ? opened(column, existing[column]) !==
                    opened(column, candidate[column])
                  : !same(existing[column], candidate[column])
              );
            let differing = differingFrom(row);
            // A record an earlier restore renamed (the unique key rule) is the same record.
            if (differing.length > 0) {
              const candidate = withoutRenames(existing, row);
              if (candidate !== null) differing = differingFrom(candidate);
            }
            if (differing.length === 0) result.unchanged += 1;
            else {
              result.conflicts.push({
                table: table.name,
                id,
                reason: "different",
              });
              record(id, "different", {
                values: Object.fromEntries(
                  differing.map((column) => [column, row[column]])
                ),
              });
            }
            continue;
          }
          /** Leaves the row out: its own taken unique value (`null`), or the record it points at. */
          const leave = (on: ArchiveReference | null): void => {
            if (on === null) {
              result.conflicts.push({
                table: table.name,
                id,
                reason: "unique",
              });
              record(id, "unique", { values: row });
            } else {
              result.conflicts.push({
                table: table.name,
                id,
                reason: "dependent",
                on,
              });
              record(id, "dependent", { on, values: row });
            }
            tableLeftOut.set(id, on);
          };
          // A row an earlier pass left out keeps its reason: a cycle's taken row stays `unique`.
          const earlier = settled.get(table.name)?.get(id);
          if (earlier !== undefined) {
            leave(earlier);
            continue;
          }
          const dependency = references.find(
            (reference) =>
              typeof row[reference.column] === "string" &&
              leftOut.get(reference.table)?.has(row[reference.column] as string)
          );
          if (dependency !== undefined) {
            leave({
              table: dependency.table,
              id: row[dependency.column] as string,
            });
            continue;
          }
          // The unique key rule (§11.5): a taken business key gets the source node's short name,
          // then a counter, until the record goes in or no declared key is what is taken.
          const renaming = new Set<string>();
          let attempt = row;
          let keys: ArchiveRenamedKey[] = [];
          for (let round = 1; ; round += 1) {
            try {
              insert(attempt, id);
            } catch (error) {
              if (!isUniqueViolation(error)) throw error;
              const clashing = businessKeys.filter(
                ({ column, source }) =>
                  typeof row[source] === "string" &&
                  taken(column, attempt[column] as SqlValue)
              );
              if (clashing.length === 0) {
                leave(null);
                break;
              }
              for (const { source } of clashing) renaming.add(source);
              attempt = { ...row };
              keys = [];
              for (const { column, source } of businessKeys) {
                if (!renaming.has(source)) continue;
                const from = row[source] as string;
                const to = collisionKey(
                  from,
                  round === 1 ? short : `${short}-${String(round)}`
                );
                attempt[source] = to;
                if (column !== source) attempt[column] = uniqueKey(to);
                keys.push({ column: source, from, to });
              }
              if (table.search.length > 0) attempt.search = searchOf(attempt);
              continue;
            }
            inserted += 1;
            addedIds.add(id);
            for (const reference of references)
              if (typeof row[reference.column] === "string")
                pointers.push({
                  table: table.name,
                  id,
                  on: {
                    table: reference.table,
                    id: row[reference.column] as string,
                  },
                });
            if (keys.length > 0) {
              result.conflicts.push({
                table: table.name,
                id,
                reason: "renamed",
                keys,
              });
              record(id, "renamed", { keys });
            }
            break;
          }
        }
        result.inserted[table.name] = inserted;
      }
      // Rows go in archive order: a row added before the record it points at was left out goes
      // out on the next pass, with every row that points at it in turn (a tree's child ahead of
      // its parent, a reference cycle), so a chain of any depth takes one more pass, not one each.
      const pointing = new Map<string, ArchivePointer[]>();
      for (const pointer of pointers) {
        const at = `${pointer.on.table}\u0000${pointer.on.id}`;
        const list = pointing.get(at) ?? [];
        list.push(pointer);
        pointing.set(at, list);
      }
      const queue = [...leftOut].flatMap(([table, ids]) =>
        [...ids.keys()].map((id) => ({ table, id }))
      );
      let unsettled = false;
      for (let next = queue.pop(); next !== undefined; next = queue.pop())
        for (const { table, id, on } of pointing.get(
          `${next.table}\u0000${next.id}`
        ) ?? []) {
          const ids = leftOut.get(table) as Map<
            string,
            ArchiveReference | null
          >;
          if (ids.has(id)) continue;
          ids.set(id, on);
          queue.push({ table, id });
          unsettled = true;
        }
      if (unsettled) throw new Unsettled(leftOut);
      // A reference left dangling would fail the commit with SQLite's own error and leave the
      // transaction open; the restore's rows are checked first and refused with a sentence.
      for (const { table, key, ids } of added) {
        if (ids.size === 0) continue;
        const violations = context.db
          .prepare(`PRAGMA foreign_key_check(${table})`)
          .all() as ForeignKeyViolation[];
        for (const { rowid, parent } of violations) {
          const { id } = context.db
            .prepare(`SELECT ${key} AS id FROM ${table} WHERE rowid = ?`)
            .get(rowid) as { id: string };
          if (ids.has(id))
            throw new DataError(texts.archiveReference, "ARCHIVE_REFERENCE", {
              details: { table, id, references: parent },
            });
        }
      }
    });
    return result;
  };

  /**
   * The rows left out from the start, per table and id, with their reason: what the last pass
   * left out and every row it added that points at one of those (a tree's child ahead of its
   * parent, a reference cycle). The set only grows, so the passes end; one more is the rule.
   */
  let settled: ArchiveLeftOut = new Map();
  for (;;) {
    try {
      return restoreOnce(settled);
    } catch (error) {
      if (!(error instanceof Unsettled)) throw error;
      settled = error.leftOut;
    }
  }
};
