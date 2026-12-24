import { describe, expect, test } from "vitest";

import { createTableRegistry, DataError, defineTable } from "../../lib/index";
import { createStore, createUndoStack } from "../../lib/sqlite";
import {
  CONTACT,
  DOCUMENT,
  MOVEMENT,
  openContractDb,
} from "../support/contract-db";

type Contact = {
  id: string;
  version: number;
  deleted_at: string | null;
  updated_at: string;
  name: string;
  code: string;
  tckn: string | null;
  photo: Uint8Array | null;
  extra: string | null;
  active: number;
  pin_hash: string | null;
  queue_id: number | null;
  search: string;
};

const input = {
  code: "C00001",
  code_key: "C00001",
  name: "Ayşe Işık",
  tckn: "10000000146",
  active: true,
};

const setup = () => {
  const opened = openContractDb();
  const tables = [CONTACT, MOVEMENT, DOCUMENT];
  const undo = createUndoStack(opened.context, { tables });
  const contacts = createStore<Contact>(opened.context, CONTACT);
  return { ...opened, undo, contacts };
};

const codeOf = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error instanceof DataError ? error.code : error;
  }
  return undefined;
};

describe("a step whose outer transaction is undone", () => {
  const refused = new Error("refused");

  test("leaves the stack with its writes, so an undo never takes back what came after it", () => {
    const { undo, contacts, context } = setup();
    expect(() =>
      context.transaction(() => {
        undo.track("Örnek kart", () => contacts.insert(input));
        throw refused;
      })
    ).toThrow(refused);
    expect(undo.peek()).toBeNull();
    // An untracked write (a payment) takes the journal numbers the undone step had.
    const kept = contacts.insert(input);
    expect(undo.steps()).toEqual([]);
    expect(undo.undo()).toBeNull();
    expect(contacts.get(kept.id)).toBeDefined();
  });

  test("keeps the steps before it and those after it, each taken back in turn", () => {
    const { undo, contacts, context } = setup();
    const row = undo.track("Eklendi", () => contacts.insert(input));
    undo.track("Düzenlendi", () =>
      contacts.update(row.id, 1, { name: "Ayşe Yılmaz" })
    );
    expect(() =>
      context.transaction(() => {
        undo.track("Kalmadı", () => {
          contacts.update(row.id, 2, { name: "Ayşe Kaya" });
          contacts.insert({ ...input, code: "C2", code_key: "C2" });
        });
        undo.track("Bu da", () =>
          contacts.update(row.id, 3, { name: "Ayşe Demir" })
        );
        throw refused;
      })
    ).toThrow(refused);
    undo.track("Sonra", () => contacts.update(row.id, 2, { name: "Ayşe Can" }));
    expect(undo.steps().map((step) => step.label)).toEqual([
      "Eklendi",
      "Düzenlendi",
      "Sonra",
    ]);
    undo.undo();
    undo.undo();
    expect(contacts.require(row.id).name).toBe(input.name);
    expect(undo.undo()?.label).toBe("Eklendi");
    expect(contacts.get(row.id)).toBeUndefined();
  });
});

