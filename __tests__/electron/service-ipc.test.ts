import { describe, expect, test, vi } from "vitest";

import { createServiceDispatcher, DATA_TEXTS } from "../../lib/index";
import { ipcInvoke, serveServiceOverIpc } from "../../lib/electron";
import type { IpcMainLike } from "../../lib/electron";

type Event = { origin: string; user: string };

/** An ipcMain that keeps its handlers so a test can call them as Electron would. */
const fakeIpcMain = () => {
  const handlers = new Map<
    string,
    (event: Event, ...args: unknown[]) => Promise<unknown>
  >();
  const ipcMain: IpcMainLike<Event> = {
    handle: vi.fn((channel, listener) => {
      handlers.set(channel, listener);
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  };
  return { ipcMain, handlers };
};

const service = {
  whoAmI: (actor: string) => actor,
};

describe("serveServiceOverIpc", () => {
  const dispatch = createServiceDispatcher<
    { greet: (name: string) => string },
    "greet",
    string
  >({
    methods: ["greet"],
    service: (actor) => ({ greet: (name: string) => `${actor}: ${name}` }),
  });
  const APP: Event = { origin: "app://program", user: "u1" };
  const OTHER: Event = { origin: "https://evil.example", user: "u2" };

  test("should answer an allowed sender's call with the context the event gives", async () => {
    const { ipcMain, handlers } = fakeIpcMain();
    const stop = serveServiceOverIpc<Event, string>({
      ipcMain,
      channel: "cari",
      dispatch,
      allow: (event) => event.origin === "app://program",
      context: (event) => event.user,
    });
    expect(ipcMain.handle).toHaveBeenCalledWith("cari", expect.any(Function));
    const handler = handlers.get("cari");
    expect(await handler?.(APP, "greet", ["Ada"])).toEqual({
      ok: true,
      value: "u1: Ada",
    });
    stop();
    expect(ipcMain.removeHandler).toHaveBeenCalledWith("cari");
    expect(handlers.has("cari")).toBe(false);
  });

  test("should refuse a sender allow refuses with FORBIDDEN, without dispatching", async () => {
    const { ipcMain, handlers } = fakeIpcMain();
    const spy = vi.fn(dispatch);
    serveServiceOverIpc<Event, string>({
      ipcMain,
      channel: "cari",
      dispatch: spy,
      allow: () => false,
    });
    expect(await handlers.get("cari")?.(OTHER, "greet", ["x"])).toEqual({
      ok: false,
      error: {
        name: "ServiceError",
        code: "FORBIDDEN",
        message: DATA_TEXTS.service.forbidden,
        fields: [],
        details: {},
      },
    });
    expect(spy).not.toHaveBeenCalled();
    serveServiceOverIpc<Event, string>({
      ipcMain,
      channel: "kasa",
      dispatch: spy,
      allow: () => false,
      forbiddenText: "Yasak.",
    });
    expect(await handlers.get("kasa")?.(OTHER, "greet", [])).toMatchObject({
      error: { message: "Yasak." },
    });
  });

  test("should dispatch without a context when none is given", async () => {
    const { ipcMain, handlers } = fakeIpcMain();
    const plain = createServiceDispatcher<typeof service>({
      methods: ["whoAmI"],
      service,
    });
    serveServiceOverIpc<Event>({
      ipcMain,
      channel: "plain",
      dispatch: plain,
      allow: () => true,
    });
    expect(await handlers.get("plain")?.(APP, "whoAmI", ["me"])).toEqual({
      ok: true,
      value: "me",
    });
  });

  test("should refuse a channel that is empty or not text", () => {
    const { ipcMain } = fakeIpcMain();
    for (const channel of ["", 4 as never])
      expect(() =>
        serveServiceOverIpc<Event, string>({
          ipcMain,
          channel,
          dispatch,
          allow: () => true,
        })
      ).toThrow("serveServiceOverIpc: name the channel");
    expect(ipcMain.handle).not.toHaveBeenCalled();
  });
});

describe("ipcInvoke", () => {
  test("should send the method and its arguments on the channel", async () => {
    const ipcRenderer = { invoke: vi.fn(async () => Promise.resolve("reply")) };
    const invoke = ipcInvoke(ipcRenderer, "cari");
    expect(await invoke("find", ["C1"])).toBe("reply");
    expect(ipcRenderer.invoke).toHaveBeenCalledWith("cari", "find", ["C1"]);
  });
});
