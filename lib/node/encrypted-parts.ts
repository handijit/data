import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { quoteName } from "./sql-name";

/**
 * A database as a row of small ones. SQLite hands a database out, and takes one in, only as a
 * single block of memory, twice its size while it does; so its rows go through databases of about
 * `PART` bytes, one at a time. The first part is the list: the schema and what each table is. The
 * indexes are not written, they are made again as it is read.
 */
const PART = 32 * 1024 * 1024;
/** A part's own schema name while it is attached. */
const HERE = "handijit_part";
/** The column that carries a row's own number, when the table has one. */
const ROW = "handijit_row";
/** What `AUTOINCREMENT` counts in. */
const SEQUENCE = "sqlite_sequence";

type Entry = {
  readonly type: "table" | "index" | "trigger" | "view";
  readonly name: string;
  readonly sql: string | null;
};
type PartsList = {
  readonly userVersion: number;
  readonly applicationId: number;
  readonly schema: readonly Entry[];
  /** The tables behind a search index: making the index makes them. */
  readonly shadows: readonly string[];
  /** Rows of all tables: what is read must be as many. */
  readonly rows: number;
};

const pragma = (raw: DatabaseSync, name: string): number =>
  Number(Object.values(raw.prepare(`PRAGMA main.${name}`).get() as object)[0]);

/** Gives an image's memory back now instead of at the next collection. */
const release = (image: Uint8Array): void => {
  // ES2024, newer than the types this package compiles against.
  (
    image.buffer as unknown as { transfer: (length: number) => unknown }
  ).transfer(0);
};

type Source = {
  readonly name: string;
  readonly columns: string;
  /** The name its row number answers to; null: a table without one. */
  readonly row: string | null;
  readonly rows: number;
  /** The mean size of a row. */
  readonly each: number;
};

const sourcesOf = (raw: DatabaseSync): Source[] => {
  const sizes = new Map(
    (
      raw
        .prepare("SELECT name, pgsize AS bytes FROM dbstat('main', 1)")
        .all() as { name: string; bytes: number }[]
    ).map(({ name, bytes }) => [name, bytes])
  );
  const columnsOf = raw.prepare(
    "SELECT name FROM pragma_table_xinfo(?, 'main') WHERE hidden = 0"
  );
  return (
    (
      raw
        .prepare(
          // The statistics of ANALYZE are not data; no package runs it.
          "SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'shadow') AND name <> 'sqlite_schema' AND name NOT LIKE 'sqlite\\_stat%' ESCAPE '\\'"
        )
        .all() as { name: string; wr: number }[]
    )
      // Writing the others writes it too, so it is read last.
      .toSorted(
        (a, b) => Number(a.name === SEQUENCE) - Number(b.name === SEQUENCE)
      )
      .flatMap(({ name, wr }) => {
        const { rows } = raw
          .prepare(`SELECT COUNT(*) AS rows FROM main.${quoteName(name)}`)
          .get() as { rows: number };
        if (rows === 0) return [];
        const columns = (columnsOf.all(name) as { name: string }[]).map(
          (column) => column.name
        );
        const taken = new Set(columns.map((column) => column.toLowerCase()));
        return [
          {
            name,
            columns: columns.map(quoteName).join(", "),
            row:
              wr === 1
                ? null
                : (["rowid", "_rowid_", "oid"].find(
                    (each) => !taken.has(each)
                  ) ?? null),
            rows,
            each: (sizes.get(name) as number) / rows,
          },
        ];
      })
  );
};

/** The parts of the open database, outside a transaction; each is given back as the next is asked. */
export const databaseParts = function* (
  raw: DatabaseSync,
  size = PART
): Generator<Uint8Array> {
  const sources = sourcesOf(raw);
  const list: PartsList = {
    userVersion: pragma(raw, "user_version"),
    applicationId: pragma(raw, "application_id"),
    schema: raw
      .prepare("SELECT type, name, sql FROM main.sqlite_schema ORDER BY rowid")
      .all() as Entry[],
    shadows: (
      raw
        .prepare(
          "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'shadow'"
        )
        .all() as { name: string }[]
    ).map(({ name }) => name),
    rows: sources.reduce((sum, { rows }) => sum + rows, 0),
  };
  yield Buffer.from(JSON.stringify(list));

  let tables = 0;
  let left = size;
  const start = (): void => {
    raw.exec(
      `ATTACH ':memory:' AS ${HERE}; CREATE TABLE ${HERE}.names (part INTEGER PRIMARY KEY, name TEXT NOT NULL, row TEXT)`
    );
    tables = 0;
    left = size;
  };
  const finish = (): Uint8Array => {
    const image = raw.serialize(HERE);
    raw.exec(`DETACH ${HERE}`);
    return image;
  };
  /** The next table of this part, for rows of a source. */
  const table = ({ name, row }: Source): string => {
    tables += 1;
    raw
      .prepare(`INSERT INTO ${HERE}.names (part, name, row) VALUES (?, ?, ?)`)
      .run(tables, name, row);
    return `${HERE}.part_${String(tables)}`;
  };
  start();
  try {
    for (const source of sources) {
      const { columns, each, name, row, rows } = source;
      const from = `FROM main.${quoteName(name)}`;
      let written = 0;
      let last: bigint | null = null;
      while (written < rows) {
        if (left <= 0) {
          const image = finish();
          yield image;
          release(image);
          start();
        }
        const target = table(source);
        if (row === null) {
          raw.exec(`CREATE TABLE ${target} AS SELECT ${columns} ${from}`);
          written = rows;
          left -= rows * each;
          continue;
        }
        const take = Math.max(1, Math.floor(left / Math.max(each, 1)));
        raw.exec(
          `CREATE TABLE ${target} AS SELECT ${row} AS ${ROW}, ${columns} ${from}${
            last === null ? "" : ` WHERE ${row} > ${String(last)}`
          } ORDER BY ${row} LIMIT ${String(take)}`
        );
        // A search index's row numbers may pass 2^53.
        const end = raw.prepare(`SELECT MAX(${ROW}) AS last FROM ${target}`);
        end.setReadBigInts(true);
        ({ last } = end.get() as { last: bigint });
        written += take;
        left -= take * each;
      }
    }
    const image = finish();
    yield image;
    release(image);
  } catch (error) {
    try {
      raw.exec(`DETACH ${HERE}`);
    } catch {
      // It is detached between two parts.
    }
    throw error;
  }
};