describe("createUndoStack (data contract §9.3)", () => {
  test("takes a field change back from the journal, bytes and json included, newest step first", () => {
    const { undo, contacts, db } = setup();
    const row = undo.track("Cari kart eklendi", () => contacts.insert(input));
    undo.track("Cari kart düzenlendi", () =>
      contacts.update(row.id, 1, {
        name: "Ayşe Yılmaz",
        tckn: "22222222222",
        photo: new Uint8Array([1, 2]),
        extra: { vip: true },
        active: false,
      })
    );
    expect(undo.peek()?.label).toBe("Cari kart düzenlendi");
    expect(undo.undo()?.label).toBe("Cari kart düzenlendi");
    const back = contacts.require(row.id);
    expect(back).toMatchObject({
      version: 3,
      name: "Ayşe Işık",
      tckn: "10000000146",
      photo: null,
      extra: null,
      active: 1,
      search: "c00001 ayse isik",
    });
    const raw = db.prepare("SELECT tckn FROM cari_contact").get() as {
      tckn: string;
    };
    expect(raw.tckn).toBe("10000000146");
    // The reverse write is journaled with its reason.
    const last = undo.steps().length;
    expect(last).toBe(1);
    expect(undo.undo()?.label).toBe("Cari kart eklendi");
    expect(contacts.get(row.id)).toBeUndefined();
    expect(contacts.require(row.id, { deleted: true }).version).toBe(4);
    expect(undo.undo()).toBeNull();
    expect(undo.peek()).toBeNull();
  });

  test("the reverse writes carry the reason and keep bytes as they were", () => {
    const { undo, contacts, context } = setup();
    const row = contacts.insert({ ...input, photo: new Uint8Array([9]) });
    undo.track("Fotoğraf silindi", () =>
      contacts.update(row.id, 1, { photo: null })
    );
    undo.undo();
    expect(contacts.require(row.id).photo).toEqual(new Uint8Array([9]));
    expect(context.journal.read().at(-1)?.reason).toBe(
      "Geri alındı: Fotoğraf silindi"
    );
  });

  test("a soft delete is taken back by a restore and a restore by a soft delete", () => {
    const { undo, contacts } = setup();
    const row = contacts.insert(input);
    undo.track("Silindi", () => contacts.remove(row.id, 1));
    undo.undo();
    expect(contacts.require(row.id)).toMatchObject({
      version: 3,
      deleted_at: null,
    });
    contacts.remove(row.id, 3);
    undo.track("Geri getirildi", () => contacts.restore(row.id, 4));
    undo.undo();
    expect(contacts.get(row.id)).toBeUndefined();
  });

  test("one step holds every write of the action; a nested track belongs to the outer step", () => {
    const { undo, contacts } = setup();
    const [a, b] = undo.track("İki kart", () => {
      const first = contacts.insert(input);
      const second = undo.track("iç", () =>
        contacts.insert({ ...input, code: "C2", code_key: "C2" })
      );
      contacts.update(first.id, 1, { name: "Ali" });
      return [first, second];
    });
    expect(undo.steps().map((step) => step.label)).toEqual(["İki kart"]);
    undo.undo();
    expect(contacts.get(a?.id as string)).toBeUndefined();
    expect(contacts.get(b?.id as string)).toBeUndefined();
    expect(contacts.require(a?.id as string, { deleted: true }).name).toBe(
      "Ayşe Işık"
    );
  });

  test("someone else's change since stops the undo with VERSION_CONFLICT; nothing is written and the step goes", () => {
    const { undo, contacts, context } = setup();
    const row = contacts.insert(input);
    undo.track("Ad", () => contacts.update(row.id, 1, { name: "Ali" }));
    contacts.update(row.id, 2, { name: "Veli" });
    const entries = context.journal.read().length;
    expect(codeOf(() => undo.undo())).toBe("VERSION_CONFLICT");
    expect(context.journal.read()).toHaveLength(entries);
    expect(contacts.require(row.id).name).toBe("Veli");
    expect(undo.steps()).toEqual([]);
  });

  test("a step that fails halfway leaves nothing of itself behind", () => {
    const { undo, contacts } = setup();
    const a = contacts.insert(input);
    const b = contacts.insert({ ...input, code: "C2", code_key: "C2" });
    undo.track("İki ad", () => {
      contacts.update(a.id, 1, { name: "A2" });
      contacts.update(b.id, 1, { name: "B2" });
    });
    // The older write of the step now conflicts; the newer one was taken back first.
    contacts.update(a.id, 2, { name: "A3" });
    expect(codeOf(() => undo.undo())).toBe("VERSION_CONFLICT");
    expect(contacts.require(b.id)).toMatchObject({ name: "B2", version: 2 });
  });

  test("a ledger row, a purge and a final document cannot be taken back; audit events stay", () => {
    const { undo, contacts, context } = setup();
    const movements = createStore<{ id: string }>(context, MOVEMENT);
    const documents = createStore<{ id: string }>(context, DOCUMENT);
    const row = contacts.insert(input);
    undo.track("Hareket", () =>
      movements.insert({ contact_id: row.id, amount: 100 })
    );
    expect(codeOf(() => undo.undo())).toBe("UNDO_NOT_POSSIBLE");
    undo.track("İmha", () =>
      context.journal.append({
        table: "cari_contact",
        rowId: row.id,
        op: "purge",
        version: null,
        changes: {},
      })
    );
    expect(codeOf(() => undo.undo())).toBe("UNDO_NOT_POSSIBLE");
    const draft = documents.insert({ number: null });
    undo.track("Kesinleşti", () =>
      documents.update(draft.id, 1, {
        finalized_at: "2026-11-12T09:00:00.000Z",
      })
    );
    expect(codeOf(() => undo.undo())).toBe("DOCUMENT_FINAL");
    undo.track("Görüntülendi ve düzenlendi", () => {
      context.journal.event({
        type: "view",
        table: "cari_contact",
        rowId: row.id,
      });
      contacts.update(row.id, 1, { name: "Ali" });
    });
    undo.undo();
    expect(contacts.require(row.id).name).toBe("Ayşe Işık");
    expect(
      context.journal.read().filter((entry) => entry.op === "event")
    ).toHaveLength(1);
  });

  test("a local column goes back without moving the version; a bond column is cleared under the lock", () => {
    const { undo, contacts, context } = setup();
    const movements = createStore<{ id: string }>(context, MOVEMENT);
    const row = contacts.insert(input);
    contacts.setLocal(row.id, { queue_id: 1, pin_hash: "eski" });
    undo.track("Yerel", () =>
      contacts.setLocal(row.id, { queue_id: 2, pin_hash: "yeni" })
    );
    undo.undo();
    expect(contacts.require(row.id)).toMatchObject({
      version: 1,
      queue_id: 1,
      pin_hash: "eski",
    });
    const movement = movements.insert({ contact_id: row.id, amount: 100 });
    const reversal = movements.insert({ contact_id: row.id, amount: -100 });
    undo.track("Ters kayıt bağı", () =>
      movements.link(movement.id, "reversed_by", reversal.id)
    );
    undo.undo();
    expect(movements.require(movement.id)).toMatchObject({
      reversed_by: null,
      version: 3,
    });
    undo.track("Bağ", () =>
      movements.link(movement.id, "reversed_by", reversal.id)
    );
    movements.link(movement.id, "reversed_by", null);
    expect(codeOf(() => undo.undo())).toBe("VERSION_CONFLICT");
  });

  test("a registry works as tables; an undeclared table, an empty label, async work and a bad limit are refused", async () => {
    const { context, contacts } = setup();
    const undo = createUndoStack(context, {
      tables: createTableRegistry(CONTACT),
      limit: 2,
    });
    const row = undo.track("1", () => contacts.insert(input));
    undo.track("2", () => contacts.update(row.id, 1, { name: "B" }));
    undo.track("3", () => contacts.update(row.id, 2, { name: "C" }));
    expect(undo.track("boş", () => 7)).toBe(7);
    expect(undo.steps().map((step) => step.label)).toEqual(["2", "3"]);
    undo.clear();
    expect(undo.steps()).toEqual([]);
    const movements = createStore<{ id: string }>(context, MOVEMENT);
    undo.track("hareket", () =>
      movements.insert({ contact_id: row.id, amount: 1 })
    );
    expect(() => undo.undo()).toThrow(
      "createUndoStack: cari_movement is written but not declared in tables"
    );
    const listed = createUndoStack(context, { tables: [CONTACT] });
    listed.track("hareket", () =>
      movements.insert({ contact_id: row.id, amount: 1 })
    );
    expect(() => listed.undo()).toThrow("not declared");
    expect(() => undo.track(" ", () => 1)).toThrow("name the action");
    const before = context.journal.lastSeq();
    expect(() =>
      undo.track("async", () => {
        contacts.update(row.id, 3, { name: "D" });
        return Promise.resolve(1);
      })
    ).toThrow("synchronously");
    // The synchronous part was rolled back with it.
    expect(context.journal.lastSeq()).toBe(before);
    expect(contacts.require(row.id).name).toBe("C");
    expect(() => createUndoStack(context, { tables: [], limit: 0 })).toThrow(
      "limit"
    );
    await Promise.resolve();
  });
});

