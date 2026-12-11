import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type * as threads from "node:worker_threads";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { copyInThread } from "../../lib/node/copy-in-thread";

/** A thread that does not run: the test makes it answer, fail or end. */
const fake = vi.hoisted(() => ({ next: null as EventEmitter | null }));

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof threads>();
  return {
    ...actual,
    Worker: function Worker(
      ...args: ConstructorParameters<typeof threads.Worker>
    ) {
      const thread = fake.next;
      fake.next = null;
      return thread ?? new actual.Worker(...args);
    },
  };
});

describe("copyInThread", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-thread-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("should copy the database on a thread of its own, to a path with a quote", async () => {
    const source = join(root, "a.db");
    const db = new DatabaseSync(source);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT)");
    db.prepare("INSERT INTO t VALUES (?)").run("in the wal");
    const target = join(root, "it's.db");
    await copyInThread(source, target);
    db.close();
    const copy = new DatabaseSync(target, { readOnly: true });
    expect(
      copy
        .prepare("SELECT v FROM t")
        .all()
        .map((row) => row.v)
    ).toEqual(["in the wal"]);
    copy.close();
  });

  test("should reject with the thread's message and codes when the copy fails", async () => {
    const source = join(root, "a.db");
    new DatabaseSync(source).close();
    await expect(
      copyInThread(source, join(root, "missing", "b.db"))
    ).rejects.toMatchObject({
      message: expect.stringMatching(/unable to open/) as string,
      errcode: 14,
    });
  });

  test("should reject with the thread's error when the thread fails", async () => {
    const thread = new EventEmitter();
    fake.next = thread;
    const copying = copyInThread("a", "b");
    const failure = new Error("out of memory");
    thread.emit("error", failure);
    thread.emit("exit", 1);
    await expect(copying).rejects.toBe(failure);
  });

  test("should reject when the thread ends without an answer", async () => {
    const thread = new EventEmitter();
    fake.next = thread;
    const copying = copyInThread("a", "b");
    thread.emit("exit", 9);
    await expect(copying).rejects.toThrow("The copy thread ended (9)");
  });

  test("should resolve once when the thread answers and then ends", async () => {
    const thread = new EventEmitter();
    fake.next = thread;
    const copying = copyInThread("a", "b");
    thread.emit("message", { ok: true });
    thread.emit("exit", 0);
    await expect(copying).resolves.toBeUndefined();
  });
});
