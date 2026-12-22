import type * as FsModule from "node:fs";
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createDataKey } from "../../lib/node";
import type * as PartsModule from "../../lib/node/encrypted-parts";
import {
  startVault,
  vaultFolders,
  type VaultFolders,
} from "../support/encrypted-fixture";

/** Told of every step that changes the disk, before it is taken. */
const { disk } = vi.hoisted(() => ({
  disk: {
    step: null as ((name: string) => void) | null,
    /** Writes only the first part. */
    isShort: false,
  },
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  return {
    ...actual,
    writeSync: (
      file: number,
      bytes: Uint8Array,
      offset: number,
      length: number,
      at: number
    ) => {
      disk.step?.("write");
      if (disk.step === null)
        return actual.writeSync(file, bytes, offset, length, at);
      // Half of it first: a stop may cut a write anywhere.
      const half = actual.writeSync(
        file,
        bytes,
        offset,
        Math.ceil(length / 2),
        at
      );
      disk.step("cut");
      return half;
    },
    fsyncSync: (file: number) => {
      disk.step?.("sync");
      actual.fsyncSync(file);
    },
    renameSync: (from: string, to: string) => {
      disk.step?.("rename");
      actual.renameSync(from, to);
    },
  };
});
// Small parts: a small file is written in many.
vi.mock("../../lib/node/encrypted-parts", async (importOriginal) => {
  const actual = await importOriginal<typeof PartsModule>();
  return {
    ...actual,
    databaseParts: (raw: Parameters<typeof actual.databaseParts>[0]) => {
      const parts = actual.databaseParts(raw, 200_000);
      return disk.isShort ? [...parts].slice(0, 1) : parts;
    },
  };
});

const { dataKey: KEY } = createDataKey();
const LARGE = `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 8)
  INSERT INTO keyless SELECT hex(randomblob(50000)) FROM n`;
/** A write no journal carries, so the whole copy is written. */
const WHOLE = "INSERT INTO keyless VALUES ('son')";

describe("a whole copy that is not written to its end", () => {
  let folders: VaultFolders;
  beforeEach(() => {
    folders = vaultFolders();
  });
  afterEach(() => {
    disk.step = null;
    folders.remove();
  });

  const begin = () => {
    const vault = startVault(folders, KEY);
    vault.op("sql", LARGE);
    // Answered as saved, and only in the journal when the copy starts.
    vault.op("add", 1);
    vault.op("add", 2);
    return vault;
  };
  const lastOf = (vault: ReturnType<typeof startVault>): number =>
    vault.op<{ n: number }[]>(
      "all",
      "SELECT COUNT(*) AS n FROM keyless WHERE note = 'son'"
    )[0]?.n as number;

  /** What a program that starts on the disk as it is now finds. */
  const startOnDisk = () => {
    const step = disk.step;
    disk.step = null;
    const other = vaultFolders();
    mkdirSync(other.dataDirectory);
    for (const name of readdirSync(folders.dataDirectory))
      copyFileSync(
        join(folders.dataDirectory, name),
        join(other.dataDirectory, name)
      );
    const again = startVault(other, KEY);
    const isOpen =
      again.opened.ok && !JSON.stringify(again.opened).includes("corrupt");
    const found = isOpen ? again.visits() : again.opened;
    const last = isOpen ? lastOf(again) : -1;
    const partial = readdirSync(other.dataDirectory).filter((name) =>
      name.endsWith(".yeni")
    );
    again.tell({ type: "close" });
    other.remove();
    disk.step = step;
    return { found, last, partial };
  };

  test("should lose no answered record when the power goes at any step", () => {
    const { op } = begin();
    const seen: { step: string; last: number }[] = [];
    disk.step = (step) => {
      const { found, last, partial } = startOnDisk();
      expect([step, seen.length, found, partial]).toEqual([
        step,
        seen.length,
        ["v1", "v2"],
        [],
      ]);
      seen.push({ step, last });
    };
    op("sql", WHOLE);
    disk.step = null;
    expect(startOnDisk()).toMatchObject({ found: ["v1", "v2"], last: 1 });
    // Many frames, each cut in the middle too; the new copy counts from its rename on.
    expect(seen.filter(({ step }) => step === "cut").length).toBeGreaterThan(8);
    const firstRename = seen.findIndex(({ step }) => step === "rename");
    expect(seen.map(({ last }) => last)).toEqual(
      seen.map((_, index) => Number(index > firstRename))
    );
  }, 30_000);

  test("should call a copy without all its rows damaged", () => {
    const { op } = begin();
    disk.isShort = true;
    op("sql", WHOLE);
    disk.isShort = false;
    expect(startOnDisk().found).toMatchObject({
      result: { health: "corrupt" },
    });
  });

  test("should keep everything and go on when the disk fills at any write", () => {
    const { ask, op, visits } = begin();
    const before = readdirSync(folders.dataDirectory).sort();
    let failAt = 1;
    for (; ; failAt += 1) {
      let count = 0;
      let isFull = false;
      disk.step = (step) => {
        if (step === "rename") return;
        count += 1;
        if (count !== failAt) return;
        isFull = true;
        throw Object.assign(new Error("ENOSPC: no space left on device"), {
          code: "ENOSPC",
        });
      };
      const reply = ask({ type: "op", channel: "sql", input: WHOLE });
      disk.step = null;
      if (!isFull) {
        expect(reply.ok).toBe(true);
        break;
      }
      // The last sync is the folder's, after the new copy took its place.
      if (reply.ok) continue;
      expect([failAt, reply]).toMatchObject([
        failAt,
        { error: { code: "DISK_FULL" } },
      ]);
      expect(visits()).toEqual(["v1", "v2"]);
      expect(readdirSync(folders.dataDirectory).sort()).toEqual(before);
      expect(startOnDisk().found).toEqual(["v1", "v2"]);
    }
    expect(failAt).toBeGreaterThan(8);
    op("add", 3);
    expect(startOnDisk().found).toEqual(["v1", "v2", "v3"]);
  }, 30_000);
});