describe("createUndoStack: registries, audit-only steps and vanished rows", () => {
  test("should take a step back through a registry's declaration", () => {
    const { context, contacts } = setup();
    const undo = createUndoStack(context, {
      tables: createTableRegistry(CONTACT),
    });
    const row = contacts.insert(input);
    undo.track("Ad", () => contacts.update(row.id, 1, { name: "Ali" }));
    expect(undo.undo()?.label).toBe("Ad");
    expect(contacts.require(row.id)).toMatchObject({
      name: "Ayşe Işık",
      version: 3,
    });
  });

  test("should take back a step of audit events alone without writing anything", () => {
    const { context, contacts, undo } = setup();
    const row = contacts.insert(input);
    undo.track("Görüntülendi", () =>
      context.journal.event({
        type: "view",
        table: "cari_contact",
        rowId: row.id,
      })
    );
    const before = context.journal.lastSeq();
    expect(undo.undo()?.label).toBe("Görüntülendi");
    expect(context.journal.lastSeq()).toBe(before);
    expect(undo.peek()).toBeNull();
  });

  test("should answer NOT_FOUND for a row that is gone from the file, and forget the older steps", () => {
    const { db, contacts, undo } = setup();
    undo.track("Eklendi", () => contacts.insert(input));
    undo.track("İkinci", () =>
      contacts.insert({ ...input, code: "C2", code_key: "C2" })
    );
    db.exec("DELETE FROM cari_contact");
    expect(codeOf(() => undo.undo())).toBe("NOT_FOUND");
    expect(undo.steps()).toEqual([]);
    expect(undo.undo()).toBeNull();
  });

  describe("a step that also wrote a content table", () => {
    const LOOK = defineTable({
      name: "belge_look",
      prefix: "belge_",
      class: "content",
      columns: { hash: { type: "hash" }, css: { type: "text" } },
    });
    const withLook = () => {
      const opened = openContractDb();
      const undo = createUndoStack(opened.context, {
        tables: [CONTACT, MOVEMENT, DOCUMENT, LOOK],
      });
      const { journal } = opened.context;
      return {
        ...opened,
        undo,
        contacts: createStore<Contact>(opened.context, CONTACT),
        /** A file's first kept print: its look goes in with it. */
        writeLook: () =>
          journal.append({
            table: LOOK.name,
            rowId: "a".repeat(64),
            op: "insert",
            version: null,
            changes: { css: [null, "p {}"] },
          }),
      };
    };

    test("should take the other rows back and leave the content", () => {
      const { undo, contacts, context, writeLook } = withLook();
      const row = undo.track("Basıldı", () => {
        writeLook();
        return contacts.insert(input);
      });
      const before = context.journal.lastSeq();
      expect(undo.undo()?.label).toBe("Basıldı");
      expect(contacts.get(row.id)).toBeUndefined();
      expect(context.journal.lastSeq()).toBe(before + 1);
    });

    test("should still say why a step cannot be taken back", () => {
      const { undo, contacts, writeLook, context } = withLook();
      const movements = createStore(context, MOVEMENT);
      const row = contacts.insert(input);
      undo.track("Tahsilat", () => {
        writeLook();
        movements.insert({ contact_id: row.id, amount: 100 });
      });
      expect(codeOf(() => undo.undo())).toBe("UNDO_NOT_POSSIBLE");
    });
  });
});
