// The encrypted data file under sudden death, on the built package. A child process answers a
// fixed list of requests through the data host and is killed (SIGKILL) at every file system call
// it makes in turn: just before the call, and with half of a write on the disk. After each death
// the file must open and hold exactly the work that was answered, or that and the one request
// under way, whole; and no file may hold plain text. `npm run verify` runs it after the build.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createDataHost,
  createDataKey,
  createSearchIndex,
  searchIndexTableSql,
} from "../build/node.mjs";

const SELF = fileURLToPath(import.meta.url);
const SECRET = "GIZLIDANISAN";

const makeHost = () =>
  createDataHost({
    databaseFile: "veri.db",
    encrypted: true,
    migrations: [
      {
        version: 1,
        name: "core",
        up: (db) =>
          db.exec(`CREATE TABLE visit (id TEXT PRIMARY KEY NOT NULL, note TEXT NOT NULL);
            CREATE TABLE visit_line (visit_id TEXT NOT NULL REFERENCES visit (id) ON DELETE CASCADE,
              line INTEGER NOT NULL, PRIMARY KEY (visit_id, line)) WITHOUT ROWID;
            CREATE TABLE visit_row (rowid INTEGER PRIMARY KEY, visit_id TEXT NOT NULL);
            CREATE TABLE keyless (note TEXT);
            CREATE TABLE data_journal (seq INTEGER PRIMARY KEY, op TEXT NOT NULL);
            ${searchIndexTableSql("visit_fts")};`),
      },
    ],
    summarize: () => ({}),
    emptySummary: {},
    createEngine: ({ db }) => {
      const search = createSearchIndex(db, "visit_fts");
      return {
        ops: {
          add: (n) =>
            db.transaction(() => {
              db.run(
                "INSERT INTO visit VALUES (?, ?)",
                `v${n}`,
                `${SECRET} ${n} `.repeat(40)
              );
              for (let line = 0; line < 5; line += 1)
                db.run("INSERT INTO visit_line VALUES (?, ?)", `v${n}`, line);
              db.run("INSERT INTO visit_row VALUES (?, ?)", n, `v${n}`);
              search.put(n, SECRET, `ziyaret${n}`);
            }),
          keyless: (n) => db.run("INSERT INTO keyless VALUES (?)", `${n}`),
          schema: (n) => db.raw.exec(`CREATE TABLE extra_${n} (id INTEGER)`),
          purge: (n) =>
            db.transaction(() => {
              db.run("DELETE FROM visit WHERE id = ?", `v${n}`);
              search.remove(n);
              db.run("INSERT INTO data_journal (op) VALUES ('purge')");
            }),
          state: () => {
            const tables = db.all(
              "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '%fts%' ORDER BY name"
            );
            const rows = tables.map(({ name }) => [
              name,
              db.all(
                `SELECT * FROM "${name}" ORDER BY 1, 2`.replace(
                  /, 2$/,
                  name === "visit_line" ? ", 2" : ""
                )
              ),
            ]);
            const found = db
              .all("SELECT visit_id FROM visit_row ORDER BY rowid")
              .map(({ visit_id: id }) =>
                search.match(`ziyaret${id.slice(1)}`)?.join()
              );
            const problems = db.all("PRAGMA integrity_check").length - 1;
            return createHash("sha256")
              .update(JSON.stringify([rows, found, problems]))
              .digest("hex");
          },
        },
      };
    },
    now: () => 0,
  });

const PLAN = (backup) => [
  { type: "op", channel: "add", input: 1 },
  { type: "op", channel: "add", input: 2 },
  { type: "op", channel: "keyless", input: 1 },
  { type: "op", channel: "add", input: 3 },
  { type: "op", channel: "purge", input: 2 },
  { type: "copy-to", path: backup },
  { type: "op", channel: "schema", input: 1 },
  { type: "op", channel: "add", input: 4 },
  { type: "replace-with", path: backup },
  { type: "op", channel: "add", input: 5 },
  { type: "replace-with", path: backup, keepPrevious: true },
  { type: "op", channel: "add", input: 6 },
];

const ask = (host, request) => {
  const reply = host.answer(1, request);
  if (!reply.ok) throw new Error(`${request.type}: ${reply.error.message}`);
  return reply.result;
};
const stateOf = (host) => ask(host, { type: "op", channel: "state" });
const readKey = (root) => {
  const { key, recovery } = JSON.parse(
    fs.readFileSync(join(root, "key.json"), "utf8")
  );
  return { key: Buffer.from(key, "hex"), recovery };
};
const start = (folder, dataKey) => {
  const host = makeHost();
  ask(host, {
    type: "init",
    dataDirectory: join(folder, "veri"),
    backupDirectory: join(folder, "yedek"),
    dataKey,
  });
  return host;
};

