import { DatabaseSync } from "node:sqlite";

import { describe, expect, test } from "vitest";

import {
  createDataContext,
  createStore,
  fixedId,
  GENESIS_HASH,
  importLegacyJournal,
  legacyCompanyId,
  legacyId,
  legacyIdOf,
  LegacyMigrationError,
  mapLegacyIds,
  migrateDataTables,
  readLegacyOrigin,
  renewNode,
  runLegacyMigration,
  writeLegacyOrigin,
} from "../../lib/sqlite";
import type { LegacyAuditRow, LegacyMigrationProgress } from "../../lib/sqlite";
import { CONTACT, openContractDb } from "../support/contract-db";

const companyId = legacyCompanyId({
  firstDepotCreatedAt: 1_700_000_000_000,
  oldestCreatedAt: 1_699_000_000_000,
});
const OLDEST = 1_699_000_000_000;

const fresh = (): DatabaseSync => {
  const db = new DatabaseSync(":memory:");
  migrateDataTables(db);
  return db;
};

describe("mapLegacyIds: shipped rows and the streamed map", () => {
  test("a row with fixedId is mapped to it; the others to their legacyId", () => {
    const db = fresh();
    const adet = fixedId("product.unit", "adet");
    const mapped = mapLegacyIds(db, {
      companyId,
      table: "unit",
      oldestAt: OLDEST,
      rows: [
        { id: 1, createdAt: null, fixedId: adet },
        { id: 18, createdAt: 1_700_000_000_500 },
      ],
    });
    expect(mapped.get(1)).toBe(adet);
    expect(mapped.get(18)).toBe(
      legacyId({
        companyId,
        table: "unit",
        oldId: 18,
        createdAt: 1_700_000_000_500,
        oldestAt: OLDEST,
      })
    );
    expect(legacyIdOf(db, "unit", 1)).toBe(adet);
    // Mapping the shipped row again keeps it; another id for it is refused.
    expect(
      mapLegacyIds(db, {
        companyId,
        table: "unit",
        oldestAt: OLDEST,
        rows: [{ id: 1, createdAt: null, fixedId: adet }],
      }).get(1)
    ).toBe(adet);
    expect(() =>
      mapLegacyIds(db, {
        companyId,
        table: "unit",
        oldestAt: OLDEST,
        rows: [{ id: 1, createdAt: null }],
      })
    ).toThrow("already mapped");
    expect(() =>
      mapLegacyIds(db, {
        companyId,
        table: "unit",
        oldestAt: OLDEST,
        rows: [{ id: 2, createdAt: null, fixedId: "adet" }],
      })
    ).toThrow("not a UUID");
    expect(() =>
      mapLegacyIds(db, {
        companyId,
        table: "unit",
        oldestAt: OLDEST,
        rows: [{ id: 2.5, createdAt: null, fixedId: adet }],
      })
    ).toThrow("oldId must be an integer");
  });

  test("collect: false builds no map, answers the count and streams each pair to onRow", () => {
    const db = fresh();
    function* movements() {
      for (let id = 1; id <= 2500; id += 1)
        yield { id, createdAt: OLDEST + id };
    }
    const seen: [number, string][] = [];
    const count = mapLegacyIds(db, {
      companyId,
      table: "movement",
      oldestAt: OLDEST,
      rows: movements(),
      collect: false,
      onRow: (oldId, newId) => {
        if (oldId <= 2) seen.push([oldId, newId]);
      },
    });
    expect(count).toBe(2500);
    expect(seen).toEqual([
      [1, legacyIdOf(db, "movement", 1)],
      [2, legacyIdOf(db, "movement", 2)],
    ]);
    expect(
      (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM data_legacy_map WHERE table_name = 'movement'"
          )
          .get() as { n: number }
      ).n
    ).toBe(2500);
    // A second page on the same connection reuses the statements and maps on.
    expect(
      mapLegacyIds(db, {
        companyId,
        table: "movement",
        oldestAt: OLDEST,
        rows: [{ id: 2501, createdAt: null }],
        collect: false,
      })
    ).toBe(1);
  });
});

