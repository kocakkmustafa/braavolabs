import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // BRA-549: test bulunamazsa kırmızı
    passWithNoTests: false,
    include: ["src/**/*.{test,spec}.ts"],
    environment: "node",
  },
});
