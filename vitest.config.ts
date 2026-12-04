import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // fixtures/ and .scratch/ hold toy repos with their own (node:test) tests.
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts"],
    testTimeout: 20_000,
  },
});
