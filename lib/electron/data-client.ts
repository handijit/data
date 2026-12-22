import { DATA_TEXTS, DataError } from "@handijitcom/data";
import type {
  DataMessage,
  DataFailure,
  DataReply,
  JsonValue,
  DataRequest,
  DataTexts,
} from "@handijitcom/data";

/** Main's error for a failure the data process answered: its name, code, fields and details kept. */
const dataErrorOf = (failure: DataFailure): DataError => {
  const error = new DataError(failure.message, failure.code, {
    fields: failure.fields ?? [],
    details: (failure.details ?? {}) as Readonly<Record<string, JsonValue>>,
  });
  if (failure.name !== undefined) error.name = failure.name;
  return error;
};

/** The part of an Electron `UtilityProcess` the client uses (tests pass a fake). */
type DataPort = {
  postMessage: (message: DataMessage) => void;
  on: ((event: "message", listener: (reply: DataReply) => void) => unknown) &
    ((event: "exit", listener: (code: number) => void) => unknown);
  kill: () => boolean;
};

/**
 * Where the client reports a slow request, a process that stopped and an answer the process
 * could not send (`INTERNAL`).
 */
type DataLogger = {
  warn: (message: string, context?: Record<string, unknown>) => void;
  error: (message: string, context?: Record<string, unknown>) => void;
};

type InitRequest = Extract<DataRequest, { type: "init" }>;

/** Options of `createDataClient`. */
type DataClientOptions = {
  /** Starts the data process (`forkDataProcess`). */
  spawn: () => DataPort;
  /**
   * The first request every new process gets, or what makes it: an encrypted file's key comes
   * from the operating system's key store, which may not be asked before the window is up.
   */
  init: InitRequest | (() => Promise<InitRequest>);
  logger: DataLogger;
  /** After this long a request still running is logged. Default 2 minutes. */
  slowMs?: number;
  /** After this long the process is stopped and the request fails. Default 30 minutes. */
  timeoutMs?: number;
  texts?: Partial<DataTexts["client"]>;
};

/** Main's side of the data process. */
type DataClient = {
  /** Sends a request (starting the process if needed) and resolves with its answer. */
  request: <T>(request: DataRequest) => Promise<T>;
  /** Closes the database and stops the process (the program quits). */
  stop: () => Promise<void>;
  /** Starts the process if needed and resolves with the manifest. */
  whenReady: () => Promise<unknown>;
  /** Milliseconds since anything last asked the data process (background work waits). */
  idleFor: () => number;
};

type Pending = {
  port: DataPort;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  slow: ReturnType<typeof setTimeout>;
};

/**
 * Talks to the data process: one promise per request, matched by id. If the process dies it is
 * started again on the next request and given the same `init`, so a crash costs one failed
 * call, not the session. A slow request is waited for (a 50 000-row import, a 1 GB backup):
 * after `slowMs` it is only logged, since giving up on it while it still runs would leave its
 * outcome unknown. After `timeoutMs` the process is stopped, which undoes the unfinished
 * write, so the answer ("not saved") is true.
 */
export const createDataClient = ({
  spawn,
  init,
  logger,
  slowMs = 120_000,
  timeoutMs = 30 * 60_000,
  texts: customTexts = {},
}: DataClientOptions): DataClient => {
  const texts = { ...DATA_TEXTS.client, ...customTexts };
  let port: DataPort | null = null;
  let ready: Promise<unknown> | null = null;
  let nextId = 1;
  // Set while the program quits: the process then ends on purpose, which is not worth an error.
  let isStopping = false;
  const pending = new Map<number, Pending>();

  const settle = (id: number): Pending | undefined => {
    const entry = pending.get(id);
    if (entry === undefined) return undefined;
    pending.delete(id);
    clearTimeout(entry.timer);
    clearTimeout(entry.slow);
    return entry;
  };

  const forget = (target: DataPort): void => {
    if (port === target) {
      port = null;
      ready = null;
    }
  };

  const send = (request: DataRequest, target: DataPort): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      const slow = setTimeout(
        () => {
          logger.warn("A data request is still running", {
            type: request.type,
            ms: slowMs,
          });
        },
        Math.min(slowMs, timeoutMs)
      );
      const timer = setTimeout(() => {
        settle(id);
        reject(new DataError(texts.timeout, "TIMEOUT"));
        // Stopping the process undoes what it had not committed; the next request restarts it.
        forget(target);
        target.kill();
      }, timeoutMs);
      pending.set(id, { port: target, resolve, reject, timer, slow });
      target.postMessage({ id, request });
    });

  const start = async (first: InitRequest): Promise<unknown> => {
    // The program quit while the key was being fetched: no process is left behind.
    if (isStopping) throw new DataError(texts.processStart, "PROCESS_START");
    const child = spawn();
    port = child;
    child.on("message", (reply) => {
      const entry = settle(reply.id);
      if (entry === undefined) return;
      if (reply.ok) entry.resolve(reply.result);
      else {
        // The data process could not send what a handler answered (a bug): the log says which.
        if (reply.error.code === "INTERNAL")
          logger.error("The data process could not answer a request", {
            ...reply.error.details,
          });
        entry.reject(dataErrorOf(reply.error));
      }
    });
    child.on("exit", (code) => {
      forget(child);
      if (code !== 0 && !isStopping)
        logger.error("The data process stopped", { code });
      // Only this process's requests fail: one killed after a timeout may report its exit
      // after the next process already took new requests.
      for (const [id, entry] of [...pending]) {
        if (entry.port !== child) continue;
        settle(id);
        entry.reject(new DataError(texts.processExit, "PROCESS_EXIT"));
      }
    });
    return send(first, child);
  };

  // When the last request was asked: background work (the daily backup) waits for a pause.
  let lastRequestAt = Date.now();
  const request = async <T>(message: DataRequest): Promise<T> => {
    lastRequestAt = Date.now();
    isStopping = false;
    if (ready === null) {
      const starting =
        typeof init === "function" ? init().then(start) : start(init);
      ready = starting;
      // A start that failed is not remembered: the next request starts the process again
      // instead of failing forever with the first error.
      starting.catch(() => {
        if (ready !== starting) return;
        const failed = port;
        port = null;
        ready = null;
        failed?.kill();
      });
    }
    await ready;
    const current = port;
    if (current === null)
      throw new DataError(texts.processStart, "PROCESS_START");
    return (await send(message, current)) as T;
  };

  const stop = async (): Promise<void> => {
    isStopping = true;
    const current = port;
    if (current === null) return;
    try {
      await send({ type: "close" }, current);
    } catch {
      // The process may already be gone when the program quits; the database is in WAL
      // mode and loses nothing that was committed.
    }
    forget(current);
    current.kill();
  };

  return {
    request,
    stop,
    whenReady: () => request({ type: "manifest" }),
    idleFor: () => Date.now() - lastRequestAt,
  };
};

export type { DataClient, DataClientOptions, DataLogger, DataPort };
