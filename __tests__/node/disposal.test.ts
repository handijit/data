import type * as FsModule from "node:fs";
import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { defineTable } from "../../lib/index";
import {
  createDataHost,
  createDataKey,
  createSearchIndex,
  openDatabase,
  searchIndexTableSql,
  type DataHostOptions,
  type Migration,
  type RestoredData,
} from "../../lib/node";
import {
  COMMON_COLUMNS_SQL,
  createDataContext,
  createStore,
  migrateDataTables,
  purgeRecord,
  type DataContext,
} from "../../lib/sqlite";
import { readCopy } from "../../lib/node/encrypted-file";
import { vaultFolders, type VaultFolders } from "../support/encrypted-fixture";

/** Fails the next opening of a path that ends so, as a full disk would. */
const { faults } = vi.hoisted(() => ({ faults: { open: "" } }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  return {
    ...actual,
    openSync: (...input: Parameters<typeof actual.openSync>) => {
      if (faults.open !== "" && String(input[0]).endsWith(faults.open)) {
        faults.open = "";
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      }
      return actual.openSync(...input);
    },
  };
});

const PATIENT = defineTable({
  name: "clinic_patient",
  prefix: "clinic_",
  class: "main",
  columns: { name: { type: "text" }, phone: { type: "text", nullable: true } },
  search: ["name", "phone"],
  description: "A patient.",
});
const migrations: Migration[] = [
  {
    version: 1,
    name: "clinic",
    up: (db) => {
      migrateDataTables(db);
      db.exec(`CREATE TABLE clinic_patient (${COMMON_COLUMNS_SQL}, name TEXT NOT NULL, phone TEXT,
                 search TEXT NOT NULL DEFAULT '');
               CREATE TABLE clinic_word (id INTEGER PRIMARY KEY, word TEXT NOT NULL);
               ${searchIndexTableSql("clinic_fts")};`);
    },
  },
];
const TRACES = /zuhre|Zühre|05321112233|5321112233|annesi/;

type Overrides = Partial<DataHostOptions<Record<string, never>>>;