describe("the origin record", () => {
  const origin = {
    companyId,
    oldestAt: OLDEST,
    firstDepotAt: "2023-11-14T22:13:20.000Z",
    stable: true,
    sourceProgram: "stok-takip-programi",
    sourceVersion: "1.0.0",
  };

  test("is written once, read back with ISO instants, and survives a branch copy's new node", () => {
    const db = fresh();
    expect(readLegacyOrigin(db)).toBeNull();
    const written = writeLegacyOrigin(db, origin, {
      now: () => "2026-11-13T08:00:00.000Z",
    });
    expect(written).toEqual({
      companyId,
      oldestAt: new Date(OLDEST).toISOString(),
      firstDepotAt: "2023-11-14T22:13:20.000Z",
      stable: true,
      sourceProgram: "stok-takip-programi",
      sourceVersion: "1.0.0",
      recordedAt: "2026-11-13T08:00:00.000Z",
    });
    expect(readLegacyOrigin(db)).toEqual(written);
    // The same origin again keeps the first record (its recordedAt too).
    expect(
      writeLegacyOrigin(
        db,
        { ...origin, oldestAt: new Date(OLDEST).toISOString() },
        { now: () => "2027-01-01T00:00:00.000Z" }
      )
    ).toEqual(written);
    renewNode(db, {
      origin: "branch_copy",
      now: () => "2026-11-14T00:00:00.000Z",
    });
    expect(readLegacyOrigin(db)).toEqual(written);
  });

  test("another origin is refused unless replaced on purpose; one row only", () => {
    const db = fresh();
    writeLegacyOrigin(db, origin);
    const other = legacyCompanyId({
      firstDepotCreatedAt: 1,
      oldestCreatedAt: OLDEST,
    });
    expect(() =>
      writeLegacyOrigin(db, { ...origin, companyId: other })
    ).toThrow("already comes from company");
    expect(() =>
      writeLegacyOrigin(db, { ...origin, firstDepotAt: OLDEST })
    ).toThrow("already comes from company");
    const replaced = writeLegacyOrigin(
      db,
      { ...origin, companyId: other, stable: false, sourceVersion: "v21" },
      { replace: true }
    );
    expect(readLegacyOrigin(db)).toEqual(replaced);
    expect(replaced.stable).toBe(false);
    expect(
      (
        db.prepare("SELECT COUNT(*) AS n FROM data_legacy_origin").get() as {
          n: number;
        }
      ).n
    ).toBe(1);
  });

  test("checks what it is given; a file before 0.9.0 has no record", () => {
    const db = fresh();
    expect(() =>
      writeLegacyOrigin(db, { ...origin, companyId: "nope" })
    ).toThrow("companyId is a UUID");
    expect(() =>
      writeLegacyOrigin(db, { ...origin, stable: 1 as never })
    ).toThrow("stable is a boolean");
    expect(() => writeLegacyOrigin(db, { ...origin, oldestAt: -1 })).toThrow(
      "oldestAt"
    );
    expect(() =>
      writeLegacyOrigin(db, { ...origin, firstDepotAt: "dün" })
    ).toThrow("firstDepotAt");
    expect(() =>
      writeLegacyOrigin(db, { ...origin, sourceProgram: " " })
    ).toThrow("sourceProgram is a non-empty string");
    expect(() =>
      writeLegacyOrigin(db, { ...origin, sourceVersion: 1 as never })
    ).toThrow("sourceVersion is a non-empty string");
    expect(readLegacyOrigin(new DatabaseSync(":memory:"))).toBeNull();
  });
});

