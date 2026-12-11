import { SCALE } from "@handijitcom/decimal";
import type { ScaleKind } from "@handijitcom/decimal";

/**
 * The classes of the data contract (§1): how a table is identified, synced and deleted.
 *
 * - `main` (ana): a record the user makes and changes; common columns; synced field by field;
 *   soft delete.
 * - `ledger` (defter): rows only ever added; a correction is a reversing row.
 * - `document` (belge): numbered; a draft behaves as `main`, a final one as `ledger`.
 * - `derived` (türetilmiş): totals rebuilt from their source; never synced.
 * - `auxiliary` (yardımcı): this installation's technical rows (queues, counters, schema
 *   versions, the journal); integer keys allowed; never synced.
 * - `content` (içerik adresli): keyed by the SHA-256 of its content; added only; synced.
 * - `reference` (başvuru): official code tables shipped with a package; never synced.
 * - `package` (paket): a sector package's table (`paket_<sector>_`), following `main` or
 *   `ledger` (`rule`).
 */
export type TableClass =
  | "main"
  | "ledger"
  | "document"
  | "derived"
  | "auxiliary"
  | "content"
  | "reference"
  | "package";

/**
 * What a column holds (data contract §2, §4, §5): `id` a UUIDv7, `instant` ISO 8601 UTC,
 * `date` a calendar day, `wall-time` a local `YYYY-MM-DDTHH:MM`, `time-of-day` `HH:MM`, `period`
 * `YYYY-MM` or `YYYY`, `hash` a SHA-256 hex digest, `json` JSON text, `boolean` 0 or 1.
 */
export type ColumnType =
  | "text"
  | "integer"
  | "blob"
  | "boolean"
  | "json"
  | "id"
  | "hash"
  | "instant"
  | "date"
  | "wall-time"
  | "time-of-day"
  | "period";

/**
 * The scale of a stored whole number (data contract §4.1): `@handijitcom/decimal`'s `ScaleKind`,
 * the name of its type (`kurus`, the currency's minor unit; `qty4`, `price4`, `rate6`, `pct2`,
 * `ppm`). A scaled column is declared, never guessed from its name.
 */
export type ScaleName = ScaleKind;

/** One column of a table. */
export type ColumnSpec = {
  type: ColumnType;
  /** Whether it may be NULL. Default false. */
  nullable?: boolean;
  /**
   * A local column (data contract §2.6): only this installation's value (a queue row, a
   * password hash). Never written to a sync package or an export archive, never moves
   * `version` or `updated_at`, never merged.
   */
  local?: boolean;
  /** Encrypted in the file, the journal, backups and packages (data contract §13). */
  sensitive?: boolean;
  /** For a scaled `integer`: its scale (data contract §4.1). */
  scale?: ScaleName;
  /**
   * A ledger row's bond column (`reversed_by`, data contract §2.1): the one value a ledger row
   * may have written after it was added; it moves `version` and `updated_at`.
   */
  link?: boolean;
  /** The table this column's id points at (a foreign key or a same-package reference). */
  references?: string;
  /**
   * A unique business key (data contract §8.4, §11.5: a product code, a barcode, a contact
   * code). `true` on a text column a unique index holds as it is (a barcode); on the folded key
   * column a unique index holds, the name of the text column it folds
   * (`code_key: { type: "text", businessKey: "code" }`, kept as `uniqueKey(code)`). When a
   * record from another node takes a key a record of the file already has, the incoming one is
   * added with its key made distinct (`collisionKey`) and a conflict is recorded.
   */
  businessKey?: true | string;
  /**
   * A keyed lookup digest of a sensitive column (data contract §13, "ayrı karma sütunla tam
   * eşleşme": a PIN, a fingerprint template): the name of the sensitive text column it is made
   * of (`pin_digest: { type: "hash", nullable: true, digestOf: "pin" }`). The store writes it
   * on every write of that column as `FieldCipher.digest(value, "<table>.<column it digests>")`
   * and never takes it as input; `restoreDataArchive` rebuilds it with the file's own cipher and
   * never takes the archive's. The digest is bound to the field key, so a value moved to a file
   * of another key (a plain archive restored there) needs it rebuilt, which the declaration
   * does; a hand-kept digest column would keep the source file's digest and miss every lookup.
   * A `hash` column (so neither sensitive nor a business key), neither a bond nor a reference,
   * local exactly when the column it digests is, and nullable when that column is.
   */
  digestOf?: string;
  /** The column's name in the engine specification (`musteri_kodu`), for the README mapping. */
  specName?: string;
};