describe("destroying a record in a data file", () => {
  let folders: VaultFolders;
  const { dataKey } = createDataKey();
  beforeEach(() => {
    folders = vaultFolders();
    faults.open = "";
  });
  afterEach(() => folders.remove());

  const start = (encrypted: boolean, overrides: Overrides = {}) => {
    let data = undefined as unknown as DataContext;
    let writeCopy = (): void => undefined;
    const host = createDataHost<Record<string, never>>({
      databaseFile: "veri.db",
      encrypted,
      migrations,
      summarize: () => ({}),
      emptySummary: {},
      createEngine: (context) => {
        const { db } = context;
        ({ writeCopy } = context);
        data = createDataContext(db.raw, { transaction: db.transaction });
        const patients = createStore(data, PATIENT);
        const search = createSearchIndex(db, "clinic_fts");
        const rowOf = (id: string) =>
          db.get<{ rowid: number }>(
            "SELECT rowid FROM clinic_patient WHERE id = ?",
            id
          )?.rowid as number;
        return {
          ops: {
            add: (input) => {
              const { name, phone } = input as { name: string; phone: string };
              const { id } = patients.insert({ name, phone }) as {
                id: string;
              };
              search.put(rowOf(id), name, phone);
              return id;
            },
            rename: (input) =>
              patients.update(
                input as string,
                1,
                { phone: null },
                { reason: "annesi istedi" }
              ).id,
            purge: (input) => {
              db.transaction(() => {
                for (const id of input as string[]) {
                  search.remove(rowOf(id));
                  purgeRecord(data, { table: PATIENT, id, reason: "KVKK" });
                }
              });
              return true;
            },
            "purge-then-copy": (input) => {
              db.transaction(() => {
                purgeRecord(data, { table: PATIENT, id: input as string });
              });
              writeCopy();
              return true;
            },
            "small-pages": () => {
              for (const option of ["'pgsz', 32", "'automerge', 2"])
                db.raw.exec(
                  `INSERT INTO clinic_fts (clinic_fts, rank) VALUES (${option})`
                );
            },
            /** Words come and go by the hundred, half of those left go at the end; answers the gone. */
            churn: (input) => {
              let state = input as number;
              const below = (limit: number): number => {
                state = (state * 1103515245 + 12345) % 2147483648;
                return Math.floor(state / 256) % limit;
              };
              const live = new Map<number, string>();
              const words: string[] = [];
              const drop = (key: number): void => {
                search.remove(key);
                db.run("DELETE FROM clinic_word WHERE id = ?", key);
                live.delete(key);
              };
              for (let turn = 0; turn < 200; turn += 1) {
                if (below(4) === 0)
                  db.raw.exec(
                    `INSERT INTO clinic_fts (clinic_fts, rank) VALUES ('merge', ${String(1 + below(4))})`
                  );
                db.transaction(() => {
                  for (let step = below(20); step >= 0; step -= 1) {
                    const keys = [...live.keys()];
                    if (keys.length > 0 && below(3) === 0)
                      drop(keys[below(keys.length)] as number);
                    else {
                      const key = words.length + 1;
                      const word = `${String.fromCharCode(97 + below(26), 97 + below(26), 97 + below(26))}kelime${String(key)}son`;
                      words.push(word.slice(2));
                      live.set(key, word);
                      search.put(key, word);
                      db.run(
                        "INSERT INTO clinic_word VALUES (?, ?)",
                        key,
                        word
                      );
                    }
                  }
                });
              }
              db.transaction(() => {
                for (const key of [...live.keys()])
                  if (below(2) === 0) drop(key);
              });
              return words.filter((_word, index) => !live.has(index + 1));
            },
            anonymize: (input) => {
              purgeRecord(data, {
                table: PATIENT,
                id: input as string,
                anonymize: { name: "Anonim", phone: null },
              });
            },
            detach: (input) => {
              data.journal.append({
                table: PATIENT.name,
                rowId: input as string,
                op: "purge",
                version: null,
                changes: { detached: ["guardian_id"] },
                reason: null,
              });
            },
            "no-memory": () => {
              throw new RangeError("Array buffer allocation failed");
            },
            "drop-tombstones": () => db.raw.exec("DROP TABLE data_tombstone"),
            "copy-inside": () => {
              db.transaction(() => {
                writeCopy();
              });
            },
            later: async (input) => {
              await Promise.resolve();
              patients.insert({ name: input as string, phone: null });
            },
            names: () =>
              db
                .all<{ name: string }>(
                  "SELECT name FROM clinic_patient ORDER BY rowid"
                )
                .map((row) => row.name),
          },
        };
      },
      ...overrides,
    });
    const tell = <T>(request: Parameters<typeof host.answer>[1]): T => {
      const reply = host.answer(1, request);
      if (!reply.ok)
        throw new Error(`${reply.error.code ?? ""}: ${reply.error.message}`);
      return reply.result as T;
    };
    const init = () =>
      tell({
        type: "init",
        dataDirectory: folders.dataDirectory,
        backupDirectory: folders.backupDirectory,
        dataKey,
      });
    return {
      host,
      init,
      tell,
      op: <T>(channel: string, input?: unknown) =>
        tell<T>({ type: "op", channel, input }),
    };
  };
  const opened = (encrypted = true, overrides: Overrides = {}) => {
    const vault = start(encrypted, overrides);
    vault.init();
    return vault;
  };
  test("should leave no word of them in the copy's pages, the index, the journal or its reasons", () => {
    const { op, tell } = opened();
    // The sealed image itself: opening it as a database would write its pages anew.
    const image = () =>
      Buffer.from(readCopy(folders.path, dataKey).image).toString("utf8");
    const ids: string[] = [];
    // Small index pages, merged often: SQLite's pages split, and copies stay in their free space.
    op("small-pages");
    for (let n = 0; n < 400; n += 1) {
      const mine = n % 7 === 0;
      const id = op<string>("add", {
        name: mine ? `Zühre${String(n)} Annak` : `Kişi${String(n)} Soyad`,
        phone: mine ? "05321112233" : `0533${String(1000000 + n)}`,
      });
      if (mine) {
        op("rename", id);
        ids.push(id);
      }
    }
    op("purge", ids.slice(0, 1));
    expect(image()).toMatch(TRACES);
    op("purge", ids.slice(1));
    expect(image()).not.toMatch(TRACES);
    expect(image()).toContain("Kişi1 ");
    tell({ type: "close" });
    expect(opened().op<string[]>("names")).toHaveLength(400 - ids.length);
    // Hundreds of synced writes: slow on a busy computer.
  }, 30_000);

  test("should leave no copy of a word in the free space of a page SQLite balanced", () => {
    const left: string[] = [];
    for (let seed = 1; seed <= 12; seed += 1) {
      const { op, host } = opened();
      op("small-pages");
      const gone = op<string[]>("churn", seed);
      op("purge", [op("add", { name: "A", phone: "1" })]);
      const bytes = Buffer.from(readCopy(folders.path, dataKey).image);
      left.push(...gone.filter((word) => bytes.includes(word)));
      host.close();
      rmSync(folders.dataDirectory, { recursive: true });
    }
    expect(left).toEqual([]);
  }, 30_000);

  test("should write the copy when the engine asks, and say when it could not", () => {
    const { op, host } = opened();
    const first = op<string>("add", { name: "Zühre", phone: "05321112233" });
    const second = op<string>("add", { name: "Kalan", phone: "1" });
    expect(() => op("copy-inside")).toThrow(/outside a transaction/);
    const before = readFileSync(folders.path);
    op("purge-then-copy", first);
    expect(readFileSync(folders.path).equals(before)).toBe(false);
    // The disk refuses: the request fails, and memory goes back to what the disk holds.
    faults.open = ".db.yeni";
    expect(() => op("purge-then-copy", second)).toThrow(/DISK_FULL/);
    expect(host.isOpen()).toBe(true);
    expect(op("names")).toEqual(["Kalan"]);
    op("purge-then-copy", second);
    expect(op("names")).toEqual([]);
    // A plain file has no copy to write.
    host.close();
    rmSync(folders.dataDirectory, { recursive: true });
    const plain = opened(false);
    plain.op("purge-then-copy", plain.op("add", { name: "A", phone: "1" }));
    expect(plain.op("names")).toEqual([]);
    plain.host.close();
  });

  test("should say when the computer's memory does not suffice; a plain file needs none", () => {
    expect(() => opened().op("no-memory")).toThrow(/^OUT_OF_MEMORY: .*belleği/);
    rmSync(folders.dataDirectory, { recursive: true });
    expect(() => opened(false).op("no-memory")).toThrow(/allocation failed/);
  });

  test("should save at rest what an engine wrote after its answer", async () => {
    const { host } = opened();
    host.answer(1, { type: "op", channel: "later", input: "Sonradan" });
    await new Promise((resolve) => setImmediate(resolve));
    host.rest();
    // The process dies here: nothing is closed.
    expect(opened().op("names")).toEqual(["Sonradan"]);
  });

  describe.each([true, false])("a restore (encrypted: %s)", (encrypted) => {
    const marker = () => join(folders.dataDirectory, "veri.db.geri-yuklendi");
    const backUp = (vault: ReturnType<typeof start>, name = "yedek.db") => {
      const path = join(folders.root, name);
      vault.tell({ type: "copy-to", path });
      return path;
    };
    const setup = (onRestored?: Overrides["onRestored"]) => {
      const told: RestoredData[] = [];
      const options: Overrides = {
        onRestored:
          onRestored ?? ((_engine, restored) => void told.push(restored)),
      };
      const vault = opened(encrypted, options);
      const id = vault.op<string>("add", { name: "Zühre", phone: "1" });
      const old = vault.op<string>("add", { name: "Eski", phone: "2" });
      vault.op("purge", [old]);
      const path = backUp(vault);
      vault.op("purge", [id]);
      return { ...vault, id, path, told, options };
    };

    test("should name what was destroyed since the backup, once", () => {
      const { tell, op, id, path, told, options, host } = setup();
      tell({ type: "replace-with", path });
      expect(op("names")).toEqual(["Zühre"]);
      expect(told).toEqual([
        {
          at: expect.any(Number) as number,
          destroyed: [
            {
              table: "clinic_patient",
              id,
              at: expect.any(String) as string,
              anonymized: null,
            },
          ],
          complete: true,
        },
      ]);
      expect(existsSync(marker())).toBe(false);
      host.close();
      opened(encrypted, options).host.close();
      expect(told).toHaveLength(1);
    });

    test("should tell an anonymised row from a deleted one, and leave out one that only let go", () => {
      const told: RestoredData[] = [];
      const { op, tell, host } = opened(encrypted, {
        onRestored: (_engine, restored) => void told.push(restored),
      });
      const [stays, child] = ["Zühre", "Çocuk"].map((name) =>
        op<string>("add", { name, phone: "1" })
      ) as [string, string];
      const path = join(folders.root, "yedek.db");
      tell({ type: "copy-to", path });
      op("anonymize", stays);
      op("detach", child);
      tell({ type: "replace-with", path });
      expect(told[0]?.destroyed).toEqual([
        {
          table: "clinic_patient",
          id: stays,
          at: expect.any(String) as string,
          anonymized: ["name", "phone"],
        },
      ]);
      expect(op("names")).toEqual(["Zühre", "Çocuk"]);
      host.close();
    });

    test("should tell again at the next start until the program has taken it", () => {
      const refusing = setup(() => {
        throw new Error("henüz olmaz");
      });
      const { tell, id, path, host } = refusing;
      for (let twice = 0; twice < 2; twice += 1)
        expect(() => tell({ type: "replace-with", path })).toThrow(/henüz/);
      expect(existsSync(marker())).toBe(true);
      if (encrypted)
        expect(readFileSync(marker()).toString()).not.toContain(id);
      host.close();
      const failing = start(encrypted, refusing.options);
      expect(() => failing.init()).toThrow(/henüz/);
      expect(failing.host.isOpen()).toBe(false);
      expect(() => failing.op("names")).toThrow(/henüz/);
      const told: RestoredData[] = [];
      const next = opened(encrypted, {
        onRestored: (_engine, restored) => void told.push(restored),
      });
      // Both restores noted it; it is named once.
      expect(told[0]?.destroyed.map((record) => record.id)).toEqual([id]);
      expect(existsSync(marker())).toBe(false);
      next.host.close();
    });

    test("should say when the destroyed records cannot be known", () => {
      const { tell, path, told, options, host } = setup();
      host.close();
      writeFileSync(marker(), "bozuk");
      const again = opened(encrypted, options);
      expect(told.at(-1)).toMatchObject({ destroyed: [], complete: false });
      again.host.close();
      const bytes = readFileSync(folders.path);
      // The last byte belongs to the sealed content; a plain file loses its header.
      if (encrypted)
        bytes.writeUInt8(
          255 - bytes.readUInt8(bytes.length - 1),
          bytes.length - 1
        );
      else bytes.fill("bozuk", 0, 4096);
      writeFileSync(folders.path, bytes);
      const damaged = start(encrypted, options);
      expect(damaged.init()).toMatchObject({ health: "corrupt" });
      damaged.tell({ type: "replace-with", path });
      expect(told.at(-1)).toMatchObject({ destroyed: [], complete: false });
      damaged.host.close();
      expect(() => tell({ type: "manifest" })).toThrow();
    });

    test("should keep no note for a program that does not ask, nor after a reset", () => {
      const { tell, path, host } = setup(() => {
        throw new Error("olmaz");
      });
      expect(() => tell({ type: "replace-with", path })).toThrow();
      tell({ type: "reset" });
      expect(existsSync(marker())).toBe(false);
      host.close();
      // Its data has none of data's own tables: nothing destroyed is known.
      const bare = opened(encrypted, {
        onRestored: (_engine, { destroyed }) => {
          expect(destroyed).toEqual([]);
        },
      });
      bare.op("drop-tombstones");
      bare.tell({ type: "replace-with", path });
      bare.host.close();
      const plain = opened(encrypted);
      plain.tell({ type: "replace-with", path });
      expect(
        readdirSync(folders.dataDirectory).filter((name) =>
          name.includes("geri-yuklendi")
        )
      ).toEqual([]);
      plain.host.close();
    });
  });

  test("should let rows leave the index and other rows change in one transaction", () => {
    const db = openDatabase({
      path: join(folders.root, "dizin.db"),
      migrations: [
        {
          version: 1,
          name: "a",
          up: (raw) => {
            raw.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
            raw.exec(searchIndexTableSql("f"));
          },
        },
      ],
    });
    const search = createSearchIndex(db, "f");
    db.run("INSERT INTO t VALUES (1, 'a')");
    db.transaction(() => {
      for (let n = 1; n <= 3000; n += 1) search.put(n, `ali veli ${String(n)}`);
    });
    // FTS5 numbers its own rows past 2^53 here, which node:sqlite refuses to report.
    const raw = db.raw.prepare("UPDATE t SET v = 'c'");
    db.transaction(() => {
      for (const n of [1, 2, 3]) search.remove(n);
      raw.run();
      for (const n of [4, 5, 6]) search.put(n, "yeni");
      expect(db.run("UPDATE t SET v = 'b'").changes).toBe(1);
      for (const n of [7, 8]) db.run("DELETE FROM f WHERE rowid = ?", n);
      expect(db.run("UPDATE t SET v = 'd'").changes).toBe(1);
      expect(typeof db.get<{ id: unknown }>("SELECT id FROM t")?.id).toBe(
        "number"
      );
    });
    expect(search.match("yeni")).toEqual([4, 5, 6]);
    expect(search.match("ali 1")).not.toContain(1);
    db.transaction(() => {
      search.clear();
      raw.run();
    });
    expect(search.match("ali")).toEqual([]);
    db.close();
  });
});
