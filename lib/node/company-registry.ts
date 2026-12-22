import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { isId, newId, nowUtc, uniqueKey } from "@handijitcom/data";
import { compareTr } from "@handijitcom/tr";

import { flush, PRIVATE_FILE, PRIVATE_FOLDER, restrict } from "./private-files";
import { isDiskFull } from "./sqlite-errors";

/** One company file in the registry (`companies.json`, data contract §6.2). */
export type CompanyEntry = {
  /** The company id: the folder's name and the file's `data_company.id`. */
  id: string;
  name: string;
  createdAt: string;
  /** When the program last opened it; null when never. */
  lastOpenedAt: string | null;
  /** When the user archived it (hidden from the picker, kept on disk); null otherwise. */
  archivedAt: string | null;
};

/** Where a company's files are. */
export type CompanyPaths = {
  folder: string;
  database: string;
  attachments: string;
  backups: string;
};

/** The company files of one installation (`createCompanyRegistry`). */
export type CompanyRegistry = {
  /** The companies, most recently opened first; archived ones only with `{ archived: true }`. */
  list: (options?: { archived?: boolean }) => CompanyEntry[];
  get: (id: string) => CompanyEntry | undefined;
  /** Registers a new company and makes its folders; answers its entry (open its file next). */
  create: (input: { name: string }) => CompanyEntry;
  rename: (id: string, name: string) => CompanyEntry;
  archive: (id: string) => CompanyEntry;
  unarchive: (id: string) => CompanyEntry;
  /** Records that the program opened it now; a full disk only leaves the old time standing. */
  markOpened: (id: string) => CompanyEntry;
  paths: (id: string) => CompanyPaths;
  /**
   * Which company files each user may open: the folded key of the
   * sign-in name (`uniqueKey`) → the company ids, in the order they were granted. A copy.
   */
  grants: () => Record<string, string[]>;
  /**
   * Lets the user open a company file; answers the user's company ids. The sign-in name is
   * folded (`uniqueKey`), so "Ayşe", "AYŞE" and "ayse" are one user. Granting again changes
   * nothing; an unknown company throws `TypeError`.
   */
  grant: (userKey: string, companyId: string) => string[];
  /** Takes the right back; answers what the user keeps. Revoking what was never granted is a no-op. */
  revoke: (userKey: string, companyId: string) => string[];
  /**
   * The companies the user may open, as `list` gives them (most recently opened first;
   * archived ones only with `{ archived: true }`). A user with no grant gets none.
   */
  listFor: (
    userKey: string,
    options?: { archived?: boolean }
  ) => CompanyEntry[];
};

type Stored = {
  format: 1;
  companies: {
    id: string;
    name: string;
    created_at: string;
    last_opened_at: string | null;
    archived_at: string | null;
  }[];
  /** Folded sign-in name → company ids (added in 0.9.1; a file without it grants nothing). */
  grants?: Record<string, string[]>;
};

/** What the registry file holds. */
type Contents = { companies: CompanyEntry[]; grants: Map<string, string[]> };

const FILE = "companies.json";
const FOLDER = "companies";

const parseGrants = (grants: unknown): Map<string, string[]> => {
  const parsed = new Map<string, string[]>();
  if (grants === undefined) return parsed;
  if (typeof grants !== "object" || grants === null || Array.isArray(grants))
    throw new Error("not a grant list");
  for (const [user, ids] of Object.entries(grants)) {
    if (!Array.isArray(ids) || ids.some((id) => !isId(id)))
      throw new Error("not a grant list");
    if (ids.length > 0) parsed.set(user, [...new Set(ids as string[])]);
  }
  return parsed;
};

const parse = (text: string): Contents => {
  const stored = JSON.parse(text) as Stored;
  if (stored.format !== 1 || !Array.isArray(stored.companies))
    throw new Error("not a company registry");
  const companies = stored.companies.map((company) => {
    if (!isId(company.id) || typeof company.name !== "string")
      throw new Error("not a company entry");
    return {
      id: company.id,
      name: company.name,
      createdAt: company.created_at,
      lastOpenedAt: company.last_opened_at ?? null,
      archivedAt: company.archived_at ?? null,
    };
  });
  return { companies, grants: parseGrants(stored.grants) };
};

