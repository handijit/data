#!/bin/sh
# The gate measures the source; this measures the tarball a consumer installs. It packs the built
# package, installs the tarball into an empty project with its peers, and loads every entry by
# its published name as an ES module and as CommonJS, then runs real work through each: a
# Turkish-folded search key, a migrated file with a journaled record, an xlsx round trip, a
# service over a fake IPC. Run it after `npm run build`. Network access is needed for the peers.
set -e

ROOT="$(pwd)"
TARBALL="$ROOT/$(npm pack --silent | tail -n 1)"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"; rm -f "$TARBALL"' EXIT
cd "$WORK"
npm init -y >/dev/null
npm install --ignore-scripts --no-audit --no-fund --loglevel=error \
  "$TARBALL" "@handijitcom/decimal@^1.0.0" "@handijitcom/tr@^1.1.0"

cat > esm.mjs <<'JS'
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DataError, defineTable, searchText } from "@handijitcom/data";
import { serveServiceOverIpc } from "@handijitcom/data/electron";
import { openDatabase } from "@handijitcom/data/node";
import { readSpreadsheet, writeXlsx } from "@handijitcom/data/sheet";
import {
  COMMON_COLUMNS_SQL,
  createDataContext,
  createStore,
  migrateDataTables,
} from "@handijitcom/data/sqlite";

if (searchText("ŞİŞE", "Işık") !== "sise isik") throw new Error("ESM: the pure entry is broken");

const ITEM = defineTable({
  name: "shop_item",
  prefix: "shop_",
  class: "main",
  columns: { name: { type: "text" } },
  search: ["name"],
});
const root = mkdtempSync(join(tmpdir(), "data-smoke-"));
try {
  const db = openDatabase({
    path: join(root, "veri.db"),
    migrations: [
      {
        version: 1,
        name: "shop",
        up: (raw) => {
          migrateDataTables(raw);
          raw.exec(`CREATE TABLE shop_item (${COMMON_COLUMNS_SQL}, name TEXT NOT NULL, search TEXT NOT NULL DEFAULT '')`);
        },
      },
    ],
  });
  const context = createDataContext(db.raw, { transaction: db.transaction });
  const items = createStore(context, ITEM);
  const row = items.insert({ name: "Çay Bardağı" });
  let refused;
  try {
    items.update(row.id, row.version + 1, { name: "Kupa" });
  } catch (error) {
    refused = error;
  }
  if (!(refused instanceof DataError) || refused.code !== "VERSION_CONFLICT" || !context.journal.verify().ok)
    throw new Error("ESM: the node and sqlite entries are broken");
  db.close();
} finally {
  rmSync(root, { recursive: true, force: true });
}

const xlsx = writeXlsx([{ name: "Liste", columns: [{ header: "Kod" }], rows: [["007"]] }]);
const read = readSpreadsheet(xlsx, "liste.xlsx");
if (!read.ok || read.sheets[0].rows[1][0] !== "007") throw new Error("ESM: the sheet entry is broken");

let handler;
const stop = serveServiceOverIpc({
  ipcMain: { handle: (_channel, listener) => (handler = listener), removeHandler: () => {} },
  channel: "cari",
  dispatch: async (method) => ({ ok: true, value: method }),
  allow: () => true,
});
if ((await handler({}, "list", [])).value !== "list") throw new Error("ESM: the electron entry is broken");
stop();
console.log("@handijitcom/data and its /node, /sqlite, /sheet, /electron entries: ESM OK");
JS

cat > cjs.cjs <<'JS'
const { DatabaseSync } = require("node:sqlite");
const { isId, uniqueKey } = require("@handijitcom/data");
const { createDataClient } = require("@handijitcom/data/electron");
const { isSafeAttachmentName } = require("@handijitcom/data/node");
const { parseCsv } = require("@handijitcom/data/sheet");
const { createDataContext, migrateDataTables, readNode } = require("@handijitcom/data/sqlite");

if (uniqueKey("  ışık  çay ") !== "ISIK CAY") throw new Error("CJS: the pure entry is broken");
if (!isSafeAttachmentName("a1b2.jpg")) throw new Error("CJS: the node entry is broken");
const db = new DatabaseSync(":memory:");
migrateDataTables(db);
createDataContext(db);
if (!isId(readNode(db)?.nodeId)) throw new Error("CJS: the sqlite entry is broken");
if (parseCsv("a;b\r\n1;2", ";", 10)[1][1] !== "2") throw new Error("CJS: the sheet entry is broken");
const client = createDataClient({
  spawn: () => ({ postMessage: () => {}, on: () => {}, kill: () => true }),
  init: { type: "init", dataDirectory: "veri", backupDirectory: "yedekler" },
  logger: { info: () => {}, warn: () => {}, error: () => {} },
});
if (typeof client.request !== "function") throw new Error("CJS: the electron entry is broken");
console.log("@handijitcom/data and its /node, /sqlite, /sheet, /electron entries: CJS OK");
JS

node esm.mjs
node cjs.cjs
