import { describe, expect, test } from "vitest";

import { compareLedgerRows, defineTable, mergeRows } from "../../lib/index";
import type { Row } from "../../lib/index";

const CONTACT = defineTable({
  name: "cari_contact",
  prefix: "cari_",
  class: "main",
  columns: {
    name: { type: "text" },
    phone: { type: "text", nullable: true },
    photo: { type: "blob", nullable: true },
    queue_id: { type: "integer", nullable: true, local: true },
  },
  search: ["name"],
});

const MOVEMENT = defineTable({
  name: "cari_movement",
  prefix: "cari_",
  class: "ledger",
  columns: {
    amount: { type: "integer", scale: "kurus" },
    reversed_by: { type: "id", nullable: true, link: true },
    queue_id: { type: "integer", nullable: true, local: true },
  },
});

const ID = "0193a3c4-7e21-7a3b-9c4d-2f1e0b9a8c71";
const A = "0193a3c4-7e21-7a3b-9c4d-00000000000a";
const B = "0193a3c4-7e21-7a3b-9c4d-00000000000b";

const contact = (fields: Record<string, unknown> = {}): Row => ({
  id: ID,
  version: 3,
  created_at: "2026-11-01T00:00:00.000Z",
  updated_at: "2026-11-10T00:00:00.000Z",
  deleted_at: null,
  name: "Ada",
  phone: "05320000000",
  photo: null,
  queue_id: null,
  search: "ada",
  ...fields,
});

const AT = "2026-11-12T00:00:00.000Z";

/** The row without one column, as a node whose schema lacks it would send it. */
const without = (row: Row, column: string): Row =>
  Object.fromEntries(Object.entries(row).filter(([key]) => key !== column));

