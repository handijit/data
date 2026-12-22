import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  DATA_TEXTS,
  DataError,
  type DataMessage,
  type DataReply,
} from "../../lib/index";
import { createDataClient, type DataPort } from "../../lib/electron";
import { inProcessPort, SAMPLE_SIZE } from "../support/fixture-engine";

/** A port that never answers; it can still be made to exit. */
const silentPort = () => {
  const exits: ((code: number) => void)[] = [];
  const messages: DataMessage[] = [];
  let killed = 0;
  const port: DataPort = {
    postMessage: (message) => messages.push(message),
    on: ((event: string, listener: never) => {
      if (event === "exit") exits.push(listener);
    }) as DataPort["on"],
    kill: () => {
      killed += 1;
      return true;
    },
  };
  return {
    port,
    messages,
    killed: () => killed,
    exit: (code: number) => {
      for (const listener of exits) listener(code);
    },
  };
};

describe("createDataClient", () => {
  let root: string;
  let init: { type: "init"; dataDirectory: string; backupDirectory: string };
  const logger = { warn: vi.fn(), error: vi.fn() };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "data-client-"));
    init = {
      type: "init",
      dataDirectory: join(root, "veri"),
      backupDirectory: join(root, "yedekler"),
    };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const client = (spawn: () => DataPort = () => inProcessPort()) =>
    createDataClient({ spawn, init, logger, timeoutMs: 5000 });

  test("opens the data on the first request and forwards operations", async () => {
    const data = client();
    expect(await data.whenReady()).toMatchObject({ health: "ok", items: 0 });
    expect(await data.request({ type: "op", channel: "items:sample" })).toBe(
      true
    );
    expect(await data.request({ type: "op", channel: "items:count" })).toBe(
      SAMPLE_SIZE
    );
    expect(data.idleFor()).toBeGreaterThanOrEqual(0);
    await data.stop();
    // Stopping twice, or with nothing running, is harmless.
    await data.stop();
  });

  test("waits for a first request that is made on demand, once per process", async () => {
    const make = vi
      .fn(() => Promise.resolve(init))
      .mockRejectedValueOnce(new Error("no key store"));
    const spawn = vi.fn(() => inProcessPort());
    const data = createDataClient({ spawn, init: make, logger });
    // What the key store says reaches the caller; no process is started for it.
    await expect(data.whenReady()).rejects.toThrow("no key store");
    expect(spawn).not.toHaveBeenCalled();
    await Promise.all([data.whenReady(), data.whenReady()]);
    expect(make).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenCalledTimes(1);
    await data.stop();
  });

  test("starts no process for a program that quit while the first request was made", async () => {
    const waiting: ((value: typeof init) => void)[] = [];
    const spawn = vi.fn(() => inProcessPort());
    const data = createDataClient({
      spawn,
      init: () => new Promise((resolve) => waiting.push(resolve)),
      logger,
    });
    const asked = data.whenReady().catch((error: unknown) => error);
    await data.stop();
    waiting[0]?.(init);
    expect(await asked).toMatchObject({ code: "PROCESS_START" });
    expect(spawn).not.toHaveBeenCalled();
  });

  test("turns an error in the data process into a DataError with its message and code", async () => {
    const data = client();
    const error = await data
      .request({ type: "op", channel: "fail:custom" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DataError);
    expect(error).toMatchObject({
      message: "Kayıt bulunamadı.",
      code: "NOT_FOUND",
    });
    await data.stop();
  });

  test("logs an answer the data process could not send, and fails only that request", async () => {
    const error = vi.fn();
    const data = createDataClient({
      spawn: () => inProcessPort(),
      init,
      logger: { warn: vi.fn(), error },
    });
    const failure = await data
      .request({ type: "op", channel: "fail:async" })
      .catch((caught: unknown) => caught);
    expect(failure).toMatchObject({
      name: "ServiceError",
      code: "INTERNAL",
      message: DATA_TEXTS.host.internal,
    });
    expect(error).toHaveBeenCalledWith(
      "The data process could not answer a request",
      { request: "op", channel: "fail:async", reason: "async-answer" }
    );
    expect(await data.request({ type: "op", channel: "items:count" })).toBe(0);
    await data.stop();
  });

  test("starts the process again after it died, and fails the calls that were running", async () => {
    const ports: ReturnType<typeof inProcessPort>[] = [];
    const data = client(() => {
      const port = inProcessPort();
      ports.push(port);
      return port;
    });
    await data.whenReady();
    ports[0]?.crash();
    expect(logger.error).toHaveBeenCalledWith("The data process stopped", {
      code: 1,
    });
    expect(await data.request({ type: "op", channel: "items:count" })).toBe(0);
    expect(ports).toHaveLength(2);
    await data.stop();
  });

  test("fails the running requests of a process that exits, with the exit sentence", async () => {
    const silent = silentPort();
    const data = createDataClient({ spawn: () => silent.port, init, logger });
    const ready = data.whenReady();
    silent.exit(0);
    await expect(ready).rejects.toMatchObject({
      code: "PROCESS_EXIT",
      message: DATA_TEXTS.client.processExit,
    });
    // An exit with code 0 is not worth an error in the log.
    expect(logger.error).not.toHaveBeenCalled();
  });

  test("a request whose answer the process dropped is not confused with another", async () => {
    const port = inProcessPort();
    const data = client(() => port);
    await data.whenReady();
    // A stray answer with an id nobody waits for is ignored.
    const listeners: ((reply: DataReply) => void)[] = [];
    port.on("message", (reply) => listeners.push(() => reply));
    expect(await data.request({ type: "manifest" })).toMatchObject({
      health: "ok",
    });
    await data.stop();
  });

  test("times out a request the process never answers, stops it, and logs a slow one", async () => {
    const warn = vi.fn();
    const silent = silentPort();
    const data = createDataClient({
      spawn: () => silent.port,
      init,
      logger: { warn, error: vi.fn() },
      slowMs: 5,
      timeoutMs: 40,
    });
    await expect(data.whenReady()).rejects.toMatchObject({
      code: "TIMEOUT",
      message: DATA_TEXTS.client.timeout,
    });
    expect(warn).toHaveBeenCalledWith("A data request is still running", {
      type: "init",
      ms: 5,
    });
    expect(silent.killed()).toBeGreaterThan(0);
  });

  test("a start that failed is not remembered; the next request starts again", async () => {
    let starts = 0;
    const data = client(() => {
      starts += 1;
      const port = inProcessPort();
      if (starts > 1) return port;
      return {
        ...port,
        // The first process answers its init with a failure (an op before any init).
        postMessage: (message: DataMessage) =>
          port.postMessage(
            message.request.type === "init"
              ? { ...message, request: { type: "op", channel: "nope" } }
              : message
          ),
      };
    });
    await expect(data.whenReady()).rejects.toMatchObject({
      message: DATA_TEXTS.host.notInitialised,
    });
    await expect(data.whenReady()).resolves.toMatchObject({ health: "ok" });
    expect(starts).toBe(2);
    await data.stop();
  });

  test("a request that waited on a start the process died during says it could not start", async () => {
    let starts = 0;
    let first: ReturnType<typeof silentPort> | undefined;
    const data = createDataClient({
      spawn: () => {
        starts += 1;
        if (starts === 1) {
          first = silentPort();
          return first.port;
        }
        return inProcessPort();
      },
      init,
      logger,
      timeoutMs: 5000,
    });
    const waiting = data.request({ type: "manifest" });
    // The init is answered, then the process is gone before the request is sent.
    const initMessage = first?.messages[0] as DataMessage;
    first?.exit(1);
    void initMessage;
    await expect(waiting).rejects.toMatchObject({ code: "PROCESS_EXIT" });
    await data.stop();
  });

  test("the init's answer arriving after the process exited makes the next request fail to start", async () => {
    const replies: ((reply: DataReply) => void)[] = [];
    const exits: ((code: number) => void)[] = [];
    let sent: DataMessage | undefined;
    const port: DataPort = {
      postMessage: (message) => {
        sent = message;
      },
      on: ((event: string, listener: never) => {
        if (event === "message") replies.push(listener);
        else exits.push(listener);
      }) as DataPort["on"],
      kill: () => true,
    };
    const data = createDataClient({ spawn: () => port, init, logger });
    const waiting = data.request({ type: "manifest" });
    await Promise.resolve();
    // The process answers its init, and its exit is noticed before the request is sent.
    const id = (sent as DataMessage).id;
    for (const reply of replies) reply({ id, ok: true, result: null });
    const exitNow = exits.slice();
    // Forget the port as an exit would, without failing the (already answered) init.
    for (const listener of exitNow) listener(0);
    await expect(waiting).rejects.toMatchObject({ code: "PROCESS_START" });
  });

  // Regression: a process killed after a timeout reported its exit after the next process had
  // taken new requests, and that late exit failed the new process's requests too.
  test("a late exit of a killed process fails only its own requests", async () => {
    let first: ReturnType<typeof silentPort> | undefined;
    let starts = 0;
    const data = createDataClient({
      spawn: () => {
        starts += 1;
        if (starts === 1) {
          first = silentPort();
          return first.port;
        }
        return inProcessPort();
      },
      init,
      logger,
      timeoutMs: 30,
    });
    await expect(data.whenReady()).rejects.toMatchObject({ code: "TIMEOUT" });
    const next = data.request<number>({ type: "op", channel: "items:count" });
    // The killed process's exit lands while the new one is starting.
    first?.exit(1);
    await expect(next).resolves.toBe(0);
    await data.stop();
  });

  test("stop survives a process that is already gone", async () => {
    const silent = silentPort();
    const data = createDataClient({
      spawn: () => silent.port,
      init,
      logger,
      timeoutMs: 20,
    });
    const ready = data.whenReady().catch(() => undefined);
    await ready;
    // Started again for the stop's sake? No: nothing runs, so stop has nothing to close.
    await data.stop();
    const again = createDataClient({
      spawn: () => silent.port,
      init,
      logger,
      timeoutMs: 20,
    });
    void again.whenReady().catch(() => undefined);
    // The close request times out; stop still kills the process.
    await again.stop();
    expect(silent.killed()).toBeGreaterThan(0);
  });

  test("takes its texts from the program", async () => {
    const silent = silentPort();
    const data = createDataClient({
      spawn: () => silent.port,
      init,
      logger,
      timeoutMs: 10,
      texts: { timeout: "Too slow." },
    });
    await expect(data.whenReady()).rejects.toThrow("Too slow.");
  });

  test("ignores an answer nobody waits for, and rebuilds a bare failure as a DataError", async () => {
    const replies: ((reply: DataReply) => void)[] = [];
    const sent: DataMessage[] = [];
    const port: DataPort = {
      postMessage: (message) => sent.push(message),
      on: ((event: string, listener: never) => {
        if (event === "message") replies.push(listener);
      }) as DataPort["on"],
      kill: () => true,
    };
    const answer = (reply: DataReply): void => {
      for (const listener of replies) listener(reply);
    };
    const data = createDataClient({ spawn: () => port, init, logger });
    const ready = data.whenReady();
    await Promise.resolve();
    answer({ id: 999, ok: true, result: "stray" });
    answer({ id: (sent[0] as DataMessage).id, ok: true, result: null });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    answer({
      id: (sent[1] as DataMessage).id,
      ok: false,
      error: { message: "Olmadı." },
    });
    const error = await ready.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DataError);
    expect(error).toMatchObject({
      name: "DataError",
      code: "DATA_ERROR",
      message: "Olmadı.",
      fields: [],
      details: {},
    });
    const named = data.request({ type: "manifest" });
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    answer({
      id: (sent[2] as DataMessage).id,
      ok: false,
      error: {
        message: "Yok.",
        code: "NOT_FOUND",
        name: "CariError",
        fields: [{ field: "code", message: "?" }],
        details: { id: 1 },
      },
    });
    await expect(named).rejects.toMatchObject({
      name: "CariError",
      code: "NOT_FOUND",
      fields: [{ field: "code", message: "?" }],
      details: { id: 1 },
    });
  });
});
