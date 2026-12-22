import type * as FsModule from "node:fs";
import { readFileSync, statSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type * as Limits from "../../lib/node/encrypted-limits";
import {
  startVault,
  vaultFolders,
  type VaultFolders,
} from "../support/encrypted-fixture";

/** The real limits' proportions at a small size: gigabytes of writes would starve other tests. */
vi.mock("../../lib/node/encrypted-limits", async (importOriginal) => ({
  ...(await importOriginal<typeof Limits>()),
  JOURNAL_MAX_BYTES: 4_000_000,
  JOURNAL_REST_BYTES: 250_000,
  RECORD_MAX_ROWS: 1000,
  RECORD_MAX_BYTES: 4_000_000,
}));

/** Fails the next opening of a path that ends so, as a full disk would. */
const { faults } = vi.hoisted(() => ({ faults: { open: "" } }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  return {
    ...actual,
    openSync: (...input: Parameters<typeof actual.openSync>) => {
      if (faults.open !== "" && String(input[0]).endsWith(faults.open)) {
        faults.open = "";
        throw Object.assign(new Error("ENOSPC: no space left on device"), {
          code: "ENOSPC",
        });
      }
      return actual.openSync(...input);
    },
  };
});

describe("the limits of an encrypted file's journal", () => {
  let folders: VaultFolders;
  beforeEach(() => {
    folders = vaultFolders();
  });
  afterEach(() => folders.remove());

  test("should write the copy again at rest once the journal has grown", () => {
    const { op, host } = startVault(folders);
    host.rest();
    const first = readFileSync(folders.path);
    op("sql", "INSERT INTO loose_key VALUES ('a', hex(randomblob(140000)))");
    // A copy the disk refuses leaves the old one and its journal, and is tried again.
    faults.open = ".db.yeni";
    host.rest();
    expect(faults.open).toBe("");
    expect(readFileSync(folders.path).equals(first)).toBe(true);
    host.rest();
    expect(readFileSync(folders.path).equals(first)).toBe(false);
    expect(statSync(folders.journal).size).toBeLessThan(2000);
    // A journal that is small beside the database stays.
    op("sql", "INSERT INTO loose_key VALUES ('b', zeroblob(3200000))");
    host.rest();
    op("sql", "INSERT INTO loose_key VALUES ('d', zeroblob(280000))");
    host.rest();
    expect(statSync(folders.journal).size).toBeGreaterThan(280_000);
    host.close();
    host.rest();
  });

  test("should write the copy within a request the journal cannot take", () => {
    const { op } = startVault(folders);
    // The journal would pass its limit; the request is too large in bytes; in rows.
    op("sql", "INSERT INTO loose_key VALUES ('a', zeroblob(280000))");
    for (const sql of [
      "INSERT INTO loose_key VALUES ('c', zeroblob(3900000))",
      "INSERT INTO loose_key VALUES ('e', zeroblob(4200000))",
      "WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i <= 1000) INSERT INTO visit_row SELECT i + 1000, 'v' FROM n",
    ]) {
      op("sql", "INSERT INTO visit_row (visit_id) VALUES ('x')");
      op("sql", sql);
      expect(statSync(folders.journal).size).toBeLessThan(2000);
      op("sql", "DELETE FROM visit_row");
    }
  });
});
