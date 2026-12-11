import { Buffer } from "node:buffer";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  BackupError,
  buildTree,
  canonicalJson,
  columnLetter,
  createServiceClient,
  DATA_TEXTS,
  defineTable,
  missingRequired,
  readAllPages,
  ServiceError,
} from "../lib/index";
import type { Row } from "../lib/index";
import {
  buildXlsx,
  dosDateTime,
  extractZip,
  listZip,
  readSpreadsheet,
  writeZip,
} from "../lib/sheet";
import {
  applyKeyedRows,
  createFieldCipher,
  createStore,
  isEncryptedValue,
  purgeRecord,
} from "../lib/sqlite";
import {
  backupFolders,
  backupService,
  damagePart,
  fixtureClient,
  memoryPassword,
} from "./support/backup-fixture";
import type { BackupFolders } from "./support/backup-fixture";
import { createFixtureHost, SAMPLE_SIZE } from "./support/fixture-engine";
import { ITEM, KEY, openShop } from "./support/sqlite-fixtures";
import type { Rec } from "./support/sqlite-fixtures";

// Each bug found while moving @handijit/data 0.9.4 to @handijitcom/data 1.0.0, by the behaviour
// it had (NPM_PACKAGE.md section 12): one test per fix, grouped by the entry it was in.
describe("1.0.0", () => {
  describe("pure entry", () => {
    test("buildTree overflowed the call stack on a deep chain of records", () => {
      type Item = { id: string; parent: string | null };
      const depth = 50_000;
      const rows: Item[] = Array.from({ length: depth }, (_, index) => ({
        id: String(index),
        parent: index === 0 ? null : String(index - 1),
      }));
      const roots = buildTree(rows, {
        id: (row) => row.id,
        parent: (row) => row.parent,
      });
      expect(roots).toHaveLength(1);
      let node = roots[0];
      let deepest = -1;
      while (node !== undefined) {
        deepest = node.depth;
        node = node.children[0];
      }
      expect(deepest).toBe(depth - 1);
    });

    test("readAllPages asked for the same empty page forever when the page size was NaN", () => {
      const list = Array.from({ length: 7 }, (_, index) => index);
      const fetch = vi.fn((offset: number, limit: number) => ({
        rows: list.slice(offset, offset + limit),
        total: list.length,
      }));
      expect(readAllPages(fetch, Number.NaN)).toEqual(list);
      expect(fetch).toHaveBeenCalledWith(0, 500);
      expect(fetch).toHaveBeenCalledOnce();
    });

    test("columnLetter never returned for an infinite index", () => {
      expect(() => columnLetter(Infinity)).toThrow(
        "columnLetter: index must be a finite number, received Infinity"
      );
      expect(() => columnLetter(Number.NaN)).toThrow(RangeError);
    });

    test("canonicalJson wrote a sparse array as invalid JSON", () => {
      // eslint-disable-next-line no-sparse-arrays
      expect(() => canonicalJson([1, , 2] as never)).toThrow(
        "canonicalJson: value[1] is a undefined, which JSON cannot hold"
      );
    });

    test("canonicalJson overflowed the stack on a value that contains itself", () => {
      const loop: Record<string, unknown> = { a: 1 };
      loop.self = { back: loop };
      expect(() => canonicalJson(loop)).toThrow(
        "canonicalJson: value.self.back contains itself"
      );
      // A value shared by two branches is not a cycle.
      const shared = { n: 1 };
      expect(canonicalJson({ a: shared, b: [shared] })).toBe(
        '{"a":{"n":1},"b":[{"n":1}]}'
      );
    });

    test("defineTable read Object.prototype's members as columns", () => {
      const base = {
        name: "cari_contact",
        prefix: "cari_",
        class: "main" as const,
        columns: { name: { type: "text" as const } },
      };
      expect(() => defineTable({ ...base, search: ["constructor"] })).toThrow(
        "search names constructor, which is not a column"
      );
      expect(() =>
        defineTable({ ...base, merge: { kind: "latest", column: "toString" } })
      ).toThrow("merge names toString, which is not a column");
      expect(() =>
        defineTable({
          name: "cari_queue",
          prefix: "cari_",
          class: "auxiliary",
          columns: { n: { type: "integer" } },
          key: ["toString"],
        })
      ).toThrow("key names toString, which is not a column");
      // A column of that name is no common column.
      expect(
        defineTable({
          ...base,
          columns: { constructor: { type: "text" as const } },
          search: ["constructor"],
        }).search
      ).toEqual(["constructor"]);
    });

    test("missingRequired took a field named like an Object member as mapped", () => {
      expect(
        missingRequired({}, [
          {
            key: "constructor",
            label: "Yapıcı",
            type: "text",
            required: true,
            aliases: [],
          },
        ])
      ).toEqual(["Yapıcı"]);
    });

    test("a service client threw a plain object for a failure named like an Object member", async () => {
      const client = createServiceClient<{ find: () => number }, "find">({
        methods: ["find"],
        invoke: async () =>
          Promise.resolve({
            ok: false,
            error: { name: "constructor", code: "X", message: "m" },
          }),
      });
      const error = await client.find().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ServiceError);
      expect(error).toMatchObject({ name: "constructor", code: "X" });
    });

    test("buildTree dropped all but the last of records sharing an id", () => {
      type Item = { id: string; parent: string | null; label: string };
      const rows: Item[] = [
        { id: "a", parent: null, label: "first" },
        { id: "b", parent: "a", label: "child" },
        { id: "a", parent: null, label: "second" },
      ];
      const roots = buildTree(rows, {
        id: (row) => row.id,
        parent: (row) => row.parent,
      });
      expect(roots.map((node) => node.row.label)).toEqual(["first", "second"]);
      expect(roots[0]?.children.map((node) => node.row.label)).toEqual([
        "child",
      ]);
    });
  });

  const sheetXmlOf = (zip: Uint8Array): string =>
    extractZip(
      zip,
      listZip(zip).get("xl/worksheets/sheet1.xml") as NonNullable<
        ReturnType<ReturnType<typeof listZip>["get"]>
      >
    ).toString("utf8");

  describe("sheet", () => {
    test("a zip stamped after 2107 threw a RangeError instead of holding the year at 2107", () => {
      const later = new Date(2200, 5, 15, 12, 0, 0);
      expect(dosDateTime(later).date >>> 9).toBe(127);
      expect(dosDateTime(later).date).toBeLessThanOrEqual(0xffff);
      const zip = writeZip([{ name: "a", data: Buffer.from("x") }], later);
      expect(extractZip(zip, listZip(zip).get("a") as never).toString()).toBe(
        "x"
      );
    });

    test("an invalid date or a non-finite number in a text column was written as NaN text", () => {
      const zip = buildXlsx(
        [
          {
            name: "s",
            columns: [
              { header: "t", kind: "text" },
              { header: "u", kind: "text" },
            ],
            rows: [
              [new Date(Number.NaN), Number.NaN],
              [Infinity, "ok"],
            ],
          },
        ],
        new Date(2026, 0, 1)
      );
      expect(sheetXmlOf(zip)).not.toContain('r="A2"');
      const result = readSpreadsheet(zip, "x.xlsx");
      expect(result.ok && result.sheets[0]?.rows).toEqual([
        ["t", "u"],
        [null, null],
        [null, "ok"],
      ]);
    });

    test('a column width of NaN was written as width="NaN" instead of the estimate', () => {
      const zip = buildXlsx(
        [
          {
            name: "s",
            columns: [{ header: "Kod", width: Number.NaN }],
            rows: [],
          },
        ],
        new Date(2026, 0, 1)
      );
      expect(sheetXmlOf(zip)).toContain(
        '<col min="1" max="1" width="8" customWidth="1"/>'
      );
    });
  });

  type Keyed = Row & { readonly id: string; readonly version: number };

  const COUNTER = defineTable({
    name: "shop_counter",
    prefix: "shop_",
    class: "main",
    columns: { number: { type: "integer" }, note: { type: "text" } },
  });

  const counters = () => {
    const { context } = openShop();
    context.db.exec(
      "CREATE TABLE shop_counter (id TEXT PRIMARY KEY, version INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, deleted_at TEXT, number INTEGER NOT NULL, note TEXT NOT NULL)"
    );
    return { context, store: createStore<Keyed>(context, COUNTER) };
  };

  const item = { code: "A", code_key: "A", name: "Kalem", active: true };

  describe("sqlite", () => {
    test("a column named like an Object.prototype member reached SQL instead of being refused", () => {
      const { context } = openShop();
      const items = createStore<Rec>(context, ITEM);
      const row = items.insert(item);
      for (const column of ["constructor", "toString", "__proto__"]) {
        const patch = JSON.parse(`{"${column}":1}`) as Record<string, unknown>;
        expect(() => items.insert({ ...item, ...patch })).toThrow(
          `shop_item: ${column} cannot be given on insert`
        );
        expect(() => items.update(row.id, 1, patch)).toThrow(
          `shop_item: ${column} cannot be updated`
        );
        expect(() => items.setLocal(row.id, patch)).toThrow(
          `shop_item: ${column} cannot be set as a local column`
        );
        expect(() =>
          applyKeyedRows(items as never, {
            key: column,
            rows: [],
            apply: false,
          })
        ).toThrow(`applyKeyedRows: ${column} is not a column of shop_item`);
      }
    });

    test("purgeRecord wrote an anonymize placeholder into a sensitive column in plain text", () => {
      const { context, db } = openShop();
      const items = createStore<Rec>(context, ITEM);
      const row = items.insert({ ...item, pin: "1234" });
      purgeRecord(context, {
        table: ITEM,
        id: row.id,
        anonymize: { pin: "-" },
      });
      const stored = db
        .prepare("SELECT pin, pin_digest FROM shop_item WHERE id = ?")
        .get(row.id) as { pin: string; pin_digest: string | null };
      expect(isEncryptedValue(stored.pin)).toBe(true);
      expect(stored.pin_digest).toBe(
        createFieldCipher(KEY).digest("-", "shop_item.pin")
      );
      // The row reads again; before, every read threw FIELD_UNREADABLE.
      expect(items.get(row.id)?.pin).toBe("-");
    });

    test("a keyed import previewed a digest or local column the commit then refused", () => {
      const { context } = openShop();
      const items = createStore<Keyed>(context, ITEM);
      items.insert(item);
      for (const column of ["pin_digest", "queue_id"])
        expect(() =>
          applyKeyedRows(items, {
            key: "code_key",
            rows: [{ code_key: "A", [column]: "1" }],
            apply: false,
          })
        ).toThrow(`${column} is a`);
    });

    test("a bigint equal to the stored number was written as a change", () => {
      const { context, store } = counters();
      const row = store.insert({ number: 5, note: "x" });
      expect(store.update(row.id, 1, { number: 5n })).toEqual(row);
      expect(context.journal.read({ rowId: row.id })).toHaveLength(1);
      expect(
        applyKeyedRows(store, {
          key: "note",
          rows: [{ note: "x", number: 5n }],
          apply: true,
        }).report.unchangedCount
      ).toBe(1);
      // A different value, a text or a fraction, is still a change.
      expect(store.update(row.id, 1, { number: 6n }).version).toBe(2);
      expect(store.update(row.id, 2, { note: 7n }).version).toBe(3);
      context.db.exec("UPDATE shop_counter SET number = 5.5");
      expect(store.update(row.id, 3, { number: 5n }).version).toBe(4);
    });
  });

  const NOW = Date.UTC(2026, 10, 10, 9);

  describe("data host", () => {
    let root: string;
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "data-regression-a-"));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    test("a start whose onOpen hook failed left the file open and served requests without an open marker", () => {
      const dataDirectory = join(root, "veri");
      let engineClose: (() => void) | undefined;
      const host = createFixtureHost(() => NOW, {
        onOpen: (engine) => {
          engineClose = engine.close;
          throw new Error("lots could not be checked");
        },
      });
      expect(
        host.answer(1, {
          type: "init",
          dataDirectory,
          backupDirectory: join(root, "yedekler"),
        })
      ).toEqual({
        id: 1,
        ok: false,
        error: { message: "lots could not be checked" },
      });
      // The failed start closes what it opened: no request is served from it.
      expect(host.isOpen()).toBe(false);
      expect(engineClose).toHaveBeenCalledOnce();
      // Later requests repeat why; a failure without a code of its own is `DATA_ERROR`.
      expect(host.answer(2, { type: "op", channel: "items:count" })).toEqual({
        id: 2,
        ok: false,
        error: { message: "lots could not be checked", code: "DATA_ERROR" },
      });
      expect(existsSync(join(dataDirectory, "veri.db.acik"))).toBe(false);
      vi.mocked(engineClose as () => void).mockClear();
      host.close();
      expect(engineClose).not.toHaveBeenCalled();
    });
  });

  const PHOTO = "a1b2.jpg";

  describe("backups", () => {
    let folders: BackupFolders;
    beforeEach(() => {
      folders = backupFolders();
    });
    afterEach(() => folders.remove());

    const damagedPhotoBackup = async (password: string | null) => {
      const data = fixtureClient(folders);
      await data.request({ type: "op", channel: "items:sample" });
      mkdirSync(folders.filesDirectory, { recursive: true });
      writeFileSync(
        join(folders.filesDirectory, PHOTO),
        "jpeg-bytes ".repeat(40)
      );
      await data.request({
        type: "op",
        channel: "items:set-image",
        input: { id: 1, image: PHOTO },
      });
      const backups = backupService(folders, data, {
        password: memoryPassword(password),
      });
      const entry = await backups.create("manual");
      damagePart(entry.path, `gorseller/${PHOTO}`);
      await data.request({
        type: "op",
        channel: "items:add",
        input: { name: "Yeni" },
      });
      writeFileSync(join(folders.filesDirectory, PHOTO), "current");
      return { data, backups, entry };
    };

    // The attachments were read only after the data had been replaced: a damaged one left the
    // backup's database in place with the old photos, and a plain backup's damage came out as a
    // bare `SheetError` instead of the backup's sentence.
    for (const password of [null, "parola"])
      test(`a damaged attachment of a ${password === null ? "plain" : "sealed"} backup left the restore half done`, async () => {
        const { data, backups, entry } = await damagedPhotoBackup(password);
        const error = await backups
          .restore(entry.path, password === null ? {} : { password })
          .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(BackupError);
        expect(error).toMatchObject({
          code: "DAMAGED_BACKUP",
          message: DATA_TEXTS.backup.damagedBackup,
        });
        await expect(
          data.request({ type: "op", channel: "items:count" })
        ).resolves.toBe(SAMPLE_SIZE + 1);
        expect(readFileSync(join(folders.filesDirectory, PHOTO), "utf8")).toBe(
          "current"
        );
        expect((await backups.list()).map((item) => item.kind)).toEqual([
          "manual",
        ]);
        await data.stop();
      });

    // A 1.x backup's damaged attachment, taken out for the upgrade, came out as a bare
    // `SheetError`.
    test("a damaged attachment of a 1.x backup came out as a bare SheetError", async () => {
      const { data, backups, entry } = await damagedPhotoBackup(null);
      let upgraded = false;
      await expect(
        backups.restore(entry.path, {
          upgrade: () => {
            upgraded = true;
            return Promise.resolve();
          },
        })
      ).rejects.toMatchObject({ code: "DAMAGED_BACKUP" });
      expect(upgraded).toBe(false);
      await data.stop();
    });
  });
});
