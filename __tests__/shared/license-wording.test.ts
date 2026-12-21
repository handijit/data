import { describe, expect, test } from "vitest";

import { DATA_TEXTS } from "../../lib/shared/texts/data.texts";

describe("the texts' license wording", () => {
  test("should speak of a license key, never of a subscription, a trial or a purchase", () => {
    const words = JSON.stringify(DATA_TEXTS, (_key, value: unknown) =>
      typeof value === "function" ? String(value) : value
    );
    expect(words).not.toMatch(/abone|deneme sür|satın al/iu);
    expect(DATA_TEXTS.service.readOnly).toBe(
      "Lisans anahtarı geçerli değil: kayıtlarınızı görebilir, yedek alabilir ve dışa aktarabilirsiniz, ama yeni kayıt yazılamaz. Yazmak için Han Dijit ile görüşün."
    );
  });
});
