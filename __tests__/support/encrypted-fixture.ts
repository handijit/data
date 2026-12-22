import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DataKey, DataReply, DataRequest } from "../../lib/index";
import {
  createDataHost,
  createDataKey,
  createSearchIndex,
  importBatchTableSql,
  searchIndexTableSql,
  type DataHostOptions,
  type Migration,
} from "../../lib/node";
import { readCopy } from "../../lib/node/encrypted-file";

/** A word every fixture row carries: no file on the disk may show it. */
export const SECRET = "GizliDanisan";

export const VAULT_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "core",
    up: (db) => {
      db.exec(`CREATE TABLE visit (id TEXT PRIMARY KEY NOT NULL, note TEXT NOT NULL, place INTEGER UNIQUE,
                 file TEXT);
               CREATE TABLE visit_line (visit_id TEXT NOT NULL REFERENCES visit (id) ON DELETE CASCADE,
                 line INTEGER NOT NULL, PRIMARY KEY (visit_id, line)) WITHOUT ROWID;
               CREATE TABLE visit_row (rowid INTEGER PRIMARY KEY, visit_id TEXT NOT NULL);
               CREATE TABLE keyless (note TEXT);
               CREATE TABLE loose_key (id TEXT PRIMARY KEY, note TEXT);
               CREATE TABLE data_journal (seq INTEGER PRIMARY KEY, op TEXT NOT NULL);
               CREATE TABLE counted (n INTEGER PRIMARY KEY, visits INTEGER NOT NULL);
               INSERT INTO counted VALUES (1, 0);
               CREATE TRIGGER visit_counted AFTER INSERT ON visit
                 BEGIN UPDATE counted SET visits = visits + 1; END;
               ${importBatchTableSql()};
               ${searchIndexTableSql("visit_fts")};`);
    },
  },
];

export type VaultSummary = { visits: number };

export const createVaultHost = (
  overrides: Partial<DataHostOptions<VaultSummary>> = {}
) =>
  createDataHost<VaultSummary>({
    databaseFile: "veri.db",
    encrypted: true,
    migrations: VAULT_MIGRATIONS,
    summarize: (db) => ({
      visits: db.get<{ n: number }>("SELECT COUNT(*) AS n FROM visit")?.n ?? 0,
    }),
    emptySummary: { visits: 0 },
    attachments: (db) =>
      db
        .all<{ file: string }>("SELECT file FROM visit WHERE file IS NOT NULL")
        .map((row) => row.file),
    probes: {
      visits: (db) =>
        db.get<{ n: number }>("SELECT COUNT(*) AS n FROM visit")?.n,
    },
    createEngine: ({ db }) => {
      const search = createSearchIndex(db, "visit_fts");
      return {
        ops: {
          add: (input) => {
            const n = input as number;
            db.transaction(() => {
              db.run(
                "INSERT INTO visit (id, note, place) VALUES (?, ?, ?)",
                `v${String(n)}`,
                `${SECRET} not ${String(n)}`,
                n
              );
              db.run("INSERT INTO visit_line VALUES (?, 1)", `v${String(n)}`);
              db.run("INSERT INTO visit_row VALUES (?, ?)", n, `v${String(n)}`);
              search.put(n, SECRET, `ziyaret${String(n)}`);
            });
            return n;
          },
          "add-then-fail": (input) => {
            db.run(
              "INSERT INTO visit (id, note) VALUES (?, 'yarım')",
              `v${String(input)}`
            );
            throw new Error("sonra bozuldu");
          },
          purge: (input) => {
            const n = input as number;
            db.transaction(() => {
              db.run("DELETE FROM visit WHERE id = ?", `v${String(n)}`);
              search.remove(n);
              db.run("INSERT INTO data_journal (op) VALUES ('purge')");
            });
            return true;
          },
          sql: (input) => {
            db.raw.exec(input as string);
            return true;
          },
          all: (input) => db.all(input as string),
          search: (input) => search.match(input as string),
        },
      };
    },
    now: () => Date.UTC(2026, 11, 22, 9),
    ...overrides,
  });

/** What the sealed copy at `path` holds, opened but not read as a database. */
export const writtenIn = (path: string, key: DataKey): Buffer =>
  readCopy(path, key, (parts) => Buffer.concat([...parts])).database;

export const vaultFolders = () => {
  const root = mkdtempSync(join(tmpdir(), "data-vault-"));
  const dataDirectory = join(root, "veri");
  const path = join(dataDirectory, "veri.db");
  return {
    root,
    dataDirectory,
    backupDirectory: join(root, "yedek"),
    path,
    journal: `${path}-gunluk`,
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
};
export type VaultFolders = ReturnType<typeof vaultFolders>;

/** Starts a host on the folders and asks it; `ask` answers the reply, `tell` its result. */
export const startVault = (
  folders: VaultFolders,
  dataKey: DataKey | undefined = createDataKey().dataKey,
  overrides: Parameters<typeof createVaultHost>[0] = {}
) => {
  const host = createVaultHost(overrides);
  const ask = (request: DataRequest): DataReply => host.answer(1, request);
  const tell = <T = unknown>(request: DataRequest): T => {
    const reply = ask(request);
    if (!reply.ok)
      throw new Error(`${reply.error.code ?? ""}: ${reply.error.message}`);
    return reply.result as T;
  };
  const op = <T = unknown>(channel: string, input?: unknown): T =>
    tell<T>({ type: "op", channel, input });
  const opened = ask({
    type: "init",
    dataDirectory: folders.dataDirectory,
    backupDirectory: folders.backupDirectory,
    ...(dataKey === undefined ? {} : { dataKey }),
  });
  return {
    host,
    ask,
    tell,
    op,
    opened,
    visits: () =>
      op<{ id: string }[]>("all", "SELECT id FROM visit ORDER BY place").map(
        (row) => row.id
      ),
  };
};

/** Every file under a folder that shows something readable of the data or its schema. */
export const plainTextIn = (folder: string): string[] =>
  readdirSync(folder, { recursive: true })
    .map((name) => join(folder, String(name)))
    .filter((path) => statSync(path).isFile())
    .filter((path) =>
      /gizlidanisan|sqlite format|create table|ziyaret/i.test(
        readFileSync(path).toString("latin1")
      )
    );
