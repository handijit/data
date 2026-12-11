import { DATA_TABLES } from "@handijitcom/data";

import type { DataContext } from "./context";
import type { Store, WriteOptions } from "./store";
import { createStore } from "./store";

/** The company row (`data_company`, data contract §6.2). */
export type CompanyRow = {
  id: string;
  version: number;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  name: string;
  legal_name: string | null;
  tax_office: string | null;
  tax_number: string | null;
  address: string | null;
  phone: string | null;
  email: string | null;
  logo_document_id: string | null;
  time_zone: string;
  base_currency: "TRY";
};

/** What a company's details are made of; `name` is required on creation. */
export type CompanyInput = Partial<
  Pick<
    CompanyRow,
    | "name"
    | "legal_name"
    | "tax_office"
    | "tax_number"
    | "address"
    | "phone"
    | "email"
    | "logo_document_id"
    | "time_zone"
  >
>;

/** The store of `data_company`, for a settings screen that edits it like any record. */
export const createCompanyStore = (context: DataContext): Store<CompanyRow> =>
  createStore<CompanyRow>(context, DATA_TABLES.company);

const store = createCompanyStore;

/** The company this file is, or null in a file not set up yet. */
export const readCompany = (context: DataContext): CompanyRow | null =>
  store(context).list({ limit: 1 })[0] ?? null;

/**
 * Sets the file up as a company (data contract §6.2): one `data_company` row whose `id` is the
 * company id the registry gave the file (`companies.json`), `time_zone` `Europe/Istanbul` and
 * `base_currency` `TRY` unless given. A file that already has its company throws `TypeError`.
 */
export const initCompany = (
  context: DataContext,
  input: CompanyInput & { id: string; name: string }
): CompanyRow =>
  context.transaction(() => {
    if (readCompany(context) !== null)
      throw new TypeError("initCompany: the file already has its company");
    if (typeof input.name !== "string" || input.name.trim() === "")
      throw new TypeError("initCompany: name the company");
    return store(context).insert({
      time_zone: "Europe/Istanbul",
      base_currency: "TRY",
      ...input,
    });
  });

/** Changes the company's details under the optimistic lock (`VERSION_CONFLICT` otherwise). */
export const updateCompany = (
  context: DataContext,
  version: number,
  patch: CompanyInput,
  options?: WriteOptions
): CompanyRow => {
  const company = readCompany(context);
  if (company === null)
    throw new TypeError(
      "updateCompany: the file has no company yet (initCompany)"
    );
  return store(context).update(company.id, version, patch, options);
};
