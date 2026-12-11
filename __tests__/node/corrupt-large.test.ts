import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { DataManifest } from "../../lib/index";
import { createDataClient } from "../../lib/electron";
import { createBackupService, type DataRequester } from "../../lib/node";
import {
  createFixtureHost,
  damageTables,
  inProcessPort,
  type Summary,
} from "../support/fixture-engine";

const NOW = Date.UTC(2026, 10, 10, 9);
/**
 * A file past both start-up checks (128 MB at every start, 1 GB after a crash): neither runs,
 * so damage is first met by a query. The limits stand in for a file of gigabytes.
 */
const LARGE = { quickCheckMaxBytes: 0, crashCheckMaxBytes: 0 };

describe("a damaged data file too large for the start-up check", () => {
  let root: string;
  let dataDirectory: string;
  let backupDirectory: string;
  let time: number;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-large-"));
    dataDirectory = join(root, "veri");
    backupDirectory = join(root, "yedekler");
    time = NOW;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** Main's client over a fresh data process each time it starts one (a restart). */
  const connect = () =>
    createDataClient({
      spawn: () => inProcessPort(createFixtureHost(() => NOW, LARGE)),
      init: { type: "init", dataDirectory, backupDirectory },
      logger: { warn: vi.fn(), error: vi.fn() },
      timeoutMs: 10_000,
    });
  const backups = (data: DataRequester) =>
    createBackupService<Summary>({
      data,
      backupDirectory,
      program: { slug: "deneme", productName: "Deneme", version: "1.0.0" },
      extension: "yedek",
      settings: {
        get: () => ({
          autoEnabled: true,
          keepAuto: 2,
          extraFolder: null,
          lastAutoAt: null,
          extraFolderError: null,
        }),
        set: () => Promise.resolve(),
      },
      now: () => (time += 1000),
    });
  const health = (data: DataRequester) =>
    data.request<DataManifest<Summary>>({ type: "manifest" });

  test("reaches the recovery path: corrupt at init and after a restart, and a sound backup restores it", async () => {
    const sound = connect();
    await sound.request({ type: "op", channel: "items:sample" });
    const backup = await backups(sound).create("manual");
    await sound.stop();
    damageTables(join(dataDirectory, "veri.db"), "item");

    // What a recovery screen asks first: a manifest that says the file is damaged.
    const damaged = connect();
    await expect(health(damaged)).resolves.toMatchObject({
      health: "corrupt",
    });
    await damaged.stop();

    // The user restarts the program: the file is still known to be damaged, whatever its size.
    const restarted = connect();
    await expect(health(restarted)).resolves.toMatchObject({
      health: "corrupt",
    });

    // A sound backup replaces it; the damaged file stays aside.
    await expect(
      backups(restarted).restore(backup.path)
    ).resolves.toMatchObject({ health: "ok", items: 23 });
    await expect(health(restarted)).resolves.toMatchObject({
      health: "ok",
      items: 23,
    });
    expect(
      readdirSync(dataDirectory).some((name) =>
        name.startsWith("veri.db.bozuk-")
      )
    ).toBe(true);
    expect(existsSync(join(dataDirectory, "veri.db.hasarli"))).toBe(false);
    await restarted.stop();
  });

  test("damage the program's onOpen hook meets is a damaged file, not a failed start", () => {
    const first = createFixtureHost(() => NOW, LARGE);
    first.answer(1, { type: "init", dataDirectory, backupDirectory });
    first.answer(2, { type: "op", channel: "items:sample" });
    first.close();
    damageTables(join(dataDirectory, "veri.db"), "item");
    const second = createFixtureHost(() => NOW, {
      ...LARGE,
      onOpen: (_engine, db) => {
        db.all("SELECT * FROM item");
      },
    });
    expect(
      second.answer(1, { type: "init", dataDirectory, backupDirectory })
    ).toMatchObject({ ok: true, result: { health: "corrupt" } });
    expect(second.isOpen()).toBe(false);
    expect(existsSync(join(dataDirectory, "veri.db.hasarli"))).toBe(true);
    second.close();
  });
});
