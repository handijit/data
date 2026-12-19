import { DATA_TABLES, DataError } from "@handijitcom/data";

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
  /** İlçe. */
  district: string | null;
  /** İl. */
  city: string | null;
  postal_code: string | null;
  /** The owner's first name, for a sole proprietorship identified by the owner's TCKN. */
  first_name: string | null;
  /** The owner's last name, for a sole proprietorship identified by the owner's TCKN. */
  last_name: string | null;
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
    | "district"
    | "city"
    | "postal_code"
    | "first_name"
    | "last_name"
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

/** The image types a logo may be, as its bytes show them. */
export type CompanyLogoMime =
  "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml";

/** The company's logo as a printout embeds it: the image's bytes and type. */
export type CompanyLogo = { bytes: Uint8Array; mime: CompanyLogoMime };

/** The largest logo kept: 1 MB. */
export const COMPANY_LOGO_MAX_BYTES = 1_048_576;

const startsWith = (bytes: Uint8Array, at: number, ascii: string): boolean =>
  [...ascii].every((char, index) => bytes[at + index] === char.charCodeAt(0));

// 2.4: an SVG logo is kept too, as drawing only. Its root is `<svg>`
// after an optional BOM, XML prolog, comments and doctype; anything that could run or reach out
// (a script, an event attribute, a `javascript:` or remote reference, a foreign object) refuses it.
const SVG_PROLOG =
  /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*|<!DOCTYPE[^>]*>\s*)*<svg[\s>]/iu;
const SVG_UNSAFE =
  /<script|<foreignObject|\son[a-z]+\s*=|javascript:|(?:xlink:)?href\s*=\s*["']\s*(?!#|data:image\/)/iu;

const isSafeSvg = (bytes: Uint8Array): boolean => {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return SVG_PROLOG.test(text) && !SVG_UNSAFE.test(text);
};

/** An image's type by its bytes (PNG, JPEG, WebP, a drawing-only SVG), or null for anything else. */
const logoMimeOf = (bytes: Uint8Array): CompanyLogoMime | null =>
  startsWith(bytes, 0, "\x89PNG\r\n\x1a\n")
    ? "image/png"
    : bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
      ? "image/jpeg"
      : startsWith(bytes, 0, "RIFF") && startsWith(bytes, 8, "WEBP")
        ? "image/webp"
        : isSafeSvg(bytes)
          ? "image/svg+xml"
          : null;

/**
 * The company's logo (`data_company_logo`), read in the data process so a printout embeds it
 * (`data:<mime>;base64,…`); null when none is set. It travels with the file, so a backup
 * carries it.
 */
export const readCompanyLogo = (context: DataContext): CompanyLogo | null => {
  const row = context.db
    .prepare("SELECT mime, bytes FROM data_company_logo WHERE id = 1")
    .get() as { mime: CompanyLogoMime; bytes: Uint8Array } | undefined;
  return row === undefined
    ? null
    : { bytes: new Uint8Array(row.bytes), mime: row.mime };
};

/**
 * Sets the company's logo from the image's bytes (its type read from them), or removes it
 * (`null`). Anything but a PNG, JPEG or WebP image or a drawing-only SVG (2.4) is refused as
 * `INVALID` (`logoNotImage`),
 * more than `COMPANY_LOGO_MAX_BYTES` as `INVALID` (`logoTooLarge`); a file with no company yet
 * throws `TypeError`. Keep the attachment's id in `logo_document_id` as before; this is the
 * copy a printout reads.
 */
export const writeCompanyLogo = (
  context: DataContext,
  bytes: Uint8Array | null
): CompanyLogo | null => {
  if (readCompany(context) === null)
    throw new TypeError(
      "writeCompanyLogo: the file has no company yet (initCompany)"
    );
  if (bytes === null) {
    context.db.prepare("DELETE FROM data_company_logo WHERE id = 1").run();
    return null;
  }
  const refuse = (message: string, reason: string): never => {
    throw new DataError(message, "INVALID", {
      fields: [{ field: "logo", message }],
      details: { reason },
    });
  };
  if (bytes.byteLength > COMPANY_LOGO_MAX_BYTES)
    refuse(context.texts.logoTooLarge, "logoTooLarge");
  const mime =
    logoMimeOf(bytes) ?? refuse(context.texts.logoNotImage, "logoNotImage");
  context.db
    .prepare(
      "INSERT INTO data_company_logo (id, mime, bytes, updated_at) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET mime = excluded.mime, bytes = excluded.bytes, updated_at = excluded.updated_at"
    )
    .run(mime, bytes, context.now());
  return { bytes: new Uint8Array(bytes), mime };
};
