import { describe, expect, test, vi } from "vitest";

import {
  DATA_TEXTS,
  type DataHostApi,
  type DataMessage,
  type DataReply,
} from "../../lib/index";
import {
  forkDataProcess,
  serveDataProcess,
  type ParentPort,
} from "../../lib/electron";

const fakeHost = () =>
  ({
    answer: vi.fn(
      (id: number) => ({ id, ok: true, result: "answered" }) as DataReply
    ),
    answerCopy: vi.fn((id: number) =>
      Promise.resolve({ id, ok: true, result: "copied" } as DataReply)
    ),
    rest: vi.fn<() => void>(),
    close: vi.fn<() => void>(),
  }) satisfies DataHostApi;

/** A parent port that copies each reply as Electron's does: structured clone, or it throws. */
const parentPort = () => {
  let listener: ((event: { data: DataMessage }) => void) | undefined;
  const posted: DataReply[] = [];
  const port: ParentPort = {
    on: (_event, next) => {
      listener = next;
    },
    postMessage: (reply) => posted.push(structuredClone(reply)),
  };
  return {
    port,
    posted,
    send: (data: DataMessage) => listener?.({ data }),
  };
};

describe("forkDataProcess", () => {
  test("forks the module with a service name and the collector exposed", () => {
    const fork = vi.fn(() => ({ fake: true }));
    expect(
      forkDataProcess({ fork }, "/app/data-worker.js", {
        serviceName: "Stok veri",
      })
    ).toEqual({ fake: true });
    expect(fork).toHaveBeenCalledWith("/app/data-worker.js", [], {
      serviceName: "Stok veri",
      stdio: "inherit",
      execArgv: ["--expose-gc"],
    });
    forkDataProcess({ fork }, "/w.js", {
      serviceName: "x",
      exposeGc: false,
      stdio: "pipe",
      env: { A: "1" },
    });
    expect(fork).toHaveBeenLastCalledWith("/w.js", [], {
      serviceName: "x",
      stdio: "pipe",
      execArgv: [],
      env: { A: "1" },
    });
  });
});

