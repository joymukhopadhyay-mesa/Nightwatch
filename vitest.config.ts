import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, ".") } },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: "forks",
    coverage: {
      provider: "v8",
      include: ["lib/risk/**", "lib/decision/**", "lib/trust/**", "lib/policy/**", "lib/broker/calendar.ts"],
      reporter: ["text", "json-summary"],
      thresholds: {
        "lib/risk/**": { branches: 90, statements: 90, functions: 90, lines: 90 },
      },
    },
  },
});
