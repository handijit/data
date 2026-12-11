import { Worker } from "node:worker_threads";

/**
 * The copy a backup takes (`VACUUM INTO`), on a thread and a connection of its own: at
 * gigabytes it runs for seconds (8 s at 2 GB), and the screens keep being answered meanwhile
 * (WAL lets them read and write beside it; the copy is the snapshot it started from).
 */
const COPY_THREAD = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
let db;
try {
  db = new DatabaseSync(workerData.source);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec("VACUUM INTO '" + workerData.target.replaceAll("'", "''") + "'");
  parentPort.postMessage({ ok: true });
} catch (error) {
  parentPort.postMessage({ ok: false, message: String(error && error.message || error),
    errcode: error && error.errcode, code: error && error.code });
} finally {
  if (db !== undefined && db.isOpen) db.close();
}`;

/** The thread's one answer; a failure always carries the error's message (see `COPY_THREAD`). */
type CopyMessage =
  | { ok: true }
  | { ok: false; message: string; errcode?: number; code?: string };

/** Copies the database at `source` to `target` on its own thread (see `COPY_THREAD`). */
export const copyInThread = (source: string, target: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const thread = new Worker(COPY_THREAD, {
      eval: true,
      workerData: { source, target },
    });
    let settled = false;
    thread.once("message", (message: CopyMessage) => {
      settled = true;
      if (message.ok) resolve();
      else
        reject(
          Object.assign(new Error(message.message), {
            errcode: message.errcode,
            code: message.code,
          })
        );
    });
    thread.once("error", (error) => {
      settled = true;
      reject(error);
    });
    thread.once("exit", (code) => {
      if (!settled)
        reject(new Error(`The copy thread ended (${String(code)})`));
    });
  });
