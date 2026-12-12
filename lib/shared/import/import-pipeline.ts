import type {
  ImportBatch,
  ImportBatchStore,
  ImportCommitResult,
  ImportReportBase,
  ImportRecordId,
  ImportRequestBase,
  ImportSkip,
  ImportSnapshotStore,
  ImportUndoEntry,
  UndoOutcome,
} from "../../types/import";
import { DATA_TEXTS, type DataTexts } from "../texts/data.texts";

/** What the pipeline needs of a database: a transaction that nests through savepoints. */
type Transactional = { transaction: <T>(work: () => T) => T };

/** Options of `createImportPipeline`. */
type ImportPipelineOptions<
  Request extends ImportRequestBase,
  Row,
  Report extends ImportReportBase,
  Undo extends { id: ImportRecordId },
> = {
  /** The database: `transaction` must roll back on a throw and nest (`openDatabase` does). */
  db: Transactional;
  /**
   * Reads and checks every row; with `apply`, also writes it and returns the steps that take
   * it back. Runs inside one transaction: a preview's writes (a group created for a row) are
   * rolled back.
   */
  process: (
    request: Request,
    rows: readonly Row[],
    apply: boolean
  ) => { report: Report; undo: Undo[] };
  /** Takes one step back. A throw rolls that step back alone and lists it as skipped. */
  undo: (entry: Undo) => UndoOutcome;
  /** Where batches are kept (`createImportBatchStore` from "@handijitcom/data/node"). */
  batches: ImportBatchStore<Undo>;
  /**
   * A snapshot import (bookkeeping engine K43): `keysOf` names the request's source and the
   * row keys the file holds, or null for an import that is not a snapshot; the commit records
   * them under the new batch in its own transaction, before `onCommit`. `process` compares
   * with `store.missing(sourceKey, keys)` (the batch before) and closes what is missing with
   * undo steps of its own, so undoing the batch reopens them and the batch before counts again.
   */
  snapshot?: {
    store: ImportSnapshotStore;
    keysOf: (
      request: Request,
      rows: readonly Row[]
    ) => { sourceKey: string; keys: readonly string[] } | null;
  };
  /** Inside the commit's transaction, after the batch is stored (an audit line, links). */
  onCommit?: (
    batchId: number,
    request: Request,
    result: { report: Report; undo: Undo[] },
    at: number
  ) => void;
  /** Inside the undo's transaction, after the steps ran (an audit line). */
  onUndo?: (batchId: number, outcome: UndoOutcome, at: number) => void;
  /** The clock; `Date.now()` by default (read on each call, so fake timers reach it). */
  now?: () => number;
  texts?: Partial<DataTexts["importer"]>;
};

/** The import pipeline: a dry run, a whole-or-nothing commit, and an undo by batch. */
type ImportPipeline<
  Request extends ImportRequestBase,
  Row,
  Report extends ImportReportBase,
> = {
  /** A dry run: every row read and checked, nothing written. */
  preview: (request: Request, rows: readonly Row[]) => Report;
  /** Writes the rows, or nothing at all while any row has an error. */
  commit: (
    request: Request,
    rows: readonly Row[]
  ) => ImportCommitResult<Report>;
  /** Takes a batch back, newest step first; what cannot be taken back is listed. */
  undoBatch: (batchId: number) => UndoOutcome;
  /** The latest batches, newest first. */
  listBatches: (limit?: number) => ImportBatch[];
};

class DryRun extends Error {}

/**
 * The core every import shares, whatever it imports: a preview is the commit's own processing
 * inside a transaction that is always rolled back, so the report is exactly what a commit
 * would do; a commit refuses a file with any error, so a file goes in whole or not at all; an
 * undo takes a committed batch back step by step. A batch partly taken back stays open with
 * only the steps still to take back, so a retry runs those (never a step twice) and closes the
 * batch once they are done.
 */
export const createImportPipeline = <
  Request extends ImportRequestBase,
  Row,
  Report extends ImportReportBase,
  Undo extends { id: ImportRecordId } = ImportUndoEntry,
>({
  db,
  process,
  undo,
  batches,
  snapshot,
  onCommit,
  onUndo,
  now = () => Date.now(),
  texts: customTexts = {},
}: ImportPipelineOptions<Request, Row, Report, Undo>): ImportPipeline<
  Request,
  Row,
  Report
> => {
  const texts = { ...DATA_TEXTS.importer, ...customTexts };

  const preview = (request: Request, rows: readonly Row[]): Report => {
    let report: Report | undefined;
    try {
      db.transaction(() => {
        report = process(request, rows, false).report;
        throw new DryRun();
      });
    } catch (error) {
      if (!(error instanceof DryRun)) throw error;
    }
    return report as Report;
  };

  const commit = (
    request: Request,
    rows: readonly Row[]
  ): ImportCommitResult<Report> => {
    const check = preview(request, rows);
    if (check.errorCount > 0)
      return {
        ok: false,
        code: "HAS_ERRORS",
        message: texts.hasErrors(check.errorCount),
        report: check,
      };
    return db.transaction(() => {
      const result = process(request, rows, true);
      const at = now();
      const batchId = batches.insert({
        kind: request.kind,
        fileName: request.fileName,
        at,
        createdCount: result.report.createCount,
        updatedCount: result.report.updateCount,
        undo: result.undo,
      });
      const keys = snapshot?.keysOf(request, rows) ?? null;
      if (keys !== null)
        snapshot?.store.record(batchId, keys.sourceKey, keys.keys);
      onCommit?.(batchId, request, result, at);
      return { ok: true as const, batchId, report: result.report };
    });
  };

  const undoBatch = (batchId: number): UndoOutcome =>
    db.transaction(() => {
      const batch = batches.get(batchId);
      if (batch === undefined)
        return {
          done: 0,
          skipped: [{ id: batchId, reason: texts.batchNotFound }],
        };
      if (batch.undoneAt !== null)
        return {
          done: 0,
          skipped: [{ id: batchId, reason: texts.alreadyUndone }],
        };
      const skipped: ImportSkip[] = [];
      /** The steps still to take back: what a retry runs, in the order the commit wrote them. */
      const remaining = new Set<Undo>();
      let done = 0;
      for (const entry of [...batch.undo].reverse()) {
        try {
          // A savepoint per step: a step that throws halfway leaves nothing of itself behind.
          const outcome = db.transaction(() => undo(entry));
          done += outcome.done;
          skipped.push(...outcome.skipped);
          if (outcome.skipped.length > 0) remaining.add(entry);
        } catch (error) {
          const reason =
            error instanceof Error && error.message !== ""
              ? error.message
              : texts.undoFailed;
          skipped.push({ id: entry.id, reason });
          remaining.add(entry);
        }
      }
      const at = now();
      if (remaining.size === 0) batches.markUndone(batchId, at);
      else
        batches.keepUndo(
          batchId,
          batch.undo.filter((entry) => remaining.has(entry))
        );
      const outcome = { done, skipped };
      onUndo?.(batchId, outcome, at);
      return outcome;
    });

  return {
    preview,
    commit,
    undoBatch,
    listBatches: (limit) => batches.list(limit),
  };
};

export type { ImportPipeline, ImportPipelineOptions, Transactional };
