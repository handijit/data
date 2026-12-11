import { describe, expect, test } from "vitest";

import { newId } from "../../lib/index";
import {
  createCompanyStore,
  initCompany,
  readCompany,
  updateCompany,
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
});
