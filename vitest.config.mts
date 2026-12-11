import { fileURLToPath } from "node:url";

import { library } from "@handijitcom/config/vitest";
import { mergeConfig } from "vitest/config";

const lib = fileURLToPath(new URL("./lib/", import.meta.url));

// Every test runs in node (node:sqlite, files in a temporary folder), at 100 % coverage. The
// logic-free entry barrels and the type-only files are measured by the surface tests. Electron
// is never loaded: the Electron entry takes its objects as arguments, and the tests pass fakes.
export default mergeConfig(
  library({
    barrels: [
      "lib/index.ts",
      "lib/node.ts",
      "lib/sqlite.ts",
      "lib/sheet.ts",
      "lib/electron.ts",
      "lib/types/**",
    ],
  }),
  {
    resolve: {
      // The published names of this package's entries point at their barrels, as in
      // tsconfig.json.
      alias: [
        { find: /^@handijitcom\/data$/, replacement: `${lib}index.ts` },
        { find: /^@handijitcom\/data\/(.+)$/, replacement: `${lib}$1.ts` },
      ],
    },
  }
);
