import { nowUtc, toInstant } from "@handijitcom/data";

import type { SqlConnection } from "./connection";
import { hasTable } from "./connection";
import type { LegacyTime } from "./legacy-id";
import { toTime } from "./legacy-id";

/**
 * Where a file moved from 1.x came from (data contract §10.2 item 1):
 * the company id every moved row's id is derived from and its two inputs, kept in the file's
 * one-row origin record (`data_legacy_origin`) so that an old 1.x backup restored into this
 * company, or a branch copy of this file, maps onto the same ids without deriving them again.
 */
export type LegacyOrigin = {
  /** The company id (`legacyCompanyId`). */
  companyId: string;
  /** The 1.x file's oldest instant (ISO 8601): a row without its own time is dated this + old id ms. */
  oldestAt: string;
  /** The first warehouse's `created_at` (ISO 8601), the company id's other input. */
  firstDepotAt: string;
  /** True when both inputs come from rows 1.x never deletes, so every copy derives them alike. */
  stable: boolean;
  /** The program the file came from (`stok-takip-programi`). */
  sourceProgram: string;
  /** The version the file was written by: the program's (`1.0.0`) or its schema's (`v21`). */
  sourceVersion: string;
  /** When the record was written (ISO 8601). */
  recordedAt: string;
};

/** What `writeLegacyOrigin` takes: the instants as epoch milliseconds or ISO text. */
export type LegacyOriginInput = Omit<
  LegacyOrigin,
  "oldestAt" | "firstDepotAt" | "recordedAt"
> & { oldestAt: LegacyTime; firstDepotAt: LegacyTime };

type StoredOrigin = {
  company_id: string;
  oldest_at: string;
  first_depot_at: string;
  stable: number;
  source_program: string;
  source_version: string;
  recorded_at: string;
};

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const text = (value: unknown, what: string): string => {
  if (typeof value !== "string" || value.trim() === "")
    throw new TypeError(`writeLegacyOrigin: ${what} is a non-empty string`);
  return value;
};

/** The file's origin record, or null when it has none (a file made in 2.0, or before 0.9.0). */
export const readLegacyOrigin = (db: SqlConnection): LegacyOrigin | null => {
  if (!hasTable(db, "data_legacy_origin")) return null;
  const row = db
    .prepare(
      "SELECT company_id, oldest_at, first_depot_at, stable, source_program, source_version, recorded_at FROM data_legacy_origin WHERE id = 1"
    )
    .get() as StoredOrigin | undefined;
  return row === undefined
    ? null
    : {
        companyId: row.company_id,
        oldestAt: row.oldest_at,
        firstDepotAt: row.first_depot_at,
        stable: row.stable === 1,
        sourceProgram: row.source_program,
        sourceVersion: row.source_version,
        recordedAt: row.recorded_at,
      };
};

/**
 * Writes the file's origin record (run it in the migration's transaction). Writing the same
 * origin again (the same company id and inputs) keeps the record as it was and answers it; an
 * origin that differs throws, since every moved row's id hangs on it, unless `replace` says
 * the file is being given another origin on purpose (a backup the user confirmed is from
 * another installation).
 */
export const writeLegacyOrigin = (
  db: SqlConnection,
  input: LegacyOriginInput,
  options: { now?: () => string; replace?: boolean } = {}
): LegacyOrigin => {
  if (typeof input.companyId !== "string" || !ID.test(input.companyId))
    throw new TypeError("writeLegacyOrigin: companyId is a UUID");
  if (typeof input.stable !== "boolean")
    throw new TypeError("writeLegacyOrigin: stable is a boolean");
  const origin: LegacyOrigin = {
    companyId: input.companyId,
    oldestAt: toInstant(toTime(input.oldestAt, "writeLegacyOrigin: oldestAt")),
    firstDepotAt: toInstant(
      toTime(input.firstDepotAt, "writeLegacyOrigin: firstDepotAt")
    ),
    stable: input.stable,
    sourceProgram: text(input.sourceProgram, "sourceProgram"),
    sourceVersion: text(input.sourceVersion, "sourceVersion"),
    recordedAt: (options.now ?? nowUtc)(),
  };
  const kept = readLegacyOrigin(db);
  if (kept !== null && options.replace !== true) {
    if (
      kept.companyId === origin.companyId &&
      kept.oldestAt === origin.oldestAt &&
      kept.firstDepotAt === origin.firstDepotAt
    )
      return kept;
    throw new Error(
      `writeLegacyOrigin: the file already comes from company ${kept.companyId}; pass replace to give it another origin`
    );
  }
  db.prepare(
    `INSERT INTO data_legacy_origin (id, company_id, oldest_at, first_depot_at, stable, source_program, source_version, recorded_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET company_id = excluded.company_id, oldest_at = excluded.oldest_at,
       first_depot_at = excluded.first_depot_at, stable = excluded.stable, source_program = excluded.source_program,
       source_version = excluded.source_version, recorded_at = excluded.recorded_at`
  ).run(
    origin.companyId,
    origin.oldestAt,
    origin.firstDepotAt,
    origin.stable ? 1 : 0,
    origin.sourceProgram,
    origin.sourceVersion,
    origin.recordedAt
  );
  return origin;
};