/** A sync merge rule that replaces the default (data contract §11.5, "Kural istisnaları"). */
export type MergeRule =
  /** On a conflict the row whose `column` (an instant) is the latest wins whole. */
  | { kind: "latest"; column: string }
  /** Only the node named in `column` may change the row; others' changes are refused. */
  | { kind: "owner-node"; column: string };

/** What a package declares about one of its tables (`defineTable`). */
export type TableSpec = {
  /** The table's SQL name, starting with `prefix`. */
  name: string;
  /** The owner's prefix (catalog §2.6): `party_`, `cmessaging_`, `paket_lastik_`. */
  prefix: string;
  class: TableClass;
  /** For a `package` table: whether it follows the `main` or the `ledger` rules. */
  rule?: "main" | "ledger";
  /**
   * The columns besides the common ones (`id`, `version`, `created_at`, `updated_at`,
   * `deleted_at`, which `main`, `ledger`, `document` and `package` tables have by themselves)
   * and besides `search` (which a table with `search` fields has by itself).
   */
  columns: Readonly<Record<string, ColumnSpec>>;
  /** The columns folded into the `search` column on every write (data contract §8.1). */
  search?: readonly string[];
  /** For a `document`: the column whose value, once set, makes the document final. */
  final?: string;
  /** The primary key of a table without common columns (`derived`, `auxiliary`, `reference`). */
  key?: readonly string[];
  /** A merge rule other than the default three-way merge. */
  merge?: MergeRule;
  /** One sentence for the README's table list. */
  description?: string;
};

/** How a table's rows behave when written: what the store allows. */
export type TableBehaviour = "main" | "ledger" | "document" | "other";

/** A checked, frozen table declaration with what follows from its class. */
export type TableDefinition = Readonly<
  Omit<TableSpec, "columns" | "search" | "key"> & {
    columns: Readonly<Record<string, Readonly<ColumnSpec>>>;
    search: readonly string[];
    key: readonly string[];
    /** Whether rows go into sync packages and export archives. */
    syncable: boolean;
    /** Whether it has the common columns. */
    commonColumns: boolean;
    behaviour: TableBehaviour;
    /** The declared columns that are local, sensitive or bond columns. */
    localColumns: readonly string[];
    sensitiveColumns: readonly string[];
    linkColumns: readonly string[];
  }
>;

/** The columns every `main`, `ledger`, `document` and `package` table has (data contract §2.1). */
export const COMMON_COLUMNS: Readonly<Record<string, Readonly<ColumnSpec>>> =
  /* @__PURE__ */ Object.freeze({
    id: Object.freeze({ type: "id" }),
    version: Object.freeze({ type: "integer" }),
    created_at: Object.freeze({ type: "instant" }),
    updated_at: Object.freeze({ type: "instant" }),
    deleted_at: Object.freeze({ type: "instant", nullable: true }),
  } satisfies Record<string, ColumnSpec>);

const CLASSES: ReadonlySet<string> = new Set<TableClass>([
  "main",
  "ledger",
  "document",
  "derived",
  "auxiliary",
  "content",
  "reference",
  "package",
]);
const TYPES: ReadonlySet<string> = new Set<ColumnType>([
  "text",
  "integer",
  "blob",
  "boolean",
  "json",
  "id",
  "hash",
  "instant",
  "date",
  "wall-time",
  "time-of-day",
  "period",
]);
// decimal's fixed scales and the amount, whose digits are its currency's.
const SCALES: ReadonlySet<string> = /* @__PURE__ */ new Set<string>([
  "kurus",
  ...Object.keys(SCALE),
]);
const SYNCABLE: ReadonlySet<TableClass> = new Set<TableClass>([
  "main",
  "ledger",
  "document",
  "content",
  "package",
]);
const WITH_COMMON: ReadonlySet<TableClass> = new Set<TableClass>([
  "main",
  "ledger",
  "document",
  "package",
]);
const NAME = /^[a-z][a-z0-9_]{0,62}$/;
const PREFIX = /^(?:[a-z][a-z0-9]*|paket_[a-z][a-z0-9]*)_$/;
const FORBIDDEN_COLUMNS: ReadonlySet<string> = new Set([
  "firma",
  "firma_id",
  "search",
]);

