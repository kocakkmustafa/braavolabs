import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { locales } from "../../i18n/locales";
import { runErrorText, stepErrorText, stepNoteText } from "./runError";

const t = (key: string) => key;

describe("the error of a run in words", () => {
  it("a reached limit is a sentence, on the run and on its step", () => {
    for (const scope of ["tenant", "company", "project", "agent", "run", "job"]) {
      expect(runErrorText(`Step failed: Provider spend blocked: ${scope}`, t)).toBe(`app.runCost.limitReached app.runCost.limitOf.${scope}`);
      expect(runErrorText(`Provider spend blocked: ${scope}`, t)).toBe(`app.runCost.limitReached app.runCost.limitOf.${scope}`);
    }
  });
  it("says whose limit in every language, with no gap behind a full-width stop", () => {
    for (const l of locales) {
      const runCost = JSON.parse(readFileSync(resolve(__dirname, `../../messages/${l}.json`), "utf8")).app.runCost;
      const say = (key: string) => key.replace("app.runCost.", "").split(".").reduce((o: any, k) => o?.[k], runCost) as string;
      const texts = ["tenant", "company", "project", "agent", "run", "job"].map(s => runErrorText(`Provider spend blocked: ${s}`, say));
      expect(new Set(texts).size, l).toBe(6);
      for (const text of texts) { expect(text).not.toContain("undefined"); expect(text).not.toMatch(/。 | {2}/); }
    }
  });
  it("a step names the limit without saying that the run ended: a refused worker does not end it", () => {
    for (const say of [stepErrorText, stepNoteText]) {
      expect(say("Step failed: Provider spend blocked: agent", t)).toBe("app.runCost.stepLimitReached app.runCost.limitOf.agent");
      expect(say("I read the report.", t)).toBe("I read the report.");
    }
    expect(stepErrorText("cost-limit-not-enforced: x", t)).toBe("app.runCost.limitLost");
  });
  it("a used-up ceiling of the run says what helps, in the words the server writes", () => {
    const server = readFileSync(resolve(__dirname, "../../../api/src/modules/spend-cap/spend-stop.ts"), "utf8");
    expect(server).toContain("`the run's limit of ${what} is reached. Start the job as a new run to go on.`");
    for (const what of ["AI turns", "messages between agents"]) {
      expect(server).toContain(`"${what}"`);
      const text = `Provider spend blocked: the run's limit of ${what} is reached. Start the job as a new run to go on.`;
      for (const say of [runErrorText, stepErrorText, stepNoteText]) for (const said of [text, `Step failed: ${text}`]) expect(say(said, t)).toBe("app.runCost.loopLimitReached");
    }
    expect(runErrorText("Provider spend blocked: loop unknown", t)).toBe("Provider spend blocked: loop unknown");
  });
  it("ceilings changed since the run began have their own sentence, in the words the server writes", () => {
    const server = readFileSync(resolve(__dirname, "../../../api/src/modules/spend-cap/spend-stop.ts"), "utf8");
    const reason = /LOOP_LIMITS_CHANGED = "([^"]+)";/.exec(server)![1]!;
    const text = `Provider spend blocked: ${reason}`;
    for (const say of [runErrorText, stepErrorText, stepNoteText])
      for (const said of [text, `Step failed: ${text}`, `Stopped before its next call: ${text}`]) expect(say(said, t)).toBe("app.runCost.loopLimitsChanged");
    // Words the server put behind it, or another text around it, are not swallowed.
    for (const other of [`${text} The report is missing.`, `The model said: ${text}`]) expect(runErrorText(other, t)).toBe(other);
  });
  it("every other refusal and error stays as the server wrote it", () => {
    for (const other of ["Provider spend blocked: stopped", "Provider spend blocked: unbounded transport", "Provider spend blocked: platform-off",
      "Provider spend blocked: company ", "The model said: Provider spend blocked: company", "Step failed: timeout"]) expect(runErrorText(other, t)).toBe(other);
  });
  it("a lost limit keeps its own sentence", () => {
    expect(runErrorText("cost-limit-not-enforced: x", t)).toBe("app.runCost.limitLost");
  });
  it.each(["limitReached", "stepLimitReached", "loopLimitReached", "loopLimitsChanged"])("%s in every language", (key) => {
    const said = locales.map(l => JSON.parse(readFileSync(resolve(__dirname, `../../messages/${l}.json`), "utf8")).app.runCost[key] as string);
    for (const text of said) expect(text?.length).toBeGreaterThan(6);
    expect(new Set(said).size).toBeGreaterThanOrEqual(locales.length - 1); // the two kinds of Spanish may agree
  });
  it("both run pages and the panel of a failed job use it", () => {
    for (const file of ["components/runs/RunDetailLegacy.tsx", "app/companies/[id]/runs/[runId]/page.tsx", "components/job/KaputPanel.tsx"]) {
      const source = readFileSync(resolve(__dirname, "../..", file), "utf8");
      expect(source).toMatch(/<RefusalText kind="note"|saidRefusal\("note"/);
      expect(source).not.toContain("#fecaca"); // unreadable on the light page
    }
  });
});
