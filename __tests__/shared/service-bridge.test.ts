import { describe, expect, test, vi } from "vitest";

import {
  BackupError,
  createLocalClient,
  createServiceClient,
  createServiceDispatcher,
  createSyncServiceDispatcher,
  DATA_TEXTS,
  isThenable,
  DataError,
  ServiceError,
} from "../../lib/index";
import type { ServiceFailure, ServiceReply } from "../../lib/index";

class CariError extends ServiceError<"NOT_FOUND" | "LOCKED"> {
  constructor(message: string, code: "NOT_FOUND" | "LOCKED") {
    super(message, code, { fields: [{ field: "code", message: "?" }] });
    this.name = "CariError";
  }
}

type Cari = {
  find: (code: string) => { code: string };
  save: (name: string) => Promise<number>;
  locked: () => never;
  broken: () => never;
  odd: () => never;
  version: number;
};

const cari = (): Cari => ({
  find: (code) => ({ code }),
  save: async (name) => Promise.resolve(name.length),
  locked: () => {
    throw new CariError("Kayıt kilitli.", "LOCKED");
  },
  broken: () => {
    throw new Error("a bug");
  },
  odd: () => {
    throw new RangeError("bad input");
  },
  version: 1,
});

const METHODS = ["find", "save", "locked", "broken", "odd"] as const;

const failureOf = (reply: ServiceReply): ServiceFailure => {
  if (reply.ok) throw new Error("expected a failure");
  return reply.error;
};

describe("createServiceDispatcher", () => {
  test("should answer a method's value, awaiting a promise", async () => {
    const dispatch = createServiceDispatcher<Cari>({
      methods: METHODS,
      service: cari(),
    });
    expect(await dispatch("find", ["C1"])).toEqual({
      ok: true,
      value: { code: "C1" },
    });
    expect(await dispatch("save", ["Ada"])).toEqual({ ok: true, value: 3 });
  });

  test("should refuse an unknown name, a name that is not text and arguments that are not a list", async () => {
    const dispatch = createServiceDispatcher<Cari>({
      methods: METHODS,
      service: cari(),
    });
    expect(failureOf(await dispatch("version", []))).toEqual({
      name: "ServiceError",
      code: "UNKNOWN_METHOD",
      message: DATA_TEXTS.service.unknownMethod,
      fields: [],
      details: {},
    });
    expect(failureOf(await dispatch(42, [])).code).toBe("UNKNOWN_METHOD");
    expect(failureOf(await dispatch("find", "C1"))).toMatchObject({
      code: "INVALID_INPUT",
      message: DATA_TEXTS.service.invalidInput,
    });
  });

  test("should refuse a write while read-only, and let reads and later writes through", async () => {
    let readOnly = true;
    const dispatch = createServiceDispatcher<Cari>({
      methods: METHODS,
      service: cari(),
      writes: ["save"],
      readOnly: () => readOnly,
      texts: { readOnly: "Salt okunur." },
    });
    expect(failureOf(await dispatch("save", ["x"]))).toMatchObject({
      code: "READ_ONLY",
      message: "Salt okunur.",
    });
    expect(await dispatch("find", ["C1"])).toMatchObject({ ok: true });
    readOnly = false;
    expect(await dispatch("save", ["xy"])).toEqual({ ok: true, value: 2 });
  });

  test("should let writes through when no readOnly is given", async () => {
    const dispatch = createServiceDispatcher<Cari>({
      methods: METHODS,
      service: cari(),
      writes: ["save"],
    });
    expect(await dispatch("save", ["abcd"])).toEqual({ ok: true, value: 4 });
  });

  test("should answer a ServiceError as plain data with its name, code and fields", async () => {
    const dispatch = createServiceDispatcher<Cari>({
      methods: METHODS,
      service: cari(),
    });
    expect(failureOf(await dispatch("locked", []))).toEqual({
      name: "CariError",
      code: "LOCKED",
      message: "Kayıt kilitli.",
      fields: [{ field: "code", message: "?" }],
      details: {},
    });
  });

  test("should answer what isRefusal accepts as invalid input and throw any other error", async () => {
    const dispatch = createServiceDispatcher<Cari>({
      methods: METHODS,
      service: cari(),
      isRefusal: (error) => error instanceof RangeError,
    });
    expect(failureOf(await dispatch("odd", [])).code).toBe("INVALID_INPUT");
    await expect(dispatch("broken", [])).rejects.toThrow("a bug");
    // Without isRefusal only ServiceErrors are refusals.
    const strict = createServiceDispatcher<Cari>({
      methods: METHODS,
      service: cari(),
    });
    await expect(strict("odd", [])).rejects.toThrow(RangeError);
  });

  test("should make the service per call from the context, with `this` bound", async () => {
    const make = vi.fn((actor: string) => ({
      actor,
      whoAmI(this: { actor: string }) {
        return this.actor;
      },
    }));
    const dispatch = createServiceDispatcher<
      ReturnType<typeof make>,
      "whoAmI",
      string
    >({ methods: ["whoAmI"], service: make });
    expect(await dispatch("whoAmI", [], "u1")).toEqual({
      ok: true,
      value: "u1",
    });
    expect(make).toHaveBeenCalledWith("u1");
  });

  test("should refuse a bad method list and writes outside it", () => {
    const service = cari();
    expect(() =>
      createServiceDispatcher<Cari>({ methods: [], service })
    ).toThrow(
      "createServiceDispatcher: methods must be a non-empty list of names"
    );
    expect(() =>
      createServiceDispatcher<Cari>({
        methods: "find" as never,
        service,
      })
    ).toThrow(TypeError);
    expect(() =>
      createServiceDispatcher<Cari>({ methods: ["" as never], service })
    ).toThrow(TypeError);
    expect(() =>
      createServiceDispatcher<Cari>({ methods: [1 as never], service })
    ).toThrow(TypeError);
    expect(() =>
      createServiceDispatcher<Cari>({ methods: ["find", "find"], service })
    ).toThrow("createServiceDispatcher: methods names a method twice");
    expect(() =>
      createServiceDispatcher<Cari>({
        methods: ["find"],
        service,
        writes: ["save"],
      })
    ).toThrow(
      "createServiceDispatcher: writes names save, which is not in methods"
    );
  });
});

