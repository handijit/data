import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  fileStamp,
  flush,
  hasNoRoom,
  PRIVATE_FILE,
  PRIVATE_FOLDER,
  restrict,
} from "../../lib/node";

// Windows and FAT answer differently from the test machine: those answers are injected.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    chmodSync: vi.fn(actual.chmodSync),
    fsyncSync: vi.fn(actual.fsyncSync),
    openSync: vi.fn(actual.openSync),
    statfsSync: vi.fn(actual.statfsSync),
  };
});

const { chmodSync, fsyncSync, openSync, statfsSync } = await import("node:fs");

const POSIX = process.platform !== "win32";

describe("private files", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-private-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test.skipIf(!POSIX)(
    "should take the group's and others' permissions and never add one",
    () => {
      const file = join(root, "a.db");
      writeFileSync(file, "x", { mode: 0o644 });
      restrict(file, PRIVATE_FILE);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const readOnly = join(root, "b.db");
      writeFileSync(readOnly, "x", { mode: 0o444 });
      restrict(readOnly, PRIVATE_FILE);
      expect(statSync(readOnly).mode & 0o777).toBe(0o400);
      const folder = join(root, "veri");
      mkdirSync(folder, { mode: 0o755 });
      restrict(folder, PRIVATE_FOLDER);
      expect(statSync(folder).mode & 0o777).toBe(0o700);
    }
  );

  test("should leave a path be when the file system has no modes or it is gone", () => {
    vi.mocked(chmodSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("not supported"), { code: "ENOTSUP" });
    });
    const file = join(root, "a.db");
    writeFileSync(file, "x");
    expect(() => restrict(file, PRIVATE_FILE)).not.toThrow();
    expect(() => restrict(join(root, "gone"), PRIVATE_FILE)).not.toThrow();
  });

  test("should sync a file through a handle opened for writing, and report a failure", () => {
    const file = join(root, "a.db");
    writeFileSync(file, "x");
    flush(file);
    expect(vi.mocked(openSync)).toHaveBeenLastCalledWith(file, "r+");
    expect(vi.mocked(fsyncSync)).toHaveBeenCalled();
    vi.mocked(fsyncSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    });
    expect(() => flush(file)).toThrow("EIO: i/o error");
    expect(() => flush(join(root, "gone"))).toThrow(/ENOENT/);
  });

  test("should sync a folder where it can, and go on where it cannot", () => {
    flush(root);
    expect(vi.mocked(openSync)).toHaveBeenLastCalledWith(root, "r");
    vi.mocked(openSync).mockImplementationOnce(() => {
      throw Object.assign(new Error("EISDIR: illegal operation"), {
        code: "EISDIR",
      });
    });
    expect(() => flush(root)).not.toThrow();
  });

  test("should compare a volume's free space with what is needed, unknown being room", () => {
    vi.mocked(statfsSync).mockReturnValueOnce({
      bavail: 10,
      bsize: 4096,
    } as fs.StatsFs);
    expect(hasNoRoom(root, 40_961)).toBe(true);
    vi.mocked(statfsSync).mockReturnValueOnce({
      bavail: 10,
      bsize: 4096,
    } as fs.StatsFs);
    expect(hasNoRoom(root, 40_960)).toBe(false);
    expect(hasNoRoom(join(root, "gone"), 1)).toBe(false);
    expect(hasNoRoom(root, 1)).toBe(false);
  });

  test("should stamp a time as a file name may carry it, in UTC", () => {
    expect(fileStamp(Date.UTC(2026, 10, 10, 9, 5, 7, 123))).toBe(
      "2026-11-10T09-05-07"
    );
  });
});