describe("mergeRows", () => {
  test("should refuse a table whose rows never change and two different records", () => {
    expect(() =>
      mergeRows({
        table: MOVEMENT,
        base: null,
        local: { row: contact(), node: A },
        incoming: { row: contact(), node: B },
        mergedAt: AT,
      })
    ).toThrow(
      "mergeRows: cari_movement is not a table whose rows change (use compareLedgerRows)"
    );
    expect(() =>
      mergeRows({
        table: CONTACT,
        base: null,
        local: { row: contact(), node: A },
        incoming: { row: contact({ id: B }), node: B },
        mergedAt: AT,
      })
    ).toThrow("mergeRows: the two rows are not the same record");
  });

  test("should find nothing to do when the compared columns agree (missing equals NULL; bytes by content)", () => {
    const local = contact({
      phone: null,
      photo: new Uint8Array([1, 2]),
      queue_id: 7,
    });
    const incoming = without(
      contact({
        photo: new Uint8Array([1, 2]),
        version: 9,
        updated_at: AT,
        search: "other",
      }),
      "phone"
    );
    expect(
      mergeRows({
        table: CONTACT,
        base: null,
        local: { row: local, node: A },
        incoming: { row: incoming, node: B },
        mergedAt: AT,
      })
    ).toEqual({ outcome: "same", row: local, conflicts: [] });
    for (const photo of [new Uint8Array([1]), new Uint8Array([1, 3])])
      expect(
        mergeRows({
          table: CONTACT,
          base: null,
          local: { row: local, node: A },
          incoming: { row: { ...incoming, phone: null, photo }, node: B },
          mergedAt: AT,
        }).conflicts.map((conflict) => conflict.field)
      ).toEqual(["photo"]);
  });

  test("should take the incoming row when only it changed, keeping this node's local columns", () => {
    const base = contact();
    const result = mergeRows({
      table: CONTACT,
      base,
      local: { row: contact({ queue_id: 4 }), node: A },
      incoming: {
        row: contact({ name: "Ada Işık", version: 4, queue_id: 9 }),
        node: B,
      },
      mergedAt: AT,
    });
    expect(result).toEqual({
      outcome: "incoming",
      row: contact({ name: "Ada Işık", version: 4, queue_id: 4 }),
      conflicts: [],
    });
    const withoutLocal = without(contact(), "queue_id");
    const missingLocal = mergeRows({
      table: CONTACT,
      base,
      local: { row: withoutLocal, node: A },
      incoming: { row: contact({ name: "B" }), node: B },
      mergedAt: AT,
    });
    expect(missingLocal.row.queue_id).toBeNull();
  });

  test("should keep this row when only it changed", () => {
    const local = contact({ phone: "1" });
    expect(
      mergeRows({
        table: CONTACT,
        base: contact(),
        local: { row: local, node: A },
        incoming: { row: contact(), node: B },
        mergedAt: AT,
      })
    ).toEqual({ outcome: "local", row: local, conflicts: [] });
  });

  test("should merge fields changed on each side and give a field both changed to the later write", () => {
    const base = contact();
    const result = mergeRows({
      table: CONTACT,
      base,
      local: {
        row: contact({
          name: "Ada L",
          phone: "1",
          updated_at: "2026-11-11T00:00:00.000Z",
        }),
        node: A,
      },
      incoming: {
        row: contact({
          name: "Ada I",
          photo: new Uint8Array([9]),
          version: 5,
          updated_at: "2026-11-11T05:00:00.000Z",
        }),
        node: B,
      },
      mergedAt: AT,
    });
    expect(result.outcome).toBe("merged");
    expect(result.row).toMatchObject({
      name: "Ada I",
      phone: "1",
      photo: new Uint8Array([9]),
      version: 6,
      updated_at: AT,
      deleted_at: null,
    });
    expect(result.conflicts).toEqual([
      { field: "name", kept: "Ada I", lost: "Ada L", keptNode: B, lostNode: A },
    ]);
  });

  test("should break a tie on the same instant by the larger node id, and without a base conflict on every difference", () => {
    const local = contact({ name: "L", phone: "1" });
    const incoming = contact({ name: "I", phone: null });
    const byNode = mergeRows({
      table: CONTACT,
      base: null,
      local: { row: local, node: B },
      incoming: { row: incoming, node: A },
      mergedAt: AT,
    });
    expect(byNode.row).toMatchObject({ name: "L", phone: "1", version: 4 });
    expect(byNode.conflicts).toEqual([
      { field: "name", kept: "L", lost: "I", keptNode: B, lostNode: A },
      { field: "phone", kept: "1", lost: null, keptNode: B, lostNode: A },
    ]);
    // Rows without updated_at compare as equal instants.
    const localBare = without(local, "updated_at");
    const incomingBare = without(incoming, "updated_at");
    const bare = mergeRows({
      table: CONTACT,
      base: null,
      local: { row: localBare, node: A },
      incoming: { row: incomingBare, node: B },
      mergedAt: AT,
    });
    expect(bare.row.name).toBe("I");
  });

  test("should let a soft delete win over a change, and keep the earlier of two deletes", () => {
    const base = contact();
    const deleted = "2026-11-11T00:00:00.000Z";
    const localDeletes = mergeRows({
      table: CONTACT,
      base,
      local: { row: contact({ deleted_at: deleted }), node: A },
      incoming: { row: contact({ name: "Yeni" }), node: B },
      mergedAt: AT,
    });
    expect(localDeletes.row).toMatchObject({
      deleted_at: deleted,
      name: "Yeni",
    });
    expect(localDeletes.conflicts).toEqual([
      {
        field: "deleted_at",
        kept: deleted,
        lost: null,
        keptNode: A,
        lostNode: B,
      },
    ]);
    const incomingDeletes = mergeRows({
      table: CONTACT,
      base,
      local: { row: contact({ name: "Yeni" }), node: A },
      incoming: { row: contact({ deleted_at: deleted }), node: B },
      mergedAt: AT,
    });
    expect(incomingDeletes.conflicts).toEqual([
      {
        field: "deleted_at",
        kept: deleted,
        lost: null,
        keptNode: B,
        lostNode: A,
      },
    ]);
    const earlier = "2026-11-10T12:00:00.000Z";
    for (const [mine, theirs] of [
      [earlier, deleted],
      [deleted, earlier],
    ]) {
      const both = mergeRows({
        table: CONTACT,
        base,
        local: { row: contact({ deleted_at: mine, name: "x" }), node: A },
        incoming: { row: contact({ deleted_at: theirs, phone: "y" }), node: B },
        mergedAt: AT,
      });
      expect(both.row.deleted_at).toBe(earlier);
      expect(both.conflicts).toEqual([]);
    }
  });

  test("should merge a draft document like a main row", () => {
    const DRAFT = defineTable({
      name: "cari_document",
      prefix: "cari_",
      class: "document",
      columns: {
        number: { type: "text", nullable: true },
        note: { type: "text" },
      },
      final: "number",
    });
    const result = mergeRows({
      table: DRAFT,
      base: null,
      local: { row: { id: ID, version: 1, note: "a", number: null }, node: A },
      incoming: {
        row: { id: ID, version: 2, note: "b", number: null },
        node: B,
      },
      mergedAt: AT,
    });
    expect(result.row).toMatchObject({
      note: "b",
      version: 3,
      deleted_at: null,
    });
  });
});

