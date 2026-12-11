import { uuidV7From } from "@handijitcom/data";

import type { SqlConnection, SqlStatement } from "./connection";
import { identifier } from "./connection";
import { sha256Bytes } from "./hash";

/** An instant as a 1.x file keeps it (epoch milliseconds) or as the contract does (ISO text). */
export type LegacyTime = number | string;

/** A legacy instant in epoch milliseconds; throws `TypeError` naming `what` otherwise. */
export const toTime = (value: LegacyTime, what: string): number => {
  const time = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isInteger(time) || time < 0)
    throw new TypeError(
      `${what} must be epoch milliseconds or an ISO 8601 instant, received ${JSON.stringify(value)}`
    );
  return time;
};

/**
 * The company id of a 1.x data file, derived the same way on every copy of it (data contract
 * §10.2): `SHA-256("hj-company-v1" | first depot's created_at | the file's oldest created_at)`,
 * as a UUIDv7 whose time is the oldest instant. Two copies of one installation (a branch and
 * its head office) get one company id; two separate installations get two.
 */
export const legacyCompanyId = ({
  firstDepotCreatedAt,
  oldestCreatedAt,
}: {
  firstDepotCreatedAt: LegacyTime;
  oldestCreatedAt: LegacyTime;
}): string => {
  const depot = toTime(
    firstDepotCreatedAt,
    "legacyCompanyId: firstDepotCreatedAt"
  );
  const oldest = toTime(oldestCreatedAt, "legacyCompanyId: oldestCreatedAt");
  return uuidV7From(
    oldest,
    sha256Bytes(`hj-company-v1|${String(depot)}|${String(oldest)}`)
  );
};

/** Options of `legacyId`. */
export type LegacyIdInput = {
  /** The file's company id (`legacyCompanyId`). */
  companyId: string;
  /** The table the row was in, by its 1.x name. */
  table: string;
  /** The row's integer id. */
  oldId: number;
  /** The row's `created_at`; null when the table has none. */
  createdAt: LegacyTime | null;
  /** The file's oldest instant: the time of a row without `created_at` is this + `oldId` ms. */
  oldestAt: LegacyTime;
};

/**
 * The UUIDv7 a 1.x row's integer id becomes (data contract §10.2), the same on every copy of
 * the file: the time field from the row's `created_at` (or the file's oldest instant plus
 * `oldId` milliseconds), the other 74 bits from `SHA-256("hj-legacy-v1" | company | table |
 * old id)`. A branch and its head office that migrate apart give every row one id, so a
 * `birlesik` sync never doubles a record.
 */
export const legacyId = ({
  companyId,
  table,
  oldId,
  createdAt,
  oldestAt,
}: LegacyIdInput): string => {
  if (!Number.isSafeInteger(oldId))
    throw new TypeError(
      `legacyId: oldId must be an integer, received ${String(oldId)}`
    );
  const time =
    createdAt === null
      ? toTime(oldestAt, "legacyId: oldestAt") + oldId
      : toTime(createdAt, "legacyId: createdAt");
  return uuidV7From(
    time,
    sha256Bytes(`hj-legacy-v1|${companyId}|${table}|${String(oldId)}`)
  );
};

/** Options of `legacyKeyId`. */
export type LegacyKeyIdInput = {
  /** The file's company id (`legacyCompanyId`). */
  companyId: string;
  /** The table the row was in, by its 1.x name. */
  table: string;
  /** The row's natural key as text (`<connector>|<entity>|<local key>`, a barcode). */
  key: string;
  /** The file's oldest instant. */
  oldestAt: LegacyTime;
  /**
   * Milliseconds after `oldestAt` for the time field: the caller's, never read from the key (a
   * barcode is all digits; reading a number from it would move its id). 0 for most keys.
   */
  offset: number;
};

/**
 * The UUIDv7 a 1.x row without an integer id becomes (data contract §10.2), the
 * same on every copy of the file: the time field `oldestAt + offset`, the other bits
 * `SHA-256("hj-legacy-v1" | company | table | key)`. A package whose keys carry an integer
 * (a connector's reference) passes it as the offset; most key their rows at offset 0.
 */
export const legacyKeyId = ({
  companyId,
  table,
  key,
  oldestAt,
  offset,
}: LegacyKeyIdInput): string => {
  if (typeof key !== "string")
    throw new TypeError(
      `legacyKeyId: key must be a string, received ${typeof key}`
    );
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new TypeError(
      `legacyKeyId: offset must be a whole number of milliseconds from 0, received ${String(offset)}`
    );
  return uuidV7From(
    toTime(oldestAt, "legacyKeyId: oldestAt") + offset,
    sha256Bytes(`hj-legacy-v1|${companyId}|${table}|${key}`)
  );
};

/**
 * The fixed id of a row a package ships or names by a key alone: a UUIDv7
 * whose time field is 0, so it sorts before every row a user made, and whose other bits come from
 * `SHA-256("<entity>|<key>")`. Every file, made from scratch or moved from 1.x, holds the shipped
 * "Adet" on one id, so a sync never has to rename two apart.
 */
