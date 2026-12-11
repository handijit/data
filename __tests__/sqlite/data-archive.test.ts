import { describe, expect, test } from "vitest";

import {
  createTableRegistry,
  DATA_TABLES,
  DataError,
  defineTable,
  newId,
} from "../../lib/index";
import { extractZip, listZip, writeZip } from "../../lib/sheet";
import {
  createDataContext,
  createFieldCipher,
  createStore,
  exportDataArchive,
  initCompany,
  isEncryptedValue,
  readDataArchive,
  restoreDataArchive,
} from "../../lib/sqlite";
import type { ArchiveSchema } from "../../lib/sqlite";
import {
  CONTACT,
  DOCUMENT,
  KEY,
  MOVEMENT,
  openContractDb,
} from "../support/contract-db";

const NOW = new Date("2026-11-12T10:00:00.000Z");
const TABLES = [
  DATA_TABLES.company,
  DATA_TABLES.journal,
  CONTACT,
  MOVEMENT,
  DOCUMENT,
];

/** A file with a company, two contacts (one with a quote, bytes and json), a movement, a draft. */
const filled = () => {
  const opened = openContractDb();
  const { context } = opened;
  initCompany(context, { id: newId(), name: "Merkez Ltd." });
  const contacts = createStore<{ id: string }>(context, CONTACT);
  const ada = contacts.insert({
    code: "C00001",
    code_key: "C00001",
    name: 'Ada "Gıda"',
    tckn: "10000000146",
    active: true,
    extra: { vip: true },
    photo: new Uint8Array([0, 255, 7]),
  });
  contacts.setLocal(ada.id, { pin_hash: "gizli", queue_id: 4 });
  const empty = contacts.insert({
    code: "C00002",
    code_key: "C00002",
    name: "",
    tckn: null,
    active: false,
  });
  createStore(context, MOVEMENT).insert({
    contact_id: ada.id,
    amount: -161940,
    note: "Satış, 1/2",
  });
  createStore(context, DOCUMENT).insert({ number: null });
  return { ...opened, ada, empty };
};

const files = (zip: Uint8Array): Record<string, string> =>
  Object.fromEntries(
    [...listZip(zip).entries()].map(([name, entry]) => [
      name,
      extractZip(zip, entry).toString("utf8"),
    ])
  );

const fresh = (key = KEY) => {
  const opened = openContractDb({
    cipher: createFieldCipher(key),
    clock: { time: Date.parse("2026-11-13T08:00:00.000Z") },
  });
  return opened;
};

const codeOf = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error instanceof DataError ? error.code : error;
  }
  return undefined;
};