/** A 1.x audit_log as v21 keeps it. */
const auditTable = (db: DatabaseSync, rows: LegacyAuditRow[]): void => {
  db.exec(`CREATE TABLE audit_log (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, entity TEXT NOT NULL,
             entity_id INTEGER, action TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
             user_id INTEGER, device_id INTEGER)`);
  const insert = db.prepare(
    "INSERT INTO audit_log (id, at, entity, entity_id, action, summary, user_id, device_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
  );
  for (const row of rows)
    insert.run(
      row.id,
      row.at,
      row.entity,
      row.entityId,
      row.action,
      row.summary ?? "",
      row.userId ?? null,
      row.deviceId ?? null
    );
};

const users = new Map([[7, "019a0000-0000-7000-8000-000000000007"]]);
const actorOf = (userId: number | null): string | null =>
  userId === null ? null : (users.get(userId) ?? null);
const deviceOf = (deviceId: number | null): string | null =>
  deviceId === null ? null : `device-${String(deviceId)}`;

describe("importLegacyJournal", () => {
  test("each audit row becomes an event in old id order, the original instant kept, the clock pushed to stay increasing", () => {
    const db = fresh();
    const context = createDataContext(db);
    const productId = mapLegacyIds(db, {
      companyId,
      table: "product",
      oldestAt: OLDEST,
      rows: [{ id: 3, createdAt: OLDEST + 3 }],
    }).get(3);
    const base = 1_700_000_000_000;
    auditTable(db, [
      {
        id: 1,
        at: base,
        entity: "product",
        entityId: 3,
        action: "create",
        summary: "Ürün eklendi",
        userId: 7,
      },
      // The same millisecond, then a clock turned back: both are pushed after the one before.
      {
        id: 2,
        at: base,
        entity: "product",
        entityId: 3,
        action: "update",
        userId: 7,
        deviceId: 4,
      },
      {
        id: 3,
        at: base - 5000,
        entity: "document",
        entityId: 9,
        action: "approve",
      },
      {
        id: 5,
        at: base + 10,
        entity: "setting",
        entityId: null,
        action: "backup",
      },
    ]);
    const report = importLegacyJournal(context, {
      rows: { table: "audit_log", pageSize: 2 },
      eventPrefix: "stock.audit",
      actorOf,
      deviceOf,
    });
    expect(report.count).toBe(4);
    expect(report.pushed).toBe(2);
    expect(report.rechained).toBe(0);
    const entries = context.journal.read();
    expect(entries.map((entry) => entry.at)).toEqual([
      new Date(base).toISOString(),
      new Date(base + 1).toISOString(),
      new Date(base + 2).toISOString(),
      new Date(base + 10).toISOString(),
    ]);
    expect(entries[0]).toMatchObject({
      seq: 1,
      prevHash: GENESIS_HASH,
      actorUserId: users.get(7),
      actorNodeId: context.nodeId,
      table: "product",
      rowId: productId,
      op: "event",
      version: null,
      changes: {
        event: "stock.audit.create",
        legacy_id: 1,
        legacy_at: new Date(base).toISOString(),
        legacy_entity: "product",
        legacy_entity_id: 3,
        summary: "Ürün eklendi",
        device_id: null,
      },
    });
    expect(entries[1]?.changes).toMatchObject({
      event: "stock.audit.update",
      legacy_at: new Date(base).toISOString(),
      device_id: "device-4",
    });
    expect(entries[2]).toMatchObject({
      actorUserId: null,
      table: "document",
      rowId: "",
      changes: { legacy_at: new Date(base - 5000).toISOString() },
    });
    expect(entries[3]).toMatchObject({ table: "setting", rowId: "" });
    expect(report.lastHash).toBe(entries[3]?.hash);
    expect(context.journal.verify()).toEqual({
      ok: true,
      count: 4,
      lastHash: report.lastHash,
    });
  });

  test("entries the journal held follow the 1.x events, numbered and chained again", () => {
    const { context } = openContractDb();
    const contacts = createStore(context, CONTACT);
    const row = contacts.insert({
      code: "C1",
      code_key: "C1",
      name: "Ali",
      active: true,
    });
    contacts.update(row.id as string, 1, { name: "Veli" });
    const before = context.journal.read();
    // A 1.x clock that ran ahead of the migration: the held entries move after its last event.
    const ahead = Date.parse(before[1]?.at as string) + 60_000;
    const report = importLegacyJournal(context, {
      rows: [
        {
          id: 10,
          at: 1_700_000_000_000,
          entity: "contact",
          entityId: 1,
          action: "create",
        },
        { id: 11, at: ahead, entity: "contact", entityId: 1, action: "update" },
      ],
      eventPrefix: "stock.audit",
      actorOf,
      deviceOf,
      targetOf: (legacy) => ({
        table: "cari_contact",
        rowId: `old-${String(legacy.entityId)}`,
      }),
    });
    expect(report).toMatchObject({ count: 2, pushed: 0, rechained: 2 });
    const after = context.journal.read();
    expect(after.map((entry) => [entry.seq, entry.op])).toEqual([
      [1, "event"],
      [2, "event"],
      [3, "insert"],
      [4, "update"],
    ]);
    expect(after[0]).toMatchObject({ table: "cari_contact", rowId: "old-1" });
    expect(after[2]).toMatchObject({
      rowId: row.id,
      changes: before[0]?.changes,
      at: new Date(ahead + 1).toISOString(),
    });
    expect(after[3]?.at).toBe(new Date(ahead + 2).toISOString());
    expect(after[2]?.prevHash).toBe(after[1]?.hash);
    expect(context.journal.verify()).toMatchObject({ ok: true, count: 4 });
    // A store write afterwards chains on.
    contacts.update(row.id as string, 2, { name: "Deli" });
    expect(context.journal.verify()).toMatchObject({ ok: true, count: 5 });
  });

  test("an empty log changes nothing; a table without v5/v8 columns reads them as none", () => {
    const db = fresh();
    const context = createDataContext(db);
    db.exec(
      "CREATE TABLE audit_v1 (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, entity TEXT NOT NULL, entity_id INTEGER, action TEXT NOT NULL)"
    );
    expect(
      importLegacyJournal(context, {
        rows: { table: "audit_v1" },
        eventPrefix: "stock.audit",
        actorOf,
        deviceOf,
      })
    ).toEqual({ count: 0, pushed: 0, rechained: 0, lastHash: GENESIS_HASH });
    db.exec(
      "INSERT INTO audit_v1 (id, at, entity, entity_id, action) VALUES (1, 1700000000000, 'product', 4, 'create')"
    );
    importLegacyJournal(context, {
      rows: { table: "audit_v1" },
      eventPrefix: "stock.audit",
      actorOf,
      deviceOf,
    });
    const [entry] = context.journal.read();
    // Product 4 was never mapped: the event keeps its old id and names no row.
    expect(entry).toMatchObject({
      actorUserId: null,
      rowId: "",
      changes: { summary: "", device_id: null, legacy_entity_id: 4 },
    });
  });

  test("refuses rows out of order, without an action or an instant, a bad prefix or page; undoes it all", () => {
    const db = fresh();
    const context = createDataContext(db);
    const run = (rows: LegacyAuditRow[], eventPrefix = "stock.audit") =>
      importLegacyJournal(context, { rows, eventPrefix, actorOf, deviceOf });
    const good = { at: 1_700_000_000_000, entity: "product", entityId: null };
    expect(() =>
      run([
        { ...good, id: 2, action: "create" },
        { ...good, id: 2, action: "update" },
      ])
    ).toThrow("increasing old id order");
    expect(() => run([{ ...good, id: 1.5, action: "create" }])).toThrow(
      "increasing old id order"
    );
    expect(() => run([{ ...good, id: 1, action: "" }])).toThrow(
      "has no action"
    );
    expect(() =>
      run([{ ...good, id: 1, action: "create", at: "dün" }])
    ).toThrow("audit_log #1 at");
    expect(() => run([], "")).toThrow("name the eventPrefix");
    expect(() =>
      importLegacyJournal(context, {
        rows: { table: "audit_log", pageSize: 0 },
        eventPrefix: "stock.audit",
        actorOf,
        deviceOf,
      })
    ).toThrow("pageSize is a positive integer");
    expect(() =>
      importLegacyJournal(context, {
        rows: { table: "Audit" },
        eventPrefix: "stock.audit",
        actorOf,
        deviceOf,
      })
    ).toThrow(TypeError);
    // The first good row of a failed import is undone with it.
    expect(context.journal.lastSeq()).toBe(0);
  });

  test("a chain that does not verify at the end undoes the import", () => {
    const { db, context } = openContractDb();
    createStore(context, CONTACT).insert({
      code: "C1",
      code_key: "C1",
      name: "Ali",
      active: true,
    });
    // Something below the package tampers with what is written.
    db.exec(
      "CREATE TRIGGER tamper AFTER INSERT ON data_journal WHEN NEW.seq = 1 BEGIN UPDATE data_journal SET reason = 'x' WHERE seq = 1; END"
    );
    expect(() =>
      importLegacyJournal(context, {
        rows: [
          {
            id: 1,
            at: 1_700_000_000_000,
            entity: "contact",
            entityId: null,
            action: "create",
          },
        ],
        eventPrefix: "stock.audit",
        actorOf,
        deviceOf,
      })
    ).toThrow("does not verify at entry 1 (hash)");
    db.exec("DROP TRIGGER tamper");
    expect(
      context.journal.read().map((entry) => [entry.seq, entry.op])
    ).toEqual([[1, "insert"]]);
    expect(context.journal.verify()).toMatchObject({ ok: true, count: 1 });
  });
});

