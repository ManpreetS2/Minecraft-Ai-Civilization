import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { civPackageAliases } from "../../tools/civ-package-aliases.js";

// Round 16 QA of provider candidate dfaaa4c (c1-r22-food). Offline only: the repo's real socket/DNS guard (test-support/setup.ts) is installed for every test.
const packagesRootUrl = new URL("../../packages/", import.meta.url);
const src = (p: string) => fileURLToPath(new URL(p, packagesRootUrl));
export default defineConfig({
  resolve: {
    alias: [
      { find: "@civ/cognition/routing/claude-live", replacement: src("./cognition/src/routing/claude-sdk-transport.ts") },
      ...civPackageAliases(packagesRootUrl),
    ],
  },
  test: {
    include: ["qa/c1-r22-food/test/**/*.test.ts"],
    setupFiles: ["./test-support/setup.ts"],
    environment: "node",
    testTimeout: 30_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
