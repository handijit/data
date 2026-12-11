import type { SQLInputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { isId } from "@handijitcom/data";

import { type Database, openReadOnlyDatabase } from "./database";

/** A company file to read: its id and name (from the registry) and its database path. */
export type CompanyFile = { id: string; name: string; path: string };

/** A row of a consolidated read: the file's row with the company it came from. */
export type ConsolidatedRow<R> = R & {
  company_id: string;
  company_name: string;
};

/**
 * Reads several company files at once, read-only (data contract §6.5): the query runs on each
 * file opened read-only, one after the other, and the rows come back with `company_id` and
 * `company_name`. Nothing is written, merged or mapped; sums across currencies and periods are
 * the caller's (`report`). For a head office's or an accountant's overview, behind the H1
 * licence key that opens more than one file.
 */
const READ = /^\s*(?:SELECT|WITH)\b/i;

export const queryCompanies = <R extends Record<string, unknown>>({
  files,
  sql,
  params = [],
}: {
  files: readonly CompanyFile[];
  sql: string;
  params?: readonly SQLInputValue[];
}): ConsolidatedRow<R>[] => {
  if (!READ.test(sql))
    throw new TypeError(
      "queryCompanies: only a SELECT reads several companies"
    );
  const rows: ConsolidatedRow<R>[] = [];
  for (const file of files) {
    const db = openReadOnlyDatabase(file.path);
    try {
      for (const row of db.all<R>(sql, ...params))
        rows.push({ ...row, company_id: file.id, company_name: file.name });
    } finally {
      db.close();
    }
  }
  return rows;
};

/** A company file attached to the open connection (`attachCompanies`). */
export type AttachedCompany = CompanyFile & {
  /** The schema it is attached as: `company_<id without dashes>`, the same on every call. */
  schema: string;
};

/** Company files attached read-only to the open connection (`attachCompanies`). */
export type AttachedCompanies = {
  readonly companies: readonly AttachedCompany[];
  /**
   * Runs a SELECT on each attached file, one after the other, and answers the rows with
   * `company_id` and `company_name`. `sql` gets the file's schema name to qualify its tables
   * with (`(schema) => \`SELECT … FROM ${schema}.sale\``).
   */
  queryEach: <R extends Record<string, unknown>>(
    sql: (schema: string) => string,
    params?: readonly SQLInputValue[]
  ) => ConsolidatedRow<R>[];
  /** Detaches the files (outside a transaction, as SQLite asks); a second call does nothing. */
  detach: () => void;
};

/**
 * Attaches company files to the open connection read-only (data contract §6.5: `ATTACH …
 * (mode=ro)` in the data process), so a consolidated report reads other companies' files
 * next to the open one, joins across them included, and can never write to them: the files
 * open as `file:` URIs with `mode=ro`, and a write to one fails with SQLite's read-only
 * error. Each file is attached as `company_<id without dashes>`. SQLite attaches at most 10
 * files to a connection; a file that cannot be attached (missing, damaged, one too many)
 * detaches the ones this call attached and throws SQLite's error. Detach when done.
 */
export const attachCompanies = (
  db: Pick<Database, "run" | "all">,
  files: readonly CompanyFile[]
): AttachedCompanies => {
  for (const file of files)
    if (!isId(file.id) || typeof file.path !== "string" || file.path === "")
      throw new TypeError(
        `attachCompanies: ${JSON.stringify(file.id)} is not a company file`
      );
  const companies: AttachedCompany[] = [];
  let attached = true;
  const detach = (): void => {
    if (!attached) return;
    while (companies.length > 0) {
      db.run(`DETACH DATABASE ${(companies.at(-1) as AttachedCompany).schema}`);
      companies.pop();
    }
    attached = false;
  };
  try {
    for (const file of files) {
      const schema = `company_${file.id.replaceAll("-", "")}`;
      const uri = new URL(pathToFileURL(file.path));
      uri.searchParams.set("mode", "ro");
      db.run(`ATTACH DATABASE ? AS ${schema}`, uri.href);
      companies.push({ id: file.id, name: file.name, path: file.path, schema });
    }
  } catch (error) {
    try {
      detach();
    } catch {
      // The attach's own error is the one to see.
    }
    throw error;
  }
  const list: readonly AttachedCompany[] = [...companies];
  return {
    companies: list,
    queryEach: <R extends Record<string, unknown>>(
      sql: (schema: string) => string,
      params: readonly SQLInputValue[] = []
    ): ConsolidatedRow<R>[] => {
      if (!attached)
        throw new TypeError("attachCompanies: the files are detached");
      const rows: ConsolidatedRow<R>[] = [];
      for (const company of list) {
        const text = sql(company.schema);
        if (!READ.test(text))
          throw new TypeError(
            "attachCompanies: only a SELECT reads several companies"
          );
        for (const row of db.all<R>(text, ...params))
          rows.push({
            ...row,
            company_id: company.id,
            company_name: company.name,
          });
      }
      return rows;
    },
    detach,
  };
};
