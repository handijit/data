import { describe, expect, test } from "vitest";

import { DATA_TEXTS } from "../../lib/index";

describe("DATA_TEXTS", () => {
  test("should fill the sentences that take a value", () => {
    expect(DATA_TEXTS.backup.extraFolderFailed("disk yok")).toBe(
      "Son yedeğin ikinci kopyası klasöre yazılamadı (disk yok). Disk takılı mı, yer var mı bakın ya da başka bir klasör seçin."
    );
    expect(DATA_TEXTS.backup.wrongProgram("Oto Servis")).toBe(
      "Bu yedek “Oto Servis” programına ait; bu programda açılamaz."
    );
    expect(DATA_TEXTS.sheet.tooLarge(50, 100_000)).toBe(
      "Dosya çok büyük. En fazla 50 MB ve 100.000 satır içe aktarılabilir; dosyayı bölüp yeniden deneyin."
    );
    expect(DATA_TEXTS.importer.hasErrors(3)).toBe(
      "3 satırda hata var; düzeltip yeniden deneyin."
    );
  });

  test("should keep every other sentence a non-empty text", () => {
    for (const group of Object.values(DATA_TEXTS))
      for (const text of Object.values(group))
        if (typeof text !== "function") expect(text).not.toBe("");
  });
});
