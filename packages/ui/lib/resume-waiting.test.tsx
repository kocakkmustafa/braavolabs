import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator, NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";
import ResumeWaiting, { waitsForCheck } from "../components/runs/ResumeWaiting";

const UI = join(__dirname, "..");
const read = (locale: string) => JSON.parse(readFileSync(join(UI, "messages", `${locale}.json`), "utf8"));
const source = (path: string) => readFileSync(join(UI, path), "utf8");
const LOCALES = readdirSync(join(UI, "messages")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));

describe("the page of one run: resume when the check is done (AJS-09)", () => {
  it("only a paused run that waits for a check has the button", () => {
    const waitingFor = { kind: "milestone", name: "design" };
    expect(waitsForCheck({ status: "PAUSED", waitingFor })).toBe(true);
    expect(waitsForCheck({ status: "RUNNING", waitingFor })).toBe(false);
    for (const odd of [undefined, null, "milestone", {}, { kind: "other" }]) expect(waitsForCheck({ status: "PAUSED", waitingFor: odd })).toBe(false);
  });

  it("the button has its word in every language", () => {
    for (const locale of LOCALES) {
      const html = renderToStaticMarkup(<NextIntlClientProvider locale={locale} messages={read(locale)} timeZone="UTC">
        <ResumeWaiting runId="r1" token="synthetic" onResumed={async () => undefined} />
      </NextIntlClientProvider>);
      expect(html, locale).toContain(`>${read(locale).app.runDetail.resume}</button>`);
      expect(html, locale).toContain('aria-disabled="false"');
    }
  });

  it("stands under the line, on the page that had none", () => {
    expect(source("components/runs/RunDetailLegacy.tsx")).toMatch(/<WaitingForLine value=\{run\.waitingFor\} \/>\s*\{waitsForCheck\(run\) && \(\s*<ResumeWaiting/);
  });
});

describe("the number of steps", () => {
  it("has the right form for one step in every language", () => {
    const one: Record<string, string> = { en: "1 step", de: "1 Schritt", fr: "1 étape", es: "1 paso", "es-419": "1 paso", it: "1 passaggio", "pt-BR": "1 etapa", pl: "1 krok", ar: "خطوة واحدة", tr: "1 adım" };
    for (const locale of LOCALES) {
      const t = createTranslator({ locale, messages: read(locale) });
      if (one[locale]) expect(t("app.revisions.stepCount", { n: 1 }), locale).toBe(one[locale]);
      expect(t("app.revisions.stepCount", { n: 3 }), locale).toMatch(/3|٣/);
    }
    expect(createTranslator({ locale: "en", messages: read("en") })("app.revisions.stepCount", { n: 3 })).toBe("3 steps");
  });

  it("is never put together from a number and a word", () => {
    expect(source("app/pipelines/page.tsx")).toContain('t("app.revisions.stepCount", { n: stepCount })');
    expect(source("app/errors/page.tsx")).toContain('t("app.runAudit.stepCount", { n: run._count?.steps ?? 0 })');
  });
});