describe("exportDataArchive (data contract §12.4, §4.4)", () => {
  test("one CSV per synced table with raw values and a schema.json; auxiliary tables and local columns stay out", () => {
    const { context, ada } = filled();
    const zip = exportDataArchive(context, TABLES, { now: NOW });
    const content = files(zip);
    expect(Object.keys(content)).toEqual([
      "schema.json",
      "tables/data_company.csv",
      "tables/cari_contact.csv",
      "tables/cari_movement.csv",
      "tables/cari_document.csv",
    ]);
    const schema = JSON.parse(
      content["schema.json"] as string
    ) as ArchiveSchema;
    expect(schema).toMatchObject({
      format: 1,
      created_at: "2026-11-12T10:00:00.000Z",
      node_id: context.nodeId,
      schemas: { data: 4, cari: 1 },
    });
    expect(schema.company_id).toEqual(expect.any(String));
    expect(schema.tables.cari_movement).toMatchObject({
      class: "ledger",
      file: "tables/cari_movement.csv",
      rows: 1,
    });
    expect(schema.tables.cari_movement?.columns).toContainEqual({
      name: "amount",
      type: "integer",
      nullable: false,
      scale: "kurus",
    });
    expect(schema.tables.cari_movement?.columns).toContainEqual({
      name: "contact_id",
      type: "id",
      nullable: false,
      references: "cari_contact",
    });
    const contactColumns = schema.tables.cari_contact?.columns.map(
      (column) => column.name
    );
    expect(contactColumns).not.toContain("pin_hash");
    expect(contactColumns).not.toContain("queue_id");
    expect(schema.tables.cari_contact?.columns).toContainEqual({
      name: "tckn",
      type: "text",
      nullable: true,
      sensitive: "encrypted",
    });
    const movement = (content["tables/cari_movement.csv"] as string).split(
      "\r\n"
    );
    expect(movement[0]).toBe(
      '"id","version","created_at","updated_at","deleted_at","contact_id","amount","note","reversed_by","search"'
    );
    // Whole numbers raw, text quoted, NULL empty.
    expect(movement[1]).toMatch(
      new RegExp(`,"${ada.id}",-161940,"Satış, 1/2",,"satis 1 2"$`)
    );
    const contacts = content["tables/cari_contact.csv"] as string;
    expect(contacts).toContain('"Ada ""Gıda"""');
    expect(contacts).toContain(
      `"${Buffer.from([0, 255, 7]).toString("base64")}"`
    );
    expect(contacts).not.toContain("10000000146");
    expect(contacts).toContain('"enc:v1:');
    // An empty text is "" and differs from NULL.
    expect(contacts).toContain(',"C00002","C00002","",,');
  });

  test("plainSensitive opens sensitive values for a user allowed to see them; it needs the cipher", () => {
    const { context } = filled();
    const content = files(
      exportDataArchive(context, createTableRegistry(...TABLES), {
        plainSensitive: true,
      })
    );
    expect(content["tables/cari_contact.csv"]).toContain('"10000000146"');
    const schema = JSON.parse(
      content["schema.json"] as string
    ) as ArchiveSchema;
    expect(
      schema.tables.cari_contact?.columns.find(
        (column) => column.name === "tckn"
      )?.sensitive
    ).toBe("plain");
    const { db } = openContractDb();
    const bare = createDataContext(db, { cipher: null });
    expect(() =>
      exportDataArchive(bare, TABLES, { plainSensitive: true })
    ).toThrow("needs the context's field cipher");
    // A file without a company yet has no company id.
    expect(
      readDataArchive(exportDataArchive(bare, [])).schema.company_id
    ).toBeNull();
  });
});

