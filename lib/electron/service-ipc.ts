import { DATA_TEXTS } from "@handijitcom/data";
import type { ServiceDispatcher, ServiceReply } from "@handijitcom/data";

/** The part of Electron's `ipcMain` the bridge uses (pass `ipcMain` from "electron"). */
export type IpcMainLike<Event> = {
  handle: (
    channel: string,
    listener: (event: Event, ...args: unknown[]) => Promise<unknown>
  ) => void;
  removeHandler: (channel: string) => void;
};

/** The part of Electron's `ipcRenderer` the preload uses (pass `ipcRenderer` from "electron"). */
export type IpcRendererLike = {
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
};

/** Options of `serveServiceOverIpc`. */
export type ServeServiceOptions<Event, Context> = {
  ipcMain: IpcMainLike<Event>;
  /** One channel per service (`cari`, `kasa`). */
  channel: string;
  dispatch: ServiceDispatcher<Context>;
  /** The program's sender check (the frame's origin); a refused sender is answered `FORBIDDEN`. */
  allow: (event: Event) => boolean;
  /** The call's context from the event (the signed-in user of that window). */
  context?: (event: Event) => Context;
  /** The refusal's sentence for a sender `allow` refused; default `DATA_TEXTS.service.forbidden`. */
  forbiddenText?: string;
};

/**
 * Answers a service's calls on one IPC channel in main (`ipcMain.handle(channel, …)`): each
 * call is `(method, args)`, checked by `allow` (the sender), then handed to the dispatcher.
 * Answers a function that removes the handler.
 * https://www.electronjs.org/docs/latest/api/ipc-main#ipcmainhandlechannel-listener
 */
export const serveServiceOverIpc = <Event, Context = undefined>({
  ipcMain,
  channel,
  dispatch,
  allow,
  context,
  forbiddenText = DATA_TEXTS.service.forbidden,
}: ServeServiceOptions<Event, Context>): (() => void) => {
  if (typeof channel !== "string" || channel === "")
    throw new TypeError("serveServiceOverIpc: name the channel");
  ipcMain.handle(
    channel,
    async (event, method, args): Promise<ServiceReply> => {
      if (!allow(event))
        return {
          ok: false,
          error: {
            name: "ServiceError",
            code: "FORBIDDEN",
            message: forbiddenText,
            fields: [],
            details: {},
          },
        };
      return dispatch(method, args, context?.(event));
    }
  );
  return () => {
    ipcMain.removeHandler(channel);
  };
};

/**
 * The preload's half: the `invoke` a service client takes, over one channel
 * (`createServiceClient({ methods, invoke: ipcInvoke(ipcRenderer, "cari") })`).
 * https://www.electronjs.org/docs/latest/api/ipc-renderer#ipcrendererinvokechannel-args
 */
export const ipcInvoke =
  (
    ipcRenderer: IpcRendererLike,
    channel: string
  ): ((method: string, args: readonly unknown[]) => Promise<unknown>) =>
  (method, args) =>
    ipcRenderer.invoke(channel, method, args);
