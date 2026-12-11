import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { DATA_TEXTS } from "../../lib/index";
import type * as database from "../../lib/node/database";
import { copyDatabaseTo } from "../../lib/node/database";
import { createFixtureHost, MIGRATIONS } from "../support/fixture-engine";

vi.mock("../../lib/node/database", async (importOriginal) => {
  const actual = await importOriginal<typeof database>();
  return { ...actual, copyDatabaseTo: vi.fn(actual.copyDatabaseTo) };
});

const NOW = Date.UTC(2026, 10, 10, 9);
const NEXT = [
  ...MIGRATIONS,
  {
    version: 2,
    name: "next",
    up: (raw: { exec: (sql: string) => void }) =>
      raw.exec("ALTER TABLE item ADD COLUMN note TEXT"),
  },
];

describe("the copy taken before a migration, on a full disk", () => {
  let root: string;
  let dataDirectory: string;
  let backupDirectory: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-migfull-"));
    dataDirectory = join(root, "veri");
    backupDirectory = join(root, "yedekler");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("leaves nothing of itself, says the disk is full, and the next start migrates", () => {
    const old = createFixtureHost(() => NOW);
    old.answer(1, { type: "init", dataDirectory, backupDirectory });
    old.answer(2, { type: "op", channel: "items:sample" });
    old.close();

    // The disk fills halfway through the copy: part of it and SQLite's journal are on disk.
    vi.mocked(copyDatabaseTo).mockImplementationOnce((_db, target) => {
      writeFileSync(target, Buffer.alloc(64 * 1024, 1));
      writeFileSync(`${target}-journal`, Buffer.alloc(1024, 2));
      throw Object.assign(new Error("database or disk is full"), {
        errcode: 13,
      });
    });
    const first = createFixtureHost(() => NOW, { migrations: NEXT });
    expect(
      first.answer(1, { type: "init", dataDirectory, backupDirectory })
    ).toEqual({
      id: 1,
      ok: false,
      error: { message: DATA_TEXTS.host.migrationDiskFull, code: "DISK_FULL" },
    });
    // Nothing of the cut copy eats the room the user frees for the next try.
    expect(readdirSync(backupDirectory)).toEqual([]);
    first.close();

    // Room made, the program started again within the same second: the copy is taken and the
    // file migrated, with no raw SQLite error over a leftover of the same name.
    const second = createFixtureHost(() => NOW, { migrations: NEXT });
    expect(
      second.answer(1, { type: "init", dataDirectory, backupDirectory })
    ).toMatchObject({ ok: true, result: { schemaVersion: 2, items: 23 } });
    expect(readdirSync(backupDirectory)).toEqual([
      "surum-1-2-oncesi-2026-11-10T09-00-00.db",
    ]);
    second.close();
  });

  test("a copy that fails for another reason is reported as it is, and leaves nothing either", () => {
    const old = createFixtureHost(() => NOW);
    old.answer(1, { type: "init", dataDirectory, backupDirectory });
    old.answer(2, { type: "op", channel: "items:sample" });
    old.close();
    vi.mocked(copyDatabaseTo).mockImplementationOnce((_db, target) => {
      writeFileSync(target, "part");
      throw Object.assign(new Error("odd"), { code: "EODD" });
    });
    const host = createFixtureHost(() => NOW, { migrations: NEXT });
    expect(
      host.answer(1, { type: "init", dataDirectory, backupDirectory })
    ).toEqual({ id: 1, ok: false, error: { message: "odd", code: "EODD" } });
    expect(readdirSync(backupDirectory)).toEqual([]);
    host.close();
  });
});
