import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["web/ts/sync/simulation/*.test.ts"],
    reporters: ["agent"],
    silent: "passed-only",
    testTimeout: 120_000,
  },
});
