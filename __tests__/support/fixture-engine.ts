import { closeSync, openSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { vi } from "vitest";

import type { DataMessage, DataReply } from "../../lib/index";
import type { DataPort } from "../../lib/electron";
import {
  createDataHost,
  createSearchIndex,
  importBatchTableSql,
  searchIndexTableSql,
  type Database,
  type DataHostOptions,
  type Migration,
} from "../../lib/node";

/**
 * A small program for the tests: items with an optional photo, users, a table of what was
 * "sent" to a provider (for the restore hooks) and an import batch table. Its engine is what a
 * real program supplies to the data host.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "core",
    up: (db) => {
      db.exec(`CREATE TABLE item (id INTEGER PRIMARY KEY, name TEXT NOT NULL, image TEXT,
                 at INTEGER NOT NULL, actor INTEGER);
               CREATE TABLE user (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
               CREATE TABLE sent (key TEXT PRIMARY KEY, status TEXT NOT NULL);
               ${importBatchTableSql()};
               ${searchIndexTableSql("item_search")};`);
    },
  },
];

export type Summary = { items: number; last: number | null };

export const summarize = (db: Database): Summary => {
  const row = db.get<{ items: number; last: number | null }>(
    "SELECT COUNT(*) AS items, MAX(at) AS last FROM item"
  );
  return { items: row?.items ?? 0, last: row?.last ?? null };
};

export const SAMPLE_SIZE = 23;

export const createFixtureHost = (
  now: () => number = () => Date.UTC(2026, 10, 10, 9),
  overrides: Partial<DataHostOptions<Summary>> = {}
) =>
  createDataHost<Summary>({
    databaseFile: "veri.db",
    migrations: MIGRATIONS,
    summarize,
    emptySummary: { items: 0, last: null },
    attachments: (db) =>
      db
        .all<{ image: string }>(
          "SELECT image FROM item WHERE image IS NOT NULL"
        )
        .map((row) => row.image),
    probes: {
      "has-users": (db) =>
        (db.get<{ n: number }>("SELECT COUNT(*) AS n FROM user")?.n ?? 0) > 0,
    },
    restore: {
      // What went out since the backup stays marked as sent.
      capture: (db) =>
        db.all<{ key: string }>("SELECT key FROM sent WHERE status = 'done'"),
      // `captured` is undefined when the replaced file was damaged and could not be read.
      apply: (db, captured) => {
        db.run("UPDATE sent SET status = 'held' WHERE status = 'pending'");
        for (const { key } of (captured ?? []) as { key: string }[])
          db.run(
            "INSERT INTO sent (key, status) VALUES (?, 'done') ON CONFLICT (key) DO UPDATE SET status = 'done'",
            key
          );
      },
    },
    createEngine: ({ db, now: clock, actor }) => {
      const search = createSearchIndex(db, "item_search");
      const add = (name: string, image: string | null = null): number => {
        const id = db.run(
          "INSERT INTO item (name, image, at, actor) VALUES (?, ?, ?, ?)",
          name,
          image,
          clock(),
          actor()
        ).lastId;
        search.put(id, name);
        return id;
      };
      return {
        ops: {
          "items:add": (input) => {
            const { name, image } = input as { name: string; image?: string };
            return add(name, image ?? null);
          },
          "items:table": (input) =>
            input === "refused"
              ? { ok: false, message: "Olmaz." }
              : {
                  ok: true,
                  value: {
                    fileName: "liste.xlsx",
                    tables: [
                      {
                        name: "Liste",
                        columns: [{ header: "Ad", kind: "text" }],
                        rows: [["Çay"]],
                      },
                    ],
                  },
                },
          "items:count": () => summarize(db).items,
          "items:actor": (input) =>
            db.get<{ actor: number | null }>(
              "SELECT actor FROM item WHERE id = ?",
              input as number
            )?.actor ?? null,
          "items:search": (input) => search.match(input as string),
          "items:sample": () => {
            db.transaction(() => {
              for (let index = 1; index <= SAMPLE_SIZE; index += 1)
                add(`Ürün ${String(index)}`);
            });
            return true;
          },
          "items:set-image": (input) => {
            const { id, image } = input as { id: number; image: string | null };
            db.run("UPDATE item SET image = ? WHERE id = ?", image, id);
            return true;
          },
          "users:add": (input) =>
            db.run("INSERT INTO user (name) VALUES (?)", input as string)
              .lastId,
          "fail:custom": () => {
            throw Object.assign(new Error("Kayıt bulunamadı."), {
              code: "NOT_FOUND",
            });
          },
          "fail:plain": () => {
            throw "a string";
          },
          // A bug: an op that answers a promise (an async dispatcher), resolved or rejected.
          "fail:async": () => Promise.resolve(1),
          "fail:async-rejected": () => Promise.reject(new Error("later")),
          "fail:corrupt": () => {
            throw Object.assign(new Error("database disk image is malformed"), {
              errcode: 11,
            });
          },
          "fail:read-only": () => {
            throw Object.assign(
              new Error("attempt to write a readonly database"),
              { errcode: 8 }
            );
          },
          "fail:full": () => {
            throw Object.assign(new Error("database or disk is full"), {
              errcode: 13,
            });
          },
        },
        close: vi.fn(),
      };
    },
    now,
    ...overrides,
  });

export type FixtureHost = ReturnType<typeof createFixtureHost>;

/** A port that runs a data host in this process, answering on the next tick. */
export const inProcessPort = (
  host: FixtureHost = createFixtureHost()
): DataPort & { crash: (code?: number) => void; host: FixtureHost } => {
  const listeners: {
    message: ((reply: DataReply) => void)[];
    exit: ((code: number) => void)[];
  } = { message: [], exit: [] };
  const deliver = (reply: DataReply): void => {
    queueMicrotask(() => {
      for (const listener of listeners.message) listener(reply);
    });
  };
  return {
    host,
    postMessage: (message: DataMessage) => {
      if (message.request.type === "copy-to")
        void host.answerCopy(message.id, message.request).then(deliver);
      else deliver(host.answer(message.id, message.request));
    },
    on: ((event: "message" | "exit", listener: never) => {
      (listeners[event] as unknown[]).push(listener);
    }) as DataPort["on"],
    kill: () => true,
    crash: (code = 1) => {
      for (const listener of listeners.exit) listener(code);
    },
  };
};

/**
 * Overwrites the root pages of the b-trees of the tables whose name starts with `prefix`, as a
 * bad disk sector would: SQLite's checks and every query that reads them meet the damage, while
 * other tables stay readable.
 */
export const damageTables = (path: string, prefix: string): void => {
  const raw = new DatabaseSync(path);
  const pageSize = (
    raw.prepare("PRAGMA page_size").get() as { page_size: number }
  ).page_size;
  const roots = (
    raw
      .prepare(
        "SELECT rootpage FROM sqlite_master WHERE substr(tbl_name, 1, length(?)) = ? AND rootpage > 1"
      )
      .all(prefix, prefix) as { rootpage: number }[]
  ).map((row) => row.rootpage);
  raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  raw.close();
  const handle = openSync(path, "r+");
  for (const root of roots)
    writeSync(
      handle,
      Buffer.alloc(pageSize, 0xee),
      0,
      pageSize,
      (root - 1) * pageSize
    );
  closeSync(handle);
};