/**
 * Checks and freezes a table declaration (data contract §1, §2, §14). Every table a package
 * makes is declared once with its class; the store, the sync, the export archive and the
 * contract gate read the declaration. A declaration that breaks the contract throws `TypeError`
 * naming the rule: a name outside the prefix, a `firma_id` column, a common column declared
 * again, a scale on a non-integer, a local column in a table that is not synced, a bond
 * column outside a ledger, a search over a sensitive column, a digest column (`digestOf`) that
 * is not a hash of a sensitive text column, a content table without its
 * `hash` key, a reference table without `code` and `valid_from`.
 */
export const defineTable = (spec: TableSpec): TableDefinition => {
  const where = `defineTable(${JSON.stringify(spec.name)})`;
  const fail = (rule: string): never => {
    throw new TypeError(`${where}: ${rule}`);
  };
  if (typeof spec.prefix !== "string" || !PREFIX.test(spec.prefix))
    fail(
      `prefix must be letters and digits ending in "_" (catalog §2.6), received ${JSON.stringify(spec.prefix)}`
    );
  if (
    typeof spec.name !== "string" ||
    !NAME.test(spec.name) ||
    !spec.name.startsWith(spec.prefix) ||
    spec.name === spec.prefix
  )
    fail(
      `the name must be lower-case snake_case after the prefix ${spec.prefix} (data contract §3.1)`
    );
  if (!CLASSES.has(spec.class))
    fail(`unknown class ${JSON.stringify(spec.class)} (data contract §1)`);
  const isPackage = spec.class === "package";
  if (isPackage !== spec.prefix.startsWith("paket_"))
    fail(
      'a sector package table has the class "package" and a "paket_<sector>_" prefix, and only it'
    );
  if (isPackage !== (spec.rule !== undefined))
    fail('a "package" table names its rule ("main" or "ledger"), and only it');
  if (isPackage && spec.rule !== "main" && spec.rule !== "ledger")
    fail('rule must be "main" or "ledger"');
  const behaviour: TableBehaviour =
    spec.class === "main" || (isPackage && spec.rule === "main")
      ? "main"
      : spec.class === "ledger" || (isPackage && spec.rule === "ledger")
        ? "ledger"
        : spec.class === "document"
          ? "document"
          : "other";
  const syncable = SYNCABLE.has(spec.class);
  const commonColumns = WITH_COMMON.has(spec.class);

  const columns: Record<string, Readonly<ColumnSpec>> = {};
  // Own columns only: a name such as "constructor" must not find Object.prototype's member.
  const own = (name: string): Readonly<ColumnSpec> | undefined =>
    Object.hasOwn(columns, name) ? columns[name] : undefined;
  for (const [name, column] of Object.entries(spec.columns)) {
    if (!NAME.test(name))
      fail(`column ${name}: names are lower-case snake_case`);
    if (FORBIDDEN_COLUMNS.has(name))
      fail(
        name === "search"
          ? "the search column comes with search fields; do not declare it"
          : `no ${name} column: a company is a data file (data contract §6.1)`
      );
    if (commonColumns && Object.hasOwn(COMMON_COLUMNS, name))
      fail(`column ${name} is a common column; it comes with the class`);
    if (!TYPES.has(column.type))
      fail(`column ${name}: unknown type ${JSON.stringify(column.type)}`);
    if (
      column.scale !== undefined &&
      (column.type !== "integer" || !SCALES.has(column.scale))
    )
      fail(
        `column ${name}: a scale is one of kurus, qty4, price4, rate6, pct2, ppm on an integer column`
      );
    if (
      column.sensitive === true &&
      column.type !== "text" &&
      column.type !== "json"
    )
      fail(
        `column ${name}: a sensitive column is text or json (its value is stored encrypted)`
      );
    if (column.local === true && !syncable)
      fail(
        `column ${name}: only a synced table has local columns (data contract §2.6)`
      );
    if (
      column.link === true &&
      behaviour !== "ledger" &&
      behaviour !== "document"
    )
      fail(
        `column ${name}: bond columns belong to ledger rows (data contract §2.1)`
      );
    if (column.link === true && column.nullable !== true)
      fail(
        `column ${name}: a bond column is empty until it is written, so it is nullable`
      );
    if (column.references !== undefined && !NAME.test(column.references))
      fail(`column ${name}: references must name a table`);
    columns[name] = Object.freeze({ ...column });
  }

  for (const [name, column] of Object.entries(columns)) {
    const { businessKey } = column;
    if (businessKey === undefined) continue;
    const folded =
      typeof businessKey === "string" ? own(businessKey) : undefined;
    if (
      (businessKey !== true && folded === undefined) ||
      column.type !== "text" ||
      column.sensitive === true ||
      column.local === true ||
      (folded !== undefined &&
        (folded.type !== "text" ||
          folded.sensitive === true ||
          folded.local === true ||
          folded.businessKey !== undefined))
    )
      fail(
        `column ${name}: a business key is a text column, neither sensitive nor local; businessKey is true or names the text column it folds`
      );
  }

  for (const [name, column] of Object.entries(columns)) {
    const { digestOf } = column;
    if (digestOf === undefined) continue;
    const source = typeof digestOf === "string" ? own(digestOf) : undefined;
    if (
      source === undefined ||
      source.type !== "text" ||
      source.sensitive !== true
    )
      fail(
        `column ${name}: digestOf names the sensitive text column it digests (data contract §13)`
      );
    if (
      column.type !== "hash" ||
      column.link === true ||
      column.references !== undefined
    )
      fail(
        `column ${name}: a digest column is a hash column, neither a bond nor a reference`
      );
    if ((column.local === true) !== (source?.local === true))
      fail(
        `column ${name}: a digest column is local exactly when the column it digests is (data contract §2.6)`
      );
    if (source?.nullable === true && column.nullable !== true)
      fail(
        `column ${name}: its column may be empty, so the digest column is nullable`
      );
    if (behaviour === "other")
      fail(
        `column ${name}: only tables with common columns keep a digest column`
      );
  }

  const search = [...(spec.search ?? [])];
  for (const name of search) {
    const column = own(name);
    if (column === undefined)
      fail(`search names ${name}, which is not a column`);
    else if (column.sensitive === true)
      fail(
        `search names ${name}, which is sensitive and never searched (data contract §13)`
      );
    else if (column.local === true)
      fail(`search names ${name}, which is local`);
  }
  if (search.length > 0 && behaviour === "other")
    fail(
      "only tables with common columns keep a search column the store writes"
    );

  if (spec.final !== undefined) {
    if (spec.class !== "document") fail("final belongs to a document table");
    const column = own(spec.final);
    if (column?.nullable !== true)
      fail(`final must name a nullable column, received ${spec.final}`);
  }

  let key: readonly string[];
  if (commonColumns) {
    if (spec.key !== undefined)
      fail("a table with common columns is keyed by id");
    key = ["id"];
  } else if (spec.class === "content") {
    if (columns.hash?.type !== "hash")
      fail(
        'a content table has a "hash" column of type hash, its key (data contract §1)'
      );
    if (
      spec.key !== undefined &&
      (spec.key.length !== 1 || spec.key[0] !== "hash")
    )
      fail("a content table is keyed by hash");
    key = ["hash"];
  } else {
    if (
      spec.class === "reference" &&
      (columns.code === undefined ||
        columns.valid_from?.type !== "date" ||
        columns.valid_to?.type !== "date")
    )
      fail(
        "a reference table has code, valid_from and valid_to (dates) columns (data contract §1)"
      );
    if (spec.key === undefined || spec.key.length === 0)
      fail("a table without common columns names its key");
    key = [...(spec.key as readonly string[])];
  }
  for (const name of key)
    if (
      own(name) === undefined &&
      !(commonColumns && Object.hasOwn(COMMON_COLUMNS, name))
    )
      fail(`key names ${name}, which is not a column`);

  if (spec.merge !== undefined) {
    if (behaviour !== "main" && behaviour !== "document")
      fail(
        "a merge rule belongs to a table whose rows change (main, document)"
      );
    if (spec.merge.kind !== "latest" && spec.merge.kind !== "owner-node")
      fail('merge.kind is "latest" or "owner-node"');
    if (own(spec.merge.column) === undefined)
      fail(`merge names ${spec.merge.column}, which is not a column`);
  }

  const named = (test: (column: Readonly<ColumnSpec>) => boolean): string[] =>
    Object.entries(columns)
      .filter(([, column]) => test(column))
      .map(([name]) => name);

  return Object.freeze({
    ...spec,
    columns: Object.freeze(columns),
    search: Object.freeze(search),
    key: Object.freeze([...key]),
    syncable,
    commonColumns,
    behaviour,
    localColumns: Object.freeze(named((column) => column.local === true)),
    sensitiveColumns: Object.freeze(
      named((column) => column.sensitive === true)
    ),
    linkColumns: Object.freeze(named((column) => column.link === true)),
  });
};

