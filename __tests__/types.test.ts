import { describe, expect, expectTypeOf, test } from "vitest";

import { createDataClient } from "../lib/electron";
import type { DataClient } from "../lib/electron";
import {
  createLocalClient,
  createServiceClient,
  defineTable,
  newId,
  uniqueKey,
} from "../lib/index";
import type {
  DataError,
  ServiceError,
  DataReply,
  Id,
  ReadResult,
  Row,
  ServiceClient,
  ServiceReply,
  TableDefinition,
} from "../lib/index";
import { createSearchIndex } from "../lib/node";
import type { SearchIndex } from "../lib/node";
import { readSpreadsheet } from "../lib/sheet";
import { createStore } from "../lib/sqlite";
import type { DataContext, Store } from "../lib/sqlite";

type Cari = {
  open: (code: string) => { id: string; code: string };
  total: () => Promise<number>;
  label: string;
};

describe("type surface", () => {
  test("should brand ids by entity, and keep them plain strings at run time", () => {
    const id = newId<"party.account">();
    expectTypeOf(id).toEqualTypeOf<Id<"party.account">>();
    expectTypeOf(id).toExtend<string>();
    expectTypeOf<Id<"party.account">>().not.toEqualTypeOf<
      Id<"stock.movement">
    >();
    expect(typeof id).toBe("string");
  });

  test("should type a store by its row and its writes as plain records", () => {
    type Item = Row & { id: string; version: number; name: string };
    expectTypeOf(createStore<Item>)
      .parameter(0)
      .toEqualTypeOf<DataContext>();
    expectTypeOf(createStore<Item>).returns.toEqualTypeOf<Store<Item>>();
    expectTypeOf<Store<Item>["get"]>().returns.toEqualTypeOf<
      Item | undefined
    >();
    expectTypeOf<Store<Item>["insert"]>().returns.toEqualTypeOf<Item>();
  });

  test("should turn every service method into a promise of its awaited result, and only methods", () => {
    type Client = ServiceClient<Cari>;
    expectTypeOf<Client["open"]>().toEqualTypeOf<
      (code: string) => Promise<{ id: string; code: string }>
    >();
    expectTypeOf<Client["total"]>().toEqualTypeOf<() => Promise<number>>();
    expectTypeOf<keyof Client>().toEqualTypeOf<"open" | "total">();

    const client = createServiceClient<Cari>({
      methods: ["open", "total"],
      invoke: () => Promise.resolve({ ok: true, value: 1 }),
    });
    expectTypeOf(client.total).returns.resolves.toBeNumber();
    // @ts-expect-error a field of the service is no method of the client
    expect(client.label).toBeUndefined();
  });

  test("should refuse a method name the service does not have", async () => {
    const client = createLocalClient<Cari>({
      // @ts-expect-error `close` is not a method of the service
      methods: ["close"],
      service: {
        open: (code) => ({ id: "1", code }),
        total: () => Promise.resolve(0),
        label: "",
      },
    });
    // What the types refuse fails at run time too: the service has nothing to call.
    await expect(
      (client as unknown as { close: () => Promise<unknown> }).close()
    ).rejects.toThrow(TypeError);
  });

  test("should narrow the replies and results on ok", () => {
    const reply = { id: 1, ok: false, error: { message: "x" } } as DataReply;
    if (reply.ok) expectTypeOf(reply.result).toBeUnknown();
    else expectTypeOf(reply.error.message).toBeString();

    const read = readSpreadsheet(new Uint8Array(), "a.csv");
    if (read.ok)
      expectTypeOf(read.sheets[0]?.name).toEqualTypeOf<string | undefined>();
    else
      expectTypeOf(read.code).toEqualTypeOf<
        "UNSUPPORTED_FORMAT" | "CORRUPT_FILE" | "ENCRYPTED" | "TOO_LARGE"
      >();
    expectTypeOf(read).toEqualTypeOf<ReadResult>();

    const value = { ok: true, value: 3 } as ServiceReply<number>;
    if (value.ok) expectTypeOf(value.value).toBeNumber();
  });

  test("should keep the error classes in one hierarchy", () => {
    expectTypeOf<DataError>().toExtend<ServiceError>();
    expectTypeOf<DataError>().toExtend<Error>();
  });

  test("should take a table spec and refuse an unknown class or column type", () => {
    expectTypeOf(defineTable).returns.toEqualTypeOf<TableDefinition>();
    expect(() =>
      defineTable({
        name: "shop_item",
        prefix: "shop_",
        // @ts-expect-error not a table class
        class: "master",
        columns: {},
      })
    ).toThrow(TypeError);
    expect(() =>
      defineTable({
        name: "shop_item",
        prefix: "shop_",
        class: "main",
        // @ts-expect-error not a column type
        columns: { price: { type: "real" } },
      })
    ).toThrow(TypeError);
  });

  test("should require a string where a key is folded", () => {
    expectTypeOf(uniqueKey).parameter(0).toBeString();
    // @ts-expect-error a number is not a key
    expect(() => uniqueKey(5)).toThrow(TypeError);
  });

  test("should type the entries that wrap a process or a file", () => {
    expectTypeOf(createDataClient).returns.toEqualTypeOf<DataClient>();
    expectTypeOf(createSearchIndex).returns.toEqualTypeOf<SearchIndex>();
  });
});