/** How SQLite's own files start: before 2.17 a copy was one image of the whole database. */
const IMAGE = "SQLite format 3";

/**
 * The database of one image. `deserialize` alone would cap it at 1 GiB
 * (`SQLITE_CONFIG_MEMDB_MAXSIZE`), after which every write fails as if the disk were full; so its
 * pages move into an ordinary in-memory database, which a shared-cache name lets `VACUUM INTO`
 * reach.
 */
const intoDatabase = (image: Uint8Array, name: string): void => {
  const loaded = new DatabaseSync(":memory:");
  try {
    loaded.deserialize(image);
    release(image);
    loaded.exec(`PRAGMA temp_store = MEMORY; VACUUM INTO '${name}'`);
  } finally {
    loaded.close();
  }
};

/** The database in memory that `parts` were taken from; `refuse` names what does not fit. */
export const databaseOf = (
  parts: Iterable<Uint8Array>,
  refuse: (detail: string) => Error
): DatabaseSync => {
  const name = `file:handijit-${randomBytes(16).toString("hex")}?mode=memory&cache=shared`;
  const raw = new DatabaseSync(name);
  const run = ({ sql }: Entry): void => {
    if (sql !== null) raw.exec(sql);
  };
  const isOwn = ({ name }: Entry): boolean => name.startsWith("sqlite_");
  try {
    raw.exec("PRAGMA foreign_keys = OFF; PRAGMA temp_store = MEMORY");
    // The tables behind a search index can only be written without it.
    raw.enableDefensive(false);
    let list: PartsList | null = null;
    let rows = 0;
    for (const part of parts) {
      if (list === null) {
        if (Buffer.from(part.subarray(0, IMAGE.length)).toString() === IMAGE) {
          intoDatabase(part, name);
          return raw;
        }
        list = JSON.parse(Buffer.from(part).toString("utf8")) as PartsList;
        const shadows = new Set(list.shadows);
        for (const entry of list.schema)
          if (
            entry.type === "table" &&
            !shadows.has(entry.name) &&
            !isOwn(entry)
          )
            run(entry);
        // A new index has a few rows of its own.
        for (const name of shadows) raw.exec(`DELETE FROM ${quoteName(name)}`);
        continue;
      }
      raw.exec(`ATTACH ':memory:' AS ${HERE}`);
      raw.deserialize(part, { dbName: HERE });
      release(part);
      const columnsOf = raw.prepare(
        `SELECT name FROM pragma_table_info(?, '${HERE}')`
      );
      for (const { name: table, part: index, row } of raw
        .prepare(`SELECT part, name, row FROM ${HERE}.names ORDER BY part`)
        .all() as { part: number; name: string; row: string | null }[]) {
        const source = `part_${String(index)}`;
        const columns = (columnsOf.all(source) as { name: string }[])
          .map((column) => quoteName(column.name))
          .slice(row === null ? 0 : 1)
          .join(", ");
        if (table === SEQUENCE) raw.exec(`DELETE FROM main.${SEQUENCE}`);
        const [into, from] = row === null ? ["", ""] : [`${row}, `, `${ROW}, `];
        // Not `run`, which refuses a last row number past 2^53.
        raw.exec(
          `INSERT INTO main.${quoteName(table)} (${into}${columns}) SELECT ${from}${columns} FROM ${HERE}.${source}`
        );
        rows += (raw.prepare("SELECT changes() AS n").get() as { n: number }).n;
      }
      raw.exec(`DETACH ${HERE}`);
    }
    if (list?.rows !== rows) throw refuse("rows");
    for (const entry of list.schema) if (entry.type !== "table") run(entry);
    raw.exec(
      `PRAGMA user_version = ${String(list.userVersion)}; PRAGMA application_id = ${String(list.applicationId)}`
    );
    raw.enableDefensive(true);
    return raw;
  } catch (error) {
    raw.close();
    throw error;
  }
};
