import { describe, expect, test } from "vitest";

import {
  applyImportProfile,
  checkImportProfile,
  pickImportProfile,
  profileReadOptions,
  toImportProfile,
} from "../../lib/index";
import type { ImportField, ImportProfileSettings } from "../../lib/index";

// A bank statement import: three fields, two of them required.
const FIELDS: ImportField[] = [
  { key: "date", label: "Tarih", type: "date", required: true, aliases: [] },
  {
    key: "amount",
    label: "Tutar",
    type: "money",
    required: true,
    aliases: ["meblağ"],
  },
  {
    key: "text",
    label: "Açıklama",
    type: "text",
    required: false,
    aliases: [],
  },
];

const ZIRAAT: ImportProfileSettings = {
  format: "sheet",
  sheet: "Hareketler",
  headerRow: 1,
  delimiter: null,
  fixedWidth: null,
  mapping: { date: "islem tarihi", amount: "islem tutari", text: null },
};

describe("import profiles (catalog §6 data row, kayıtlı biçim profili)", () => {
  test("a finished wizard becomes settings kept by header names; a layout makes it fixed-width", () => {
    expect(
      toImportProfile({
        sheet: "Hareketler",
        headerRow: 1,
        mapping: { date: 0, amount: 2, text: null },
        headers: ["İşlem Tarihi", "Açıklama", "İşlem Tutarı"],
      })
    ).toEqual(ZIRAAT);
    const layout = { columns: [{ start: 0, width: 10, name: "Tarih" }] };
    expect(
      toImportProfile({
        fixedWidth: layout,
        mapping: { date: 0 },
        headers: ["Tarih"],
      })
    ).toEqual({
      format: "fixed-width",
      sheet: null,
      headerRow: null,
      delimiter: null,
      fixedWidth: layout,
      mapping: { date: "tarih" },
    });
    expect(profileReadOptions(ZIRAAT)).toEqual({});
    expect(
      profileReadOptions({
        ...ZIRAAT,
        delimiter: ";",
        format: "fixed-width",
        fixedWidth: layout,
      })
    ).toEqual({ delimiter: ";", fixedWidth: layout });
  });

  test("applying a profile finds its sheet, its header row and its columns where they moved", () => {
    const sheets = [
      { name: "Özet", sample: [["Toplam"]] },
      {
        name: "Hareketler",
        sample: [
          ["Ziraat Bankası"],
          ["Açıklama", "İşlem Tutarı", "İşlem Tarihi"],
          ["Kira", "-1500,00", "01.11.2026"],
        ],
      },
    ];
    expect(applyImportProfile(ZIRAAT, sheets, FIELDS)).toEqual({
      sheetIndex: 1,
      headerRow: 1,
      mapping: { date: 2, amount: 1, text: null },
      missing: [],
    });
    // Another file: no sheet of that name, the header found again, a required column missing.
    const other = applyImportProfile(
      { ...ZIRAAT, headerRow: null },
      [
        {
          name: "Sayfa1",
          sample: [
            ["İşlem Tarihi", "Not"],
            ["01.11.2026", "x"],
          ],
        },
      ],
      FIELDS
    );
    expect(other).toEqual({
      sheetIndex: 0,
      headerRow: 0,
      mapping: { date: 0, amount: null, text: null },
      missing: ["Tutar"],
    });
    // A field the profile never mapped is suggested anew; an empty file maps nothing.
    expect(
      applyImportProfile(
        {
          ...ZIRAAT,
          sheet: null,
          headerRow: null,
          mapping: { date: "islem tarihi" },
        },
        [{ name: "x", sample: [["İşlem Tarihi", "Tutar", "Açıklama"]] }],
        FIELDS
      ).mapping
    ).toEqual({ date: 0, amount: 1, text: 2 });
    expect(applyImportProfile(ZIRAAT, [], FIELDS).missing).toEqual([
      "Tarih",
      "Tutar",
    ]);
  });

  test("the profile that fits a file best is picked; none when no profile finds a header", () => {
    const garanti = {
      id: "g",
      settings: {
        ...ZIRAAT,
        sheet: null,
        headerRow: 0,
        mapping: { date: "tarih", amount: "tutar", text: "aciklama" },
      },
    };
    const ziraat = { id: "z", settings: ZIRAAT };
    const empty = { id: "e", settings: { ...ZIRAAT, mapping: { date: null } } };
    const sheets = [
      {
        name: "Hareketler",
        sample: [["Ziraat"], ["İşlem Tarihi", "İşlem Tutarı", "Açıklama"]],
      },
    ];
    expect(
      pickImportProfile([empty, garanti, ziraat], sheets, FIELDS)?.id
    ).toBe("z");
    expect(
      pickImportProfile(
        [ziraat, garanti],
        [{ name: "x", sample: [["Tarih", "Tutar", "Açıklama"]] }],
        FIELDS
      )?.id
    ).toBe("g");
    // Two that find as many: the one that wants fewer headers it does not find.
    const wide = {
      id: "w",
      settings: {
        ...garanti.settings,
        mapping: { ...garanti.settings.mapping, x: "yok" },
      },
    };
    expect(
      pickImportProfile(
        [wide, garanti],
        [{ name: "x", sample: [["Tarih", "Tutar", "Açıklama"]] }],
        FIELDS
      )?.id
    ).toBe("g");
    expect(
      pickImportProfile([ziraat], [{ name: "x", sample: [["Kod"]] }], FIELDS)
    ).toBeNull();
    expect(pickImportProfile([garanti], [], FIELDS)).toBeNull();
  });

  test("broken settings are refused naming the field", () => {
    const layout = { columns: [{ start: 0, width: 1 }] };
    const broken: [unknown, string][] = [
      [null, "settings"],
      [{ ...ZIRAAT, format: "pdf" }, "format"],
      [{ ...ZIRAAT, sheet: 1 }, "sheet"],
      [{ ...ZIRAAT, headerRow: -1 }, "headerRow"],
      [{ ...ZIRAAT, headerRow: 1.5 }, "headerRow"],
      [{ ...ZIRAAT, delimiter: ":" }, "delimiter"],
      [{ ...ZIRAAT, fixedWidth: layout }, "fixedWidth"],
      [{ ...ZIRAAT, format: "fixed-width" }, "fixedWidth"],
      [{ ...ZIRAAT, mapping: null }, "mapping"],
      [{ ...ZIRAAT, mapping: { date: 1 } }, "mapping"],
      ["ziraat", "settings"],
      [{ ...ZIRAAT, mapping: "x" }, "mapping"],
      [
        {
          ...ZIRAAT,
          format: "fixed-width",
          fixedWidth: { columns: [{ start: 0, width: 0 }] },
        },
        "fixedWidth",
      ],
      [{ ...ZIRAAT, keyFields: "date" }, "keyFields"],
      [{ ...ZIRAAT, keyFields: [] }, "keyFields"],
      [{ ...ZIRAAT, keyFields: [1] }, "keyFields"],
      [{ ...ZIRAAT, keyFields: ["missing"] }, "keyFields"],
      [{ ...ZIRAAT, keyFields: ["text"] }, "keyFields"],
      [{ ...ZIRAAT, keyFields: ["date", "date"] }, "keyFields"],
    ];
    for (const [settings, field] of broken)
      expect(() =>
        checkImportProfile(settings as ImportProfileSettings)
      ).toThrow(`import profile: ${field} is not valid`);
    const copy = checkImportProfile(ZIRAAT);
    expect(copy).toEqual(ZIRAAT);
    expect(copy.mapping).not.toBe(ZIRAAT.mapping);
  });

  test("key fields are checked, copied and kept null; a wizard's key fields reach the settings", () => {
    const keyed = checkImportProfile({
      ...ZIRAAT,
      keyFields: ["date", "amount"],
    });
    expect(keyed.keyFields).toEqual(["date", "amount"]);
    expect(
      checkImportProfile({ ...ZIRAAT, keyFields: null }).keyFields
    ).toBeNull();
    expect("keyFields" in checkImportProfile(ZIRAAT)).toBe(false);
    const source = ["date"];
    const copied = checkImportProfile({ ...ZIRAAT, keyFields: source });
    expect(copied.keyFields).not.toBe(source);
    expect(
      toImportProfile({
        mapping: { date: 0, amount: 1 },
        headers: ["Tarih", "Tutar"],
        keyFields: ["date"],
      })
    ).toEqual({
      format: "sheet",
      sheet: null,
      headerRow: null,
      delimiter: null,
      fixedWidth: null,
      mapping: { date: "tarih", amount: "tutar" },
      keyFields: ["date"],
    });
  });
});
