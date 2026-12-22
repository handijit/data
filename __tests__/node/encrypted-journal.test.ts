import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  defineTable,
  type DataCapacity,
  type RecoveryEnvelope,
} from "../../lib/index";
import {
  createDataHost,
  createDataKey,
  type RestoredData,
} from "../../lib/node";
import type * as Limits from "../../lib/node/encrypted-limits";
import {
  COMMON_COLUMNS_SQL,
  createDataContext,
  createStore,
  hasTable,
  migrateDataTables,
  purgeRecord,
  type DataContext,
} from "../../lib/sqlite";
import { vaultFolders, type VaultFolders } from "../support/encrypted-fixture";

const { limits } = vi.hoisted(() => ({ limits: { max: 1_000_000_000 } }));
vi.mock("../../lib/node/encrypted-limits", async (importOriginal) => {
  const actual = await importOriginal<typeof Limits>();
  return Object.defineProperty({ ...actual }, "MAX_BYTES", {
    get: () => limits.max,
  });
});

const PATIENT = defineTable({
  name: "clinic_patient",
  prefix: "clinic_",
  class: "main",
  columns: { name: { type: "text" } },
  description: "A patient.",
});
const DAY = 24 * 60 * 60 * 1000;

describe("the journal of an encrypted file", () => {
  let folders: VaultFolders;
  let time: number;
  const { dataKey } = createDataKey();
  beforeEach(() => {
    folders = vaultFolders();
    time = Date.UTC(2026, 11, 22, 9);
    limits.max = 1_000_000_000;
    atOpen = 0;
  });
  afterEach(() => folders.remove());

  const FILLER =
    "CREATE TABLE IF NOT EXISTS filler (id INTEGER PRIMARY KEY, body BLOB); INSERT INTO filler (body) VALUES (zeroblob(%))";
  /** What an engine writes when its file is opened. */
  let atOpen = 0;

  const start = (encrypted = true, hasTables = true, key = dataKey) => {
    const told: RestoredData[] = [];
    const host = createDataHost<Record<string, never>>({
      databaseFile: "veri.db",
      encrypted,
      takenWhenFull: ["day"],
      now: () => time,
      migrations: [
        {
          version: 1,
          name: "clinic",
          up: (db) => {
            if (hasTables) migrateDataTables(db);
            db.exec(
              `CREATE TABLE clinic_patient (${COMMON_COLUMNS_SQL}, name TEXT NOT NULL)`
            );
          },
        },
      ],
      summarize: () => ({}),
      emptySummary: {},
      onRestored: (_engine, restored) => told.push(restored),
      createEngine: ({ db }) => {
        const fill = (input: unknown) => {
          db.raw.exec(FILLER.replace("%", String(input)));
        };
        if (atOpen > 0) fill(atOpen);
        const data = (): DataContext =>
          createDataContext(db.raw, {
            transaction: db.transaction,
            now: () => time,
          });
        const context = hasTables ? data() : undefined;
        const store =
          context === undefined ? undefined : createStore(context, PATIENT);
        return {
          ops: {
            add: (input) =>
              db.transaction(() =>
                Array.from(
                  { length: input as number },
                  (_, index) =>
                    store?.insert({ name: `Zühre ${String(index)}` }).id
                )
              ),
            purge: (input) => {
              db.transaction(() =>
                purgeRecord(context as DataContext, {
                  table: PATIENT,
                  id: input as string,
                  reason: "KVKK",
                })
              );
            },
            fill,
            day: fill,
            journal: (input) =>
              context?.journal.read({ rowId: input as string }),
            verify: () => context?.journal.verify(),
            rows: () => ({
              rows: db.get<{ n: number }>(
                "SELECT COUNT(*) AS n FROM data_journal"
              )?.n,
              packs: hasTable(db.raw, "data_journal_pack")
                ? db.get<{ n: number }>(
                    "SELECT COUNT(*) AS n FROM data_journal_pack"
                  )?.n
                : 0,
            }),
          },
        };
      },
    });
    const tell = <T>(request: Parameters<typeof host.answer>[1]): T => {
      const reply = host.answer(1, request);
      if (!reply.ok)
        throw new Error(`${reply.error.code ?? ""}: ${reply.error.message}`);
      return reply.result as T;
    };
    tell({
      type: "init",
      dataDirectory: folders.dataDirectory,
      backupDirectory: folders.backupDirectory,
      ...(encrypted ? { dataKey: key } : {}),
    });
    return {
      host,
      told,
      tell,
      op: <T>(channel: string, input?: unknown) =>
        tell<T>({ type: "op", channel, input }),
      capacity: () => tell<DataCapacity | null>({ type: "capacity" }),
    };
  };

  test("should pack what is older than 90 days at rest, a few blocks at a time, and keep it", () => {
    const first = start();
    const ids = first.op<string[]>("add", 7500);
    first.host.rest();
    expect(first.op("rows")).toEqual({ rows: 7500, packs: 0 });
    time += 91 * DAY;
    first.host.rest();
    expect(first.op("rows")).toEqual({ rows: 2500, packs: 5 });
    first.host.rest();
    // Never the last thousand.
    expect(first.op("rows")).toEqual({ rows: 1500, packs: 6 });
    first.host.rest();
    expect(first.op("rows")).toEqual({ rows: 1500, packs: 6 });
    first.op("add", 1);
    expect(first.capacity()?.monthsLeft).toBeGreaterThan(100);
    const history = first.op("journal", ids[10]);
    expect(history).toMatchObject([
      { op: "insert", changes: { name: [null, "Zühre 10"] } },
    ]);
    // Stopped without a close: what was packed is on the disk.
    const again = start();
    expect(again.op("rows")).toEqual({ rows: 1501, packs: 6 });
    expect(again.op("journal", ids[10])).toEqual(history);
    expect(again.op("verify")).toMatchObject({ ok: true, count: 7501 });
  }, 30_000);

  test("should open a file data 2.16 wrote, and write it its own way from then on", () => {
    const written = join(import.meta.dirname, "../fixtures/encrypted-2.16");
    const { key, recovery } = JSON.parse(
      readFileSync(join(written, "test-key.json"), "utf8")
    ) as { key: string; recovery: RecoveryEnvelope };
    mkdirSync(folders.dataDirectory);
    for (const name of ["veri.db", "veri.db-gunluk"])
      copyFileSync(join(written, name), join(folders.dataDirectory, name));
    const old = { key: new Uint8Array(Buffer.from(key, "base64")), recovery };
    const first = start(true, true, old);
    expect(first.op("verify")).toMatchObject({ ok: true, count: 4 });
    first.op("fill", 1000);
    const again = start(true, true, old);
    expect(again.op("verify")).toMatchObject({ ok: true, count: 4 });
    expect(readFileSync(folders.path).toString("latin1", 12, 20)).toContain(
      '"v":2'
    );
    // Its backup is such a file too.
    again.tell({ type: "replace-with", path: join(written, "veri.db") });
    expect(again.op("verify")).toMatchObject({ ok: true });
  });

  test("should leave a plain file's journal in rows", () => {
    const { host, op, capacity } = start(false);
    op("add", 2500);
    time += 91 * DAY;
    host.rest();
    expect(op("rows")).toEqual({ rows: 2500, packs: 0 });
    // A plain file has no largest size.
    expect(capacity()).toBeNull();
    host.close();
  });

  test("should destroy a packed record again after an older backup is restored", () => {
    const { host, op, tell, told } = start();
    const ids = op<string[]>("add", 100);
    const backup = `${folders.root}/yedek.db`;
    tell({ type: "copy-to", path: backup });
    op("purge", ids[3]);
    op("add", 2500);
    time += 91 * DAY;
    host.rest();
    expect(op("rows")).toEqual({ rows: 1602, packs: 1 });
    expect(op("journal", ids[3])).toMatchObject([
      { op: "insert", changes: { $redacted: expect.any(String) as string } },
      { op: "purge", reason: "KVKK" },
    ]);
    // Destroyed after it was packed.
    op("purge", ids[4]);
    expect(op("journal", ids[4])).toMatchObject([
      { op: "insert", changes: { $redacted: expect.any(String) as string } },
      { op: "purge" },
    ]);
    expect(op("verify")).toMatchObject({ ok: true });
    tell({ type: "replace-with", path: backup });
    expect(told.at(-1)?.destroyed.map((record) => record.id)).toEqual([
      ids[3],
      ids[4],
    ]);
  });

  test("should tell how full it is and how long the room lasts at this pace", () => {
    const vault = start();
    const { host, op, capacity } = vault;
    expect(capacity()).toMatchObject({
      maxBytes: 1_000_000_000,
      monthsLeft: null,
    });
    op("add", 1000);
    // A week says nothing of a pace.
    time += 7 * DAY;
    expect(capacity()?.monthsLeft).toBeNull();
    time += 53 * DAY;
    const { bytes } = capacity() as DataCapacity;
    expect(bytes).toBeGreaterThan(500_000);
    limits.max = bytes * 4;
    host.close();
    // 60 days filled about a quarter: the rest lasts about 180.
    const again = start();
    expect([4, 5, 6]).toContain(again.capacity()?.monthsLeft);
    // A year of nothing written: no pace.
    time += 365 * DAY;
    expect(again.capacity()?.monthsLeft).toBeNull();
    again.op("add", 100);
    // 100 of 1,100 entries in the last 90 days.
    const slow = again.capacity() as DataCapacity;
    expect(slow.monthsLeft).toBeGreaterThan(60);
    again.host.close();
    // Past the limit there is no time left; what is there can be read and destroyed.
    limits.max = 100_000;
    const full = start();
    expect(full.capacity()?.monthsLeft).toBe(0);
    expect(() => full.op("fill", 1_000_000)).toThrow(
      /DATA_TOO_LARGE: Kayıtlarınız programın tutabileceği en büyük boyuta ulaştı/
    );
    expect(full.op("verify")).toMatchObject({ ok: true, count: 1100 });
  });

  test("should open a full file, start its day and make room in it", () => {
    const first = start();
    const [id] = first.op<string[]>("add", 1000);
    first.host.close();
    limits.max = 100_000;
    atOpen = 50_000;
    const full = start();
    const { bytes } = full.capacity() as DataCapacity;
    full.op("day", 50_000);
    expect(full.capacity()?.bytes).toBeGreaterThan(bytes);
    expect(() => full.op("fill", 50_000)).toThrow(/DATA_TOO_LARGE/);
    // Opened again after the refusal, which writes what every start does.
    full.op("purge", id);
    full.host.rest();
    full.host.close();
    const again = start();
    expect(again.op("journal", id)).toMatchObject([
      { op: "insert", changes: { $redacted: expect.any(String) as string } },
      { op: "purge" },
    ]);
    expect(again.op("verify")).toMatchObject({ ok: true });
  });

  test("should tell only the size of a file without the journal's tables", () => {
    const { capacity, host } = start(true, false);
    expect(capacity()).toMatchObject({ monthsLeft: null });
    host.close();
    expect(capacity()).toBeNull();
  });
});
