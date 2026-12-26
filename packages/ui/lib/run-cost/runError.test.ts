import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { locales } from "../../i18n/locales";
import { runErrorText } from "./runError";

const t = (key: string) => key;

describe("the error of a run in words", () => {
  it("a reached limit is a sentence, on the run and on its step", () => {
    for (const scope of ["tenant", "company", "project", "agent", "run", "job"]) {
      expect(runErrorText(`Step failed: Provider spend blocked: ${scope}`, t)).toBe("app.runCost.limitReached");
      expect(runErrorText(`Provider spend blocked: ${scope}`, t)).toBe("app.runCost.limitReached");
    }
  });
  it("every other refusal and error stays as the server wrote it", () => {
    for (const other of ["Provider spend blocked: stopped", "Provider spend blocked: unbounded transport", "Provider spend blocked: platform-off",
      "Provider spend blocked: company ", "The model said: Provider spend blocked: company", "Step failed: timeout"]) expect(runErrorText(other, t)).toBe(other);
  });
  it("a lost limit keeps its own sentence", () => {
    expect(runErrorText("cost-limit-not-enforced: x", t)).toBe("app.runCost.limitLost");
  });
  it("in every language", () => {
    const said = locales.map(l => JSON.parse(readFileSync(resolve(__dirname, `../../messages/${l}.json`), "utf8")).app.runCost.limitReached as string);
    for (const text of said) expect(text?.length).toBeGreaterThan(8);
    expect(new Set(said).size).toBeGreaterThanOrEqual(locales.length - 1); // the two kinds of Spanish may agree
  });
  it("both run pages and the panel of a failed job use it", () => {
    for (const file of ["components/runs/RunDetailLegacy.tsx", "app/companies/[id]/runs/[runId]/page.tsx", "components/job/KaputPanel.tsx"]) {
      const source = readFileSync(resolve(__dirname, "../..", file), "utf8");
      expect(source).toContain("runErrorText(");
      expect(source).not.toContain("#fecaca"); // unreadable on the light page
    }
  });
});
