import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { DATA_TEXTS, type DataRequest } from "../../lib/index";
import type * as thread from "../../lib/node/copy-in-thread";
import type * as database from "../../lib/node/database";
import { copyInThread } from "../../lib/node/copy-in-thread";
import { copyDatabaseTo } from "../../lib/node/database";
import { createFixtureHost, SAMPLE_SIZE } from "../support/fixture-engine";

// A folder that may not be written and a disk that fills are the file system's answers; as root
// in a container no permission stops a write, so the answers are injected here.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, accessSync: vi.fn(actual.accessSync) };
});
vi.mock("../../lib/node/database", async (importOriginal) => {
  const actual = await importOriginal<typeof database>();
  return { ...actual, copyDatabaseTo: vi.fn(actual.copyDatabaseTo) };
});
vi.mock("../../lib/node/copy-in-thread", async (importOriginal) => {
  const actual = await importOriginal<typeof thread>();
  return { ...actual, copyInThread: vi.fn(actual.copyInThread) };
});

const { accessSync } = await import("node:fs");

const NOW = Date.UTC(2026, 10, 10, 9);

const systemError = (code: string): Error =>
  Object.assign(new Error(`${code}: refused`), { code });

/** Refuses writing in `folder` with `code`; everything else is asked of the file system. */
const refuseWritesIn = (folder: string, code: string): void => {
  const actual = vi.mocked(accessSync).getMockImplementation() as (
    path: fs.PathLike,
    mode?: number
  ) => void;
  vi.mocked(accessSync).mockImplementation((path, mode) => {
    if (path === folder) throw systemError(code);
    actual(path, mode);
  });
};

describe("the data host on a disk that refuses writes", () => {
  let root: string;
  let data: string;
  let backups: string;
  let restoreAccess: () => void;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-faults-"));
    data = join(root, "veri");
    backups = join(root, "yedekler");
    const original = vi.mocked(accessSync).getMockImplementation();
    restoreAccess = () => {
      vi.mocked(accessSync).mockImplementation(
        original as typeof fs.accessSync
      );
    };
  });
  afterEach(() => {
    restoreAccess();
    rmSync(root, { recursive: true, force: true });
  });

  const start = () => {
    const host = createFixtureHost(() => NOW);
    let id = 0;
    const ask = (request: DataRequest) => {
      id += 1;
      const reply = Object.fromEntries(
        Object.entries(host.answer(id, request)).filter(([key]) => key !== "id")
      );
      return reply;
    };
    const init = () =>
      ask({ type: "init", dataDirectory: data, backupDirectory: backups });
    return { host, ask, init };
  };

  test.each(["EACCES", "EPERM", "EROFS"])(
    "should name a data folder that may not be written (%s), and answer the same until it can",
    (code) => {
      const { host, ask, init } = start();
      refuseWritesIn(data, code);
      const readOnly = {
        ok: false,
        error: { message: DATA_TEXTS.host.readOnly, code: "READ_ONLY" },
      };
      expect(init()).toEqual(readOnly);
      // Asked later, a screen learns the same typed reason instead of "not initialised".
      expect(ask({ type: "op", channel: "items:count" })).toEqual(readOnly);
      expect(ask({ type: "manifest" })).toEqual(readOnly);
      expect(existsSync(join(data, "veri.db"))).toBe(false);
      restoreAccess();
      expect(init()).toMatchObject({ ok: true, result: { health: "ok" } });
      host.close();
    }
  );

  test("should refuse a copy into a folder that may not be written, and leave nothing", async () => {
    const { host, ask, init } = start();
    init();
    mkdirSync(backups, { recursive: true });
    refuseWritesIn(backups, "EROFS");
    const path = join(backups, "yedek.db");
    const refused = {
      ok: false,
      error: { message: DATA_TEXTS.host.backupReadOnly, code: "READ_ONLY" },
    };
    expect(ask({ type: "copy-to", path })).toEqual(refused);
    expect(await host.answerCopy(9, { type: "copy-to", path })).toEqual({
      id: 9,
      ...refused,
    });
    expect(readdirSync(backups)).toEqual([]);
    host.close();
  });

  test("should drop a copy cut short by a full disk and say the disk is full", async () => {
    const { host, ask, init } = start();
    init();
    ask({ type: "op", channel: "items:sample" });
    mkdirSync(backups, { recursive: true });
    const path = join(backups, "yedek.db");
    vi.mocked(copyDatabaseTo).mockImplementationOnce((_db, target) => {
      writeFileSync(target, Buffer.alloc(4096, 1));
      throw Object.assign(new Error("database or disk is full"), {
        errcode: 13,
      });
    });
    const full = {
      ok: false,
      error: { message: DATA_TEXTS.host.backupDiskFull, code: "DISK_FULL" },
    };
    expect(ask({ type: "copy-to", path })).toEqual(full);
    expect(existsSync(path)).toBe(false);
    vi.mocked(copyInThread).mockImplementationOnce((_source, target) => {
      writeFileSync(target, Buffer.alloc(4096, 1));
      return Promise.reject(systemError("ENOSPC"));
    });
    expect(await host.answerCopy(7, { type: "copy-to", path })).toEqual({
      id: 7,
      ...full,
    });
    expect(existsSync(path)).toBe(false);
    // Room made: the next copy is a backup again.
    expect(await host.answerCopy(8, { type: "copy-to", path })).toMatchObject({
      ok: true,
      result: { manifest: { items: SAMPLE_SIZE } },
    });
    host.close();
  });

  test("should name a write refused in use as a read-only folder", () => {
    const { host, ask, init } = start();
    init();
    expect(ask({ type: "op", channel: "fail:read-only" })).toEqual({
      ok: false,
      error: { message: DATA_TEXTS.host.readOnly, code: "READ_ONLY" },
    });
    // A read-only file is not a damaged one: the data stays open.
    expect(host.isOpen()).toBe(true);
    host.close();
  });
});
