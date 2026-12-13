import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // BRA-549: test bulunamazsa kırmızı
    passWithNoTests: false,
    include: ["src/**/*.{test,spec}.ts"],
    environment: "node",
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.{test,spec}.ts",
        "src/**/__tests__/**",
        "src/index.ts",
      ],
      reporter: ["text", "json-summary"],
    },
  },
});
