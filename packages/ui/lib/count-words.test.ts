import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createTranslator } from "next-intl";
import { describe, expect, it } from "vitest";

const UI = join(__dirname, "..");
const LOCALES = readdirSync(join(UI, "messages")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
const translator = (locale: string) => createTranslator({
  locale, messages: JSON.parse(readFileSync(join(UI, "messages", `${locale}.json`), "utf8")), onError: (error) => { throw error; },
}) as unknown as (key: string, values: Record<string, number>) => string;

/** Key, the name of its number, and what English says for one and for three. */
const COUNTS: Array<[string, string, string, string]> = [
  ["app.abTests.variantsCountTemplate", "count", "1 variant", "3 variants"],
  ["app.abTests.runsCountTemplate", "count", "1 run", "3 runs"],
  ["app.abTests.samplesSuffix", "count", "(1 sample)", "(3 samples)"],
  ["app.abTests.metricsHeader", "count", "Metrics · 1 record", "Metrics · 3 records"],
  ["app.integrations.resultCountTemplate", "count", "1 integration found", "3 integrations found"],
  ["app.runDetail.toolCallCount", "n", "1 tool call", "3 tool calls"],
  ["app.connections.validatedOk", "n", "Connected ✓ — 1 recent run found", "Connected ✓ — 3 recent runs found"],
  ["app.approvalCenter.live", "count", "1 approval waiting", "3 approvals waiting"],
  ["app.models.live", "count", "1 model listed", "3 models listed"],
];

describe("a number and its word", () => {
  it.each(COUNTS)("%s has the right form", (key, name, one, three) => {
    const en = translator("en");
    expect([en(key, { [name]: 1 }), en(key, { [name]: 3 })]).toEqual([one, three]);
    for (const locale of LOCALES) {
      const t = translator(locale);
      // Every form can be written, and a number above two is always there.
      for (const n of [0, 1, 2, 3, 11, 100]) expect(t(key, { [name]: n }), locale).not.toMatch(/[{}#]/);
      expect(t(key, { [name]: 3 }), locale).toMatch(/3|٣/);
    }
  });

  it.each(LOCALES)("%s: the summary of a plan can be written for every number", (locale) => {
    const t = translator(locale);
    for (const n of [0, 1, 2, 3, 11, 100]) expect(t("app.jobs.kaput.dag.summary", { steps: n, levels: n, edges: n })).not.toMatch(/[{}#]/);
  });

  it("the languages with more than two forms use them", () => {
    const ar = translator("ar"), pl = translator("pl"), de = translator("de");
    expect([1, 2, 3, 11, 100].map((n) => ar("app.abTests.variantsCountTemplate", { count: n }))).toEqual(["متغير واحد", "متغيران", "3 متغيرات", "11 متغيرًا", "100 متغير"]);
    expect([1, 2, 5].map((n) => pl("app.jobs.kaput.dag.summary", { steps: n, levels: 1, edges: 0 }))).toEqual(["1 krok w 1 etapie, zależności: 0", "2 kroki w 1 etapie, zależności: 0", "5 kroków w 1 etapie, zależności: 0"]);
    expect(de("app.jobs.kaput.dag.summary", { steps: 1, levels: 1, edges: 1 })).toBe("1 Schritt in 1 Stufe, 1 Abhängigkeit");
  });
});

describe("the page of one run and the drafts on a narrow page", () => {
  it("a chosen draft is brought into view where it stands below the list", () => {
    const page = readFileSync(join(UI, "app/drafts/page.tsx"), "utf8");
    expect(page).toContain("onClick={() => openDraft(d.id)}");
    expect(page).toMatch(/matchMedia\?\.\("\(max-width: 1000px\)"\)[\s\S]{0,120}shown\.current\?\.scrollIntoView/);
    expect(page).toMatch(/ref=\{shown\}\s+tabIndex=\{-1\}\s+className="bv-glass draft-shown"/);
  });
  const source = (path: string) => readFileSync(join(UI, path), "utf8");
  // The classes of the narrow rule stood in the style sheet of the page, but on no element.
  it.each([
    ["components/runs/RunDetailLegacy.tsx", ["run-twocol", "run-rail"]],
    ["app/drafts/page.tsx", ["draft-split", "draft-shown"]],
  ])("%s: the narrow rule names classes that its elements carry", (path, classes) => {
    for (const name of classes) {
      expect(source(path)).toMatch(new RegExp(`@media \\(max-width[\\s\\S]*\\.${name}\\s*\\{`));
      expect(source(path)).toMatch(new RegExp(`className="[^"]*\\b${name}\\b`));
    }
  });
  it("the tabs of a company scroll in their own strip, not the page", () => {
    expect(source("app/companies/[id]/page.tsx")).toMatch(/overflowX: "auto"[^>]*>\s*\{tabs\.map/);
  });
  it("every button of the comparison looks like a button", () => {
    const buttons = [...source("components/ComparePanel.tsx").matchAll(/<button type="[a-z]+"([^\n]*)/g)];
    expect(buttons).toHaveLength(5);
    for (const [, rest] of buttons) expect(rest).toContain('className="bv-btn ');
  });
  it("the page of a company's run has a margin, and an answered question hands the focus on", () => {
    const page = source("app/companies/[id]/runs/[runId]/page.tsx");
    expect(page).toContain("28px clamp(16px, 4vw, 32px)");
    expect(page).toContain("(answerField.current ?? title.current)?.focus()");
  });
  it("the whole text of a draft takes the focus of the button that opened it", () => {
    expect(source("app/drafts/page.tsx")).toMatch(/setOpenedVersion\(reading\.version\); content\.current\?\.focus/);
  });
});
