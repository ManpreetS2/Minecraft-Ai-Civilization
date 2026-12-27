import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/**/*.test.ts", "apps/**/*.test.ts"],
    environment: "node",
    setupFiles: ["./packages/agent-core/src/testing/no-disk-wait.ts"],
    reporters: ["default"],
  },
});
