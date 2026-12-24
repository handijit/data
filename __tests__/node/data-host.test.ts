import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  DATA_TEXTS,
  DataError,
  ServiceError,
  type DataManifest,
  type DataRequest,
} from "../../lib/index";
import {
  createDataHost,
  dataFileNames,
  isSafeAttachmentName,
  openDatabase,
  PRIVATE_FILE,
  PRIVATE_FOLDER,
} from "../../lib/node";
import { readSpreadsheet, writeXlsx } from "../../lib/sheet";
import {
  createFixtureHost,
  MIGRATIONS,
  SAMPLE_SIZE,
  damageTables,
  type Summary,
} from "../support/fixture-engine";

const NOW = Date.UTC(2026, 10, 10, 9);
const POSIX = process.platform !== "win32";

describe("the data host", () => {
  let root: string;
  let data: string;
  let backups: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-host-"));
    data = join(root, "veri");
    backups = join(root, "yedekler");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const start = (
    overrides: Parameters<typeof createFixtureHost>[1] = {},
    now = () => NOW
  ) => {
    const host = createFixtureHost(now, overrides);
    let id = 0;
    const ask = <T = unknown>(
      request: DataRequest
    ): {
      ok: boolean;
      result?: T;
      error?: { message: string; code?: string };
    } => {
      id += 1;
      // The reply repeats the request's id; the tests compare the rest.
      const reply = Object.fromEntries(
        Object.entries(host.answer(id, request)).filter(([key]) => key !== "id")
      );
      return reply as never;
    };
    const opened = ask<DataManifest<Summary>>({
      type: "init",
      dataDirectory: data,
      backupDirectory: backups,
    });
    return { host, ask, opened };
  };
  const damage = (at: number, length: number): void => {
    const handle = openSync(join(data, "veri.db"), "r+");
    writeSync(handle, Buffer.alloc(length, 0x5a), 0, length, at);
    closeSync(handle);
  };

  test("opens the file on init, forwards operations, names the acting user, and closes", () => {
    const { host, ask, opened } = start();
    expect(opened).toEqual({
      ok: true,
      result: { items: 0, last: null, schemaVersion: 1, health: "ok" },
    });
    expect(host.isOpen()).toBe(true);
    expect(host.channels()).toContain("items:add");
    expect(host.files).toEqual(
      expect.objectContaining({
        database: "veri.db",
        openMarker: "veri.db.acik",
      })
    );
    const first = ask<number>({
      type: "op",
      channel: "items:add",
      input: { name: "Şişe" },
      actorId: 42,
    });
    const second = ask<number>({
      type: "op",
      channel: "items:add",
      input: { name: "Kalem" },
    });
    expect(
      ask({ type: "op", channel: "items:actor", input: first.result })
    ).toEqual({
      ok: true,
      result: 42,
    });
    expect(
      ask({ type: "op", channel: "items:actor", input: second.result }).result
    ).toBeNull();
    expect(
      ask({ type: "op", channel: "items:search", input: "SISE" }).result
    ).toEqual([first.result]);
    expect(ask({ type: "manifest" }).result).toMatchObject({
      items: 2,
      last: NOW,
    });
    expect(ask({ type: "close" })).toEqual({ ok: true, result: true });
    expect(host.isOpen()).toBe(false);
    host.close();
  });

  test("builds an operation's tables into a spreadsheet, and leaves a refusal alone", () => {
    const { ask } = start();
    const table = (input: string | null, sheet: object) =>
      ask({ type: "op", channel: "items:table", input, sheet } as never).result;
    const at = ["value", "tables"];
    const file = table(null, { format: "xlsx", at }) as {
      value: { fileName: string; tables: Uint8Array };
    };
    expect(file.value.fileName).toBe("liste.xlsx");
    const read = readSpreadsheet(file.value.tables, "liste.xlsx");
    expect(read.ok && read.sheets[0]?.rows).toEqual([["Ad"], ["Çay"]]);
    const csv = table(null, { format: "csv", at }) as typeof file;
    expect(new TextDecoder().decode(csv.value.tables)).toBe("Ad\r\nÇay\r\n");
    const refused = { ok: false, message: "Olmaz." };
    expect(table("refused", { format: "xlsx", at })).toEqual(refused);
    // What stands there and is no list stays: a name, a text, the whole answer.
    expect(table("refused", { format: "xlsx", at: ["message"] })).toEqual(
      refused
    );
    expect(
      table("refused", { format: "xlsx", at: ["message", "tables"] })
    ).toEqual(refused);
  });

  test("answers failures with their message and code only, never a thrown error", () => {
    const { ask, host } = start();
    expect(ask({ type: "op", channel: "fail:custom" })).toEqual({
      ok: false,
      error: { message: "Kayıt bulunamadı.", code: "NOT_FOUND" },
    });
    expect(ask({ type: "op", channel: "fail:plain" })).toEqual({
      ok: false,
      error: { message: "a string" },
    });
    expect(ask({ type: "op", channel: "fail:full" })).toEqual({
      ok: false,
      error: { message: DATA_TEXTS.host.diskFull, code: "DISK_FULL" },
    });
    // Own channels only: the prototype's names are not operations.
    for (const channel of ["nope", "constructor", "toString", "__proto__"])
      expect(ask({ type: "op", channel })).toMatchObject({
        ok: false,
        error: { code: "UNKNOWN_CHANNEL" },
      });
    host.close();
  });

  test("an op that answers a promise fails as INTERNAL, and the host keeps answering", async () => {
    const { ask, host } = start();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    for (const channel of ["fail:async", "fail:async-rejected"])
      expect(ask({ type: "op", channel })).toEqual({
        ok: false,
        error: {
          message: DATA_TEXTS.host.internal,
          code: "INTERNAL",
          name: "ServiceError",
          details: { request: "op", channel, reason: "async-answer" },
        },
      });
    // The rejection is kept from ending the process.
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(ask({ type: "op", channel: "items:count" })).toEqual({
      ok: true,
      result: 0,
    });
    host.close();
  });

  test("before init it says it is not initialised, and lists no attachments", () => {
    const host = createFixtureHost();
    expect(host.answer(1, { type: "manifest" })).toMatchObject({
      ok: false,
      error: { code: "NOT_INITIALISED" },
    });
    expect(
      host.answer(2, { type: "op", channel: "items:count" })
    ).toMatchObject({
      ok: false,
      error: { code: "NOT_INITIALISED" },
    });
    expect(host.answer(3, { type: "attachments" })).toEqual({
      id: 3,
      ok: true,
      result: [],
    });
    expect(() => host.channels()).toThrow(DATA_TEXTS.host.notInitialised);
    host.rest();
    host.close();
  });

  test("marks the file open while in use and clears the mark when it closes", () => {
    const { host } = start();
    expect(existsSync(join(data, "veri.db.acik"))).toBe(true);
    host.close();
    expect(existsSync(join(data, "veri.db.acik"))).toBe(false);
  });

  test("a second init closes the first file before it opens the new folder", () => {
    const { host, ask } = start();
    const other = join(root, "other");
    expect(
      ask({ type: "init", dataDirectory: other, backupDirectory: backups }).ok
    ).toBe(true);
    expect(existsSync(join(data, "veri.db.acik"))).toBe(false);
    expect(existsSync(join(other, "veri.db.acik"))).toBe(true);
    host.close();
  });

  test("gives memory back at rest, with or without a collector", () => {
    const { host } = start();
    host.rest();
    const gc = vi.fn();
    vi.stubGlobal("gc", gc);
    host.rest();
    expect(gc).toHaveBeenCalledWith({
      type: "major",
      execution: "sync",
      flavor: "last-resort",
    });
    host.close();
  });

  test("lists the attachments the data refers to, dropping unsafe names", () => {
    const { host, ask } = start();
    ask({
      type: "op",
      channel: "items:add",
      input: { name: "A", image: "0a1b.jpg" },
    });
    ask({
      type: "op",
      channel: "items:add",
      input: { name: "B", image: "../../etc/hosts" },
    });
    expect(ask({ type: "attachments" }).result).toEqual(["0a1b.jpg"]);
    expect(isSafeAttachmentName("0a1b2c.jpg")).toBe(true);
    expect(isSafeAttachmentName("rapor-1.pdf")).toBe(true);
    expect(isSafeAttachmentName("../a.jpg")).toBe(false);
    expect(isSafeAttachmentName("A.JPG")).toBe(false);
    host.close();
  });

  test("names every file the data refers to once, with the user's name and an unsafe one", () => {
    const { host, ask } = start({
      attachments: () => [
        "aa.docx",
        { name: "bb.xlsx", label: "Fiyat listesi.xlsx" },
        { name: "bb.xlsx", label: "Kopya.xlsx" },
        { name: "cc-thumb.jpg", isDerived: true },
        "../dd.txt",
      ],
    });
    mkdirSync(backups, { recursive: true });
    const path = join(backups, "kopya.db");
    expect(ask({ type: "copy-to", path }).result).toMatchObject({
      attachments: ["aa.docx", "bb.xlsx", "cc-thumb.jpg"],
      references: [
        { name: "aa.docx" },
        { name: "bb.xlsx", label: "Fiyat listesi.xlsx" },
        { name: "cc-thumb.jpg", isDerived: true },
        { name: "../dd.txt" },
      ],
    });
    host.close();
  });

  // Guard: a file a power cut left empty opened as a new database, without a word.
  test("takes an emptied file for damage when there are backups, not at a first start", () => {
    const first = start();
    first.host.close();
    const path = join(data, "veri.db");
    writeFileSync(path, "");
    const again = start();
    expect(again.opened.result?.health).toBe("ok");
    again.host.close();
    mkdirSync(backups, { recursive: true });
    writeFileSync(join(backups, "a.yedek"), "x");
    writeFileSync(path, "");
    const emptied = start();
    expect(emptied.opened.result?.health).toBe("corrupt");
    // Starting over keeps it aside, and the new file is no damage.
    expect(emptied.ask({ type: "reset" }).result).toMatchObject({
      health: "ok",
    });
    expect(
      readdirSync(data).some((name) => name.startsWith("veri.db.bozuk-"))
    ).toBe(true);
    emptied.host.close();
  });

  test("copies the database with its manifest and attachments read from the copy", () => {
    const { host, ask } = start();
    ask({ type: "op", channel: "items:sample" });
    ask({
      type: "op",
      channel: "items:set-image",
      input: { id: 1, image: "aa.jpg" },
    });
    mkdirSync(backups, { recursive: true });
    const path = join(backups, "kopya.db");
    writeFileSync(path, "old");
    expect(ask({ type: "copy-to", path })).toEqual({
      ok: true,
      result: {
        manifest: {
          items: SAMPLE_SIZE,
          last: NOW,
          schemaVersion: 1,
          health: "ok",
        },
        attachments: ["aa.jpg"],
      },
    });
    if (POSIX) expect(statSync(path).mode & 0o777).toBe(PRIVATE_FILE);
    // A copy that cannot be written leaves nothing behind and says why.
    const failed = ask({ type: "copy-to", path: join(root, "yok", "x.db") });
    expect(failed.ok).toBe(false);
    expect(existsSync(join(root, "yok", "x.db"))).toBe(false);
    host.close();
  });

  test("takes a backup copy on its own thread and answers the screens meanwhile", async () => {
    const { host, ask } = start();
    ask({ type: "op", channel: "items:sample" });
    mkdirSync(backups, { recursive: true });
    const path = join(backups, "yedek.db");
    const copying = host.answerCopy(100, { type: "copy-to", path });
    // Asked while the copy runs: answered at once, from the same connection as always.
    expect(ask({ type: "op", channel: "items:count" }).result).toBe(
      SAMPLE_SIZE
    );
    expect(await copying).toMatchObject({
      id: 100,
      ok: true,
      result: { manifest: { items: SAMPLE_SIZE }, attachments: [] },
    });
    const copy = new DatabaseSync(path, { readOnly: true });
    expect(copy.prepare("PRAGMA integrity_check").get()).toEqual({
      integrity_check: "ok",
    });
    copy.close();
    // A copy that cannot be written leaves nothing behind and says why.
    const failed = await host.answerCopy(101, {
      type: "copy-to",
      path: join(root, "yok", "yedek.db"),
    });
    expect(failed.ok).toBe(false);
    expect(existsSync(join(root, "yok", "yedek.db"))).toBe(false);
    host.close();
    // Closed: the plain answer says why.
    expect(await host.answerCopy(102, { type: "copy-to", path })).toMatchObject(
      {
        ok: false,
        error: { code: "NOT_INITIALISED" },
      }
    );
  });

  test("a copy whose snapshot cannot be read fails as an answer", async () => {
    const { host, ask } = start({
      summarize: () => {
        throw new Error("cannot count");
      },
    });
    mkdirSync(backups, { recursive: true });
    expect(
      await host.answerCopy(1, { type: "copy-to", path: join(backups, "a.db") })
    ).toEqual({ id: 1, ok: false, error: { message: "cannot count" } });
    expect(ask({ type: "copy-to", path: join(backups, "b.db") })).toMatchObject(
      {
        ok: false,
      }
    );
    host.close();
  });

  test("refuses everything but a restore over a damaged file, and keeps the damaged file aside", () => {
    const first = start();
    first.ask({ type: "op", channel: "items:sample" });
    mkdirSync(backups, { recursive: true });
    const backup = join(backups, "yedek.db");
    expect(first.ask({ type: "copy-to", path: backup }).ok).toBe(true);
    first.host.close();
    damage(0, 100);

    const second = start();
    expect(second.opened.result).toEqual({
      items: 0,
      last: null,
      schemaVersion: 0,
      health: "corrupt",
    });
    expect(second.ask({ type: "op", channel: "items:count" })).toMatchObject({
      ok: false,
      error: { code: "DATA_CORRUPT", message: DATA_TEXTS.host.corrupt },
    });
    expect(
      second.ask({ type: "copy-to", path: join(root, "x.db") })
    ).toMatchObject({
      ok: false,
      error: { code: "DATA_CORRUPT" },
    });
    const replaced = second.ask<DataManifest<Summary>>({
      type: "replace-with",
      path: backup,
    });
    expect(replaced.result).toMatchObject({ health: "ok", items: SAMPLE_SIZE });
    expect(
      readdirSync(data).some((name) => name.startsWith("veri.db.bozuk-"))
    ).toBe(true);
    second.host.close();
  });

  test("damage met in use stops all writes and answers as damaged", () => {
    const { host, ask } = start();
    expect(ask({ type: "op", channel: "fail:corrupt" })).toEqual({
      ok: false,
      error: { message: DATA_TEXTS.host.corrupt, code: "DATA_CORRUPT" },
    });
    expect(host.isOpen()).toBe(false);
    expect(ask({ type: "manifest" }).result).toMatchObject({
      health: "corrupt",
    });
    // The mark stays: the next start checks the file.
    expect(existsSync(join(data, "veri.db.acik"))).toBe(true);
    host.close();
  });

  test("checks a large file only after a session that did not close", () => {
    const first = start();
    first.ask({ type: "op", channel: "items:sample" });
    first.host.close();
    // The search index's pages: the summary never reads them, the start-up check does.
    damageTables(join(data, "veri.db"), "item_search");
    // Larger than the start check covers, and closed properly: opened without a check.
    const unchecked = start({ quickCheckMaxBytes: 1 });
    expect(unchecked.opened.result).toMatchObject({ health: "ok" });
    unchecked.host.close();
    // A crash leaves the mark: the next start checks the whole file and finds the damage.
    writeFileSync(join(data, "veri.db.acik"), "1");
    const second = start({ quickCheckMaxBytes: 1 });
    expect(second.opened.result).toMatchObject({ health: "corrupt" });
    // A reset starts over and keeps the damaged file aside.
    expect(
      second.ask<DataManifest<Summary>>({ type: "reset" }).result
    ).toMatchObject({
      health: "ok",
      items: 0,
    });
    expect(readdirSync(data).some((name) => name.includes("bozuk"))).toBe(true);
    second.host.close();
    // Past the crash check's size too: not checked even after a crash.
    writeFileSync(join(data, "veri.db.acik"), "1");
    const third = start({ quickCheckMaxBytes: 1, crashCheckMaxBytes: 1 });
    expect(third.opened.result).toMatchObject({ health: "ok" });
    third.host.close();
  });

  test("a reset of sound data removes the file and starts empty", () => {
    const { host, ask } = start();
    ask({ type: "op", channel: "items:sample" });
    expect(ask({ type: "reset" }).result).toMatchObject({
      items: 0,
      health: "ok",
    });
    expect(readdirSync(data).some((name) => name.includes("bozuk"))).toBe(
      false
    );
    host.close();
  });

  test("finishes a restore whose file was whole when it was cut, and drops a half-copied one", () => {
    const first = start();
    first.ask({ type: "op", channel: "items:sample" });
    const whole = join(root, "whole.db");
    first.ask({ type: "copy-to", path: whole });
    first.host.close();
    // Cut while copying: the half file is dropped, the data stays.
    writeFileSync(join(data, "veri.db.gelen-yarim"), "half");
    let again = start();
    expect(again.opened.result).toMatchObject({
      health: "ok",
      items: SAMPLE_SIZE,
    });
    expect(existsSync(join(data, "veri.db.gelen-yarim"))).toBe(false);
    again.host.close();
    // Cut between moving the old file aside and putting the new one in: the new one goes in.
    copyFileSync(whole, join(data, "veri.db.gelen"));
    rmSync(join(data, "veri.db"));
    again = start();
    expect(again.opened.result).toMatchObject({
      health: "ok",
      items: SAMPLE_SIZE,
    });
    again.host.close();
    // A whole file waiting while the data file is still there: the restore never happened.
    copyFileSync(whole, join(data, "veri.db.gelen"));
    again = start();
    expect(existsSync(join(data, "veri.db.gelen"))).toBe(false);
    again.host.close();
  });

  test("refuses to restore a damaged backup before touching the data", () => {
    const first = start();
    first.ask({ type: "op", channel: "items:sample" });
    const backup = join(root, "bozuk-yedek.db");
    first.ask({ type: "copy-to", path: backup });
    damageTables(backup, "item");
    expect(first.ask({ type: "replace-with", path: backup })).toMatchObject({
      ok: false,
      error: { code: "DAMAGED_BACKUP", message: DATA_TEXTS.host.damagedBackup },
    });
    // Not a database at all: refused the same way.
    const junk = join(root, "junk.db");
    writeFileSync(junk, Buffer.alloc(8192, 0x5a));
    expect(first.ask({ type: "replace-with", path: junk })).toMatchObject({
      ok: false,
      error: { code: "DAMAGED_BACKUP" },
    });
    expect(
      first.ask({ type: "probe", path: junk, name: "has-users" })
    ).toMatchObject({
      ok: false,
      error: { code: "DAMAGED_BACKUP" },
    });
    expect(first.ask({ type: "manifest" }).result).toMatchObject({
      items: SAMPLE_SIZE,
    });
    first.host.close();
  });

  test("a backup from a newer program is refused with its code, and the data stays", () => {
    const { host, ask } = start();
    const newer = join(root, "newer.db");
    openDatabase({
      path: newer,
      migrations: [
        ...MIGRATIONS,
        { version: 2, name: "next", up: () => undefined },
      ],
    }).close();
    expect(ask({ type: "replace-with", path: newer })).toMatchObject({
      ok: false,
      error: { code: "SCHEMA_TOO_NEW" },
    });
    expect(ask({ type: "manifest" }).result).toMatchObject({ health: "ok" });
    host.close();
  });

  test("a restore without a safety copy keeps the replaced file aside, and the restore hooks run", () => {
    const { host, ask } = start();
    ask({ type: "op", channel: "items:sample" });
    const backup = join(root, "yedek.db");
    // The backup: one job waiting.
    host.close();
    const raw = new DatabaseSync(join(data, "veri.db"));
    raw.exec(
      "INSERT INTO sent (key, status) VALUES ('a', 'pending'), ('b', 'pending')"
    );
    raw.close();
    const again = start();
    again.ask({ type: "copy-to", path: backup });
    again.host.close();
    // Since then, job a went out.
    const later = new DatabaseSync(join(data, "veri.db"));
    later.exec("UPDATE sent SET status = 'done' WHERE key = 'a'");
    later.close();
    const third = start();
    expect(
      third.ask({ type: "replace-with", path: backup, keepPrevious: true }).ok
    ).toBe(true);
    expect(
      readdirSync(data).some((name) => name.startsWith("veri.db.onceki-"))
    ).toBe(true);
    third.host.close();
    const check = new DatabaseSync(join(data, "veri.db"), { readOnly: true });
    expect(
      check
        .prepare("SELECT key, status FROM sent ORDER BY key")
        .all()
        .map((row) => ({ ...row }))
    ).toEqual([
      { key: "a", status: "done" },
      { key: "b", status: "held" },
    ]);
    check.close();
  });

  test("a host without restore hooks restores the file as it is", () => {
    const { host, ask } = start({ restore: undefined });
    ask({ type: "op", channel: "items:sample" });
    const backup = join(root, "yedek.db");
    ask({ type: "copy-to", path: backup });
    ask({ type: "op", channel: "items:add", input: { name: "after" } });
    expect(ask({ type: "replace-with", path: backup }).result).toMatchObject({
      items: SAMPLE_SIZE,
    });
    host.close();
  });

  test("runs a probe on a candidate copy, migrating it, and refuses unknown probes", () => {
    const { host, ask } = start();
    ask({ type: "op", channel: "users:add", input: "Ayşe" });
    const withUsers = join(root, "with.db");
    ask({ type: "copy-to", path: withUsers });
    const empty = join(root, "empty.db");
    new DatabaseSync(empty).close();
    expect(
      ask({ type: "probe", path: withUsers, name: "has-users" }).result
    ).toBe(true);
    expect(ask({ type: "probe", path: empty, name: "has-users" }).result).toBe(
      false
    );
    expect(ask({ type: "probe", path: empty, name: "toString" })).toMatchObject(
      {
        ok: false,
        error: { code: "UNKNOWN_PROBE" },
      }
    );
    host.close();
  });

  test("a probe that meets damage reports the backup's damage; other failures pass", () => {
    const { host, ask } = start({
      probes: {
        damaged: () => {
          throw Object.assign(new Error("malformed"), { errcode: 11 });
        },
        broken: () => {
          throw new Error("probe broke");
        },
      },
    });
    const copy = join(root, "c.db");
    ask({ type: "copy-to", path: copy });
    expect(ask({ type: "probe", path: copy, name: "damaged" })).toMatchObject({
      error: { code: "DAMAGED_BACKUP" },
    });
    expect(ask({ type: "probe", path: copy, name: "broken" })).toMatchObject({
      error: { message: "probe broke" },
    });
    // A candidate that cannot be opened for another reason (a folder) says so as it is.
    expect(ask({ type: "probe", path: root, name: "broken" }).ok).toBe(false);
    host.close();
  });

  test("keeps the data before a migration, as one consistent copy in the backup folder", () => {
    const { host, ask } = start();
    ask({ type: "op", channel: "items:sample" });
    host.close();
    const next = start({
      migrations: [
        ...MIGRATIONS,
        {
          version: 2,
          name: "next",
          up: (db) => db.exec("CREATE TABLE extra (id INTEGER)"),
        },
      ],
    });
    expect(next.opened.result).toMatchObject({
      schemaVersion: 2,
      items: SAMPLE_SIZE,
    });
    const copies = readdirSync(backups);
    expect(copies).toEqual(["surum-1-2-oncesi-2026-11-10T09-00-00.db"]);
    if (POSIX)
      expect(statSync(join(backups, copies[0] as string)).mode & 0o777).toBe(
        PRIVATE_FILE
      );
    next.host.close();
  });

  test("takes the file names, the onOpen hook and the texts a program gives", () => {
    const onOpen = vi.fn();
    const { host, ask } = start({
      files: { openMarker: "open.lock", damagedTag: "damaged" },
      onOpen,
      texts: { corrupt: "Broken." },
    });
    expect(onOpen).toHaveBeenCalledOnce();
    expect(existsSync(join(data, "open.lock"))).toBe(true);
    expect(ask({ type: "op", channel: "fail:corrupt" }).error?.message).toBe(
      "Broken."
    );
    host.close();
    expect(dataFileNames("x.db").migrationBackup(1, 2, "t")).toBe(
      "surum-1-2-oncesi-t.db"
    );
  });

  test("an open that fails for another reason than damage is reported as it is", () => {
    writeFileSync(join(root, "veri"), "a file where the folder should be");
    const host = createFixtureHost();
    expect(
      host.answer(1, {
        type: "init",
        dataDirectory: join(root, "veri"),
        backupDirectory: backups,
      })
    ).toMatchObject({ ok: false });
  });

  test("reads an import file in the data process, with the request's limits", () => {
    const { host, ask } = start();
    const file = join(root, "liste.csv");
    writeFileSync(file, "Kod;Ad\nA1;Kalem\n");
    expect(ask({ type: "read-sheet", path: file })).toEqual({
      ok: true,
      result: {
        ok: true,
        sheets: [
          {
            name: "liste",
            rows: [
              ["Kod", "Ad"],
              ["A1", "Kalem"],
            ],
          },
        ],
      },
    });
    expect(
      ask({ type: "read-sheet", path: file, maxBytes: 4 }).result
    ).toMatchObject({
      ok: false,
      code: "TOO_LARGE",
    });
    expect(
      ask({ type: "read-sheet", path: file, maxRows: 1 }).result
    ).toMatchObject({
      ok: false,
      code: "TOO_LARGE",
    });
    const book = join(root, "kitap.xlsx");
    writeFileSync(
      book,
      writeXlsx([{ name: "S", columns: [{ header: "A" }], rows: [["x"]] }])
    );
    expect(ask({ type: "read-sheet", path: book }).result).toMatchObject({
      ok: true,
    });
    host.close();
  });

  test.skipIf(!POSIX)(
    "keeps the data file and its folder the user's own",
    () => {
      const { host } = start();
      expect(statSync(join(data, "veri.db")).mode & 0o777).toBe(PRIVATE_FILE);
      expect(statSync(data).mode & 0o777).toBe(PRIVATE_FOLDER);
      host.close();
    }
  );
});

