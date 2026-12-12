import { describe, expect, test, vi } from "vitest";

import { createImportPipeline, DATA_TEXTS } from "../../lib/index";
import type {
  ImportBatch,
  ImportBatchStore,
  ImportReportBase,
  ImportSnapshotStore,
  ImportUndoEntry,
  UndoOutcome,
} from "../../lib/index";

type Request = { kind: string; fileName: string };
type Report = ImportReportBase & { names: string[] };

/** A database whose transaction rolls `rows` back on a throw, as a savepoint does. */
const memoryDb = () => {
  const rows: string[] = [];
  return {
    rows,
    transaction: <T>(work: () => T): T => {
      const saved = [...rows];
      try {
        return work();
      } catch (error) {
        rows.splice(0, rows.length, ...saved);
        throw error;
      }
    },
  };
};

type SavedBatch = {
  kind: string;
  fileName: string;
  at: number;
  createdCount: number;
  updatedCount: number;
  undo: ImportUndoEntry[];
  undoneAt: number | null;
};

const memoryBatches = (): ImportBatchStore & {
  saved: Map<number, SavedBatch>;
} => {
  const saved = new Map<number, SavedBatch>();
  return {
    saved,
    insert: (batch) => {
      const id = saved.size + 1;
      saved.set(id, { ...batch, undo: [...batch.undo], undoneAt: null });
      return id;
    },
    get: (id) => saved.get(id),
    markUndone: (id, at) => {
      const batch = saved.get(id);
      if (batch !== undefined) batch.undoneAt = at;
    },
    keepUndo: (id, undo) => {
      const batch = saved.get(id);
      if (batch !== undefined) batch.undo = [...undo];
    },
    list: (limit = 10): ImportBatch[] =>
      [...saved.entries()]
        .reverse()
        .slice(0, limit)
        .map(([id, batch]) => ({
          id,
          kind: batch.kind,
          fileName: batch.fileName,
          at: batch.at,
          createdCount: batch.createdCount,
          updatedCount: batch.updatedCount,
          undoneAt: batch.undoneAt,
        })),
  };
};

const REQUEST: Request = { kind: "products", fileName: "liste.xlsx" };

const setup = (
  overrides: Partial<
    Parameters<typeof createImportPipeline<Request, string, Report>>[0]
  > = {}
) => {
  const db = memoryDb();
  const batches = memoryBatches();
  const process = vi.fn(
    (_request: Request, rows: readonly string[], apply: boolean) => {
      const names = rows.filter((row) => row !== "");
      // Even a preview writes (a group made for a row); the dry run rolls it back.
      for (const name of names) db.rows.push(name);
      return {
        report: {
          createCount: names.length,
          updateCount: 0,
          errorCount: rows.length - names.length,
          names,
        },
        undo: apply
          ? names.map((_, index) => ({ table: "item", id: index + 1 }))
          : [],
      };
    }
  );
  const undo = vi.fn<(entry: ImportUndoEntry) => UndoOutcome>(() => ({
    done: 1,
    skipped: [],
  }));
  const pipeline = createImportPipeline<Request, string, Report>({
    db,
    process,
    undo,
    batches,
    now: () => 1000,
    ...overrides,
  });
  return { db, batches, process, undo, pipeline };
};

