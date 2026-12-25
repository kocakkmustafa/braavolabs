import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator, NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountScreen } from "./run-cost/harness";
import ResumeWaiting, { waitsForCheck } from "../components/runs/ResumeWaiting";

const UI = join(__dirname, "..");
const read = (locale: string) => JSON.parse(readFileSync(join(UI, "messages", `${locale}.json`), "utf8"));
const source = (path: string) => readFileSync(join(UI, path), "utf8");
const LOCALES = readdirSync(join(UI, "messages")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));

afterEach(() => vi.unstubAllGlobals());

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

  const open = async (after: object) => {
    let run: object = { id: "r1", status: "PAUSED", waitingFor: { kind: "milestone", name: "design" }, steps: [], approvals: [] };
    const h = mountScreen("components/runs/RunDetailLegacy.tsx", { params: { id: "r1" }, get: (call) => call.path === "/runs/r1" ? run : {} });
    await h.mount();
    // The harness answers every call but a start with 200, so the answer to the press is given here.
    const served = globalThis.fetch;
    let answer = { status: 200, body: {} as object };
    const posted: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      if (init?.method !== "POST") return served(url, init);
      posted.push(url.slice(url.indexOf("/runs/")));
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    });
    const press = async (reply: { status: number; body: object }) => { run = { ...run, ...after }; answer = reply; await h.press("Resume"); };
    const has = (id: string) => h.all((n) => n.props["data-testid"] === id).length;
    const sent = () => posted;
    return Object.assign(h, { resume: press, has, sent });
  };

  it("on the page: one press sends one request, and the button goes with the wait", async () => {
    const h = await open({ status: "RUNNING", waitingFor: undefined });
    expect(h.has("run-resume")).toBe(1);
    const title = () => h.all((n) => n.type === "h1")[0];
    // The page of a run stays the golden page (e2e/ux-workspace.spec.ts): the title takes focus only when it is needed.
    expect(title().props).not.toHaveProperty("tabIndex");
    await h.resume({ status: 200, body: { success: true } });
    expect(h.sent()).toEqual(["/runs/r1/resume"]);
    expect(h.has("run-resume")).toBe(0);
  });

  it("a refusal is said and the button stays; somebody else's resume shows after it", async () => {
    const refused = { status: 400, body: { error: "Run is not paused or waiting on approval" } };
    const h = await open({});
    await h.resume(refused);
    expect(h.has("run-resume")).toBe(1);
    expect(h.all((n) => n.props.role === "alert").length).toBe(1);
    const late = await open({ status: "RUNNING", waitingFor: undefined });
    await late.resume(refused);
    expect(late.has("run-resume")).toBe(0);
  });
});

describe("the number of steps", () => {
  it("has the right form for one step in every language", () => {
    const one: Record<string, string> = { en: "1 step", de: "1 Schritt", fr: "1 étape", es: "1 paso", "es-419": "1 paso", it: "1 passaggio", "pt-BR": "1 etapa", pl: "1 krok", ar: "خطوة واحدة", tr: "1 adım",
      hi: "1 चरण", id: "1 langkah", ja: "1ステップ", ko: "1개 단계", "zh-Hans": "1 个步骤" };
    for (const locale of LOCALES) {
      const t = createTranslator({ locale, messages: read(locale) });
      expect(t("app.revisions.stepCount", { n: 1 }), locale).toBe(one[locale]);
      expect(t("app.revisions.stepCount", { n: 3 }), locale).toMatch(/3|٣/);
    }
    expect(createTranslator({ locale: "en", messages: read("en") })("app.revisions.stepCount", { n: 3 })).toBe("3 steps");
    const pl = createTranslator({ locale: "pl", messages: read("pl") });
    expect([2, 5].map((n) => pl("app.revisions.stepCount", { n }))).toEqual(["2 kroki", "5 kroków"]);
  });

  it("is never put together from a number and a word", () => {
    expect(source("app/pipelines/page.tsx")).toContain('t("app.revisions.stepCount", { n: stepCount })');
    expect(source("app/errors/page.tsx")).toContain('t("app.runAudit.stepCount", { n: run._count?.steps ?? 0 })');
  });
});
