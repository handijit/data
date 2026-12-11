import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createWatchedFolder, type WatchedFile } from "../../lib/node";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return { ...actual, stat: vi.fn(actual.stat) };
});

const NOW = Date.UTC(2026, 10, 12, 9);

describe("createWatchedFolder", () => {
  let root: string;
  let inbox: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-watched-"));
    inbox = join(root, "gelen");
    mkdirSync(inbox);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** A file written `ageMs` before NOW. */
  const put = (name: string, ageMs: number, content = "veri"): void => {
    const path = join(inbox, name);
    writeFileSync(path, content);
    const at = (NOW - ageMs) / 1000;
    utimesSync(path, at, at);
  };
  const folder = (
    options: Partial<Parameters<typeof createWatchedFolder>[0]> = {}
  ) => createWatchedFolder({ directory: inbox, now: () => NOW, ...options });

  test("should refuse a directory or a done folder that is not a plain name", () => {
    for (const directory of ["", 7])
      expect(() =>
        createWatchedFolder({ directory: directory as never })
      ).toThrow("createWatchedFolder: directory must be the folder's path");
    for (const doneFolder of ["a/b", ".gizli", "", "a:b"])
      expect(() =>
        createWatchedFolder({ directory: inbox, doneFolder })
      ).toThrow("createWatchedFolder: doneFolder must be a plain folder name");
  });

  test("should list the settled files newest first, and none still being written", async () => {
    put("eski.pdf", 60_000);
    put("yeni.pdf", 10_000);
    put("ayni-a.pdf", 20_000);
    put("ayni-b.pdf", 20_000);
    put("yaziliyor.pdf", 1_000);
    put("bos.pdf", 60_000, "");
    put(".gizli", 60_000);
    put("a:b.pdf", 60_000);
    mkdirSync(join(inbox, "klasor"));
    mkdirSync(join(inbox, "islenenler"));
    const watched = folder();
    expect(watched.directory).toBe(inbox);
    expect((await watched.list()).map((file) => file.id)).toEqual([
      "yeni.pdf",
      "ayni-a.pdf",
      "ayni-b.pdf",
      "eski.pdf",
    ]);
    expect((await watched.list())[0]).toEqual({
      id: "yeni.pdf",
      size: 4,
      modifiedAt: NOW - 10_000,
    });
    expect(
      (
        await folder({
          accept: (name) => name.startsWith("e"),
          maxFiles: 5,
        }).list()
      ).map((file) => file.id)
    ).toEqual(["eski.pdf"]);
    expect(
      (await folder({ maxFiles: 2 }).list()).map((file) => file.id)
    ).toEqual(["yeni.pdf", "ayni-a.pdf"]);
    expect(
      (await folder({ minAgeMs: 0 }).list()).map((file) => file.id)
    ).toContain("yaziliyor.pdf");
    // A missing folder lists nothing.
    expect(
      await createWatchedFolder({ directory: join(root, "yok") }).list()
    ).toEqual([]);
  });

  test("should skip a file gone between the listing and the look", async () => {
    put("a.pdf", 60_000);
    put("b.pdf", 60_000);
    vi.mocked(stat).mockRejectedValueOnce(
      Object.assign(new Error("ENOENT"), { code: "ENOENT" })
    );
    expect(await folder().list()).toHaveLength(1);
  });

  test("should use the computer's clock and a 3 s settling time by default", async () => {
    const path = join(inbox, "a.pdf");
    writeFileSync(path, "x");
    const watched = createWatchedFolder({ directory: inbox });
    expect(await watched.list()).toEqual([]);
    const past = (Date.now() - 5000) / 1000;
    utimesSync(path, past, past);
    expect((await watched.list()).map((file) => file.id)).toEqual(["a.pdf"]);
  });

  test("should give the path of a plain name only", () => {
    const watched = folder();
    expect(watched.pathOf("a.pdf")).toBe(join(inbox, "a.pdf"));
    for (const id of [
      "../a.pdf",
      "a\\b",
      ".gizli",
      "islenenler",
      "",
      "a\u0001",
      7,
    ])
      expect(() => watched.pathOf(id as never)).toThrow(
        /^createWatchedFolder: .* is not a file in the folder$/
      );
  });

  test("should move a handled file aside under a free name, or delete it when asked", async () => {
    const watched = folder({ doneFolder: "bitti" });
    put("ekstre.pdf", 60_000);
    await watched.done("ekstre.pdf");
    put("ekstre.pdf", 60_000);
    await watched.done("ekstre.pdf");
    put("EKSTRE.pdf", 60_000);
    await watched.done("EKSTRE.pdf");
    put("README", 60_000);
    await watched.done("README");
    put("README", 60_000);
    await watched.done("README");
    expect(readdirSync(join(inbox, "bitti")).sort()).toEqual(
      [
        "EKSTRE (3).pdf",
        "README",
        "README (2)",
        "ekstre (2).pdf",
        "ekstre.pdf",
      ].sort()
    );
    put("sil.pdf", 60_000);
    await watched.done("sil.pdf", { remove: true });
    expect(existsSync(join(inbox, "sil.pdf"))).toBe(false);
    // Removing what is already gone is no error.
    await watched.done("sil.pdf", { remove: true });
    await expect(watched.done("../x")).rejects.toThrow(TypeError);
  });

  describe("start, check and stop", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    });

    test("should offer each settled file once until it changes, look again on the timer and stop", async () => {
      put("a.pdf", 60_000);
      const watched = folder({ intervalMs: 500 });
      const batches: string[][] = [];
      const onFiles = (files: WatchedFile[]) =>
        batches.push(files.map((file) => file.id));
      // Outside start a check does nothing.
      await watched.check();
      watched.start(onFiles);
      expect(() => watched.start(onFiles)).toThrow(
        "createWatchedFolder: already started"
      );
      await watched.check();
      expect(batches).toEqual([["a.pdf"]]);
      expect(vi.getTimerCount()).toBe(1);

      put("b.pdf", 30_000);
      vi.advanceTimersByTime(500);
      await watched.check();
      expect(batches).toEqual([["a.pdf"], ["b.pdf"]]);
      // Unchanged: nothing new.
      await watched.check();
      expect(batches).toHaveLength(2);
      // Changed: offered again.
      put("a.pdf", 20_000, "yeni içerik");
      await watched.check();
      expect(batches.at(-1)).toEqual(["a.pdf"]);
      // Gone and back: offered again.
      rmSync(join(inbox, "a.pdf"));
      await watched.check();
      put("a.pdf", 20_000, "yeni içerik");
      await watched.check();
      expect(batches.at(-1)).toEqual(["a.pdf"]);

      watched.stop();
      expect(vi.getTimerCount()).toBe(0);
      watched.stop();
      await watched.check();
      // After a stop the files are new again.
      watched.start(onFiles);
      await watched.check();
      expect(batches.at(-1)?.sort()).toEqual(["a.pdf", "b.pdf"]);
      watched.stop();
    });

    test("should join a look already running instead of running two", async () => {
      put("a.pdf", 60_000);
      const watched = folder();
      const onFiles = vi.fn();
      watched.start(onFiles);
      const first = watched.check();
      const second = watched.check();
      await Promise.all([first, second]);
      expect(onFiles).toHaveBeenCalledTimes(1);
      watched.stop();
    });

    test("should hand a failing look to onError, or drop it without one", async () => {
      put("a.pdf", 60_000);
      const failure = new Error("program refused the file");
      const onError = vi.fn();
      const watched = folder();
      watched.start(() => {
        throw failure;
      }, onError);
      await watched.check();
      expect(onError).toHaveBeenCalledWith(failure);
      watched.stop();
      const silent = folder();
      silent.start(() => {
        throw failure;
      });
      await expect(silent.check()).resolves.toBeUndefined();
      silent.stop();
    });
  });
});