const CALLS = [
  "writeSync",
  "fsyncSync",
  "renameSync",
  "openSync",
  "closeSync",
  "rmSync",
  "linkSync",
];

/** Dies at the file system call number `at`; with `half`, once half of a write is written. */
const arm = (at, half) => {
  let count = 0;
  for (const name of CALLS) {
    const call = fs[name];
    fs[name] = (...input) => {
      // The report to the parent is not the package's call.
      if (input[0] === 1) return call(...input);
      count += 1;
      if (count === at) {
        // Half a call exists only for a write; the parent skips the others.
        if (half && name !== "writeSync") process.exit(0);
        if (half) {
          const [file, bytes, offset, length, position] = input;
          call(file, bytes, offset, Math.floor(length / 2), position);
        }
        process.kill(process.pid, "SIGKILL");
      }
      return call(...input);
    };
  }
  syncBuiltinESMExports();
};

if (process.argv[2] === "child") {
  const [, , , root, folder, at, half] = process.argv;
  const dataKey = readKey(root);
  arm(Number(at), half === "half");
  const host = start(folder, dataKey);
  const report = (text) => fs.writeSync(1, `${text}\n`);
  report(stateOf(host));
  for (const request of PLAN(join(folder, "kopya.db"))) {
    ask(host, request);
    report(stateOf(host));
  }
  ask(host, { type: "close" });
  report("end");
} else {
  const root = fs.mkdtempSync(join(tmpdir(), "data-kill-"));
  const failures = [];
  const { dataKey } = createDataKey();
  fs.writeFileSync(
    join(root, "key.json"),
    JSON.stringify({
      key: Buffer.from(dataKey.key).toString("hex"),
      recovery: dataKey.recovery,
    })
  );
  const run = (folder, at, half) =>
    new Promise((resolve) => {
      const child = spawn(
        process.execPath,
        [SELF, "child", root, folder, String(at), half ? "half" : "whole"],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      let output = "";
      let errors = "";
      child.stdout.on("data", (text) => (output += text));
      child.stderr.on("data", (text) => (errors += text));
      child.on("close", (code, signal) =>
        resolve({
          lines: output.trim().split("\n").filter(Boolean),
          code,
          signal,
          errors,
        })
      );
    });

  const reference = await run(join(root, "whole"), 0, false);
  if (reference.lines.at(-1) !== "end")
    throw new Error(`the plan does not run whole: ${reference.errors}`);
  const states = reference.lines.slice(0, -1);

  let killed = 0;
  let isDone = false;
  let next = 1;
  const worker = async () => {
    while (!isDone) {
      const at = next;
      next += 1;
      for (const half of [false, true]) {
        const folder = join(root, `${at}-${half}`);
        const { lines, signal, errors } = await run(folder, at, half);
        if (half && signal === null) break;
        if (signal !== "SIGKILL") {
          if (lines.at(-1) === "end") isDone = true;
          else failures.push(`call ${at}: the child failed: ${errors}`);
          break;
        }
        killed += 1;
        const where = `call ${at}${half ? " (half)" : ""}, after ${lines.length} answers`;
        try {
          for (const name of fs.readdirSync(folder, { recursive: true })) {
            const path = join(folder, name);
            if (!fs.statSync(path).isFile()) continue;
            const text = fs.readFileSync(path).toString("latin1");
            if (
              /GIZLIDANISAN|gizlidanisan|SQLite format|CREATE TABLE/.test(text)
            )
              failures.push(`${where}: plain text in ${name}`);
          }
          const host = start(folder, dataKey);
          const found = stateOf(host);
          // Nothing answered: the file is new or the first state. Else the last or the next one.
          const allowed = [
            states[Math.max(0, lines.length - 1)],
            states[lines.length],
          ];
          if (!allowed.includes(found))
            failures.push(`${where}: another state`);
          ask(host, { type: "op", channel: "add", input: 99 });
          const after = stateOf(host);
          ask(host, { type: "close" });
          const again = start(folder, dataKey);
          if (stateOf(again) !== after)
            failures.push(`${where}: work after the recovery is lost`);
          ask(again, { type: "close" });
        } catch (error) {
          failures.push(`${where}: ${error.message}`);
        }
        fs.rmSync(folder, { recursive: true, force: true });
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(4, availableParallelism()) }, worker)
  );
  fs.rmSync(root, { recursive: true, force: true });
  if (failures.length > 0) {
    console.error(failures.slice(0, 20).join("\n"));
    console.error(
      `encrypted-kill: ${failures.length} failures in ${killed} deaths`
    );
    process.exit(1);
  }
  console.log(
    `encrypted-kill: ${killed} deaths at ${next - 1} file system calls, nothing answered was lost`
  );
}
