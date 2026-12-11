// The Electron glue: the data process client and host, and a service over IPC. The package never
// imports Electron; the program passes its objects in. The list below IS the entry's public
// contract; this file holds no logic.
import { createDataClient } from "./electron/data-client";
import type {
  DataClient,
  DataClientOptions,
  DataLogger,
  DataPort,
} from "./electron/data-client";
import { ipcInvoke, serveServiceOverIpc } from "./electron/service-ipc";
import type {
  IpcMainLike,
  IpcRendererLike,
  ServeServiceOptions,
} from "./electron/service-ipc";
import { forkDataProcess, serveDataProcess } from "./electron/utility-process";
import type {
  DataProcessServer,
  ForkDataProcessOptions,
  ParentPort,
  UtilityProcessForker,
} from "./electron/utility-process";

export {
  createDataClient,
  forkDataProcess,
  ipcInvoke,
  serveDataProcess,
  serveServiceOverIpc,
};
export type {
  DataClient,
  DataClientOptions,
  DataLogger,
  DataPort,
  DataProcessServer,
  ForkDataProcessOptions,
  IpcMainLike,
  IpcRendererLike,
  ParentPort,
  ServeServiceOptions,
  UtilityProcessForker,
};
