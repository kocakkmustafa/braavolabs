import { fileURLToPath } from "node:url";
export default {
  esbuild: { jsx: "automatic" },
  resolve: { alias: {
    "@": fileURLToPath(new URL("./", import.meta.url)),
    "@ai-company-os/core": fileURLToPath(new URL("../core/src/index.ts", import.meta.url)),
  } },
  test: {
    // BRA-549: test bulunamazsa kırmızı
    passWithNoTests: false,
    environment: "node", include: ["lib/**/*.test.{ts,tsx}", "i18n/**/*.test.{ts,tsx}"],
    coverage: {
      provider: "v8",
      include: ["{app,components,i18n,lib}/**/*.{ts,tsx}", "*.ts"],
      exclude: ["**/*.{test,spec}.{ts,tsx}", "**/__tests__/**", "**/*.d.ts"],
      reporter: ["text-summary", "json-summary"],
    },
  },
};
