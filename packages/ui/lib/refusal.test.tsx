import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "next-intl";
import { locales } from "../i18n/locales";
import { useLocalizedFailure } from "./localized-error";
import { readReason, refusalSentence, saidRefusal, type Say } from "./refusal";
import { RefusalText, StoppedAnswerText } from "../components/RefusalText";

const messages = (locale: string) => JSON.parse(readFileSync(resolve(__dirname, `../messages/${locale}.json`), "utf8"));
const say = (locale: string) => createTranslator({ locale, messages: messages(locale), onError: error => { throw error; } }) as unknown as Say;
const context = vi.hoisted(() => ({ locale: "en" }));
vi.mock("next-intl", async () => {
  const actual = await vi.importActual<typeof import("next-intl")>("next-intl");
  return { ...actual, useLocale: () => context.locale, useTranslations: (namespace?: string) => actual.createTranslator({
    locale: context.locale, ...(namespace ? { namespace } : {}), messages: messages(context.locale), onError: error => { throw error; },
  }) };
});
beforeEach(() => { context.locale = "en"; });

const server = readFileSync(resolve(__dirname, "../../api/src/modules/spend-cap/refusal-reason.ts"), "utf8");
/** Every code the server can say. */
const codes = [...new Set([...server.matchAll(/(?:say\(|: |, )"([A-Z][A-Z_]{4,})"/g)].map(m => m[1]!).concat("SPEND_STOPPED", "cost-limit-not-enforced"))];
/** Said with the general sentence and the server's text: nothing more is known about them. */
const GENERAL = new Set(["RUN_WAITS", "RUN_RETRIES_EXHAUSTED", "RUN_FAILED_UNSPECIFIED", "JOB_SCOPE_MISMATCH", "MEDIA_AUTHORITY_CONFLICT", "COMPARE_ALL_FAILED"]);
const params = { limitUsd: 0.5, callUsd: 0.734, leftUsd: 0.31, neededUsd: 0.930001, costUsd: 1.25, budgetUsd: 2, percent: 60, count: 5, agent: "Ada", scope: "project" };

describe("a refusal in words", () => {
  it("every code of the server has a sentence or is named here as general", () => {
    expect(codes.length).toBeGreaterThanOrEqual(35);
    const t = say("en");
    expect(codes.filter(code => !refusalSentence({ code, params }, t, "en")).sort()).toEqual([...GENERAL].sort());
  });

  it.each(locales)("%s says every code, with its values", locale => {
    const t = say(locale);
    const said = codes.filter(code => !GENERAL.has(code)).map(code => refusalSentence({ code, params }, t, locale)!);
    for (const text of said) { expect(text.length).toBeGreaterThan(5); expect(text).not.toMatch(/undefined|[{}]|surface\.|app\./); }
    expect(refusalSentence({ code: "RUN_LIMIT_TOO_SMALL", params }, t, locale)).toContain(new Intl.NumberFormat(locale, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(0.930001));
    expect(refusalSentence({ code: "AGENT_LOCKED", params }, t, locale)).toContain("Ada");
    const own = messages(locale).surface.refusal, english = messages("en").surface.refusal;
    const holes = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
    expect(Object.keys(own)).toEqual(Object.keys(english));
    for (const key of Object.keys(english)) { expect(holes(own[key]), key).toEqual(holes(english[key])); if (locale !== "en") expect(own[key], key).not.toBe(english[key]); }
  });

  it("the Turkish sentences speak politely", () => {
    for (const text of Object.values(messages("tr").surface.refusal) as string[]) expect(text).not.toMatch(/(?:^|\s)(?:dene|seç|başlat|yükselt|yap|ekle|bak|sor|bekle|düzelt)(?:[.;,]|$)/i);
  });

  it("does not say of an open call that nothing was sent or paid", () => {
    const t = say("en");
    const open = refusalSentence({ code: "SPEND_OUTCOME_UNKNOWN", params: {} }, t, "en")!;
    expect(open).toContain("may already have been charged");
    expect(open).not.toMatch(/not (?:run|sent|charged)|nothing/i);
  });

  const AFTER = ["JOB_BUDGET_OVER_AFTER_WORK", "RUN_BUDGET_EXHAUSTED_AFTER_ACTION", "STOPPED_AFTER_WORK"];
  it("says of work that ran that it may have cost money, invites nobody to repeat it and shows the server's text", () => {
    const t = say("en");
    for (const code of AFTER) {
      const { said, detail } = saidRefusal("run", "the old text", { code, params: {} }, t, "en");
      expect(said, code).toContain("may have cost money");
      expect(said, code).not.toMatch(/then (?:start|try) again|nothing|not (?:run|sent|charged)/i);
      expect(detail).toBe("the old text");
    }
  });
  it("a stop after an earlier try says that too, once, and not that nothing ran", () => {
    const t = say("en"), paid = messages("en").surface.refusal.paidBefore as string;
    for (const code of ["SCOPE_STOPPED", "AGENT_LOCKED", "STOPPED_BY_SUPPORT", "CALL_NOT_SENT", "OWN_KEY_NEEDED", "MONTH_LIMIT_REACHED"]) {
      expect(refusalSentence({ code, params: { agent: "Ada", mayHaveCost: 1 } }, t, "en")).toContain(paid);
      expect(refusalSentence({ code, params: { agent: "Ada" } }, t, "en")).not.toContain(paid);
    }
    expect(refusalSentence({ code: "STOP_UNREADABLE", params: { mayHaveCost: 1 } }, t, "en")!.match(/may have cost money/g)).toHaveLength(1);
  });
  it("a lost cost limit and a used-up run do not say that nothing was spent, nor simply to start again", () => {
    for (const code of ["cost-limit-not-enforced", "RUN_LOOP_LIMIT"]) {
      const said = refusalSentence({ code, params: {} }, say("en"), "en")!;
      expect(said, code).toContain("may have cost money");
      expect(said, code).not.toMatch(/nothing|\. Start |To go on, start/);
    }
  });
  it("no sentence calls a refused paid call waiting", () => {
    expect(messages("en").surface.refusal.costWaiting).toContain("was refused");
    expect(messages("tr").surface.refusal.costWaiting).toContain("reddedildi");
  });
  it("two older sentences keep one form of address", () => {
    expect(messages("de").surface.error.stopped).toContain("versuche es");
    expect(messages("tr").surface.error.planUnchecked).toMatch(/deneyin ya da desteğe yazın\.$/);
  });

  it("only a job that is out of money is told to raise the budget; a limit is named with its owner", () => {
    const t = say("en");
    expect(refusalSentence({ code: "JOB_BUDGET_EXHAUSTED", params: { limit: "usd" } }, t, "en")).toContain("Raise the budget");
    for (const params of [{ limit: "time" }, {}] as Record<string, string>[]) {
      expect(refusalSentence({ code: "JOB_BUDGET_EXHAUSTED", params }, t, "en")).not.toMatch(/budget/i);
      expect(saidRefusal("run", "Job budget exhausted (time: 9 of 8)", { code: "JOB_BUDGET_EXHAUSTED", params }, t, "en").detail).toContain("time: 9 of 8");
    }
    expect(refusalSentence({ code: "MONTH_LIMIT_REACHED", params: { scope: "agent" } }, t, "en")).toContain("limit of the agent");
  });

  it("a missing value gives no broken sentence", () => {
    const t = say("en");
    expect(refusalSentence({ code: "RUN_LIMIT_TOO_SMALL", params: { limitUsd: 1 } }, t, "en")).toBeNull();
    expect(refusalSentence({ code: "toString", params: {} }, t, "en")).toBeNull();
    expect(saidRefusal("run", "raw", { code: "AGENT_LOCKED" }, t, "en")).toEqual({ said: "The server’s message:", detail: "raw" });
    for (const odd of [5, "x", [], {}, { code: 3 }]) expect(readReason(odd)).toBeNull();
  });
});

describe("a stored text of a run", () => {
  const t = say("en");
  it("stays as it was when the server sends no reason", () => {
    expect(saidRefusal("run", "Monthly spend limit reached", undefined, t, "en")).toEqual({ said: "Monthly spend limit reached", detail: null });
    expect(saidRefusal("note", "I read the report.", undefined, t, "en")).toEqual({ said: "I read the report.", detail: null });
  });
  it("keeps the sentences this app already had", () => {
    expect(saidRefusal("run", "Step failed: Provider spend blocked: company", { code: "SPEND_STOPPED", params: { scope: "company" } }, t, "en").said).toBe("This run stopped because a spending limit was reached. It is the limit of the company.");
  });
  it("an unknown text is a general sentence with the text as a detail", () => {
    expect(saidRefusal("step", "ECONNRESET", null, t, "en")).toEqual({ said: "The server’s message:", detail: "ECONNRESET" });
  });
  it("a sentence that covers several reasons shows which one; what the server added to a note is not lost", () => {
    expect(saidRefusal("tool", "x; the action was not run", { code: "ACTION_NOT_RUN", params: {} }, t, "en")).toEqual({ said: "This action was not run.", detail: "x; the action was not run" });
    const error = "Provider spend blocked: price-unknown";
    expect(saidRefusal("note", `Step failed: ${error} It went on without a tool.`, { code: "SPEND_PRICE_UNKNOWN", params: {} }, t, "en", error).detail).toBe("It went on without a tool.");
  });
  it("is escaped and keeps its own direction", () => {
    const html = renderToStaticMarkup(<RefusalText kind="run" text="<b>boom</b>" reason={null} t={t} />);
    expect(html).toContain('<small dir="auto"');
    expect(html).toContain("&lt;b&gt;boom&lt;/b&gt;");
  });
});

describe("a run stopped because its ceilings changed", () => {
  it.each(locales)("%s says that, on the run and on its step, in its own words", locale => {
    const text = "Step failed: Provider spend blocked: the limits of AI turns and messages were changed after this run had begun. Start the job as a new run to go on.";
    for (const kind of ["run", "step", "note"] as const)
      expect(saidRefusal(kind, text, { code: "CALL_NOT_SENT", params: {} }, say(locale), locale)).toEqual({ said: messages(locale).app.runCost.loopLimitsChanged, detail: null });
  });
});

describe("a refused request", () => {
  const failure = (over: Record<string, unknown>) => useLocalizedFailure()(Object.assign(new Error("PRIVATE"), over), "Action failed");
  it("says the refusal instead of the general failure", () => {
    expect(failure({ status: 403, code: "TEAM_MODEL_DENIED" })).toContain("rules of your team");
    expect(failure({ status: 409, code: "SPEND_COMPANY_NEEDED" })).toContain("active company");
    expect(failure({ status: 409, code: "RUN_COST_SHARE", errorReason: { code: "RUN_COST_SHARE", params } })).toContain("$1.25");
    expect(failure({ status: 500, code: "SPEND_OUTCOME_UNKNOWN" })).toContain("not certain");
  });
  it("a stop whose state could not be read is not called a stop that is on", () => {
    expect(failure({ status: 409, code: "SCOPE_STOPPED", errorReason: { code: "STOP_UNREADABLE", params: {} } })).toBe(messages("en").surface.refusal.unreadable);
    expect(failure({ status: 409, code: "SCOPE_STOPPED", errorReason: { code: "SCOPE_STOPPED", params: {} } })).toBe(messages("en").surface.error.stopped);
  });
  it("a stop after something was sent is not said to have run nothing", () => {
    const said = failure({ status: 409, code: "SCOPE_STOPPED", errorReason: { code: "SCOPE_STOPPED", params: { mayHaveCost: 1 } } });
    expect(said).toContain("may have cost money");
    expect(said).not.toBe(messages("en").surface.error.stopped);
  });
  it("a refused draft of an agent says why; its description is not blamed", async () => {
    const { requestDraft } = await import("./ux-agents/agents");
    const { AgentPanel } = await import("../components/start/AgentPanel");
    const refused = (over: object) => requestDraft({ draft: async () => { throw Object.assign(new Error("x"), over); }, confirm: async () => null }, "Reads the sales mail every morning");
    const show = async (over: object) => renderToStaticMarkup(<AgentPanel state={await refused(over)} t={say("en") as never} agentsHref="/" onDraft={() => undefined} onCreate={() => undefined} onCancel={() => undefined} />);
    expect(await show({ status: 422, code: "SPEND_PRICE_UNKNOWN", errorReason: { code: "SPEND_PRICE_UNKNOWN", params: {} } })).toContain("The price of this model is not known");
    expect(await show({ status: 422, code: "SPEND_PRICE_UNKNOWN" })).toContain(messages("en").app.agents.error.generic);
  });
  it("every other failure keeps its sentence", () => {
    expect(failure({ status: 403 })).toBe(messages("en").surface.error.forbidden);
    expect(failure({ status: 401, code: "TEAM_MODEL_DENIED" })).toBe(messages("en").surface.error.session);
    expect(failure({ status: 409, code: "SCOPE_STOPPED" })).toBe(messages("en").surface.error.stopped);
    expect(failure({ status: 500 })).toBe("Action failed");
  });
});

describe("the answer a Stop left behind", () => {
  const output = { stoppedAnswer: { text: "It is <b>42</b>.", provider: "CEREBRAS", model: "gpt-oss-120b" } };
  const show = (step: { status: string; output?: unknown }, live = false, locale = "en") => renderToStaticMarkup(<StoppedAnswerText step={step} live={live} t={say(locale)} />);

  it.each(locales)("%s shows it as the answer of an earlier model that may have cost money", locale => {
    const html = show({ status: "PENDING", output }, false, locale), own = messages(locale).surface.refusal;
    for (const text of [own.stoppedAnswer, "gpt-oss-120b", own.stoppedAnswerNote, "It is &lt;b&gt;42&lt;/b&gt;."]) expect(html).toContain(text.replace(/'/g, "&#x27;"));
    expect(html).toContain('dir="auto"');
  });
  it.each(locales)("%s says of a failed further model that it failed, not that the work was stopped", locale => {
    const html = show({ status: "FAILED", output: { stoppedAnswer: { ...output.stoppedAnswer, failed: true } } }, false, locale), own = messages(locale).surface.refusal;
    for (const text of [own.stoppedAnswer, own.failedAnswerNote, "It is &lt;b&gt;42&lt;/b&gt;."]) expect(html).toContain(text.replace(/'/g, "&#x27;"));
    expect(html).not.toContain(own.stoppedAnswerNote.replace(/'/g, "&#x27;"));
  });
  it("only where the step has no result: not while the run goes on, nor of a step that ended well", () => {
    expect(show({ status: "FAILED", output }, true)).toContain("42");
    expect(show({ status: "PENDING", output }, true)).toBe("");
    // a step that waited in a run that is over (lib/step-status.ts)
    expect(show({ status: "CANCELLED", output })).toContain("42");
    for (const status of ["COMPLETED", "RUNNING", "ROLLED_BACK"]) expect(show({ status, output })).toBe("");
  });
  it("an older server and odd data show nothing", () => {
    for (const odd of [undefined, null, "x", [], {}, { stoppedAnswer: null }, { stoppedAnswer: { text: 5 } }, { stoppedAnswer: { text: " " } }, { text: "x" }]) expect(show({ status: "FAILED", output: odd })).toBe("");
    expect(show({ status: "FAILED", output: { stoppedAnswer: { text: "42" } } })).toContain("42");
  });
  it("the page of a run shows it, outside the button of the step", () => {
    const page = readFileSync(resolve(__dirname, "../app/companies/[id]/runs/[runId]/page.tsx"), "utf8");
    expect(page).toMatch(/<\/button>\s*\{\/\*[^\n]*\*\/\}\s*<StoppedAnswerText step=\{step\} live=\{isLive\} t=\{t\} \/>/);
  });
});

describe("the panel of a failed job", () => {
  it("says the reason of the run, its step and its tool; the technical text stays in the full view", async () => {
    const { default: KaputPanel } = await import("../components/job/KaputPanel");
    const { parseKaput } = await import("./ux-kaput/facts");
    const kaput = parseKaput({ error: "Monthly spend limit reached", errorReason: { code: "MONTH_LIMIT_REACHED", params: {} }, steps: [{ id: "a", status: "FAILED", error: "Provider spend blocked: price-unknown", errorReason: { code: "SPEND_PRICE_UNKNOWN", params: {} },
      toolCalls: [{ id: "t", toolName: "x", status: "FAILED", error: "ECONNRESET", errorReason: null }] }] });
    const Panel = KaputPanel as React.ComponentType<any>;
    const html = renderToStaticMarkup(<Panel load={{ status: "ready", kaput }} full t={say("en")} locale="en" onRetry={() => undefined} />);
    for (const text of ["The monthly spend limit leaves no room", "Monthly spend limit reached", "The price of this model is not known", "The server’s message:", "ECONNRESET"]) expect(html).toContain(text);
  });
});