/** Grows the freelist count in a closed file's header: `quick_check` reports it, nothing throws. */
const miscountFreelist = (path: string): void => {
  const raw = new DatabaseSync(path);
  raw.exec("CREATE TABLE filler (v TEXT)");
  const insert = raw.prepare("INSERT INTO filler VALUES (?)");
  for (let index = 0; index < 40; index += 1) insert.run("x".repeat(400));
  raw.exec("DROP TABLE filler; PRAGMA wal_checkpoint(TRUNCATE)");
  raw.close();
  const header = Buffer.alloc(4);
  const handle = openSync(path, "r+");
  readSync(handle, header, 0, 4, 36);
  header.writeUInt32BE(header.readUInt32BE(0) + 5);
  writeSync(handle, header, 0, 4, 36);
  closeSync(handle);
};

/**
 * Damage only the thorough check sees: an index whose definition no longer matches its entries.
 * The file opens and a quick check passes. (A freelist count off by a few pages is not reported
 * by every SQLite build for a `VACUUM INTO` copy: 3.54 passes it.) Node 25+ opens connections
 * in defensive mode, which forbids editing the schema; this one opts out.
 */
const mismatchIndex = (path: string): void => {
  const raw = new DatabaseSync(path, { defensive: false });
  raw.exec(
    "CREATE TABLE mismatch (id INTEGER PRIMARY KEY, v TEXT); CREATE INDEX mismatch_v ON mismatch (v); INSERT INTO mismatch (v) VALUES ('c'), ('a'), ('b')"
  );
  raw.exec("PRAGMA writable_schema = ON");
  raw.exec(
    "UPDATE sqlite_master SET sql = 'CREATE INDEX mismatch_v ON mismatch (id)' WHERE name = 'mismatch_v'"
  );
  raw.close();
};