describe("readDataArchive and restoreDataArchive", () => {
  test("reads every value back typed by its column", () => {
    const { context, ada, empty } = filled();
    const archive = readDataArchive(exportDataArchive(context, TABLES));
    const [first, second] = archive.rows.cari_contact ?? [];
    expect(first).toMatchObject({
      id: ada.id,
      version: 1,
      name: 'Ada "Gıda"',
      active: 1,
      extra: '{"vip":true}',
      photo: new Uint8Array([0, 255, 7]),
    });
    expect(isEncryptedValue(first?.tckn)).toBe(true);
    expect(second).toMatchObject({
      id: empty.id,
      name: "",
      tckn: null,
      photo: null,
    });
    expect(archive.rows.cari_movement?.[0]?.amount).toBe(-161940);
  });

  test("takes the archive back into another file with ids, versions and instants, journaled; a second time changes nothing", () => {
    const { context: source, db: sourceDb } = filled();
    const zip = exportDataArchive(source, TABLES);
    const { context, db } = fresh();
    const result = restoreDataArchive(context, zip, TABLES);
    expect(result).toEqual({
      inserted: {
        data_company: 1,
        cari_contact: 2,
        cari_movement: 1,
        cari_document: 1,
      },
      unchanged: 0,
      linked: 0,
      conflicts: [],
      unknownTables: [],
    });
    for (const table of ["cari_contact", "cari_movement", "cari_document"]) {
      const columns =
        table === "cari_contact"
          ? "id, version, created_at, updated_at, deleted_at, code, name, active, extra, photo, search"
          : "*";
      expect(
        db.prepare(`SELECT ${columns} FROM ${table} ORDER BY id`).all()
      ).toEqual(
        sourceDb.prepare(`SELECT ${columns} FROM ${table} ORDER BY id`).all()
      );
    }
    // Local columns are this installation's: empty in the new file.
    expect(
      db.prepare("SELECT pin_hash, queue_id FROM cari_contact").all()
    ).toEqual([
      { pin_hash: null, queue_id: null },
      { pin_hash: null, queue_id: null },
    ]);
    expect(createStore(context, CONTACT).list()[0]?.tckn).toBe("10000000146");
    const journaled = context.journal
      .read()
      .filter((entry) => entry.reason === "Arşivden geri yüklendi");
    expect(journaled).toHaveLength(5);
    expect(
      journaled.find((entry) => entry.table === "cari_contact")?.version
    ).toBe(1);
    expect(
      restoreDataArchive(context, zip, createTableRegistry(...TABLES))
    ).toEqual({
      inserted: {
        data_company: 0,
        cari_contact: 0,
        cari_movement: 0,
        cari_document: 0,
      },
      unchanged: 5,
      linked: 0,
      conflicts: [],
      unknownTables: [],
    });
  });

  test("a different row under the same id is listed and kept; a taken business key is renamed after the source node", () => {
    const { context: source, ada } = filled();
    const zip = exportDataArchive(source, [CONTACT]);
    const { context, db } = fresh();
    const contacts = createStore<{ id: string; name: string }>(
      context,
      CONTACT
    );
    contacts.insert({
      id: ada.id,
      code: "X",
      code_key: "X",
      name: "Başka",
      active: true,
    });
    contacts.insert({
      code: "C00002",
      code_key: "C00002",
      name: "Aynı kod",
      active: true,
    });
    const result = restoreDataArchive(context, zip, [CONTACT]);
    const short = source.nodeId.slice(-3).toUpperCase();
    expect(result.inserted).toEqual({ cari_contact: 1 });
    expect(result.conflicts).toEqual([
      { table: "cari_contact", id: ada.id, reason: "different" },
      {
        table: "cari_contact",
        id: expect.any(String) as string,
        reason: "renamed",
        keys: [{ column: "code", from: "C00002", to: `C00002-${short}` }],
      },
    ]);
    expect(contacts.require(ada.id).name).toBe("Başka");
    expect(db.prepare("SELECT COUNT(*) AS n FROM cari_contact").get()).toEqual({
      n: 3,
    });
    // The rename is recorded once: a second restore counts the renamed record as unchanged.
    const again = restoreDataArchive(context, zip, [CONTACT]);
    expect(again.inserted).toEqual({ cari_contact: 0 });
    expect(again.unchanged).toBe(1);
    expect(again.conflicts).toEqual([
      { table: "cari_contact", id: ada.id, reason: "different" },
    ]);
  });

  test("plain sensitive values are encrypted again; values sealed under another key are refused", () => {
    const { context: source } = filled();
    const plain = exportDataArchive(source, [CONTACT], {
      plainSensitive: true,
    });
    const { context, db } = fresh(new Uint8Array(32).fill(9));
    restoreDataArchive(context, plain, [CONTACT]);
    const raw = db
      .prepare("SELECT tckn FROM cari_contact WHERE tckn IS NOT NULL")
      .get() as {
      tckn: string;
    };
    expect(isEncryptedValue(raw.tckn)).toBe(true);
    expect(createStore(context, CONTACT).list()[0]?.tckn).toBe("10000000146");
    expect(restoreDataArchive(context, plain, [CONTACT]).unchanged).toBe(2);
    // The encrypted archive under a key this file does not have is refused before any write.
    const sealed = exportDataArchive(source, [CONTACT]);
    const other = fresh(new Uint8Array(32).fill(9));
    expect(
      codeOf(() => restoreDataArchive(other.context, sealed, [CONTACT]))
    ).toBe("ARCHIVE_KEY_MISMATCH");
    expect(createStore(other.context, CONTACT).count()).toBe(0);
    const { db: bareDb } = openContractDb();
    const bare = createDataContext(bareDb, { cipher: null });
    expect(() => restoreDataArchive(bare, plain, [CONTACT])).toThrow(
      "need the context's field cipher"
    );
  });

  test("a newer archive, a column the declaration lacks and tables it does not declare", () => {
    const { context: source } = filled();
    const zip = exportDataArchive(source, TABLES);
    const { context } = fresh();
    const content = files(zip);
    const schema = JSON.parse(
      content["schema.json"] as string
    ) as ArchiveSchema;
    const rezip = (next: ArchiveSchema, extra: Record<string, string> = {}) =>
      writeZip(
        Object.entries({
          ...content,
          ...extra,
          "schema.json": JSON.stringify(next),
        }).map(([name, text]) => ({
          name,
          data: new TextEncoder().encode(text),
        }))
      );
    expect(
      codeOf(() =>
        restoreDataArchive(
          context,
          rezip({ ...schema, schemas: { ...schema.schemas, cari: 9 } }),
          TABLES
        )
      )
    ).toBe("SCHEMA_TOO_NEW");
    // A module the file does not have does not decide anything.
    expect(
      restoreDataArchive(
        context,
        rezip({ ...schema, schemas: { ...schema.schemas, stok: 4 } }),
        [MOVEMENT, CONTACT]
      ).unknownTables
    ).toEqual(["data_company", "cari_document"]);
    const renamed = defineTable({
      name: CONTACT.name,
      prefix: CONTACT.prefix,
      class: CONTACT.class,
      columns: { ...CONTACT.columns, active: { type: "text" } },
      search: CONTACT.search,
    });
    expect(codeOf(() => restoreDataArchive(context, zip, [renamed]))).toBe(
      "ARCHIVE_INVALID"
    );
  });

  test("what is not such an archive is ARCHIVE_INVALID with its sentence", () => {
    const { context: source } = filled();
    const content = files(exportDataArchive(source, [MOVEMENT]));
    const schema = JSON.parse(
      content["schema.json"] as string
    ) as ArchiveSchema;
    const csv = content["tables/cari_movement.csv"] as string;
    const zip = (entries: Record<string, string>) =>
      writeZip(
        Object.entries(entries).map(([name, text]) => ({
          name,
          data: new TextEncoder().encode(text),
        }))
      );
    const header = csv.split("\r\n")[0] as string;
    const broken = [
      new Uint8Array([1, 2, 3]),
      zip({ "tables/x.csv": "" }),
      zip({ "schema.json": JSON.stringify({ ...schema, format: 2 }) }),
      zip({ "schema.json": JSON.stringify({ ...schema, tables: null }) }),
      zip({ "schema.json": JSON.stringify(schema) }),
      zip({ ...content, "tables/cari_movement.csv": "" }),
      zip({ ...content, "tables/cari_movement.csv": `"id"\r\n` }),
      zip({ ...content, "tables/cari_movement.csv": `${header}\r\n` }),
      zip({ ...content, "tables/cari_movement.csv": `${header}\r\n"a"\r\n` }),
      zip({ ...content, "tables/cari_movement.csv": `${header}\r\n"unclosed` }),
      zip({ ...content, "tables/cari_movement.csv": `${header}\r\n"a"x\r\n` }),
      zip({
        ...content,
        "tables/cari_movement.csv": csv.replace("-161940", "-1.5"),
      }),
    ];
    for (const bytes of broken) {
      let caught: unknown;
      try {
        readDataArchive(bytes);
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({
        code: "ARCHIVE_INVALID",
        message: source.texts.archiveInvalid,
      });
    }
  });

  test("the archive's CSV reads LF line ends, a trailing empty field, a last line without its end and big whole numbers", () => {
    const table = defineTable({
      name: "cari_big",
      prefix: "cari_",
      class: "main",
      columns: {
        big: { type: "integer", nullable: true },
        note: { type: "text", nullable: true },
      },
    });
    const schema: ArchiveSchema = {
      format: 1,
      created_at: NOW.toISOString(),
      company_id: null,
      node_id: "0190f0c4-0000-7000-8000-000000000001",
      schemas: {},
      tables: {
        cari_big: {
          class: "main",
          file: "tables/cari_big.csv",
          rows: 2,
          columns: [
            { name: "big", type: "integer", nullable: true },
            { name: "note", type: "text", nullable: true },
          ],
        },
      },
    };
    const zip = writeZip([
      {
        name: "schema.json",
        data: new TextEncoder().encode(JSON.stringify(schema)),
      },
      {
        name: "tables/cari_big.csv",
        data: new TextEncoder().encode(
          '"big","note"\n9007199254740993,\n-12,"x"'
        ),
      },
    ]);
    expect(readDataArchive(zip).rows.cari_big).toEqual([
      { big: 9007199254740993n, note: null },
      { big: -12, note: "x" },
    ]);
    expect(table.syncable).toBe(true);
  });
});
