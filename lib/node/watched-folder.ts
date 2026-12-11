import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";

/** A file that arrived in a watched folder and has stopped changing. */
export type WatchedFile = {
  /** The file's name in the folder: the id `pathOf` and `done` take. */
  id: string;
  size: number;
  /** The last change, epoch milliseconds. */
  modifiedAt: number;
};

/** Options of `createWatchedFolder`. */
export type WatchedFolderOptions = {
  /** The folder another program saves into (a scanner, a bank's export, a gate, a camera). */
  directory: string;
  /** Which names are offered (by extension, say); default every file. */
  accept?: (name: string) => boolean;
  /** How long a file must stay unchanged before it counts as written whole. Default 3 s. */
  minAgeMs?: number;
  /** The most files listed, newest first. Default 200. */
  maxFiles?: number;
  /** The subfolder a handled file is moved into. Default `islenenler`. */
  doneFolder?: string;
  /** How often `start` looks again. Default 2 s. */
  intervalMs?: number;
  /** The clock; default `Date.now()`. */
  now?: () => number;
};

/** A watched folder (`createWatchedFolder`). */
export type WatchedFolder = {
  readonly directory: string;
  /** The settled files waiting, newest first. A missing folder lists nothing. */
  list: () => Promise<WatchedFile[]>;
  /** The full path of a waiting file; throws `TypeError` for an id that is not a plain name. */
  pathOf: (id: string) => string;
  /** Moves a handled file into the done folder (a free name if taken), or deletes it with `remove`. */
  done: (id: string, options?: { remove?: boolean }) => Promise<void>;
  /**
   * Looks every `intervalMs` and calls `onFiles` with the files that settled since the last
   * call (each file once, until it changes again). Polling, not file system events: they miss
   * changes on network drives and synced folders. The timer is unref'd and only runs between
   * `start` and `stop`.
   */
  start: (
    onFiles: (files: WatchedFile[]) => void,
    onError?: (error: unknown) => void
  ) => void;
  stop: () => void;
  /**
   * Looks now, between `start` and `stop`, and resolves once that look is done (its files went
   * to `onFiles`, its error to `onError`); a look already running is joined, never run twice.
   * Outside `start` it resolves at once. For a "look now" button, and for tests that wait on a
   * look instead of on the clock.
   */
  check: () => Promise<void>;
};

// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const PLAIN_NAME = /^[^\\/:*?"<>|\u0000-\u001f]+$/;

const splitName = (name: string): { base: string; extension: string } => {
  const dot = name.lastIndexOf(".");
  return dot <= 0
    ? { base: name, extension: "" }
    : { base: name.slice(0, dot), extension: name.slice(dot) };
};

/**
 * A watched folder: a folder another program saves into, offered as an inbox (a scanner's
 * documents, bank statements, gate files, plate camera shots). A file still being written (changed in the last `minAgeMs`,
 * or empty) is not offered yet; hidden files and names with path characters never are. A
 * handled file is moved aside, never deleted unless asked.
 */
export const createWatchedFolder = ({
  directory,
  accept = () => true,
  minAgeMs = 3000,
  maxFiles = 200,
  doneFolder = "islenenler",
  intervalMs = 2000,
  now = () => Date.now(),
}: WatchedFolderOptions): WatchedFolder => {
  if (typeof directory !== "string" || directory === "")
    throw new TypeError(
      "createWatchedFolder: directory must be the folder's path"
    );
  if (!PLAIN_NAME.test(doneFolder) || doneFolder.startsWith("."))
    throw new TypeError(
      "createWatchedFolder: doneFolder must be a plain folder name"
    );

  const pathOf: WatchedFolder["pathOf"] = (id) => {
    if (
      typeof id !== "string" ||
      !PLAIN_NAME.test(id) ||
      id.startsWith(".") ||
      id === doneFolder
    )
      throw new TypeError(
        `createWatchedFolder: ${JSON.stringify(id)} is not a file in the folder`
      );
    return join(directory, id);
  };

  const list: WatchedFolder["list"] = async () => {
    let names: string[];
    try {
      names = await readdir(directory);
    } catch {
      return [];
    }
    const settledBefore = now() - minAgeMs;
    const files: WatchedFile[] = [];
    for (const name of names) {
      if (
        name.startsWith(".") ||
        !PLAIN_NAME.test(name) ||
        name === doneFolder ||
        !accept(name)
      )
        continue;
      try {
        const info = await stat(join(directory, name));
        if (info.isFile() && info.size > 0 && info.mtimeMs < settledBefore)
          files.push({ id: name, size: info.size, modifiedAt: info.mtimeMs });
      } catch {
        // Gone between the listing and the look.
      }
    }
    return files
      .sort((a, b) => b.modifiedAt - a.modifiedAt || a.id.localeCompare(b.id))
      .slice(0, maxFiles);
  };

  const done: WatchedFolder["done"] = async (id, { remove = false } = {}) => {
    const source = pathOf(id);
    if (remove) {
      await rm(source, { force: true });
      return;
    }
    const folder = join(directory, doneFolder);
    await mkdir(folder, { recursive: true });
    const taken = new Set(
      (await readdir(folder)).map((name) => name.toLowerCase())
    );
    const { base, extension } = splitName(id);
    let target = id;
    for (let copy = 2; taken.has(target.toLowerCase()); copy += 1)
      target = `${base} (${String(copy)})${extension}`;
    await rename(source, join(folder, target));
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  let look: (() => Promise<void>) | null = null;
  const seen = new Map<string, string>();
  return {
    directory,
    list,
    pathOf,
    done,
    start: (onFiles, onError = () => undefined) => {
      if (timer !== null)
        throw new TypeError("createWatchedFolder: already started");
      let running: Promise<void> | null = null;
      const once = async (): Promise<void> => {
        try {
          const files = await list();
          const present = new Set(files.map((file) => file.id));
          for (const id of seen.keys()) if (!present.has(id)) seen.delete(id);
          const fresh = files.filter(
            (file) =>
              seen.get(file.id) !==
              `${String(file.size)}:${String(file.modifiedAt)}`
          );
          for (const file of fresh)
            seen.set(
              file.id,
              `${String(file.size)}:${String(file.modifiedAt)}`
            );
          if (fresh.length > 0) onFiles(fresh);
        } catch (error) {
          onError(error);
        }
      };
      look = () => {
        running ??= once().finally(() => {
          running = null;
        });
        return running;
      };
      const current = look;
      timer = setInterval(() => void current(), intervalMs);
      timer.unref();
      void look();
    },
    check: () => (look === null ? Promise.resolve() : look()),
    stop: () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
      look = null;
      seen.clear();
    },
  };
};