/** A parent and child table with a foreign key, as a 1.x file has them. */
const withTables = (): DatabaseSync => {
  const db = new DatabaseSync(":memory:");
  db.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parent (id));
    INSERT INTO parent (id) VALUES (1);
    INSERT INTO child (id, parent_id) VALUES (1, 1);`);
  return db;
};
const foreignKeys = (db: DatabaseSync): number =>
  (db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number })
    .foreign_keys;
const userVersion = (db: DatabaseSync): number =>
  (db.prepare("PRAGMA user_version").get() as { user_version: number })
    .user_version;

describe("runLegacyMigration", () => {
  test("rebuilds a referenced table with foreign keys off, in one transaction, then writes user_version", () => {
    const db = withTables();
    const result = runLegacyMigration(
      db,
      () => {
        // Off inside: the parent can be dropped and rebuilt under its child.
        expect(foreignKeys(db)).toBe(0);
        db.exec(`CREATE TABLE parent_new (id INTEGER PRIMARY KEY, name TEXT);
          INSERT INTO parent_new (id, name) SELECT id, 'p' FROM parent;
          DROP TABLE parent;
          ALTER TABLE parent_new RENAME TO parent;`);
        return "done";
      },
      { userVersion: 22 }
    );
    expect(result).toBe("done");
    expect(userVersion(db)).toBe(22);
    expect(foreignKeys(db)).toBe(1);
    expect(db.prepare("SELECT name FROM parent").get()).toEqual({ name: "p" });
  });

  test("rows left pointing at nothing roll everything back and are named", () => {
    const db = withTables();
    let caught: unknown;
    try {
      runLegacyMigration(
        db,
        () => {
          db.exec("DELETE FROM parent");
          db.exec("INSERT INTO child (id, parent_id) VALUES (2, 5)");
        },
        { userVersion: 22 }
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LegacyMigrationError);
    const error = caught as LegacyMigrationError;
    expect(error.violations).toEqual([
      { table: "child", rowid: 1, parent: "parent", fkid: 0 },
      { table: "child", rowid: 2, parent: "parent", fkid: 0 },
    ]);
    expect(error.message).toBe(
      "The migration left 2 rows pointing at missing rows: child rowid 1 → parent (foreign key 0); child rowid 2 → parent (foreign key 0)"
    );
    expect(userVersion(db)).toBe(0);
    expect(foreignKeys(db)).toBe(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM parent").get()).toEqual({
      n: 1,
    });
    expect(db.prepare("SELECT COUNT(*) AS n FROM child").get()).toEqual({
      n: 1,
    });
  });

  test("names the first ten rows of many", () => {
    const db = withTables();
    expect(() =>
      runLegacyMigration(db, () => {
        for (let id = 2; id <= 13; id += 1)
          db.exec(
            `INSERT INTO child (id, parent_id) VALUES (${String(id)}, 99)`
          );
      })
    ).toThrow(/child rowid 11 → parent \(foreign key 0\) and 2 more$/);
  });

  test("a failing work is rolled back, foreign keys come back on, and its error is the one thrown", () => {
    const db = withTables();
    expect(() =>
      runLegacyMigration(db, () => {
        db.exec("INSERT INTO parent (id) VALUES (2)");
        throw new Error("adım 7 durdu");
      })
    ).toThrow("adım 7 durdu");
    expect(db.prepare("SELECT COUNT(*) AS n FROM parent").get()).toEqual({
      n: 1,
    });
    expect(foreignKeys(db)).toBe(1);
    // SQLite already rolled back: the work's error still wins.
    expect(() =>
      runLegacyMigration(db, () => {
        db.exec("ROLLBACK");
        throw new Error("disk doldu");
      })
    ).toThrow("disk doldu");
    expect(() => runLegacyMigration(db, () => Promise.resolve(1))).toThrow(
      "the work is synchronous"
    );
    expect(foreignKeys(db)).toBe(1);
  });

  test("refuses to run inside a transaction or with a bad user_version, touching nothing", () => {
    const db = withTables();
    db.exec("BEGIN");
    expect(() => runLegacyMigration(db, () => 1)).toThrow(
      "call it outside a transaction"
    );
    db.exec("ROLLBACK");
    expect(foreignKeys(db)).toBe(1);
    expect(() => runLegacyMigration(db, () => 1, { userVersion: -1 })).toThrow(
      "userVersion is a whole number"
    );
    expect(() => runLegacyMigration(db, () => 1, { userVersion: 1.5 })).toThrow(
      "userVersion is a whole number"
    );
  });

  test("reports progress with the time left, at most every interval and on every phase's first and last step", () => {
    const db = withTables();
    let time = 1000;
    const seen: LegacyMigrationProgress[] = [];
    runLegacyMigration(
      db,
      ({ progress }) => {
        progress(0, 4, "products");
        time += 100;
        progress(1, 4); // too soon after the first
        time += 200;
        progress(2, 4); // 300 ms after the first report: shown
        time += 10;
        progress(4, 4); // the last step: always shown
        time += 50;
        progress(1, 1000, "movements");
        time += 50;
        progress(2, 1000);
      },
      { onProgress: (step) => seen.push(step), now: () => time }
    );
    expect(seen).toEqual([
      { phase: "products", done: 0, total: 4, elapsedMs: 0, remainingMs: null },
      {
        phase: "products",
        done: 2,
        total: 4,
        elapsedMs: 300,
        remainingMs: 300,
      },
      { phase: "products", done: 4, total: 4, elapsedMs: 310, remainingMs: 0 },
      {
        phase: "movements",
        done: 1,
        total: 1000,
        elapsedMs: 360,
        remainingMs: 0,
      },
    ]);
    // Without a listener progress is free; with done past total the time left is unknown.
    expect(
      runLegacyMigration(db, ({ progress }) => {
        progress(1, 2, "x");
        return "ok";
      })
    ).toBe("ok");
    const late: LegacyMigrationProgress[] = [];
    runLegacyMigration(
      db,
      ({ progress }) => {
        progress(5, 3, "y");
      },
      { onProgress: (step) => late.push(step), intervalMs: 0 }
    );
    expect(late[0]?.remainingMs).toBeNull();
  });
});
