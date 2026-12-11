import type {
  ColumnMapping,
  FixedWidthLayout,
  ImportDelimiter,
  ImportField,
  ImportProfileSettings,
} from "../../types/import";
import {
  carryMapping,
  detectHeaderRow,
  headersOf,
  missingRequired,
  normalizeHeader,
  toHeaderMapping,
} from "./column-mapping";
import { checkFixedWidthLayout } from "./fixed-width-layout";

/** A sheet as the wizard sees it: its name and its first rows as text. */
type SampledSheet = {
  name: string;
  sample: readonly (readonly string[])[];
};

/** What applying a saved profile to a picked file gives the wizard (or an import without it). */
type AppliedProfile = {
  /** The sheet the profile names, or the first one. */
  sheetIndex: number;
  headerRow: number;
  mapping: ColumnMapping;
  /** The labels of required fields the file has no column for: the wizard asks for these. */
  missing: string[];
};

const DELIMITERS: ReadonlySet<string> = new Set([";", ",", "\t", "|"]);

/**
 * Checks and copies a profile's settings (a saved one comes back from JSON). A broken one is
 * the program's mistake and throws `TypeError` naming the field.
 */
export const checkImportProfile = (
  settings: ImportProfileSettings
): ImportProfileSettings => {
  const fail = (field: string): never => {
    throw new TypeError(`import profile: ${field} is not valid`);
  };
  if (typeof settings !== "object" || settings === null) fail("settings");
  const { format, sheet, headerRow, delimiter, fixedWidth, mapping } = settings;
  if (format !== "sheet" && format !== "fixed-width") fail("format");
  if (sheet !== null && typeof sheet !== "string") fail("sheet");
  if (headerRow !== null && (!Number.isInteger(headerRow) || headerRow < 0))
    fail("headerRow");
  if (delimiter !== null && !DELIMITERS.has(delimiter)) fail("delimiter");
  if ((format === "fixed-width") !== (fixedWidth !== null)) fail("fixedWidth");
  if (fixedWidth !== null)
    try {
      checkFixedWidthLayout(fixedWidth);
    } catch {
      fail("fixedWidth");
    }
  if (
    typeof mapping !== "object" ||
    mapping === null ||
    Object.values(mapping).some(
      (header) => header !== null && typeof header !== "string"
    )
  )
    fail("mapping");
  const { keyFields } = settings;
  if (
    keyFields !== undefined &&
    keyFields !== null &&
    (!Array.isArray(keyFields) ||
      keyFields.length === 0 ||
      keyFields.some(
        (field) =>
          typeof field !== "string" ||
          !Object.hasOwn(mapping, field) ||
          mapping[field] === null
      ) ||
      new Set(keyFields).size !== keyFields.length)
  )
    fail("keyFields");
  return {
    format,
    sheet,
    headerRow,
    delimiter,
    fixedWidth,
    mapping: { ...mapping },
    ...(keyFields === undefined
      ? {}
      : { keyFields: keyFields === null ? null : [...keyFields] }),
  };
};

/**
 * The settings a finished wizard makes: what it read and how its columns were mapped, the
 * mapping kept by header names (`toHeaderMapping`) so a later file with moved columns still
 * maps. Save it with `createImportProfiles` (from "@handijitcom/data/sqlite").
 */
export const toImportProfile = ({
  sheet = null,
  headerRow = null,
  delimiter = null,
  fixedWidth = null,
  mapping,
  headers,
  keyFields,
}: {
  sheet?: string | null;
  headerRow?: number | null;
  delimiter?: ImportDelimiter | null;
  fixedWidth?: FixedWidthLayout | null;
  mapping: ColumnMapping;
  /** The header row's cells (`headersOf`). */
  headers: readonly string[];
  /** The fields that find the record a row updates (update by key); omit when rows only add. */
  keyFields?: readonly string[] | null;
}): ImportProfileSettings =>
  checkImportProfile({
    format: fixedWidth === null ? "sheet" : "fixed-width",
    sheet,
    headerRow,
    delimiter,
    fixedWidth,
    mapping: toHeaderMapping(mapping, headers),
    ...(keyFields === undefined ? {} : { keyFields }),
  });

/** What `readSpreadsheet` needs to read a file the way the profile says. */
export const profileReadOptions = (
  settings: ImportProfileSettings
): { fixedWidth?: FixedWidthLayout; delimiter?: ImportDelimiter } => ({
  ...(settings.fixedWidth === null ? {} : { fixedWidth: settings.fixedWidth }),
  ...(settings.delimiter === null ? {} : { delimiter: settings.delimiter }),
});

const headerRowOf = (
  settings: ImportProfileSettings,
  sample: readonly (readonly string[])[],
  fields: readonly ImportField[]
): number => settings.headerRow ?? detectHeaderRow(sample, fields);

/**
 * Applies a saved profile to a picked file: its sheet (by name, else the first), its header
 * row (or the one found again) and its mapping carried over by header names (`carryMapping`);
 * fields the profile never mapped are suggested anew. `missing` lists what the wizard still has
 * to ask; when it is empty, the file can be imported without the wizard's questions.
 */
export const applyImportProfile = (
  settings: ImportProfileSettings,
  sheets: readonly SampledSheet[],
  fields: readonly ImportField[]
): AppliedProfile => {
  const checked = checkImportProfile(settings);
  const named =
    checked.sheet === null
      ? -1
      : sheets.findIndex((sheet) => sheet.name === checked.sheet);
  const sheetIndex = Math.max(named, 0);
  const sample = sheets[sheetIndex]?.sample ?? [];
  const headerRow = headerRowOf(checked, sample, fields);
  const mapping = carryMapping(
    checked.mapping,
    headersOf(sample, headerRow),
    fields
  );
  return {
    sheetIndex,
    headerRow,
    mapping,
    missing: missingRequired(mapping, fields),
  };
};

/**
 * The saved profile that fits a picked file best: the one whose mapped headers the file's
 * header row holds most of (ties to the first listed); null when no profile finds any of its
 * headers. For opening the wizard on the right bank's or supplier's format by itself.
 */
export const pickImportProfile = <
  P extends { settings: ImportProfileSettings },
>(
  profiles: readonly P[],
  sheets: readonly SampledSheet[],
  fields: readonly ImportField[]
): P | null => {
  let best: P | null = null;
  let bestScore = 0;
  for (const profile of profiles) {
    const settings = checkImportProfile(profile.settings);
    const wanted = Object.values(settings.mapping).filter(
      (header): header is string => header !== null && header !== ""
    );
    if (wanted.length === 0) continue;
    const named = sheets.find((sheet) => sheet.name === settings.sheet);
    const sample = (named ?? sheets[0])?.sample ?? [];
    const present = new Set(
      headersOf(sample, headerRowOf(settings, sample, fields)).map(
        normalizeHeader
      )
    );
    const hits = wanted.filter((header) => present.has(header)).length;
    // Most headers found first; of two that find as many, the one that wants fewer missing.
    const score = hits === 0 ? 0 : hits + hits / wanted.length;
    if (score > bestScore) {
      best = profile;
      bestScore = score;
    }
  }
  return best;
};

export type { AppliedProfile, SampledSheet };
