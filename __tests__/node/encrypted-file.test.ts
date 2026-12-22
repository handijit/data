import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  createDataKey,
  isSealed,
  openSealedFile,
  sealFile,
} from "../../lib/node";
import {
  startVault,
  vaultFolders,
  type VaultFolders,
} from "../support/encrypted-fixture";

const KEY = createDataKey().dataKey;
const HEAD = 45;

/** Where each record of a journal starts, and the end of the last. */
const offsetsOf = (bytes: Buffer): number[] => {
  const offsets = [12 + bytes.readUInt32LE(8)];
  while ((offsets.at(-1) as number) < bytes.length) {
    const at = offsets.at(-1) as number;
    offsets.push(at + HEAD + bytes.readUInt32LE(at + 4));
  }
  return offsets;
};
const flip = (bytes: Buffer, at: number): Buffer => {
  const changed = Buffer.from(bytes);
  changed[at] = (changed[at] as number) ^ 1;
  return changed;
};

describe("the encrypted copy and its journal", () => {
  let folders: VaultFolders;
  /** The files after a crash (no clean end) and after a clean close, with visits 1–4. */
  let crashed: [Buffer, Buffer];
  let closed: [Buffer, Buffer];

  beforeEach(() => {
    folders = vaultFolders();
    const { op, tell } = startVault(folders, KEY);
    for (const n of [1, 2, 3, 4]) op("add", n);
    crashed = [readFileSync(folders.path), readFileSync(folders.journal)];
    tell({ type: "close" });
    closed = [readFileSync(folders.path), readFileSync(folders.journal)];
  });
  afterEach(() => folders.remove());

  const put = (copy: Buffer | null, journal: Buffer | null): void => {
    rmSync(folders.dataDirectory, { recursive: true });
    mkdirSync(folders.dataDirectory);
    if (copy !== null) writeFileSync(folders.path, copy);
    if (journal !== null) writeFileSync(folders.journal, journal);
  };
  /** What opening these files gives: the visits, or the health or code of the refusal. */
  const outcome = (copy: Buffer | null, journal: Buffer | null) => {
    put(copy, journal);
    const { opened, visits, tell } = startVault(folders, KEY);
    if (!opened.ok) return opened.error.code;
    if ((opened.result as { health: string }).health !== "ok") return "corrupt";
    const found = visits();
    tell({ type: "close" });
    return found.length;
  };

  test("should drop a last record cut anywhere, and write on after it", () => {
    const [copy, journal] = crashed;
    const offsets = offsetsOf(journal);
    const [from, to] = offsets.slice(-2) as [number, number];
    for (let end = from; end < to; end += 37) {
      put(copy, journal.subarray(0, end));
      const first = startVault(folders, KEY);
      expect(first.visits()).toEqual(["v1", "v2", "v3"]);
      first.op("add", 9);
      const second = startVault(folders, KEY);
      expect(second.visits()).toEqual(["v1", "v2", "v3", "v9"]);
    }
    // A power cut can leave the file longer than what was written.
    expect(outcome(copy, Buffer.concat([journal, Buffer.alloc(4096)]))).toBe(4);
  });

  test("should call every changed byte of a closed file damage", () => {
    const [copy, journal] = closed;
    const last = offsetsOf(journal).at(-2) as number;
    for (let at = 0; at < last; at += 61)
      expect([at, outcome(copy, flip(journal, at))]).toEqual([
        at,
        at < 8
          ? "NOT_ENCRYPTED"
          : expect.stringMatching(
              /^(corrupt|SCHEMA_TOO_NEW|ENCRYPTION_KEY_WRONG)$/
            ),
      ]);
    for (let at = 0; at < copy.length; at += Math.ceil(copy.length / 60))
      expect(typeof outcome(flip(copy, at), journal)).toBe("string");
  });

  test("should refuse records moved, repeated, left out or behind the end", () => {
    const [copy, journal] = closed;
    const at = offsetsOf(journal);
    const record = (n: number) => journal.subarray(at[n], at[n + 1]);
    const head = journal.subarray(0, at[1]);
    const join = (...parts: Buffer[]) => Buffer.concat([head, ...parts]);
    const [one, two, three, four, end] = [1, 2, 3, 4, 5].map(record) as [
      Buffer,
      Buffer,
      Buffer,
      Buffer,
      Buffer,
    ];
    expect(outcome(copy, join(one, two, three, four, end))).toBe(4);
    for (const journalOf of [
      join(one, three, two, four, end),
      join(one, three, four, end),
      join(one, two, two, three, four, end),
      join(one, two, four, three),
      join(one, two, three, four, end, Buffer.from("x")),
      // The length of a record in the middle, as if the rest were its cut tail.
      flip(journal, (at[2] as number) + 6),
    ])
      expect(outcome(copy, journalOf)).toBe("corrupt");
  });

  test("should refuse a journal or a record of another file under the same key", () => {
    const [copy, journal] = closed;
    put(null, null);
    const other = startVault(folders, KEY);
    other.op("add", 7);
    other.tell({ type: "close" });
    const foreign = readFileSync(folders.journal);
    expect(outcome(copy, foreign)).toBe("corrupt");
    const at = offsetsOf(journal);
    const from = offsetsOf(foreign);
    expect(
      outcome(
        copy,
        Buffer.concat([
          journal.subarray(0, at[1]),
          foreign.subarray(from[1], from[2]),
          journal.subarray(at[2]),
        ])
      )
    ).toBe("corrupt");
  });

  test("should drop the journal a newer copy already holds and refuse any other", () => {
    put(...closed);
    const { op, tell } = startVault(folders, KEY);
    op("purge", 1);
    const next = readFileSync(folders.path);
    const nextJournal = readFileSync(folders.journal);
    op("purge", 2);
    const later = readFileSync(folders.path);
    tell({ type: "close" });
    // Stopped between the two renames: the new copy, the old journal.
    expect(outcome(next, closed[1])).toBe(3);
    expect(outcome(later, closed[1])).toBe("corrupt");
    expect(outcome(closed[0], nextJournal)).toBe("corrupt");
  });

  test("should refuse a copy without its journal and saved work without its copy", () => {
    expect(outcome(closed[0], null)).toBe("corrupt");
    expect(outcome(null, closed[1])).toBe("corrupt");
    // The very first start, stopped before the copy was in place: nothing was saved yet.
    const empty = closed[1].subarray(0, offsetsOf(closed[1])[1]);
    expect(outcome(null, empty)).toBe(0);
  });

  test("should refuse headers that say nothing sensible", () => {
    const [copy, journal] = closed;
    const withHeader = (text: string): Buffer => {
      const length = Buffer.alloc(4);
      length.writeUInt32LE(Buffer.byteLength(text));
      return Buffer.concat([copy.subarray(0, 8), length, Buffer.from(text)]);
    };
    expect(outcome(copy.subarray(0, 10), journal)).toBe("corrupt");
    expect(outcome(copy.subarray(0, 60), journal)).toBe("corrupt");
    expect(outcome(withHeader("null"), journal)).toBe("corrupt");
    expect(outcome(withHeader("{"), journal)).toBe("corrupt");
    expect(outcome(withHeader('{"v":1}'), journal)).toBe("corrupt");
    expect(outcome(withHeader('{"v":2}'), journal)).toBe("SCHEMA_TOO_NEW");
    // A journal in the copy's place, a copy cut after a whole frame, one with bytes added.
    expect(outcome(journal, journal)).toBe("corrupt");
    const end = 12 + copy.readUInt32LE(8);
    expect(outcome(copy.subarray(0, end), journal)).toBe("corrupt");
    expect(outcome(Buffer.concat([copy, Buffer.from("x")]), journal)).toBe(
      "corrupt"
    );
    // A copy in the journal's place.
    expect(outcome(copy, copy)).toBe("corrupt");
  });

  test("should never use a nonce twice", () => {
    put(...closed);
    const { op } = startVault(folders, KEY);
    for (let n = 10; n < 200; n += 1) op("add", n);
    const bytes = readFileSync(folders.journal);
    const nonces = offsetsOf(bytes)
      .slice(0, -1)
      .map((at) => bytes.toString("hex", at + 17, at + 29));
    expect(nonces.length).toBe(196);
    expect(new Set(nonces).size).toBe(nonces.length);
  });

  test("should answer another key's file with its own code and leave it as it is", () => {
    const { opened, ask } = startVault(folders, createDataKey().dataKey);
    expect(opened).toMatchObject({
      ok: false,
      error: { code: "ENCRYPTION_KEY_WRONG" },
    });
    // The screens that ask later get the same reason.
    expect(ask({ type: "manifest" })).toMatchObject({
      error: { code: "ENCRYPTION_KEY_WRONG" },
    });
    expect(readFileSync(folders.path).equals(closed[0])).toBe(true);
    expect(existsSync(`${folders.path}.hasarli`)).toBe(false);
  });

  test("should copy a database of many frames", () => {
    const { op, tell } = startVault(folders, KEY);
    op("sql", "INSERT INTO keyless SELECT hex(randomblob(4500000))");
    tell({ type: "close" });
    expect(statSync(folders.path).size).toBeGreaterThan(9_000_000);
    const again = startVault(folders, KEY);
    expect(again.op("all", "SELECT length(note) AS n FROM keyless")).toEqual([
      { n: 9_000_000 },
    ]);
  });
});

