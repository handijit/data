import { library, patterns } from "@handijitcom/config/eslint";

// One layer per entry (section 21): where its code runs decides what it may import, and
// scripts/verify-build.mjs checks the same on the built files.
const ENTRIES = ["node", "sqlite", "sheet", "electron"];

// One entry reaches another by its published name, never by a relative path. The preset seals
// the other layers' folders; this also refuses `../<entry>`, another entry's barrel, and the
// pure entry's own folders.
const otherEntries = (own) => ({
  group: [
    ...ENTRIES.filter((entry) => entry !== own).flatMap((entry) => [
      `../${entry}`,
      `../${entry}/*`,
    ]),
    "../shared/*",
    "../../shared/*",
    "../types/*",
    "../index",
  ],
  message:
    "Import another entry by its published name: @handijitcom/data or @handijitcom/data/<entry>.",
});

const NO_ELECTRON = {
  ...patterns.electron,
  message:
    "The package never imports Electron: the program passes utilityProcess, ipcMain or ipcRenderer in.",
};

const entry = (name, environment, restrict = []) => ({
  environment,
  zod: "forbid",
  restrict: [otherEntries(name), NO_ELECTRON, ...restrict],
});

export default [
  ...library({
    rootDir: import.meta.dirname,
    layers: {
      // The pure entry loads in every process: main, the data process, a preload and a page.
      index: {
        environment: "shared",
        files: ["lib/index.ts", "lib/shared/**/*.ts", "lib/types/**/*.ts"],
        zod: "forbid",
        restrict: [
          {
            group: ["@handijitcom/data", "@handijitcom/data/*"],
            message:
              "The pure entry stands alone; it depends on no other entry.",
          },
        ],
      },
      // The data process (Electron's utility process, or Node in a test): node:sqlite and files.
      node: entry("node", "main"),
      sqlite: entry("sqlite", "main"),
      sheet: entry("sheet", "main"),
      // Used in main, the data process and a preload, so it stays off Node as well as Electron.
      electron: entry("electron", "preload"),
    },
  }),
  {
    // It proves that a file holding SQLite's statistics is copied without them, so it has to write
    // them; nothing is measured there.
    files: ["__tests__/node/encrypted-parts.test.ts"],
    rules: { "handijit/no-planner-statistics": "off" },
  },
  {
    files: ["scripts/**/*.mjs"],
    rules: { "no-console": "off" },
  },
];
