import {
  checkImportProfile,
  DATA_TABLES,
  DataError,
  uniqueKey,
} from "@handijitcom/data";
import type { ImportProfileSettings } from "@handijitcom/data";
import { compareTr } from "@handijitcom/tr";

import type { DataContext } from "./context";
import type { WriteOptions } from "./store";
import { createStore } from "./store";

/** A saved import format (`data_import_profile`). */
export type ImportProfile = {
  id: string;
  version: number;
  /** The import it is for (`urun`, `banka-ekstre`, a program's own kind). */
  kind: string;
  /** What the user called it ("Ziraat ekstresi"). */
  name: string;
  settings: ImportProfileSettings;
  /**
   * The folder this installation watches for the format (`setWatchedFolder`); null when none.
   * A path of this computer only: a local column, never synced (data contract §2.6).
   */
  watchedFolder: string | null;
  createdAt: string;
  updatedAt: string;
};

/** The saved import formats of one file (`createImportProfiles`). */
export type ImportProfiles = {
  /** Saves a new format; a name already used for the kind is `PROFILE_NAME_TAKEN`. */
  save: (
    input: { kind: string; name: string; settings: ImportProfileSettings },
    options?: WriteOptions
  ) => ImportProfile;
  /** Renames or re-maps a format under the optimistic lock (`VERSION_CONFLICT`). */
  update: (
    id: string,
    version: number,
    patch: { name?: string; settings?: ImportProfileSettings },
    options?: WriteOptions
  ) => ImportProfile;
  /**
   * Ties the folder this installation watches to the format, or unties it with null (the
   * bookkeeping engine's `imports.watchFolder.set`). A local write: no `version`, no
   * `updated_at`, nothing synced; a missing or deleted format is `NOT_FOUND`. Two formats may
   * watch one folder: `pickImportProfile` tells their files apart.
   */
  setWatchedFolder: (id: string, folder: string | null) => ImportProfile;
  /** The live formats with a watched folder, of every kind, by folder (for `imports.watchFolder.run`). */
  watched: () => ImportProfile[];
  /** Soft-deletes a format (it waits in the bin like any record). */
  remove: (id: string, version: number, options?: WriteOptions) => void;
  get: (id: string) => ImportProfile | undefined;
  /** The live formats of a kind, by name in the Turkish alphabet. */
  list: (kind: string) => ImportProfile[];
};

type ProfileRow = {
  id: string;
  version: number;
  created_at: string;
  updated_at: string;
  kind: string;
  name: string;
  settings: string;
  watched_folder: string | null;
};

const toProfile = (row: ProfileRow): ImportProfile => ({
  id: row.id,
  version: row.version,
  kind: row.kind,
  name: row.name,
  settings: JSON.parse(row.settings) as ImportProfileSettings,
  watchedFolder: row.watched_folder ?? null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const nameOf = (name: string): string => {
  if (typeof name !== "string" || name.trim() === "")
    throw new TypeError("import profile: name the format");
  return name.trim();
};

/**
 * The saved import formats (catalog §6 data row, "kayıtlı biçim profili"): an ordinary record
 * of the data contract (`main`, synced, soft-deleted, journaled), so a bank template made at
 * the head office reaches its branches. The settings are checked (`checkImportProfile`) before
 * they are kept; apply one with `applyImportProfile` and read the file with
 * `profileReadOptions`.
 */
export const createImportProfiles = (context: DataContext): ImportProfiles => {
  const store = createStore<ProfileRow>(context, DATA_TABLES.importProfile);
  const assertFree = (kind: string, name: string, except?: string): void => {
    const taken = store.count({
      where: "kind = ? AND name_key = ? AND id <> ?",
      params: [kind, uniqueKey(name), except ?? ""],
    });
    if (taken > 0)
      throw new DataError(
        context.texts.profileNameTaken,
        "PROFILE_NAME_TAKEN",
        {
          fields: [{ field: "name", message: context.texts.profileNameTaken }],
        }
      );
  };
  return {
    save: ({ kind, name, settings }, options) =>
      context.transaction(() => {
        if (typeof kind !== "string" || kind.trim() === "")
          throw new TypeError("import profile: name the import kind");
        const clean = nameOf(name);
        assertFree(kind, clean);
        return toProfile(
          store.insert(
            {
              kind,
              name: clean,
              name_key: uniqueKey(clean),
              settings: checkImportProfile(settings),
            },
            options
          )
        );
      }),
    update: (id, version, patch, options) =>
      context.transaction(() => {
        const current = store.require(id);
        const values: Record<string, unknown> = {};
        if (patch.name !== undefined) {
          const clean = nameOf(patch.name);
          assertFree(current.kind, clean, id);
          values.name = clean;
          values.name_key = uniqueKey(clean);
        }
        if (patch.settings !== undefined)
          values.settings = JSON.stringify(checkImportProfile(patch.settings));
        return toProfile(store.update(id, version, values, options));
      }),
    setWatchedFolder: (id, folder) =>
      context.transaction(() => {
        let clean: string | null = null;
        if (folder !== null) {
          if (typeof folder !== "string" || folder.trim() === "")
            throw new TypeError("import profile: name the watched folder");
          clean = folder.trim();
        }
        store.require(id);
        return toProfile(store.setLocal(id, { watched_folder: clean }));
      }),
    watched: () =>
      store
        .list({
          where: "watched_folder IS NOT NULL",
          orderBy: "watched_folder, id",
        })
        .map(toProfile),
    remove: (id, version, options) => {
      store.remove(id, version, options);
    },
    get: (id) => {
      const row = store.get(id);
      return row === undefined ? undefined : toProfile(row);
    },
    list: (kind) =>
      store
        .list({ where: "kind = ?", params: [kind] })
        .map(toProfile)
        .sort((a, b) => compareTr(a.name, b.name)),
  };
};