describe("createImportPipeline", () => {
  test("should preview without writing anything", () => {
    const { db, pipeline, process } = setup();
    expect(pipeline.preview(REQUEST, ["a", "", "b"])).toEqual({
      createCount: 2,
      updateCount: 0,
      errorCount: 1,
      names: ["a", "b"],
    });
    expect(db.rows).toEqual([]);
    expect(process).toHaveBeenCalledWith(REQUEST, ["a", "", "b"], false);
  });

  test("should let an error of the processing through a preview", () => {
    const { pipeline } = setup({
      process: () => {
        throw new Error("broken file");
      },
    });
    expect(() => pipeline.preview(REQUEST, ["a"])).toThrow("broken file");
  });

  test("should refuse a commit while any row has an error, writing nothing", () => {
    const { db, pipeline, batches } = setup();
    expect(pipeline.commit(REQUEST, ["a", "", ""])).toEqual({
      ok: false,
      code: "HAS_ERRORS",
      message: DATA_TEXTS.importer.hasErrors(2),
      report: {
        createCount: 1,
        updateCount: 0,
        errorCount: 2,
        names: ["a"],
      },
    });
    expect(db.rows).toEqual([]);
    expect(batches.saved.size).toBe(0);
    const custom = setup({
      texts: { hasErrors: (count) => `${String(count)} hata` },
    });
    expect(custom.pipeline.commit(REQUEST, [""])).toMatchObject({
      message: "1 hata",
    });
  });

  test("should write a clean file whole, store its batch and its snapshot keys, then call onCommit", () => {
    const record = vi.fn();
    const snapshot: ImportSnapshotStore = {
      record,
      previous: () => undefined,
      missing: () => [],
    };
    const onCommit = vi.fn();
    const { db, pipeline, batches } = setup({
      snapshot: {
        store: snapshot,
        keysOf: (request, rows) => ({
          sourceKey: request.fileName,
          keys: rows,
        }),
      },
      onCommit,
    });
    const result = pipeline.commit(REQUEST, ["a", "b"]);
    expect(result).toEqual({
      ok: true,
      batchId: 1,
      report: {
        createCount: 2,
        updateCount: 0,
        errorCount: 0,
        names: ["a", "b"],
      },
    });
    expect(db.rows).toEqual(["a", "b"]);
    expect(batches.saved.get(1)).toMatchObject({
      kind: "products",
      fileName: "liste.xlsx",
      at: 1000,
      createdCount: 2,
      updatedCount: 0,
      undo: [
        { table: "item", id: 1 },
        { table: "item", id: 2 },
      ],
    });
    expect(record).toHaveBeenCalledWith(1, "liste.xlsx", ["a", "b"]);
    expect(onCommit).toHaveBeenCalledWith(
      1,
      REQUEST,
      expect.objectContaining({
        report: expect.objectContaining({ createCount: 2 }),
      }),
      1000
    );
  });

  test("should record no keys for an import that is not a snapshot", () => {
    const record = vi.fn();
    const { pipeline } = setup({
      snapshot: {
        store: { record, previous: () => undefined, missing: () => [] },
        keysOf: () => null,
      },
    });
    expect(pipeline.commit(REQUEST, ["a"])).toMatchObject({ ok: true });
    expect(record).not.toHaveBeenCalled();
  });

  test("should take a batch back newest step first, close it, and list it", () => {
    const onUndo = vi.fn();
    const { pipeline, undo } = setup({ onUndo });
    pipeline.commit(REQUEST, ["a", "b"]);
    expect(pipeline.undoBatch(1)).toEqual({ done: 2, skipped: [] });
    expect(undo.mock.calls.map(([entry]) => entry.id)).toEqual([2, 1]);
    expect(onUndo).toHaveBeenCalledWith(1, { done: 2, skipped: [] }, 1000);
    expect(pipeline.listBatches()).toEqual([
      {
        id: 1,
        kind: "products",
        fileName: "liste.xlsx",
        at: 1000,
        createdCount: 2,
        updatedCount: 0,
        undoneAt: 1000,
      },
    ]);
    expect(pipeline.listBatches(0)).toEqual([]);
    expect(pipeline.undoBatch(1)).toEqual({
      done: 0,
      skipped: [{ id: 1, reason: DATA_TEXTS.importer.alreadyUndone }],
    });
    expect(pipeline.undoBatch(9)).toEqual({
      done: 0,
      skipped: [{ id: 9, reason: DATA_TEXTS.importer.batchNotFound }],
    });
  });

  test("should keep the steps it could not take back for a retry, never running a step twice", () => {
    let failing = true;
    const undo = vi.fn((entry: ImportUndoEntry): UndoOutcome => {
      if (!failing) return { done: 1, skipped: [] };
      if (entry.id === 1)
        return { done: 0, skipped: [{ id: 1, reason: "changed" }] };
      if (entry.id === 2) throw new Error("locked");
      if (entry.id === 3) throw new Error("");
      if (entry.id === 4) throw "not an error";
      return { done: 1, skipped: [] };
    });
    const { pipeline, batches } = setup({ undo, now: undefined });
    vi.useFakeTimers();
    vi.setSystemTime(5000);
    pipeline.commit(REQUEST, ["a", "b", "c", "d", "e"]);
    expect(pipeline.undoBatch(1)).toEqual({
      done: 1,
      skipped: [
        { id: 4, reason: DATA_TEXTS.importer.undoFailed },
        { id: 3, reason: DATA_TEXTS.importer.undoFailed },
        { id: 2, reason: "locked" },
        { id: 1, reason: "changed" },
      ],
    });
    expect(batches.saved.get(1)?.undoneAt).toBeNull();
    expect(batches.saved.get(1)?.undo.map((entry) => entry.id)).toEqual([
      1, 2, 3, 4,
    ]);
    failing = false;
    undo.mockClear();
    expect(pipeline.undoBatch(1)).toEqual({ done: 4, skipped: [] });
    expect(undo.mock.calls.map(([entry]) => entry.id)).toEqual([4, 3, 2, 1]);
    expect(batches.saved.get(1)?.undoneAt).toBe(5000);
    expect(batches.saved.get(1)?.at).toBe(5000);
  });
});

describe("createImportPipeline with records keyed by UUIDv7", () => {
  test("should keep text ids in its steps and name one it could not take back", () => {
    type Step = { table: string; id: string };
    const db = memoryDb();
    const saved: Step[][] = [];
    const batches: ImportBatchStore<Step> = {
      insert: (batch) => saved.push([...batch.undo]),
      get: (id) =>
        saved[id - 1] === undefined
          ? undefined
          : { kind: "contacts", undo: saved[id - 1] as Step[], undoneAt: null },
      markUndone: () => undefined,
      keepUndo: (id, undo) => {
        saved[id - 1] = [...undo];
      },
      list: () => [],
    };
    const ids = [
      "0193a3c4-7e21-7a3b-9c4d-000000000001",
      "0193a3c4-7e21-7a3b-9c4d-000000000002",
    ];
    const pipeline = createImportPipeline<
      Request,
      string,
      ImportReportBase,
      Step
    >({
      db,
      process: (_request, rows) => ({
        report: { createCount: rows.length, updateCount: 0, errorCount: 0 },
        undo: rows.map((_, index) => ({
          table: "party_contact",
          id: ids[index] as string,
        })),
      }),
      undo: (entry) => {
        if (entry.id === ids[0]) throw new Error("in use");
        return { done: 1, skipped: [] };
      },
      batches,
      now: () => 1000,
    });
    pipeline.commit(REQUEST, ["a", "b"]);
    expect(saved[0]).toEqual([
      { table: "party_contact", id: ids[0] },
      { table: "party_contact", id: ids[1] },
    ]);
    expect(pipeline.undoBatch(1)).toEqual({
      done: 1,
      skipped: [{ id: ids[0], reason: "in use" }],
    });
    expect(saved[0]).toEqual([{ table: "party_contact", id: ids[0] }]);
  });
});