const byRecent = (a: CompanyEntry, b: CompanyEntry): number => {
  const left = a.lastOpenedAt ?? "";
  const right = b.lastOpenedAt ?? "";
  if (left !== right) return left < right ? 1 : -1;
  return compareTr(a.name, b.name);
};

/**
 * The registry of an installation's company files (data contract §6.1, §6.2): `companies.json`
 * under `root` (the program's `userData`) and one folder per company,
 * `companies/<id>/{data.sqlite, attachments/, backups/}`. One company is one data file; there is
 * no `firma_id` anywhere. Writes are atomic (a temporary file, synced, renamed over) and keep
 * the previous version as `companies.json.bak`; a registry that cannot be read is taken from
 * that copy, and failing that rebuilt from the folders, so a company is never lost from the
 * picker. The company id comes from `newId`; pass it to `initCompany` when the file is made.
 * The registry also keeps which company files each user may open (`grant`, `revoke`,
 * `listFor`): the one record across company files. Folders found
 * without a readable registry come back with no grants, so nobody opens them until an
 * administrator grants them again.
 */
export const createCompanyRegistry = ({
  root,
  now = nowUtc,
}: {
  root: string;
  now?: () => string;
}): CompanyRegistry => {
  if (typeof root !== "string" || root === "")
    throw new TypeError("createCompanyRegistry: root must be a folder");
  const file = join(root, FILE);
  const backup = `${file}.bak`;
  const companies = join(root, FOLDER);

  const fromFolders = (): CompanyEntry[] =>
    existsSync(companies)
      ? readdirSync(companies, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && isId(entry.name))
          .map((entry) => ({
            id: entry.name,
            name: `Firma ${entry.name.slice(-6)}`,
            createdAt: now(),
            lastOpenedAt: null,
            archivedAt: null,
          }))
      : [];

  const rebuilt = (): Contents => ({
    companies: fromFolders(),
    grants: new Map(),
  });

  const readAll = (): Contents => {
    if (!existsSync(file) && !existsSync(backup)) return rebuilt();
    for (const path of [file, backup]) {
      try {
        return parse(readFileSync(path, "utf8"));
      } catch {
        // Damaged or missing: the next copy, then the folders.
      }
    }
    return rebuilt();
  };

  const read = (): CompanyEntry[] => readAll().companies;

  const write = (
    entries: readonly CompanyEntry[],
    grants: ReadonlyMap<string, readonly string[]>
  ): void => {
    mkdirSync(root, { recursive: true, mode: PRIVATE_FOLDER });
    const stored: Stored = {
      format: 1,
      companies: entries.map((entry) => ({
        id: entry.id,
        name: entry.name,
        created_at: entry.createdAt,
        last_opened_at: entry.lastOpenedAt,
        archived_at: entry.archivedAt,
      })),
    };
    if (grants.size > 0)
      stored.grants = Object.fromEntries(
        [...grants].map(([user, ids]) => [user, [...ids]])
      );
    const temporary = `${file}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(stored, null, 2)}\n`, {
      mode: PRIVATE_FILE,
    });
    flush(temporary);
    if (existsSync(file)) {
      try {
        parse(readFileSync(file, "utf8"));
        writeFileSync(backup, readFileSync(file), { mode: PRIVATE_FILE });
      } catch {
        // A damaged registry is not kept as the backup copy.
      }
    }
    renameSync(temporary, file);
    restrict(file, PRIVATE_FILE);
    flush(root);
  };

  const change = (
    id: string,
    edit: (entry: CompanyEntry) => CompanyEntry
  ): CompanyEntry => {
    const { companies: entries, grants } = readAll();
    const index = entries.findIndex((entry) => entry.id === id);
    if (index < 0)
      throw new TypeError(`createCompanyRegistry: no company ${id}`);
    const changed = edit(entries[index] as CompanyEntry);
    entries[index] = changed;
    write(entries, grants);
    return changed;
  };

  const userOf = (userKey: string): string => {
    const key = typeof userKey === "string" ? uniqueKey(userKey) : "";
    if (key === "")
      throw new TypeError(
        "createCompanyRegistry: name the user (sign-in name)"
      );
    return key;
  };

  const changeGrant = (
    userKey: string,
    companyId: string,
    give: boolean
  ): string[] => {
    const user = userOf(userKey);
    paths(companyId);
    const { companies: entries, grants } = readAll();
    const held = grants.get(user) ?? [];
    if (give && !entries.some((entry) => entry.id === companyId))
      throw new TypeError(`createCompanyRegistry: no company ${companyId}`);
    if (give === held.includes(companyId)) return [...held];
    const next = give
      ? [...held, companyId]
      : held.filter((id) => id !== companyId);
    if (next.length === 0) grants.delete(user);
    else grants.set(user, next);
    write(entries, grants);
    return [...next];
  };

  const assertName = (name: string): string => {
    if (typeof name !== "string" || name.trim() === "")
      throw new TypeError("createCompanyRegistry: name the company");
    return name.trim();
  };

  const paths = (id: string): CompanyPaths => {
    if (!isId(id))
      throw new TypeError(
        `createCompanyRegistry: ${JSON.stringify(id)} is not a company id`
      );
    const folder = join(companies, id);
    return {
      folder,
      database: join(folder, "data.sqlite"),
      attachments: join(folder, "attachments"),
      backups: join(folder, "backups"),
    };
  };

  return {
    list: ({ archived = false } = {}) =>
      read()
        .filter((entry) => archived || entry.archivedAt === null)
        .sort(byRecent),
    get: (id) => read().find((entry) => entry.id === id),
    create: ({ name }) => {
      const entry: CompanyEntry = {
        id: newId(),
        name: assertName(name),
        createdAt: now(),
        lastOpenedAt: null,
        archivedAt: null,
      };
      const where = paths(entry.id);
      for (const folder of [where.folder, where.attachments, where.backups])
        mkdirSync(folder, { recursive: true, mode: PRIVATE_FOLDER });
      const { companies: entries, grants } = readAll();
      write(
        [...entries.filter((existing) => existing.id !== entry.id), entry],
        grants
      );
      return entry;
    },
    rename: (id, name) => {
      const trimmed = assertName(name);
      return change(id, (entry) => ({ ...entry, name: trimmed }));
    },
    archive: (id) =>
      change(id, (entry) => ({
        ...entry,
        archivedAt: entry.archivedAt ?? now(),
      })),
    unarchive: (id) => change(id, (entry) => ({ ...entry, archivedAt: null })),
    markOpened: (id) => {
      try {
        return change(id, (entry) => ({ ...entry, lastOpenedAt: now() }));
      } catch (error) {
        // The order of the picker is not worth a program that does not open.
        if (!isDiskFull(error)) throw error;
        rmSync(`${file}.tmp`, { force: true });
        return read().find((entry) => entry.id === id) as CompanyEntry;
      }
    },
    paths,
    grants: () =>
      Object.fromEntries(
        [...readAll().grants].map(([user, ids]) => [user, [...ids]])
      ),
    grant: (userKey, companyId) => changeGrant(userKey, companyId, true),
    revoke: (userKey, companyId) => changeGrant(userKey, companyId, false),
    listFor: (userKey, { archived = false } = {}) => {
      const user = userOf(userKey);
      const { companies: entries, grants } = readAll();
      const allowed = new Set(grants.get(user) ?? []);
      return entries
        .filter(
          (entry) =>
            allowed.has(entry.id) && (archived || entry.archivedAt === null)
        )
        .sort(byRecent);
    },
  };
};
