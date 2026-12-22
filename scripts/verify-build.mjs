// Checks the built entries the way a process loads them (section 21): each entry imports only
// what its process can load (the pure and Electron entries never Node, no entry Electron, and
// another entry only by the package's published name), ES modules and CommonJS export the same
// names, and every path package.json promises exists.
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const PEERS = ["@handijitcom/decimal", "@handijitcom/tr"];
const ALLOWED = {
  index: PEERS,
  // The data host packs the journal at rest: the sqlite entry loads wherever Node does.
  node: [
    ...PEERS,
    "node:*",
    "@handijitcom/data",
    "@handijitcom/data/sheet",
    "@handijitcom/data/sqlite",
  ],
  sqlite: [...PEERS, "node:*", "@handijitcom/data", "@handijitcom/data/sheet"],
  sheet: ["node:*", "@handijitcom/data"],
  electron: ["@handijitcom/data"],
};

// Statements only, at the start of a line as Rollup writes them: a comment that mentions
// `from "@handijitcom/data/sqlite"` is no import.
const IMPORT_PATTERNS = [
  /^(?:import|export)\b[^;]*?\bfrom\s*["']([^"'\s]+)["']/gm,
  /^import\s*["']([^"'\s]+)["']/gm,
  /\bimport\(\s*["']([^"'\s]+)["']\s*\)/g,
  /\brequire\(\s*["']([^"'\s]+)["']\s*\)/g,
];

const importsOf = (file) => {
  const source = readFileSync(file, "utf8");
  const found = new Set();
  for (const pattern of IMPORT_PATTERNS) {
    for (const match of source.matchAll(pattern)) found.add(match[1]);
  }
  return [...found];
};

const isAllowed = (specifier, allowed) =>
  allowed.some((rule) =>
    rule.endsWith("*")
      ? specifier.startsWith(rule.slice(0, -1))
      : specifier === rule
  );

const failures = [];
const fail = (message) => failures.push(message);

for (const [entry, allowed] of Object.entries(ALLOWED)) {
  for (const extension of ["mjs", "cjs"]) {
    const file = `build/${entry}.${extension}`;
    if (!existsSync(file)) {
      fail(`${file} is missing; run "npm run build" first`);
      continue;
    }
    for (const specifier of importsOf(file)) {
      if (!isAllowed(specifier, allowed))
        fail(`${file} imports "${specifier}", which its process may not load`);
    }
  }
}

// Same names from both formats. The entries import each other by the package's own name, which
// resolves to this package's build (self-reference through "exports").
const require = createRequire(import.meta.url);
for (const entry of Object.keys(ALLOWED)) {
  const esmNames = Object.keys(
    await import(pathToFileURL(`build/${entry}.mjs`).href)
  ).sort();
  const cjsNames = Object.keys(require(`../build/${entry}.cjs`)).sort();
  if (JSON.stringify(esmNames) !== JSON.stringify(cjsNames)) {
    fail(
      `build/${entry}: ES module exports [${esmNames}] but CommonJS exports [${cjsNames}]`
    );
  }
}

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const promised = new Set([manifest.main, manifest.module, manifest.types]);
const collect = (target) => {
  if (typeof target === "string") promised.add(target);
  else if (target !== null && typeof target === "object") {
    Object.values(target).forEach(collect);
  }
};
collect(manifest.exports);
collect(manifest.typesVersions);
for (const path of promised) {
  if (!existsSync(path))
    fail(`package.json promises ${path}, which the build lacks`);
}

if (failures.length > 0) {
  for (const message of failures) console.error(`verify-build: ${message}`);
  process.exit(1);
}
console.log(
  `verify-build: ${Object.keys(ALLOWED).length} entries, ${promised.size} promised paths OK`
);
