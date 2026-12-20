import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // BRA-549: test bulunamazsa kırmızı
    passWithNoTests: false,
    include: ["src/**/*.{test,spec}.ts"],
    environment: "node",
    // CI-FLAKY: the 5 s / 10 s vitest defaults are tight for the real-Postgres files, which run in parallel
    // workers against one shared database on a 2-core runner. Slow-but-correct runs failed intermittently with
    // plain timeouts. Generous but bounded: a real hang still fails, in at most 30 s (test) / 60 s (hook).
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["**/*.{test,spec}.{ts,tsx}", "**/__tests__/**", "**/*.d.ts"],
      reporter: ["json-summary"],
    },
  },
});
