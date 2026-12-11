import { describe, expect, test, vi } from "vitest";

import {
  buildTree,
  canonicalJson,
  collisionKey,
  createIdGenerator,
  createUtcClock,
  ftsQuery,
  idTime,
  isCalendarDate,
  isId,
  isInstant,
  newId,
  nodeShortName,
  nowUtc,
  readAllPages,
  searchText,
  searchWords,
  toInstant,
  uniqueKey,
  uuidV7From,
} from "../../lib/index";

describe("readAllPages", () => {
  const list = Array.from({ length: 7 }, (_, index) => index);
  const pager = (total = list.length) =>
    vi.fn((offset: number, limit: number) => ({
      rows: list.slice(offset, offset + limit),
      total,
    }));

  test("should read page by page until a short page", () => {
    const fetch = pager();
    expect(readAllPages(fetch, 3)).toEqual(list);
    expect(fetch.mock.calls).toEqual([
      [0, 3],
      [3, 3],
      [6, 3],
    ]);
  });

  test("should stop once total rows are in, even on a full page", () => {
    const fetch = pager(6);
    expect(readAllPages(fetch, 3)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("should default to 500 and take a bad page size as 1", () => {
    const fetch = pager();
    expect(readAllPages(fetch)).toEqual(list);
    expect(fetch).toHaveBeenCalledWith(0, 500);
    const tiny = pager();
    expect(readAllPages(tiny, 0.4)).toEqual(list);
    expect(tiny).toHaveBeenCalledWith(0, 1);
  });
});

describe("canonicalJson", () => {
  test("should sort keys, drop undefined and keep one spelling", () => {
    expect(
      canonicalJson({ b: 1, a: [true, null, "x", { d: undefined, c: -0 }] })
    ).toBe('{"a":[true,null,"x",{"c":0}],"b":1}');
    expect(
      canonicalJson(Object.assign(Object.create(null), { z: 1, y: 2 }))
    ).toBe('{"y":2,"z":1}');
    expect(canonicalJson({ d: 4, a: 1, c: 3, b: 2, e: 5 })).toBe(
      '{"a":1,"b":2,"c":3,"d":4,"e":5}'
    );
    expect(canonicalJson({ a: 1, b: 2, c: 3 })).toBe('{"a":1,"b":2,"c":3}');
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson("ş")).toBe('"ş"');
  });

  test.each([
    [
      { a: Number.NaN },
      "canonicalJson: value.a is NaN, which JSON cannot hold",
    ],
    [[Infinity], "canonicalJson: value[0] is Infinity, which JSON cannot hold"],
    [{ at: new Date(0) }, "canonicalJson: value.at is not a plain object"],
    [{ n: 1n }, "canonicalJson: value.n is a bigint, which JSON cannot hold"],
    [
      { f: () => 1 },
      "canonicalJson: value.f is a function, which JSON cannot hold",
    ],
    [
      [undefined],
      "canonicalJson: value[0] is a undefined, which JSON cannot hold",
    ],
  ])("should refuse %o", (value, message) => {
    expect(() => canonicalJson(value as never)).toThrow(message);
  });
});

describe("uuidV7From, isId, idTime", () => {
  const rest = new Uint8Array(10).fill(0xff);

  test("should place the time and set the version and variant", () => {
    const id = uuidV7From(0x0123456789ab, rest);
    expect(id).toBe("01234567-89ab-7fff-bfff-ffffffffffff");
    expect(isId(id)).toBe(true);
    expect(idTime(id)).toBe(0x0123456789ab);
    expect(uuidV7From(0, new Uint8Array(12))).toBe(
      "00000000-0000-7000-8000-000000000000"
    );
    expect(idTime(uuidV7From(2 ** 48 - 1, rest))).toBe(2 ** 48 - 1);
  });

  test.each([-1, 1.5, 2 ** 48, Number.NaN])(
    "should refuse the time %s",
    (time) => {
      expect(() => uuidV7From(time, rest)).toThrow(RangeError);
    }
  );

  test("should refuse fewer than 10 bytes", () => {
    expect(() => uuidV7From(1, new Uint8Array(9))).toThrow(
      "uuidV7From: rest must hold at least 10 bytes"
    );
  });

  test("should tell a UUIDv7 from anything else", () => {
    expect(isId("0193a3c4-7e21-7a3b-9c4d-2f1e0b9a8c71")).toBe(true);
    expect(isId("0193A3C4-7E21-7A3B-9C4D-2F1E0B9A8C71")).toBe(false);
    expect(isId("0193a3c4-7e21-4a3b-9c4d-2f1e0b9a8c71")).toBe(false);
    expect(isId("0193a3c4-7e21-7a3b-cc4d-2f1e0b9a8c71")).toBe(false);
    expect(isId(42)).toBe(false);
    expect(() => idTime("x")).toThrow('idTime: "x" is not a UUIDv7');
  });
});

describe("createIdGenerator, newId", () => {
  test("should make growing ids within one millisecond and after it", () => {
    const next = createIdGenerator({
      now: () => 1000,
      random: (bytes) => bytes.fill(0),
    });
    const ids = Array.from({ length: 5 }, next);
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(5);
    expect(ids.every((id) => idTime(id) === 1000)).toBe(true);
  });

  test("should borrow the next millisecond when the counter runs out or the clock goes back", () => {
    let clock = 5000;
    const next = createIdGenerator({
      now: () => clock,
      // The seed is the lower half's top (0x7ff): 0x800 more steps reach 0xfff, one more borrows.
      random: (bytes) => bytes.fill(0xff),
    });
    const first = next();
    let last = first;
    for (let step = 0; step < 0x801; step += 1) {
      const id = next();
      expect(id > last).toBe(true);
      last = id;
    }
    expect(idTime(last)).toBe(5001);
    clock = 10;
    const back = next();
    expect(back > last).toBe(true);
    expect(idTime(back)).toBe(5001);
  });

  test("should use the platform clock and randomness by default", () => {
    const before = Date.now();
    const id = createIdGenerator()();
    expect(isId(id)).toBe(true);
    expect(idTime(id)).toBeGreaterThanOrEqual(before);
    const a = newId();
    const b = newId<"party.account">();
    expect(isId(a) && isId(b)).toBe(true);
    expect(b > a).toBe(true);
  });
});

describe("instants and the clock", () => {
  test("should spell an instant and recognise one", () => {
    expect(toInstant(0)).toBe("1970-01-01T00:00:00.000Z");
    expect(isInstant("2026-11-12T07:05:31.123Z")).toBe(true);
    expect(isInstant("2026-02-30T00:00:00.000Z")).toBe(false);
    expect(isInstant("2026-11-12T07:05:31Z")).toBe(false);
    expect(isInstant("2026-11-12T24:00:00.000Z")).toBe(false);
    expect(isInstant(0)).toBe(false);
  });

  test("should recognise a calendar day that exists", () => {
    expect(isCalendarDate("2024-02-29")).toBe(true);
    expect(isCalendarDate("2026-02-29")).toBe(false);
    expect(isCalendarDate("2026-13-01")).toBe(false);
    expect(isCalendarDate("2026-1-01")).toBe(false);
    expect(isCalendarDate(null)).toBe(false);
  });

  test("should only move forward, after the seed, even when the clock goes back", () => {
    let time = Date.parse("2026-11-12T10:00:00.000Z");
    const clock = createUtcClock({
      now: () => time,
      after: "2026-11-12T10:00:00.005Z",
    });
    expect(clock()).toBe("2026-11-12T10:00:00.006Z");
    time += 1000;
    expect(clock()).toBe("2026-11-12T10:00:01.000Z");
    expect(clock()).toBe("2026-11-12T10:00:01.001Z");
    time -= 60_000;
    expect(clock()).toBe("2026-11-12T10:00:01.002Z");
  });

  test("should refuse a seed that is not an instant", () => {
    expect(() => createUtcClock({ after: "yesterday" })).toThrow(
      'createUtcClock: after must be an ISO 8601 UTC instant, received "yesterday"'
    );
  });

  test("should read the system clock by default", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    expect(createUtcClock()()).toBe("2030-01-01T00:00:00.000Z");
    const a = nowUtc();
    const b = nowUtc();
    expect(b > a).toBe(true);
    expect(isInstant(b)).toBe(true);
  });
});

describe("buildTree", () => {
  type Item = { id: string; parent: string | null };
  const keys = {
    id: (row: Item) => row.id,
    parent: (row: Item) => row.parent,
  };
  const shape = (nodes: ReturnType<typeof buildTree<Item>>): unknown =>
    nodes.map((node) => [node.row.id, node.depth, shape(node.children)]);

  test("should nest children in input order with their depth", () => {
    const rows: Item[] = [
      { id: "b", parent: "a" },
      { id: "a", parent: null },
      { id: "c", parent: "b" },
      { id: "d", parent: "a" },
    ];
    expect(shape(buildTree(rows, keys))).toEqual([
      [
        "a",
        0,
        [
          ["b", 1, [["c", 2, []]]],
          ["d", 1, []],
        ],
      ],
    ]);
    expect(buildTree([], keys)).toEqual([]);
  });

  test("should make a record with a missing parent, and every record of a cycle, a top record", () => {
    const rows: Item[] = [
      { id: "x", parent: "gone" },
      { id: "y", parent: "x" },
      { id: "p", parent: "q" },
      { id: "q", parent: "p" },
      { id: "r", parent: "q" },
      { id: "s", parent: "s" },
    ];
    expect(shape(buildTree(rows, keys))).toEqual([
      ["x", 0, [["y", 1, []]]],
      ["p", 0, []],
      ["q", 0, []],
      ["r", 0, []],
      ["s", 0, []],
    ]);
  });
});

describe("searchText, searchWords, ftsQuery", () => {
  test("should fold Turkish letters, lower-case and keep letters and digits", () => {
    expect(searchText("ŞİŞE", null, undefined, "", "Işık-12/A")).toBe(
      "sise isik 12 a"
    );
    expect(searchText("Çağrı  Öğün Üzüm")).toBe("cagri ogun uzum");
    expect(searchText()).toBe("");
    expect(searchText("—")).toBe("");
  });

  test("should split what the user typed into words, at most max", () => {
    expect(searchWords("  Ali  Veli Deli ")).toEqual(["ali", "veli", "deli"]);
    expect(searchWords("Ali Veli Deli", 2)).toEqual(["ali", "veli"]);
    expect(searchWords("  ...  ")).toEqual([]);
  });

  test("should quote each word as a prefix match, or null for nothing to search", () => {
    expect(ftsQuery('ali "OR" veli*')).toBe('"ali"* "or"* "veli"*');
    expect(ftsQuery("a b c", 2)).toBe('"a"* "b"*');
    expect(ftsQuery("  ")).toBeNull();
  });
});

describe("uniqueKey, collisionKey, nodeShortName", () => {
  test("should give one key for case, Turkish letters and spacing", () => {
    expect(uniqueKey("  ışık   kod ")).toBe("ISIK KOD");
    expect(uniqueKey("IŞIK KOD")).toBe("ISIK KOD");
    expect(uniqueKey("Isik kod")).toBe("ISIK KOD");
    // Composed and decomposed spellings are one key; punctuation stays.
    expect(uniqueKey("Çay")).toBe(uniqueKey("Çay"));
    expect(uniqueKey("A-1")).not.toBe(uniqueKey("A1"));
  });

  test("should refuse what is not text", () => {
    expect(() => uniqueKey(5 as never)).toThrow(
      "uniqueKey: expected a string, received number"
    );
  });

  test("should make a key distinct with a node's short name", () => {
    const node = "0193a3c4-7e21-7a3b-9c4d-4a7c2e19ba3f";
    expect(nodeShortName(node)).toBe("A3F");
    expect(nodeShortName(node.toUpperCase())).toBe("A3F");
    expect(collisionKey("C00012", nodeShortName(node))).toBe("C00012-A3F");
    expect(() => nodeShortName("node-1")).toThrow(
      "nodeShortName: expected a node id (a UUID)"
    );
    expect(() => nodeShortName(1 as never)).toThrow(TypeError);
  });
});
