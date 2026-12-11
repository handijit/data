import { describe, expect, test } from "vitest";

import { DataError } from "../../lib/index";
import type { ImportProfileSettings } from "../../lib/index";
import { createImportProfiles, createStore } from "../../lib/sqlite";
import { openContractDb } from "../support/contract-db";

const SETTINGS: ImportProfileSettings = {
  format: "sheet",
  sheet: null,
  headerRow: 0,
  delimiter: ";",
  fixedWidth: null,
  mapping: { date: "tarih", amount: "tutar" },
};

const codeOf = (work: () => unknown): unknown => {
  try {
    work();
  } catch (error) {
    return error instanceof DataError ? error.code : error;
  }
  return undefined;
};

describe("createImportProfiles (data_import_profile)", () => {
  test("saves, lists by Turkish name per kind, renames and re-maps under the lock, removes", () => {
    const { context, db } = openContractDb();
    const profiles = createImportProfiles(context);
    const ziraat = profiles.save({
      kind: "banka-ekstre",
      name: "  Ziraat  ",
      settings: SETTINGS,
    });
    expect(ziraat).toMatchObject({
      version: 1,
      kind: "banka-ekstre",
      name: "Ziraat",
      settings: SETTINGS,
    });
    expect(ziraat.createdAt).toBe(ziraat.updatedAt);
    profiles.save({ kind: "banka-ekstre", name: "Çiftçi", settings: SETTINGS });
    profiles.save({ kind: "banka-ekstre", name: "Akbank", settings: SETTINGS });
    profiles.save({ kind: "urun", name: "Ziraat", settings: SETTINGS });
    expect(profiles.list("banka-ekstre").map((each) => each.name)).toEqual([
      "Akbank",
      "Çiftçi",
      "Ziraat",
    ]);
    const renamed = profiles.update(ziraat.id, 1, {
      name: "Ziraat TL",
      settings: { ...SETTINGS, delimiter: null },
    });
    expect(renamed).toMatchObject({
      version: 2,
      name: "Ziraat TL",
      settings: { delimiter: null },
    });
    expect(profiles.update(ziraat.id, 2, {}).version).toBe(2);
    expect(profiles.get(ziraat.id)?.name).toBe("Ziraat TL");
    expect(codeOf(() => profiles.update(ziraat.id, 1, { name: "X" }))).toBe(
      "VERSION_CONFLICT"
    );
    profiles.remove(ziraat.id, 2);
    expect(profiles.get(ziraat.id)).toBeUndefined();
    expect(profiles.list("banka-ekstre")).toHaveLength(2);
    // An ordinary record: journaled and kept as JSON text.
    expect(
      context.journal.read({ table: "data_import_profile" }).map((e) => e.op)
    ).toContain("delete");
    const raw = db
      .prepare("SELECT settings FROM data_import_profile WHERE id = ?")
      .get(ziraat.id) as { settings: string };
    expect(JSON.parse(raw.settings)).toEqual({ ...SETTINGS, delimiter: null });
  });

  test("a name is free once per kind among live formats, whatever its case; a deleted one frees it", () => {
    const { context } = openContractDb();
    const profiles = createImportProfiles(context);
    const first = profiles.save({
      kind: "banka-ekstre",
      name: "Işık Bank",
      settings: SETTINGS,
    });
    let caught: unknown;
    try {
      profiles.save({
        kind: "banka-ekstre",
        name: "ışık bank",
        settings: SETTINGS,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      code: "PROFILE_NAME_TAKEN",
      message: context.texts.profileNameTaken,
      fields: [{ field: "name", message: context.texts.profileNameTaken }],
    });
    const second = profiles.save({
      kind: "banka-ekstre",
      name: "Diğer",
      settings: SETTINGS,
    });
    expect(
      codeOf(() => profiles.update(second.id, 1, { name: "IŞIK BANK" }))
    ).toBe("PROFILE_NAME_TAKEN");
    // Its own name, written again, is not a clash.
    expect(profiles.update(first.id, 1, { name: "Işık  Bank" }).version).toBe(
      2
    );
    profiles.remove(first.id, 2);
    expect(
      profiles.save({
        kind: "banka-ekstre",
        name: "Işık Bank",
        settings: SETTINGS,
      }).version
    ).toBe(1);
  });

  test("an empty kind or name and broken settings are refused before anything is written", () => {
    const { context } = openContractDb();
    const profiles = createImportProfiles(context);
    expect(() =>
      profiles.save({ kind: " ", name: "A", settings: SETTINGS })
    ).toThrow("name the import kind");
    expect(() =>
      profiles.save({ kind: "x", name: " ", settings: SETTINGS })
    ).toThrow("name the format");
    expect(() =>
      profiles.save({
        kind: "x",
        name: "A",
        settings: {
          ...SETTINGS,
          format: "pdf",
        } as unknown as ImportProfileSettings,
      })
    ).toThrow("format is not valid");
    const saved = profiles.save({ kind: "x", name: "A", settings: SETTINGS });
    expect(() =>
      profiles.update(saved.id, 1, {
        settings: { ...SETTINGS, headerRow: -1 },
      })
    ).toThrow("headerRow is not valid");
    expect(codeOf(() => profiles.update("nope", 1, { name: "B" }))).toBe(
      "NOT_FOUND"
    );
    expect(
      createStore(context, {
        ...profilesTable(),
      }).count()
    ).toBe(1);
  });
});

/** The declaration, for counting rows straight from the table. */
import { DATA_TABLES } from "../../lib/index";
const profilesTable = () => DATA_TABLES.importProfile;

describe("setWatchedFolder and watched", () => {
  test("should tie a folder to a format as a local write, list the watched ones by folder and untie it", () => {
    const { context } = openContractDb();
    const profiles = createImportProfiles(context);
    const bank = profiles.save({
      kind: "banka",
      name: "Ziraat",
      settings: SETTINGS,
    });
    const stock = profiles.save({
      kind: "urun",
      name: "Liste",
      settings: SETTINGS,
    });
    profiles.save({ kind: "urun", name: "Boşta", settings: SETTINGS });
    expect(profiles.watched()).toEqual([]);
    const tied = profiles.setWatchedFolder(bank.id, "  /Users/a/Ekstre  ");
    expect(tied).toMatchObject({
      id: bank.id,
      version: 1,
      watchedFolder: "/Users/a/Ekstre",
      updatedAt: bank.updatedAt,
    });
    profiles.setWatchedFolder(stock.id, "/Users/a/Bekleyen");
    expect(profiles.watched().map((profile) => profile.name)).toEqual([
      "Liste",
      "Ziraat",
    ]);
    expect(profiles.setWatchedFolder(bank.id, null).watchedFolder).toBeNull();
    expect(profiles.watched().map((profile) => profile.id)).toEqual([stock.id]);
  });

  test("should refuse an empty folder and answer NOT_FOUND for a missing or removed format", () => {
    const { context } = openContractDb();
    const profiles = createImportProfiles(context);
    const bank = profiles.save({
      kind: "banka",
      name: "Ziraat",
      settings: SETTINGS,
    });
    for (const folder of ["", "   ", 7 as unknown as string])
      expect(() => profiles.setWatchedFolder(bank.id, folder)).toThrow(
        "import profile: name the watched folder"
      );
    profiles.remove(bank.id, 1);
    expect(codeOf(() => profiles.setWatchedFolder(bank.id, "/x"))).toBe(
      "NOT_FOUND"
    );
    expect(
      codeOf(() =>
        profiles.setWatchedFolder("0190f0c4-0000-7000-8000-000000000009", "/x")
      )
    ).toBe("NOT_FOUND");
  });
});