describe("serveDataProcess", () => {
  test("answers requests through the parent port and rests after a quiet while", () => {
    vi.useFakeTimers();
    const host = fakeHost();
    const parent = parentPort();
    const onExit = vi.fn();
    serveDataProcess(parent.port, host, { restAfterMs: 100, onExit });
    parent.send({ id: 1, request: { type: "manifest" } });
    expect(parent.posted).toEqual([{ id: 1, ok: true, result: "answered" }]);
    vi.advanceTimersByTime(50);
    // A new request before the quiet time is over pushes the rest back.
    parent.send({ id: 2, request: { type: "manifest" } });
    vi.advanceTimersByTime(60);
    expect(host.rest).not.toHaveBeenCalled();
    vi.advanceTimersByTime(40);
    expect(host.rest).toHaveBeenCalledOnce();
    // The host closes with the process.
    const close = onExit.mock.calls[0]?.[0] as () => void;
    close();
    expect(host.close).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  test("takes a backup copy through the host's thread, answering when it is done", async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    const parent = parentPort();
    const server = serveDataProcess(parent.port, host);
    parent.send({ id: 7, request: { type: "copy-to", path: "/b.db" } });
    expect(host.answerCopy).toHaveBeenCalledWith(7, {
      type: "copy-to",
      path: "/b.db",
    });
    await vi.waitFor(() => expect(parent.posted).toHaveLength(1));
    expect(parent.posted[0]).toEqual({ id: 7, ok: true, result: "copied" });
    vi.advanceTimersByTime(3000);
    expect(host.rest).toHaveBeenCalledOnce();
    // Stopped: nothing more is answered and no rest is scheduled.
    server.stop();
    parent.send({ id: 8, request: { type: "manifest" } });
    expect(parent.posted).toHaveLength(1);
    vi.useRealTimers();
  });

  test("a copy that finishes after the server stopped schedules no rest", async () => {
    vi.useFakeTimers();
    const host = fakeHost();
    let finish: (reply: DataReply) => void = () => undefined;
    host.answerCopy.mockImplementation(
      () => new Promise<DataReply>((resolve) => (finish = resolve))
    );
    const parent = parentPort();
    const server = serveDataProcess(parent.port, host);
    parent.send({ id: 1, request: { type: "copy-to", path: "/c.db" } });
    server.stop();
    finish({ id: 1, ok: true, result: null });
    await vi.waitFor(() => expect(parent.posted).toHaveLength(1));
    vi.advanceTimersByTime(10_000);
    expect(host.rest).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  test("works without unref (a timer that is a number) and without an exit hook", () => {
    vi.useFakeTimers();
    const host = fakeHost();
    const parent = parentPort();
    const setTimeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((callback: () => void) => {
        callback();
        return 1;
      }) as never);
    serveDataProcess(parent.port, host);
    parent.send({ id: 1, request: { type: "manifest" } });
    expect(host.rest).toHaveBeenCalledOnce();
    setTimeoutSpy.mockRestore();
    vi.useRealTimers();
  });

  test("an answer that is a promise fails its request as INTERNAL; the process keeps answering", async () => {
    const host = fakeHost();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    host.answer
      .mockImplementationOnce(
        (id) =>
          ({ id, ok: true, result: Promise.reject(new Error("x")) }) as never
      )
      .mockImplementationOnce(
        (id) => ({ id, ok: true, result: { then: () => undefined } }) as never
      );
    const parent = parentPort();
    const server = serveDataProcess(parent.port, host);
    const op = { type: "op", channel: "records", input: {} } as const;
    parent.send({ id: 1, request: op });
    parent.send({ id: 2, request: { type: "manifest" } });
    parent.send({ id: 3, request: { type: "manifest" } });
    expect(parent.posted).toEqual([
      {
        id: 1,
        ok: false,
        error: {
          message: DATA_TEXTS.host.internal,
          code: "INTERNAL",
          name: "ServiceError",
          details: {
            request: "op",
            channel: "records",
            reason: "async-answer",
          },
        },
      },
      {
        id: 2,
        ok: false,
        error: expect.objectContaining({
          code: "INTERNAL",
          details: { request: "manifest", reason: "async-answer" },
        }),
      },
      { id: 3, ok: true, result: "answered" },
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    server.stop();
  });

  test("an answer the port cannot copy fails its request as INTERNAL, with the program's text", async () => {
    const host = fakeHost();
    host.answer.mockImplementationOnce(
      (id) => ({ id, ok: true, result: { print: () => "x" } }) as never
    );
    host.answerCopy.mockImplementationOnce((id) =>
      Promise.resolve({ id, ok: true, result: new WeakMap() } as never)
    );
    const parent = parentPort();
    const server = serveDataProcess(parent.port, host, {
      texts: { internal: "Hata." },
    });
    parent.send({ id: 1, request: { type: "op", channel: "print" } });
    parent.send({ id: 2, request: { type: "copy-to", path: "/b.db" } });
    await vi.waitFor(() => expect(parent.posted).toHaveLength(2));
    expect(parent.posted).toEqual([
      {
        id: 1,
        ok: false,
        error: {
          message: "Hata.",
          code: "INTERNAL",
          name: "ServiceError",
          details: {
            request: "op",
            channel: "print",
            reason: "not-cloneable",
            error: expect.any(String),
          },
        },
      },
      {
        id: 2,
        ok: false,
        error: expect.objectContaining({
          code: "INTERNAL",
          details: expect.objectContaining({
            request: "copy-to",
            reason: "not-cloneable",
          }),
        }),
      },
    ]);
    parent.send({ id: 3, request: { type: "manifest" } });
    expect(parent.posted[2]).toEqual({ id: 3, ok: true, result: "answered" });
    server.stop();
  });
});
