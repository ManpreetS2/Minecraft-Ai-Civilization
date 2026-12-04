import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { civPackageAliases } from "../../tools/civ-package-aliases.js";

// QA-only config (repository configs untouched). Reuses the offline network guard. Long timeouts: full shelter builds take ~30 s each.
export default defineConfig({
  resolve: { alias: civPackageAliases(new URL("../../packages/", import.meta.url)) },
  test: {
    include: ["test/**/*.test.ts"],
    root: fileURLToPath(new URL(".", import.meta.url)),
    setupFiles: [fileURLToPath(new URL("../../test-support/setup.ts", import.meta.url))],
    environment: "node",
    testTimeout: 400_000,
    hookTimeout: 60_000,
  },
});