describe("the data host's less common paths", () => {
  let root: string;
  let data: string;
  let backups: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-host-more-"));
    data = join(root, "veri");
    backups = join(root, "yedekler");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const start = (overrides: Parameters<typeof createFixtureHost>[1] = {}) => {
    const host = createFixtureHost(() => NOW, overrides);
    let id = 0;
    const ask = (request: DataRequest) => {
      id += 1;
      const reply = Object.fromEntries(
        Object.entries(host.answer(id, request)).filter(([key]) => key !== "id")
      );
      return reply as {
        ok: boolean;
        result?: unknown;
        error?: Record<string, unknown>;
      };
    };
    const init = () =>
      ask({ type: "init", dataDirectory: data, backupDirectory: backups });
    return { host, ask, init };
  };

  test("should list no attachments and read the system clock when the program gives neither", () => {
    const host = createDataHost({
      databaseFile: "veri.db",
      migrations: [],
      summarize: () => ({}),
      emptySummary: {},
      createEngine: ({ now }) => ({ ops: { now: () => now() } }),
    });
    host.answer(1, {
      type: "init",
      dataDirectory: data,
      backupDirectory: backups,
    });
    expect(host.answer(2, { type: "attachments" })).toEqual({
      id: 2,
      ok: true,
      result: [],
    });
    const before = Date.now();
    const reply = host.answer(3, { type: "op", channel: "now" });
    expect(reply.ok && (reply.result as number) >= before).toBe(true);
    host.close();
  });

  test("should open a new file when the damaged one was moved away by hand", () => {
    const first = start();
    first.init();
    first.host.close();
    writeFileSync(join(data, "veri.db.hasarli"), "malformed");
    rmSync(join(data, "veri.db"));
    const second = start();
    expect(second.init()).toMatchObject({ ok: true, result: { health: "ok" } });
    expect(existsSync(join(data, "veri.db.hasarli"))).toBe(false);
    second.host.close();
  });

  test("should keep a file the start-up check reports problems in as damaged, across starts", () => {
    const first = start();
    first.init();
    first.ask({ type: "op", channel: "items:sample" });
    first.host.close();
    miscountFreelist(join(data, "veri.db"));
    const second = start();
    expect(second.init()).toEqual({
      ok: true,
      result: { items: 0, last: null, schemaVersion: 0, health: "corrupt" },
    });
    expect(readFileSync(join(data, "veri.db.hasarli"), "utf8")).toMatch(
      /Freelist/
    );
    second.host.close();
    // The marker answers at the next start without opening the file.
    const third = start();
    expect(third.init()).toMatchObject({ result: { health: "corrupt" } });
    expect(third.ask({ type: "attachments" })).toEqual({
      ok: true,
      result: [],
    });
    expect(third.ask({ type: "reset" })).toMatchObject({
      result: { health: "ok", items: 0 },
    });
    expect(readdirSync(data).filter((name) => name.includes("bozuk"))).toEqual([
      "veri.db.bozuk-2026-11-10T09-00-00",
    ]);
    third.host.close();
  });

  test("should report an onOpen failure that is not damage as it is", () => {
    const { host, init, ask } = start({
      onOpen: () => {
        throw new Error("lots could not be checked");
      },
    });
    expect(init()).toEqual({
      ok: false,
      error: { message: "lots could not be checked" },
    });
    expect(host.isOpen()).toBe(false);
    expect(ask({ type: "op", channel: "items:count" })).toEqual({
      ok: false,
      error: { message: "lots could not be checked", code: "DATA_ERROR" },
    });
  });

  test("should refuse a backup whose thorough check reports problems, before touching the data", () => {
    const { host, ask, init } = start();
    init();
    ask({ type: "op", channel: "items:sample" });
    const backup = join(root, "yedek.db");
    ask({ type: "copy-to", path: backup });
    mismatchIndex(backup);
    expect(ask({ type: "replace-with", path: backup })).toEqual({
      ok: false,
      error: { message: DATA_TEXTS.host.damagedBackup, code: "DAMAGED_BACKUP" },
    });
    expect(ask({ type: "manifest" }).result).toMatchObject({
      health: "ok",
      items: SAMPLE_SIZE,
    });
    host.close();
  });

  test("should set the data aside when the restore's capture meets damage, and apply with nothing captured", () => {
    const apply = vi.fn();
    const { host, ask, init } = start({
      restore: {
        capture: () => {
          throw Object.assign(new Error("database disk image is malformed"), {
            errcode: 267,
          });
        },
        apply,
      },
    });
    init();
    const backup = join(root, "yedek.db");
    ask({ type: "op", channel: "items:sample" });
    ask({ type: "copy-to", path: backup });
    expect(ask({ type: "replace-with", path: backup })).toMatchObject({
      ok: true,
      result: { health: "ok", items: SAMPLE_SIZE },
    });
    expect(apply).toHaveBeenCalledWith(expect.anything(), undefined, NOW);
    expect(readdirSync(data).some((name) => name.includes(".bozuk-"))).toBe(
      true
    );
    host.close();
  });

  test("should stop a restore whose capture fails for another reason, and keep the data", () => {
    const { host, ask, init } = start({
      restore: {
        capture: () => {
          throw new Error("provider table missing");
        },
        apply: vi.fn(),
      },
    });
    init();
    const backup = join(root, "yedek.db");
    ask({ type: "copy-to", path: backup });
    ask({ type: "op", channel: "items:add", input: { name: "after" } });
    expect(ask({ type: "replace-with", path: backup })).toEqual({
      ok: false,
      error: { message: "provider table missing" },
    });
    expect(ask({ type: "manifest" }).result).toMatchObject({ items: 1 });
    host.close();
  });

  test("should carry a package's refusal across with its name, fields and details", () => {
    class CariError extends ServiceError {
      constructor() {
        super("Vergi numarası geçersiz.", "INVALID", {
          fields: [{ field: "tax_number", message: "On haneli olmalı." }],
          details: { length: 9 },
        });
        this.name = "CariError";
      }
    }
    const { host, ask, init } = start({
      createEngine: () => ({
        ops: {
          refuse: () => {
            throw new CariError();
          },
          plain: () => {
            throw new ServiceError("Olmadı.", "NOPE");
          },
          data: () => {
            throw new DataError("Bulunamadı.", "NOT_FOUND", {
              fields: [{ field: "id", message: "Yok." }],
            });
          },
        },
      }),
    });
    init();
    expect(ask({ type: "op", channel: "refuse" })).toEqual({
      ok: false,
      error: {
        message: "Vergi numarası geçersiz.",
        code: "INVALID",
        name: "CariError",
        fields: [{ field: "tax_number", message: "On haneli olmalı." }],
        details: { length: 9 },
      },
    });
    expect(ask({ type: "op", channel: "plain" })).toEqual({
      ok: false,
      error: { message: "Olmadı.", code: "NOPE", name: "ServiceError" },
    });
    // The host's own class stays a sentence and a code, with its fields.
    expect(ask({ type: "op", channel: "data" })).toEqual({
      ok: false,
      error: {
        message: "Bulunamadı.",
        code: "NOT_FOUND",
        fields: [{ field: "id", message: "Yok." }],
      },
    });
    host.close();
  });

  test("should refuse a file a newer program wrote, and keep answering why", () => {
    openDatabase({
      path: (mkdirSync(data, { recursive: true }), join(data, "veri.db")),
      migrations: [
        ...MIGRATIONS,
        { version: 2, name: "next", up: () => undefined },
      ],
    }).close();
    const { host, ask, init } = start();
    const tooNew = {
      ok: false,
      error: { message: DATA_TEXTS.host.schemaTooNew, code: "SCHEMA_TOO_NEW" },
    };
    expect(init()).toEqual(tooNew);
    expect(ask({ type: "op", channel: "items:count" })).toEqual(tooNew);
    expect(ask({ type: "manifest" })).toEqual(tooNew);
    // The file is left as it is.
    expect(readdirSync(data).sort()).toEqual(["veri.db"]);
    host.close();
  });
});