describe("createSyncServiceDispatcher", () => {
  test("answers a value at once, never a promise, and every reply survives structured clone", () => {
    const dispatch = createSyncServiceDispatcher<Cari>({
      methods: METHODS,
      service: cari(),
      writes: ["save"],
      readOnly: () => true,
      isRefusal: (error) => error instanceof RangeError,
    });
    const replies = [
      dispatch("find", ["C1"]),
      dispatch("locked", []),
      dispatch("odd", []),
      dispatch("save", ["x"]),
      dispatch("version", []),
      dispatch("find", "C1"),
    ];
    for (const reply of replies) {
      expect(isThenable(reply)).toBe(false);
      expect(structuredClone(reply)).toEqual(reply);
    }
    expect(replies[0]).toEqual({ ok: true, value: { code: "C1" } });
    expect(failureOf(replies[1] as ServiceReply)).toMatchObject({
      name: "CariError",
      code: "LOCKED",
    });
    expect(replies.slice(2).map((reply) => failureOf(reply).code)).toEqual([
      "INVALID_INPUT",
      "READ_ONLY",
      "UNKNOWN_METHOD",
      "INVALID_INPUT",
    ]);
    // A bug is thrown for the host, as by the async dispatcher.
    expect(() => dispatch("broken", [])).toThrow("a bug");
  });

  test("a method that answers a promise is a bug: TypeError, its rejection kept quiet", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const dispatch = createSyncServiceDispatcher<{
      later: () => Promise<number>;
    }>({
      methods: ["later"],
      service: { later: () => Promise.reject(new Error("x")) },
    });
    expect(() => dispatch("later", [])).toThrow(
      "createSyncServiceDispatcher: later answered a promise"
    );
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  test("checks its options as the async dispatcher does, and passes the context", () => {
    expect(() =>
      createSyncServiceDispatcher<Cari>({ methods: [], service: cari() })
    ).toThrow("createSyncServiceDispatcher: methods must be a non-empty list");
    expect(() =>
      createSyncServiceDispatcher<Cari, "find">({
        methods: ["find"],
        service: cari(),
        writes: ["save" as never],
      })
    ).toThrow("writes names save, which is not in methods");
    const dispatch = createSyncServiceDispatcher<
      { who: () => string },
      "who",
      string
    >({ methods: ["who"], service: (actor) => ({ who: () => actor }) });
    expect(dispatch("who", [], "u1")).toEqual({ ok: true, value: "u1" });
  });
});

describe("isThenable", () => {
  test("is true for a promise and anything with a then method", () => {
    expect(isThenable(Promise.resolve(1))).toBe(true);
    expect(isThenable({ then: () => undefined })).toBe(true);
    expect(isThenable(Object.assign(() => 1, { then: () => 1 }))).toBe(true);
    for (const value of [null, undefined, 1, "x", { then: 1 }, () => 1])
      expect(isThenable(value)).toBe(false);
  });
});

describe("createServiceClient", () => {
  const failure = (name: string, extra: Partial<ServiceFailure> = {}) => ({
    ok: false,
    error: {
      name,
      code: "X",
      message: "Olmadı.",
      fields: [{ field: "a", message: "b" }],
      details: { n: 1 },
      ...extra,
    },
  });

  test("should send each method's arguments and answer the value", async () => {
    const invoke = vi.fn(async () => Promise.resolve({ ok: true, value: 7 }));
    const client = createServiceClient<Cari, "find" | "save">({
      methods: ["find", "save"],
      invoke,
    });
    expect(Object.keys(client).sort()).toEqual(["find", "save"]);
    expect(await client.save("abc")).toBe(7);
    expect(invoke).toHaveBeenCalledWith("save", ["abc"]);
  });

  test("should rebuild a refusal with a reviver, as a DataError, or as a ServiceError", async () => {
    const replies: unknown[] = [
      failure("CariError"),
      failure("DataError"),
      failure("BackupError"),
      failure("SchemaTooNewError"),
      failure("KasaError"),
      { ok: false, error: { name: "DataError", code: "Y", message: "m" } },
    ];
    const client = createServiceClient<Cari, "find">({
      methods: ["find"],
      invoke: async () => Promise.resolve(replies.shift()),
      errors: {
        CariError: (f) => new CariError(f.message, "NOT_FOUND"),
      },
    });
    const caught = async (): Promise<unknown> =>
      client.find("x").catch((error: unknown) => error);

    const revived = await caught();
    expect(revived).toBeInstanceOf(CariError);
    expect(revived).toMatchObject({ code: "NOT_FOUND" });

    for (const name of ["DataError", "BackupError", "SchemaTooNewError"]) {
      const error = await caught();
      expect(error).toBeInstanceOf(DataError);
      expect(error).not.toBeInstanceOf(BackupError);
      expect(error).toMatchObject({
        name,
        code: "X",
        message: "Olmadı.",
        fields: [{ field: "a", message: "b" }],
        details: { n: 1 },
      });
    }

    const plain = await caught();
    expect(plain).toBeInstanceOf(ServiceError);
    expect(plain).not.toBeInstanceOf(DataError);
    expect(plain).toMatchObject({ name: "KasaError", code: "X" });

    const loose = await caught();
    expect(loose).toMatchObject({ name: "DataError", fields: [], details: {} });
  });

  test.each([
    ["undefined", undefined],
    ["null", null],
    ["a string", "ok"],
    ["ok without a value", { ok: true }],
    ["a failure that is not one", { ok: false, error: { code: "X" } }],
    ["ok that is not a boolean", { ok: "yes", value: 1 }],
  ])("should throw TypeError for a reply that is %s", async (_label, reply) => {
    const client = createServiceClient<Cari, "find">({
      methods: ["find"],
      invoke: async () => Promise.resolve(reply),
    });
    await expect(client.find("x")).rejects.toThrow(
      "createServiceClient: find answered something that is not a ServiceReply; answer it with createServiceDispatcher"
    );
  });

  test("should refuse a bad method list", () => {
    expect(() =>
      createServiceClient<Cari, "find">({
        methods: [],
        invoke: async () => Promise.resolve(null),
      })
    ).toThrow("createServiceClient: methods must be a non-empty list of names");
  });
});

describe("createLocalClient", () => {
  test("should run calls through the dispatcher and a structured clone", async () => {
    const service = {
      echo: (value: { at: Date; list: number[] }) => value,
      fail: (): never => {
        throw new CariError("Yok.", "NOT_FOUND");
      },
    };
    const client = createLocalClient<typeof service>({
      methods: ["echo", "fail"],
      service,
    });
    const input = { at: new Date(0), list: [1, 2] };
    const answer = await client.echo(input);
    expect(answer).toEqual(input);
    expect(answer).not.toBe(input);
    expect(answer.list).not.toBe(input.list);
    await expect(client.fail()).rejects.toMatchObject({
      name: "CariError",
      code: "NOT_FOUND",
    });

    const revived = createLocalClient<typeof service>({
      methods: ["echo", "fail"],
      service,
      errors: { CariError: (f) => new CariError(f.message, "NOT_FOUND") },
    });
    await expect(revived.fail()).rejects.toBeInstanceOf(CariError);
  });
});
