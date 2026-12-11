import type { SqlConnection } from "./connection";

/** One row `PRAGMA foreign_key_check` answered: a row pointing at a parent that is not there. */
export type ForeignKeyViolation = {
  table: string;
  rowid: number | null;
  parent: string;
  fkid: number;
};

/** Where a migration is: its phase, how far, and the time it should still take. */
export type LegacyMigrationProgress = {
  phase: string;
  done: number;
  total: number;
  /** Milliseconds since the migration began. */
  elapsedMs: number;
  /** Milliseconds this phase should still take at its pace so far; null until it can be told. */
  remainingMs: number | null;
};

/** What the work of `runLegacyMigration` is handed. */
export type LegacyMigrationStep = {
  /** Says how far the work is (`done` of `total`) in a phase (`products`, `movements`). */
  progress: (done: number, total: number, phase?: string) => void;
};

/** Options of `runLegacyMigration`. */
export type LegacyMigrationOptions = {
  /** Sees the progress at most every `intervalMs`, and on every phase's first and last step. */
  onProgress?: (progress: LegacyMigrationProgress) => void;
  /** Written to `PRAGMA user_version` before the commit (22: 1.x refuses the file from then on). */
  userVersion?: number;
  /** Default 250. */
  intervalMs?: number;
  /** The clock in milliseconds; default `Date.now()`. */
  now?: () => number;
};

/** The migration left rows pointing at parents that are not there; nothing was changed. */
export class LegacyMigrationError extends Error {
  readonly violations: readonly ForeignKeyViolation[];

  constructor(violations: readonly ForeignKeyViolation[]) {
    const shown = violations
      .slice(0, 10)
      .map(
        (row) =>
          `${row.table} rowid ${String(row.rowid)} → ${row.parent} (foreign key ${String(row.fkid)})`
      )
      .join("; ");
    const more =
      violations.length > 10
        ? ` and ${String(violations.length - 10)} more`
        : "";
    super(
      `The migration left ${String(violations.length)} rows pointing at missing rows: ${shown}${more}`
    );
    this.name = "LegacyMigrationError";
    this.violations = violations;
  }
}

/**
 * Runs a 1.x file's migration (data contract §10.2 item 2) the one
 * way SQLite allows tables to be rebuilt under foreign keys: `PRAGMA foreign_keys = OFF` outside
 * any transaction (SQLite ignores it inside one, so a call inside a transaction throws before
 * anything runs), then one `BEGIN … COMMIT` around `work`. Before the commit
 * `PRAGMA foreign_key_check` must answer no row: otherwise everything is rolled back and a
 * `LegacyMigrationError` names the rows. `userVersion` is written in the same transaction.
 * Foreign keys are turned on again whatever happened. `work` is synchronous and reports its
 * progress through `progress(done, total, phase)`; `onProgress` sees it with the time left.
 */
export const runLegacyMigration = <T>(
  db: SqlConnection,
  work: (step: LegacyMigrationStep) => T,
  {
    onProgress,
    userVersion,
    intervalMs = 250,
    now = () => Date.now(),
  }: LegacyMigrationOptions = {}
): T => {
  if (
    userVersion !== undefined &&
    (!Number.isSafeInteger(userVersion) || userVersion < 0)
  )
    throw new TypeError(
      "runLegacyMigration: userVersion is a whole number from 0"
    );
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    const state = db.prepare("PRAGMA foreign_keys").get() as {
      foreign_keys: number;
    };
    if (state.foreign_keys !== 0)
      throw new Error(
        "runLegacyMigration: call it outside a transaction; SQLite keeps foreign keys on inside one"
      );
    const started = now();
    let phase = "";
    let phaseStarted = started;
    let shownAt = -Infinity;
    const progress = (done: number, total: number, name = phase): void => {
      const time = now();
      const first = name !== phase;
      if (first) {
        phase = name;
        phaseStarted = time;
      }
      if (onProgress === undefined) return;
      if (!first && done < total && time - shownAt < intervalMs) return;
      shownAt = time;
      const spent = time - phaseStarted;
      onProgress({
        phase,
        done,
        total,
        elapsedMs: time - started,
        remainingMs:
          done > 0 && total >= done
            ? Math.round((spent / done) * (total - done))
            : null,
      });
    };
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work({ progress });
      if (typeof (result as { then?: unknown } | null)?.then === "function")
        throw new TypeError(
          "runLegacyMigration: the work is synchronous (one transaction on one connection)"
        );
      const violations = db
        .prepare("PRAGMA foreign_key_check")
        .all() as ForeignKeyViolation[];
      if (violations.length > 0) throw new LegacyMigrationError(violations);
      if (userVersion !== undefined)
        db.exec(`PRAGMA user_version = ${String(userVersion)}`);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // SQLite already rolled back (a full disk); the work's error is the one to report.
      }
      throw error;
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
};
