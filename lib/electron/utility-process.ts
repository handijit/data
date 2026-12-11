import type { DataHostApi, DataMessage, DataReply } from "@handijitcom/data";

import type { DataPort } from "./data-client";

/** The part of Electron's `utilityProcess` that `forkDataProcess` uses. */
type UtilityProcessForker = {
  fork: (
    modulePath: string,
    args?: string[],
    options?: {
      serviceName?: string;
      stdio?: "inherit" | "pipe" | "ignore";
      execArgv?: string[];
      env?: Record<string, string | undefined>;
    }
  ) => unknown;
};

/** Options of `forkDataProcess`. */
type ForkDataProcessOptions = {
  /** The process's name in the task manager ("Program veri"). */
  serviceName: string;
  /** Whether the process may collect its garbage on demand when it rests. Default true. */
  exposeGc?: boolean;
  stdio?: "inherit" | "pipe" | "ignore";
  env?: Record<string, string | undefined>;
};

/**
 * Starts the data process with Electron's `utilityProcess` (passed in: the package never imports
 * Electron), as `createDataClient`'s `spawn` wants it.
 */
export const forkDataProcess = (
  utilityProcess: UtilityProcessForker,
  modulePath: string,
  {
    serviceName,
    exposeGc = true,
    stdio = "inherit",
    env,
  }: ForkDataProcessOptions
): DataPort =>
  utilityProcess.fork(modulePath, [], {
    serviceName,
    stdio,
    // At rest the data process collects its garbage and gives the memory back.
    execArgv: exposeGc ? ["--expose-gc"] : [],
    ...(env === undefined ? {} : { env }),
  }) as DataPort;

/** The part of a utility process's `process.parentPort` that `serveDataProcess` uses. */
type ParentPort = {
  on: (
    event: "message",
    listener: (event: { data: DataMessage }) => void
  ) => unknown;
  postMessage: (reply: DataReply) => void;
};

/** What `serveDataProcess` returns: stops serving (for tests; the process just ends). */
type DataProcessServer = { stop: () => void };

/**
 * The data process's entry: answers main's requests through the parent port, one at a time
 * (a backup's copy on its own thread, so the screens are answered meanwhile), and gives memory
 * back after `restAfterMs` of quiet. Call it with `process.parentPort` in the utility process.
 */
export const serveDataProcess = (
  parentPort: ParentPort,
  host: DataHostApi,
  {
    restAfterMs = 3000,
    onExit,
  }: {
    /** Quiet time before the host rests. Default 3 s. */
    restAfterMs?: number;
    /** Registers the host's close for the process's exit (`process.on("exit", …)`). */
    onExit?: (close: () => void) => void;
  } = {}
): DataProcessServer => {
  let resting: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const quiet = (): void => {
    if (resting !== null) clearTimeout(resting);
    resting = null;
  };
  const restLater = (): void => {
    quiet();
    if (stopped) return;
    resting = setTimeout(() => {
      resting = null;
      host.rest();
    }, restAfterMs);
    // An idle timer must not keep the process alive.
    (resting as { unref?: () => void }).unref?.();
  };

  parentPort.on("message", ({ data }) => {
    if (stopped) return;
    quiet();
    if (data.request.type === "copy-to") {
      void host.answerCopy(data.id, data.request).then((reply) => {
        parentPort.postMessage(reply);
        restLater();
      });
      return;
    }
    parentPort.postMessage(host.answer(data.id, data.request));
    restLater();
  });
  onExit?.(() => host.close());

  return {
    stop: () => {
      stopped = true;
      quiet();
    },
  };
};

export type {
  DataProcessServer,
  ForkDataProcessOptions,
  ParentPort,
  UtilityProcessForker,
};