/** Every column of a table: the common ones (when it has them), its own and `search`. */
export const columnsOf = (
  table: TableDefinition
): Readonly<Record<string, Readonly<ColumnSpec>>> => ({
  ...(table.commonColumns ? COMMON_COLUMNS : {}),
  ...table.columns,
  ...(table.search.length > 0 ? { search: { type: "text" } } : {}),
});

/** The tables of a program, in the order they were registered (`createTableRegistry`). */
export type TableRegistry = {
  /** Adds tables; a name registered twice throws `TypeError`. */
  register: (...tables: readonly TableDefinition[]) => TableRegistry;
  /** The table of that name; throws `TypeError` for one never registered. */
  get: (name: string) => TableDefinition;
  has: (name: string) => boolean;
  /** Every table, in registration order. */
  list: () => readonly TableDefinition[];
  /**
   * The synced tables, each after the tables its columns reference (the order a sync package
   * is applied in; the reverse is the order to remove rows in). A reference cycle keeps
   * registration order.
   */
  syncOrder: () => readonly TableDefinition[];
  /**
   * What breaks the contract across tables: a reference to a table never registered, a local
   * column pointing at a table that is not auxiliary (data contract §2.6). Empty when sound.
   */
  problems: () => readonly string[];
};

/** A registry of a program's tables: each package registers its declarations. */
export const createTableRegistry = (
  ...initial: readonly TableDefinition[]
): TableRegistry => {
  const tables = new Map<string, TableDefinition>();
  const registry: TableRegistry = {
    register: (...added) => {
      for (const table of added) {
        if (tables.has(table.name))
          throw new TypeError(
            `createTableRegistry: ${table.name} is registered twice`
          );
        tables.set(table.name, table);
      }
      return registry;
    },
    get: (name) => {
      const table = tables.get(name);
      if (table === undefined)
        throw new TypeError(`createTableRegistry: no table named ${name}`);
      return table;
    },
    has: (name) => tables.has(name),
    list: () => [...tables.values()],
    syncOrder: () => {
      const synced = [...tables.values()].filter((table) => table.syncable);
      const placed = new Set<string>();
      const ordered: TableDefinition[] = [];
      const visiting = new Set<string>();
      const place = (table: TableDefinition): void => {
        if (placed.has(table.name) || visiting.has(table.name)) return;
        visiting.add(table.name);
        for (const column of Object.values(table.columns)) {
          const target =
            column.references === undefined
              ? undefined
              : tables.get(column.references);
          if (target?.syncable === true && target.name !== table.name)
            place(target);
        }
        visiting.delete(table.name);
        placed.add(table.name);
        ordered.push(table);
      };
      for (const table of synced) place(table);
      return ordered;
    },
    problems: () => {
      const found: string[] = [];
      for (const table of tables.values())
        for (const [name, column] of Object.entries(table.columns)) {
          if (column.references === undefined) continue;
          const target = tables.get(column.references);
          if (target === undefined)
            found.push(
              `${table.name}.${name} references ${column.references}, which is not registered`
            );
          else if (column.local === true && target.class !== "auxiliary")
            found.push(
              `${table.name}.${name} is local but points at ${target.name}, which is not auxiliary (data contract §2.6)`
            );
        }
      return found;
    },
  };
  registry.register(...initial);
  return registry;
};
