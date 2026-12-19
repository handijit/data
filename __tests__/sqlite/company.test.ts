import { describe, expect, test } from "vitest";

import { DATA_TEXTS, newId } from "../../lib/index";
import {
  COMPANY_LOGO_MAX_BYTES,
  createCompanyStore,
  initCompany,
  readCompany,
  readCompanyLogo,
  updateCompany,
  writeCompanyLogo,
} from "../../lib/sqlite";
import { codeOf, openShop } from "../support/sqlite-fixtures";

describe("company records", () => {
  test("should answer null before the file is set up", () => {
    expect(readCompany(openShop().context)).toBeNull();
  });

  test("should set the file up once with Istanbul time and TRY unless given", () => {
    const { context } = openShop();
    const id = newId();
    const company = initCompany(context, { id, name: "Merkez Ltd." });
    expect(company).toMatchObject({
      id,
      version: 1,
      name: "Merkez Ltd.",
      legal_name: null,
      time_zone: "Europe/Istanbul",
      base_currency: "TRY",
      deleted_at: null,
    });
    expect(readCompany(context)).toEqual(company);
    expect(() => initCompany(context, { id: newId(), name: "İkinci" })).toThrow(
      "initCompany: the file already has its company"
    );
    expect(context.journal.read()).toHaveLength(1);
  });

  test("should take a given time zone and details", () => {
    const { context } = openShop();
    expect(
      initCompany(context, {
        id: newId(),
        name: "Şube",
        time_zone: "Europe/Berlin",
        tax_number: "1234567890",
      })
    ).toMatchObject({ time_zone: "Europe/Berlin", tax_number: "1234567890" });
  });

  test.each(["", "   ", 5])("should refuse the name %j", (name) => {
    const { context } = openShop();
    expect(() =>
      initCompany(context, { id: newId(), name: name as string })
    ).toThrow("initCompany: name the company");
    expect(readCompany(context)).toBeNull();
  });

  test("should change the details under the optimistic lock", () => {
    const { context } = openShop();
    initCompany(context, { id: newId(), name: "Merkez" });
    const changed = updateCompany(
      context,
      1,
      { phone: "+902120000000" },
      { reason: "Yeni hat" }
    );
    expect(changed).toMatchObject({ version: 2, phone: "+902120000000" });
    expect(context.journal.read().at(-1)?.reason).toBe("Yeni hat");
    expect(updateCompany(context, 2, { email: "a@b.c" }).version).toBe(3);
    expect(codeOf(() => updateCompany(context, 2, { name: "X" }))).toBe(
      "VERSION_CONFLICT"
    );
    // The address's parts and a sole proprietor's names, as an e-invoice names them.
    expect(
      updateCompany(context, 3, {
        district: "Kadıköy",
        city: "İstanbul",
        postal_code: "34710",
        first_name: "Can",
        last_name: "Demir",
      })
    ).toMatchObject({
      version: 4,
      district: "Kadıköy",
      city: "İstanbul",
      postal_code: "34710",
      first_name: "Can",
      last_name: "Demir",
    });
  });

  test("should refuse to change a file without a company", () => {
    expect(() => updateCompany(openShop().context, 1, { name: "X" })).toThrow(
      "updateCompany: the file has no company yet (initCompany)"
    );
  });

  test("should give a store of data_company for a settings screen", () => {
    const { context } = openShop();
    const store = createCompanyStore(context);
    expect(store.table.name).toBe("data_company");
    expect(store.list()).toEqual([]);
  });

  describe("the logo", () => {
    const PNG = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
    ]);
    const JPEG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 9]);
    const WEBP = new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ");

    test("should keep the image a printout embeds, its type read from its bytes", () => {
      const { context } = openShop();
      initCompany(context, { id: newId(), name: "Merkez" });
      expect(readCompanyLogo(context)).toBeNull();
      expect(writeCompanyLogo(context, PNG)).toEqual({
        bytes: PNG,
        mime: "image/png",
      });
      expect(readCompanyLogo(context)).toEqual({
        bytes: PNG,
        mime: "image/png",
      });
      expect(writeCompanyLogo(context, JPEG)?.mime).toBe("image/jpeg");
      expect(readCompanyLogo(context)).toEqual({
        bytes: JPEG,
        mime: "image/jpeg",
      });
      expect(writeCompanyLogo(context, WEBP)?.mime).toBe("image/webp");
      expect(writeCompanyLogo(context, null)).toBeNull();
      expect(readCompanyLogo(context)).toBeNull();
      expect(writeCompanyLogo(context, null)).toBeNull();
    });

    // 2.4: an SVG logo, drawing only.
    test("should keep a drawing-only SVG, with its prolog, comments and own references", () => {
      const { context } = openShop();
      initCompany(context, { id: newId(), name: "Merkez" });
      for (const svg of [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
        '\uFEFF<?xml version="1.0"?>\n<!-- logo --><!DOCTYPE svg><svg><use href="#a"/></svg>',
        '<svg><image href="data:image/png;base64,AAAA"/></svg>',
      ]) {
        const bytes = new TextEncoder().encode(svg);
        expect(writeCompanyLogo(context, bytes)?.mime).toBe("image/svg+xml");
        expect(readCompanyLogo(context)?.mime).toBe("image/svg+xml");
      }
    });

    test("should refuse what is not a PNG, JPEG or WebP image, or too large", () => {
      const { context } = openShop();
      initCompany(context, { id: newId(), name: "Merkez" });
      for (const bytes of [
        new TextEncoder().encode("<svg><script>alert(1)</script></svg>"),
        new TextEncoder().encode('<svg onload="x()"></svg>'),
        new TextEncoder().encode(
          '<svg><image href="https://x.test/a.png"/></svg>'
        ),
        new TextEncoder().encode("<svg><foreignObject/></svg>"),
        new TextEncoder().encode("<html><svg></svg></html>"),
        new TextEncoder().encode("RIFF\0\0\0\0WAVEfmt "),
        Uint8Array.from([0xff, 0xd8, 0x00]),
        new Uint8Array(0),
      ])
        expect(() => writeCompanyLogo(context, bytes)).toThrow(
          expect.objectContaining({
            code: "INVALID",
            message: DATA_TEXTS.store.logoNotImage,
            fields: [{ field: "logo", message: DATA_TEXTS.store.logoNotImage }],
            details: { reason: "logoNotImage" },
          })
        );
      const large = new Uint8Array(COMPANY_LOGO_MAX_BYTES + 1);
      large.set(PNG);
      expect(() => writeCompanyLogo(context, large)).toThrow(
        expect.objectContaining({
          code: "INVALID",
          details: { reason: "logoTooLarge" },
        })
      );
      expect(readCompanyLogo(context)).toBeNull();
    });

    test("should need the company first", () => {
      expect(() => writeCompanyLogo(openShop().context, null)).toThrow(
        "writeCompanyLogo: the file has no company yet (initCompany)"
      );
    });
  });
});
