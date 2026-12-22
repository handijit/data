import type * as FsModule from "node:fs";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createCompanyRegistry, createDataKey } from "../../lib/node";
import {
  startVault,
  vaultFolders,
  type VaultFolders,
} from "../support/encrypted-fixture";

/** Fails every new file with this system code. */
const { disk } = vi.hoisted(() => ({ disk: { code: null as string | null } }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof FsModule>();
  return {
    ...actual,
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      if (disk.code !== null)
        throw Object.assign(new Error(disk.code), { code: disk.code });
      actual.writeFileSync(...args);
    },
  };
});

const { dataKey: KEY } = createDataKey();

describe("a start on a disk without room", () => {
  let folders: VaultFolders;
  beforeEach(() => {
    folders = vaultFolders();
    disk.code = null;
  });
  afterEach(() => folders.remove());

  test("should open the company though the time of it is not written", () => {
    const registry = createCompanyRegistry({ root: folders.root });
    const company = registry.create({ name: "Merkez" });
    disk.code = "ENOSPC";
    expect(registry.markOpened(company.id)).toEqual(company);
    disk.code = "EACCES";
    expect(() => registry.markOpened(company.id)).toThrow("EACCES");
    disk.code = null;
    expect(readdirSync(folders.root)).not.toContain("companies.json.tmp");
    expect(registry.markOpened(company.id).lastOpenedAt).not.toBeNull();
  });

  test("should open the records though the open marker is not written", () => {
    const first = startVault(folders, KEY);
    first.op("add", 1);
    first.tell({ type: "close" });
    disk.code = "ENOSPC";
    const full = startVault(folders, KEY);
    expect(full.visits()).toHaveLength(1);
    expect(existsSync(join(folders.dataDirectory, "veri.db.acik"))).toBe(false);
    full.tell({ type: "close" });
    disk.code = "EROFS";
    expect(startVault(folders, KEY).opened).toMatchObject({ ok: false });
  });
});
