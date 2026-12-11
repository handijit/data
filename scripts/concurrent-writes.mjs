// Twenty devices writing at once: twenty concurrent writes, 50 ms per operation, nothing lost.
// The data process owns the file and answers one request at a time, so concurrent writers from
// the local network queue in front of it: each device sends a write (a mark with a numbered
// receipt: a journaled store insert and a series number in one transaction), waits for the
// answer and sends the next. A request's time is its wait in the queue plus its own work,
// measured from when it was sent. `npm run bench` runs it on the built package against a file
// on disk and checks that nothing is lost.
import { performance } from "node:perf_hooks";

/**
 * @param {{
 *   index: typeof import("../lib/index"),
 *   node: typeof import("../lib/node"),
 *   sqlite: typeof import("../lib/sqlite"),
 *   path: string,
 *   devices?: number,
 *   writesPerDevice?: number,
 * }} options
 */
export const runConcurrentWrites = async ({
  index,
  node,
  sqlite,
  path,
  devices = 20,
  writesPerDevice = 25,
}) => {
  const MARK = index.defineTable({
    name: "bench_mark",
    prefix: "bench_",
    class: "ledger",
    columns: {
      device: { type: "integer" },
      receipt: { type: "text" },
      amount: { type: "integer", scale: "kurus" },
    },
  });
  const db = node.openDatabase({
    path,
    migrations: [
      {
        version: 1,
        name: "bench",
        up: (raw) => {
          sqlite.migrateDataTables(raw);
          sqlite.migrateModule(raw, {
            name: "bench",
            steps: [
              `CREATE TABLE bench_mark (${sqlite.COMMON_COLUMNS_SQL}, device INTEGER NOT NULL, receipt TEXT NOT NULL UNIQUE, amount INTEGER NOT NULL)`,
            ],
          });
        },
      },
    ],
  });
  const context = sqlite.createDataContext(db.raw, {
    transaction: db.transaction,
    actor: () => "device",
  });
  const marks = sqlite.createStore(context, MARK);
  const sequences = sqlite.createSequences(context);

  // The data process: one request at a time, each in its own turn of the event loop, as
  // messages arrive over the port.
  const queue = [];
  let serving = false;
  const serve = () => {
    if (serving) return;
    serving = true;
    const next = () => {
      const job = queue.shift();
      if (job === undefined) {
        serving = false;
        return;
      }
      try {
        job.resolve(job.work());
      } catch (error) {
        job.reject(error);
      }
      setImmediate(next);
    };
    setImmediate(next);
  };
  const request = (work) =>
    new Promise((resolve, reject) => {
      queue.push({ work, resolve, reject });
      serve();
    });

  const times = [];
  const device = async (number) => {
    for (let write = 0; write < writesPerDevice; write += 1) {
      const sent = performance.now();
      await request(() =>
        context.transaction(() => {
          const receipt = sequences.next("bench.receipt", {
            prefix: "M-",
            width: 6,
            node: false,
          });
          return marks.insert({
            device: number,
            receipt: receipt.text,
            amount: 100 * (write + 1),
          });
        })
      );
      times.push(performance.now() - sent);
    }
  };
  const started = performance.now();
  await Promise.all(
    Array.from({ length: devices }, (_, number) => device(number + 1))
  );
  const elapsed = performance.now() - started;

  const rows = db.get(
    "SELECT COUNT(*) AS n, COUNT(DISTINCT receipt) AS receipts FROM bench_mark"
  );
  const perDevice = db.all(
    "SELECT device, COUNT(*) AS n FROM bench_mark GROUP BY device ORDER BY device"
  );
  const result = {
    devices,
    writesPerDevice,
    rows: rows.n,
    receipts: rows.receipts,
    perDevice: perDevice.map((row) => row.n),
    lastReceipt: sequences.peek("bench.receipt"),
    journal: context.journal.verify(),
    times: [...times].sort((a, b) => a - b),
    elapsed,
  };
  db.close();
  return result;
};

/** The q-quantile of sorted times (nearest rank). */
export const quantile = (sorted, q) =>
  sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