export const fixedId = (entity: string, key: string): string => {
  if (typeof entity !== "string" || entity === "" || typeof key !== "string")
    throw new TypeError(
      "fixedId: entity is a non-empty string and key a string"
    );
  return uuidV7From(0, sha256Bytes(`${entity}|${key}`));
};

/**
 * One row of a 1.x table to map: its integer id and its `created_at` (null when none), or the
 * fixed id of a row the package ships (a seeded unit, a virtual
 * warehouse), which the map then names instead of the derived one.
 */
export type LegacyRow = {
  id: number;
  createdAt: LegacyTime | null;
  /** The shipped row's fixed id (`fixedId`); the map row is written with it. */
  fixedId?: string;
};

/** Options of `mapLegacyIds`. */
export type MapLegacyIdsInput = {
  companyId: string;
  table: string;
  oldestAt: LegacyTime;
  rows: Iterable<LegacyRow>;
  /** Called with each row's old and new id, in order (a streamed copy builds no map). */
  onRow?: (oldId: number, newId: string) => void;
  /** False: no map is built and the count of rows mapped is answered (5 million movements). */
  collect?: boolean;
};

type MapStatements = {
  insert: SqlStatement;
  read: SqlStatement;
};

// One pair of prepared statements per connection: a migration maps its tables page by page,
// and a statement prepared per page (or per row) costs more than the insert itself.
const statements = new WeakMap<SqlConnection, MapStatements>();
const statementsOf = (db: SqlConnection): MapStatements => {
  let kept = statements.get(db);
  if (kept === undefined) {
    kept = {
      insert: db.prepare(
        "INSERT INTO data_legacy_map (table_name, old_id, new_id) VALUES (?, ?, ?) ON CONFLICT (table_name, old_id) DO NOTHING"
      ),
      read: db.prepare(
        "SELECT new_id FROM data_legacy_map WHERE table_name = ? AND old_id = ?"
      ),
    };
    statements.set(db, kept);
  }
  return kept;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Fills `data_legacy_map` for one table and answers old id → new id (data contract §10.2,
 * step 1). A row with `fixedId` is mapped to that id (a shipped row); every other row to its `legacyId`. Mapping a row again gives the id it was given; a row
 * already mapped to another id (the map of another file) throws. With `collect: false` no map
 * is built and the number of rows is answered, so a table of millions is mapped from a paged
 * reader in constant memory (`onRow` sees each pair). Run it inside the migration's
 * transaction; the statements are prepared once per connection.
 */
export function mapLegacyIds(
  db: SqlConnection,
  input: MapLegacyIdsInput & { collect?: true }
): Map<number, string>;
export function mapLegacyIds(
  db: SqlConnection,
  input: MapLegacyIdsInput & { collect: false }
): number;
export function mapLegacyIds(
  db: SqlConnection,
  input: MapLegacyIdsInput
): Map<number, string> | number;
export function mapLegacyIds(
  db: SqlConnection,
  input: MapLegacyIdsInput
): Map<number, string> | number {
  identifier(input.table, "table name");
  const { insert, read } = statementsOf(db);
  const collect = input.collect !== false;
  const mapped = new Map<number, string>();
  let count = 0;
  for (const row of input.rows) {
    let id: string;
    if (row.fixedId === undefined)
      id = legacyId({
        companyId: input.companyId,
        table: input.table,
        oldId: row.id,
        createdAt: row.createdAt,
        oldestAt: input.oldestAt,
      });
    else {
      if (typeof row.fixedId !== "string" || !UUID.test(row.fixedId))
        throw new TypeError(
          `mapLegacyIds: ${input.table} #${String(row.id)} has a fixedId that is not a UUID`
        );
      if (!Number.isSafeInteger(row.id))
        throw new TypeError(
          `mapLegacyIds: oldId must be an integer, received ${String(row.id)}`
        );
      id = row.fixedId;
    }
    // A new pair is one insert; only a row mapped before is read back to compare.
    if (Number(insert.run(input.table, row.id, id).changes) === 0) {
      const kept = (read.get(input.table, row.id) as { new_id: string }).new_id;
      if (kept !== id)
        throw new Error(
          `mapLegacyIds: ${input.table} #${String(row.id)} is already mapped to another id`
        );
    }
    if (collect) mapped.set(row.id, id);
    input.onRow?.(row.id, id);
    count += 1;
  }
  return collect ? mapped : count;
}

/**
 * The new id of a 1.x row (old exports and backups of the same file are read with it); null
 * when the row was never mapped. A reference of `0` or null (1.x's "none") is null.
 */
export const legacyIdOf = (
  db: SqlConnection,
  table: string,
  oldId: number | null
): string | null => {
  if (oldId === null || oldId === 0) return null;
  const row = db
    .prepare(
      "SELECT new_id FROM data_legacy_map WHERE table_name = ? AND old_id = ?"
    )
    .get(table, oldId) as { new_id: string } | undefined;
  return row?.new_id ?? null;
};