describe("sealFile", () => {
  const content = new TextEncoder().encode("%PDF rapor");

  test("should open under its key and name only", () => {
    const sealed = sealFile(KEY, "a.pdf", content);
    expect(isSealed(sealed)).toBe(true);
    expect(isSealed(content)).toBe(false);
    expect(Buffer.from(sealed).includes("rapor")).toBe(false);
    expect(Buffer.from(openSealedFile(KEY, "a.pdf", sealed))).toEqual(
      Buffer.from(content)
    );
    // Bytes that are a part of a larger buffer (a zip's).
    const inside = Buffer.concat([Buffer.from("xx"), sealed]).subarray(2);
    expect(openSealedFile(KEY, "a.pdf", inside).length).toBe(content.length);
    expect(() => openSealedFile(KEY, "b.pdf", sealed)).toThrow(/damaged/);
    expect(() =>
      openSealedFile(KEY, "a.pdf", flip(Buffer.from(sealed), sealed.length - 1))
    ).toThrow(/damaged/);
    expect(() =>
      openSealedFile(createDataKey().dataKey, "a.pdf", sealed)
    ).toThrow(expect.objectContaining({ code: "ENCRYPTION_KEY_WRONG" }));
    expect(() => openSealedFile(KEY, "a.pdf", content)).toThrow(
      expect.objectContaining({ code: "NOT_ENCRYPTED" })
    );
  });

  test("should give other bytes each time", () => {
    expect(
      Buffer.from(sealFile(KEY, "a", content)).equals(
        sealFile(KEY, "a", content)
      )
    ).toBe(false);
  });
});

test("a data folder opens wherever it is copied", () => {
  const folders = vaultFolders();
  try {
    startVault(folders, KEY).tell({ type: "close" });
    const moved = join(folders.root, "tasindi");
    mkdirSync(moved);
    copyFileSync(folders.path, join(moved, "veri.db"));
    copyFileSync(folders.journal, join(moved, "veri.db-gunluk"));
    const again = startVault({ ...folders, dataDirectory: moved }, KEY);
    expect(again.opened.ok).toBe(true);
  } finally {
    folders.remove();
  }
});
