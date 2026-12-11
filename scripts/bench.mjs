// Measures the built package (section 10), never the source: run `npm run build` first. Three
// budgets a program leans on: an Excel export and its import of 100 000 rows, a search over
// 100 000 records, and twenty devices writing at once. Each scenario is warmed up once, then
// timed; the output is the table the README quotes, with the machine it ran on.
import { mkdtempSync, rmSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import * as index from "../build/index.mjs";
import * as node from "../build/node.mjs";
import * as sheet from "../build/sheet.mjs";
import * as sqlite from "../build/sqlite.mjs";
import { quantile, runConcurrentWrites } from "./concurrent-writes.mjs";

const ROWS = 100_000;
const BUDGETS = { xlsx: 8_000, search: 50, write95: 50 };

const time = (work) => {
  const started = performance.now();
  const result = work();
  return { result, ms: performance.now() - started };
};

const NAMES = [
  "Ayşe Işık",
  "Çağrı Öztürk",
  "Şule Güneş",
  "İsmail Çelik",
  "Ümit Ağaoğlu",
];
const table = {
  name: "Stok",
  columns: [
    { header: "Kod", kind: "text" },
    { header: "Ad", kind: "text" },
    { header: "Miktar", kind: "number" },
    { header: "Fiyat", kind: "money" },
    { header: "Tarih", kind: "date" },
  ],
  rows: Array.from({ length: ROWS }, (_, row) => [
    `S${String(row).padStart(6, "0")}`,
    `${NAMES[row % NAMES.length]} ${row}`,
    row % 997,
    (row % 10_000) / 100,
    new Date(Date.UTC(2026, row % 12, (row % 28) + 1)),
  ]),
};

const xlsx = () => {
  const bytes = sheet.writeXlsx([table]);
  const read = sheet.readSpreadsheet(bytes, "stok.xlsx", { maxRows: ROWS + 1 });
  if (!read.ok || read.sheets[0].rows.length !== ROWS + 1)
    throw new Error("bench: the xlsx round trip lost rows");
  return bytes.length;
};

const root = mkdtempSync(join(tmpdir(), "data-bench-"));
const results = [];
try {
  xlsx();
  const roundTrip = time(xlsx);
  results.push({
    scenario: `xlsx: write and read ${ROWS.toLocaleString("en")} rows × 5 columns`,
    ms: roundTrip.ms,
    budget: BUDGETS.xlsx,
  });

  const db = node.openDatabase({
    path: join(root, "search.db"),
    migrations: [
      {
        version: 1,
        name: "search",
        up: (raw) => raw.exec(node.searchIndexTableSql("item_search")),
      },
    ],
  });
  const search = node.createSearchIndex(db, "item_search");
  db.transaction(() => {
    for (let row = 1; row <= ROWS; row += 1)
      search.put(row, NAMES[row % NAMES.length], `S${row}`, "Merkez depo");
  });
  search.match("işik 4");
  const found = time(() => search.match("ŞULE gün", 50));
  if ((found.result ?? []).length !== 50)
    throw new Error("bench: the search found too little");
  results.push({
    scenario: `search: the first 50 of ${ROWS.toLocaleString("en")} records`,
    ms: found.ms,
    budget: BUDGETS.search,
  });
  db.close();

  const writes = await runConcurrentWrites({
    index,
    node,
    sqlite,
    path: join(root, "writes.db"),
  });
  const expected = writes.devices * writes.writesPerDevice;
  if (
    writes.rows !== expected ||
    writes.receipts !== expected ||
    !writes.journal.ok
  )
    throw new Error("bench: concurrent writes lost a row or broke the journal");
  results.push({
    scenario: `writes: ${writes.devices} devices × ${writes.writesPerDevice}, 95th percentile`,
    ms: quantile(writes.times, 0.95),
    budget: BUDGETS.write95,
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(
  `Node ${process.versions.node}, ${cpus()[0]?.model ?? "unknown CPU"}, ${process.platform}`
);
console.log("| Scenario | Time | Budget |");
console.log("| --- | --- | --- |");
for (const { scenario, ms, budget } of results)
  console.log(`| ${scenario} | ${ms.toFixed(1)} ms | ${budget} ms |`);

const over = results.filter(({ ms, budget }) => ms > budget);
for (const { scenario, ms, budget } of over)
  console.error(
    `bench: ${scenario} took ${ms.toFixed(1)} ms, over ${budget} ms`
  );
if (over.length > 0) process.exit(1);
