import { existsSync, readFileSync } from "node:fs";
import { brotliCompressSync, gzipSync } from "node:zlib";

// The ES module of each entry is what a bundler reads; each has a gzip budget. The files ship
// unminified with their comments (the consumer's bundler minifies), so the budgets sit a little
// above the measured size: enough to catch another entry bundled in by a relative import (the
// pure entry alone is about 27 kB) or a peer copied into the build.
const BUDGETS = {
  // 2.14: a sheet's rows with their times (26.57 kB measured).
  "build/index.mjs": 27_000,
  // 2.7: the encrypted data file, its key and its recovery code (36.4 kB measured).
  "build/node.mjs": 42_000,
  // 2.6: the journal's relink and the sample series' rule on top of 2.4's SVG logo check and
  // the logo table's sixth step (38.23 kB measured).
  "build/sqlite.mjs": 40_000,
  "build/sheet.mjs": 20_500,
  "build/electron.mjs": 3_700,
};
const ENTRIES = ["index", "node", "sqlite", "sheet", "electron"];
const OUTPUTS = [
  ...Object.keys(BUDGETS),
  ...ENTRIES.map((entry) => `build/${entry}.cjs`),
  ...ENTRIES.map((entry) => `build/${entry}.d.ts`),
];

const missing = OUTPUTS.filter((file) => !existsSync(file));
if (missing.length > 0) {
  console.error(
    `report-size: missing ${missing.join(", ")}; run "npm run build" first`
  );
  process.exit(1);
}

const formatBytes = (bytes) => `${(bytes / 1000).toFixed(2)} kB`;

const rows = OUTPUTS.map((file) => {
  const content = readFileSync(file);
  return {
    file,
    raw: content.length,
    gzip: gzipSync(content, { level: 9 }).length,
    brotli: brotliCompressSync(content).length,
  };
});

console.log("| File | Raw | Gzip | Brotli | Gzip budget |");
console.log("| --- | --- | --- | --- | --- |");
for (const { file, raw, gzip, brotli } of rows) {
  const budget = BUDGETS[file];
  console.log(
    `| \`${file}\` | ${formatBytes(raw)} | ${formatBytes(gzip)} | ${formatBytes(brotli)} | ${budget === undefined ? "" : formatBytes(budget)} |`
  );
}

const over = rows.filter(
  ({ file, gzip }) => BUDGETS[file] !== undefined && gzip > BUDGETS[file]
);
for (const { file, gzip } of over) {
  console.error(
    `report-size: ${file} is ${gzip} B gzip, over its ${BUDGETS[file]} B budget`
  );
}
if (over.length > 0) process.exit(1);
console.log("\nEvery entry is within its gzip budget.");