describe("compareLedgerRows", () => {
  const movement = (fields: Record<string, unknown> = {}): Row => ({
    id: ID,
    version: 1,
    created_at: "2026-11-01T00:00:00.000Z",
    updated_at: "2026-11-01T00:00:00.000Z",
    deleted_at: null,
    amount: -1500,
    reversed_by: null,
    queue_id: null,
    ...fields,
  });

  test("should find the same row, whatever its local columns", () => {
    expect(
      compareLedgerRows(
        MOVEMENT,
        { row: movement({ queue_id: 3 }), node: A },
        { row: movement({ version: 2 }), node: B }
      )
    ).toEqual({ outcome: "same" });
  });

  test("should name the content that differs", () => {
    expect(
      compareLedgerRows(
        MOVEMENT,
        { row: movement(), node: A },
        {
          row: movement({ amount: 1, created_at: "2026-11-02T00:00:00.000Z" }),
          node: B,
        }
      )
    ).toEqual({ outcome: "differs", fields: ["amount", "created_at"] });
  });

  test("should take a bond only one side wrote, a write on this side when it is the incoming one", () => {
    const later = "2026-11-05T00:00:00.000Z";
    expect(
      compareLedgerRows(
        MOVEMENT,
        { row: movement(), node: A },
        {
          row: movement({ reversed_by: B, version: 2, updated_at: later }),
          node: B,
        }
      )
    ).toEqual({
      outcome: "links",
      row: movement({ reversed_by: B, version: 2, updated_at: later }),
      conflicts: [],
    });
    // This side wrote it: nothing changes here, the version stays.
    expect(
      compareLedgerRows(
        MOVEMENT,
        {
          row: movement({ reversed_by: A, version: 2, updated_at: later }),
          node: A,
        },
        { row: movement(), node: B }
      )
    ).toEqual({
      outcome: "links",
      row: movement({ reversed_by: A, version: 2, updated_at: later }),
      conflicts: [],
    });
  });

  test("should give two different bonds to the later write and return a conflict", () => {
    const early = "2026-11-02T00:00:00.000Z";
    const late = "2026-11-03T00:00:00.000Z";
    const local = movement({ reversed_by: A, version: 2, updated_at: early });
    const incoming = movement({ reversed_by: B, version: 2, updated_at: late });
    expect(
      compareLedgerRows(
        MOVEMENT,
        { row: local, node: A },
        { row: incoming, node: B }
      )
    ).toEqual({
      outcome: "links",
      row: movement({ reversed_by: B, version: 3, updated_at: late }),
      conflicts: [
        { field: "reversed_by", kept: B, lost: A, keptNode: B, lostNode: A },
      ],
    });
    expect(
      compareLedgerRows(
        MOVEMENT,
        { row: incoming, node: B },
        { row: local, node: A }
      )
    ).toEqual({
      outcome: "links",
      row: movement({ reversed_by: B, version: 2, updated_at: late }),
      conflicts: [
        { field: "reversed_by", kept: B, lost: A, keptNode: B, lostNode: A },
      ],
    });
  });
});
