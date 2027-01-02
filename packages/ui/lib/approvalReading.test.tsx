/** KOD-02: nobody approves on the web what is not there as a whole; what the server keeps back is named; Reject always stays. */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ href, children, ...p }: any) => <a href={href} {...p}>{children}</a> }));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => k, useLocale: () => "en" }));

import ApprovalReading from "../components/approvals/ApprovalReading";
import ApprovalSheet from "../components/approvals/ApprovalSheet";
import { ApprovalGroups } from "../components/inbox/InboxParts";
import { locales } from "../i18n/locales";
import { screenHarness } from "./approval-handler-harness";
import { contentCut, escapeTexts, hiddenFields, ownContent, wholeQuestion } from "./approvalReading";

const t = (key: string, v?: Record<string, string | number>) => (v ? `${key}${JSON.stringify(v)}` : key);
const row = (over: object = {}): any => ({ id: "a1", runId: "r1", type: "TOOL", status: "PENDING", description: "Send", amountUsd: null, createdAt: "2026-12-01T00:00:00Z", metadata: { toolName: "send" }, ...over });
const own = (over: object = {}) => ({ kind: "email", title: "T", body: "Hello", source: "action", shows: ["subject", "body"], ...over });
const fields = (names: string[], unlistedFields = 0) => ({ dataTransferStructured: { kind: "input_fields", fields: names }, unlistedFields });

describe("OTO-03: Make repeats an old execution on the scenario of today", () => {
  const control = (action: string, platform: string, pinned = true) => row({ type: "EXTERNAL_CONTROL", description: `${action} ${platform} · c · 7 · r1`,
    ...(pinned ? { controlReview: { approvalId: "a1", runId: "r1", userId: "u", connectionId: "c", targetId: "7", action, revision: "v" } } : {}) });
  const pages: [string, (a: any) => string][] = [
    ["approval sheet", a => renderToStaticMarkup(<ApprovalSheet approval={a} t={t} legacyT={t as any} locale="en" usd={String} when={null} busy={false} error={null} onDecide={() => {}} onClose={() => {}} />)],
    ["inbox", a => renderToStaticMarkup(<ApprovalGroups busyIds={new Set()} errorByApproval={{}} onDecide={() => {}} t={t} locale="en" groups={[{ runId: "r1", runTitle: null, approvals: [a] }]} />)],
    ["part that the classic page shares", a => renderToStaticMarkup(<ApprovalReading approval={a} t={t} />)],
  ];
  it.each(pages)("the %s says so for a retry of Make and for nothing else", (_name, draw) => {
    expect(draw(control("RETRY", "MAKE"))).toContain("app.approvals.reading.makeReplay");
    for (const other of [control("RETRY", "N8N"), control("PAUSE", "MAKE"), control("STOP", "MAKE"), control("RETRY", "MAKE", false), row({ description: "RETRY MAKE · c · 7 · r1" })]) {
      expect(draw(other)).not.toContain("makeReplay");
    }
  });
  it("in every language, naming Make", () => {
    const said = locales.map(l => JSON.parse(readFileSync(resolve(__dirname, `../messages/${l}.json`), "utf8")).app.approvals.reading.makeReplay as string);
    for (const text of said) expect(text).toContain("Make");
    expect(new Set(said).size).toBeGreaterThanOrEqual(locales.length - 1); // the two kinds of Spanish may agree
  });
});

describe("N22: resuming a Make scenario that cannot be undone says so", () => {
  const control = (action: string, platform: string, reversible: boolean | null) => row({ type: "EXTERNAL_CONTROL", description: `${action} ${platform} · c · 7 · r1`, details: { reversible } });
  const groups = (a: any) => renderToStaticMarkup(<ApprovalGroups busyIds={new Set()} errorByApproval={{}} onDecide={() => {}} t={t} locale="en" groups={[{ runId: "r1", runTitle: null, approvals: [a] }]} />);
  const shared = (a: any) => renderToStaticMarkup(<ApprovalReading approval={a} t={t} />);
  const sheet = (a: any) => renderToStaticMarkup(<ApprovalSheet approval={a} t={t} legacyT={t as any} locale="en" usd={String} when={null} busy={false} error={null} onDecide={() => {}} onClose={() => {}} />);
  it.each([["inbox", groups], ["part that the classic page shares", shared]])("the %s says so, and for nothing else", (_name, draw) => {
    expect(draw(control("RESUME", "MAKE", false))).toContain("app.approvalCenter.reversibleNo");
    for (const other of [control("RESUME", "MAKE", true), control("RESUME", "MAKE", null), control("RESUME", "N8N", false), control("PAUSE", "MAKE", false), row({ description: "RESUME MAKE · c · 7 · r1", details: { reversible: false } })]) {
      expect(draw(other)).not.toContain("reversibleNo");
    }
  });
  it("the sheet of the approval centre says it once, in its own field", () => {
    expect(sheet(control("RESUME", "MAKE", false)).split("app.approvalCenter.reversibleNo")).toHaveLength(2);
  });
});

describe("SH-RIGHTS2: asked again because the earlier yes fell with the right to give it", () => {
  it("every web approval says why; a reason it does not know is not guessed", () => {
    const draw = (a: any) => [renderToStaticMarkup(<ApprovalReading approval={a} t={t} />),
      renderToStaticMarkup(<ApprovalGroups busyIds={new Set()} errorByApproval={{}} onDecide={() => {}} t={t} locale="en" groups={[{ runId: "r1", runTitle: null, approvals: [a] }]} />),
      renderToStaticMarkup(<ApprovalSheet approval={a} t={t} legacyT={t as any} locale="en" usd={String} when={null} busy={false} error={null} onDecide={() => {}} onClose={() => {}} />)];
    for (const html of draw(row({ askedAgain: "approver_right_lost" }))) expect(html).toContain("app.approvals.reading.askedAgain");
    for (const other of [row(), row({ askedAgain: "something_new" })]) for (const html of draw(other)) expect(html).not.toContain("askedAgain");
  });
  it("in every language, each in its own words", () => {
    const said = locales.map(l => JSON.parse(readFileSync(resolve(__dirname, `../messages/${l}.json`), "utf8")).app.approvals.reading.askedAgain as string);
    for (const text of said) expect(text.length).toBeGreaterThan(20);
    expect(new Set(said).size).toBe(locales.length);
  });
});

describe("a connector action with a price: the outside service may bill more than was approved", () => {
  const priced = (over: object = {}) => row({ type: "SPEND", amountUsd: 4, metadata: { toolName: "mcp_demo_read" }, ...over });
  const draw = (a: any) => [renderToStaticMarkup(<ApprovalReading approval={a} t={t} />),
    renderToStaticMarkup(<ApprovalGroups busyIds={new Set()} errorByApproval={{}} onDecide={() => {}} t={t} locale="en" groups={[{ runId: "r1", runTitle: null, approvals: [a] }]} />),
    renderToStaticMarkup(<ApprovalSheet approval={a} t={t} legacyT={t as any} locale="en" usd={String} when={null} busy={false} error={null} onDecide={() => {}} onClose={() => {}} />)];
  it("every web approval says so, also when the amount comes as text", () => {
    for (const a of [priced(), priced({ amountUsd: "4.00" })]) for (const html of draw(a)) expect(html).toContain("app.approvals.reading.outsideBill");
  });
  it("nothing else says so", () => {
    for (const a of [priced({ amountUsd: null }), priced({ amountUsd: 0 }), priced({ metadata: { toolName: "generate_image" } }), priced({ metadata: null })])
      for (const html of draw(a)) expect(html).not.toContain("outsideBill");
  });
  it("in every language, each in its own words", () => {
    const said = locales.map(l => JSON.parse(readFileSync(resolve(__dirname, `../messages/${l}.json`), "utf8")).app.approvals.reading.outsideBill as string);
    for (const text of said) expect(text.length).toBeGreaterThan(20);
    expect(new Set(said).size).toBe(locales.length);
  });
});

describe("OTO-02: a card that waits", () => {
  const date = "2026-12-30T00:00:00Z";
  const inbox = (a: any) => renderToStaticMarkup(<ApprovalGroups busyIds={new Set()} errorByApproval={{}} onDecide={() => {}} t={t} locale="en" groups={[{ runId: "r1", runTitle: null, approvals: [a] }]} />);
  const sheet = (a: any, times: string[] | null = null) => renderToStaticMarkup(<ApprovalSheet approval={a} t={t} legacyT={t as any} locale="en" usd={String} when="WHEN" times={times} busy={false} error={null} onDecide={() => {}} onClose={() => {}} />);
  it("the inbox says since when and never when it ends", () => {
    const html = inbox(row({ openEnded: true, expiresAt: null }));
    expect(html).toContain("app.approvals.waiting.since");
    expect(html).not.toContain("app.inbox.expires");
    expect(inbox(row({ openEnded: true, expiresAt: date }))).not.toContain("programUntil");
    expect(inbox(row({ openEnded: true, type: "OUTSIDE_ASK", expiresAt: date }))).toContain("app.approvals.waiting.programUntil");
  });
  it("a card without the mark reads as before", () => {
    const html = inbox(row({ expiresAt: date }));
    expect(html).toContain("app.inbox.expires");
    expect(html).not.toContain("app.approvals.waiting");
    expect(sheet(row())).toContain("WHEN");
    expect(sheet(row(), ["SINCE"])).toContain("SINCE");
    expect(sheet(row(), ["SINCE"])).not.toContain("WHEN");
  });
  it("only a no is possible: the reason stands there and only Approve is locked", () => {
    for (const draw of [inbox, sheet]) {
      const locked = (a: any) => (draw(a).match(/<button[^>]*disabled=""/g) ?? []).length;
      expect(draw(row({ openEnded: true, onlyNo: "plan_changed" }))).toContain("app.approvals.waiting.plan_changed");
      expect(locked(row({ onlyNo: "plan_changed" }))).toBe(locked(row({ descriptionCut: true })));
    }
  });
});

describe("the rule", () => {
  it("cut content is cut, whole content is not", () => {
    expect(contentCut(row({ artifact: own() }))).toBe(false);
    expect(contentCut(row({ artifact: own({ cut: true }) }))).toBe(true);
    expect(contentCut(row({ descriptionCut: true }))).toBe(true);
    expect(contentCut(row({ artifact: own({ changed: true }) }))).toBe(true);
    expect(contentCut(row({ additionalText: "x".repeat(2_000) + "…" }))).toBe(true);
    expect(contentCut(row({ additionalText: "short …" }))).toBe(false);
    expect(contentCut(row())).toBe(false);
  });
  it("an escape without a readable target is not here as a whole", () => {
    expect(contentCut(row({ type: "SANDBOX_ESCAPE" }))).toBe(true);
    expect(contentCut(row({ type: "SANDBOX_ESCAPE", details: { dataTransferStructured: { kind: "sandbox_escape", target: "/a" } } }))).toBe(false);
  });
  it("an older server only leaves the sign at a fixed length", () => {
    expect(contentCut(row({ artifact: own({ shows: undefined, body: "x".repeat(8_000) + "…" }) }))).toBe(true);
    expect(contentCut(row({ artifact: own({ shows: undefined, body: "and so on…" }) }))).toBe(false);
    expect(contentCut(row({ additionalText: "x".repeat(200) }))).toBe(true);
  });
  it("a guessed draft is not the content: it neither blocks nor counts as shown", () => {
    for (const guess of [{ guessed: true }, { source: "draft" }]) {
      const a = row({ artifact: own({ cut: true, ...guess }), details: fields(["body"]) });
      expect(ownContent(a.artifact)).toBeNull();
      expect(contentCut(a)).toBe(false);
      expect(hiddenFields(a)).toEqual({ names: ["body"], more: 0 });
    }
  });
  it("names what is hidden and counts what has no name", () => {
    expect(hiddenFields(row({ artifact: own(), details: fields(["subject", "body"]) }))).toBeNull();
    expect(hiddenFields(row({ artifact: own(), details: fields(["subject", "body", "to"], 2) }))).toEqual({ names: ["to"], more: 2 });
    expect(hiddenFields(row({ artifact: own({ shows: ["body"] }), details: fields(["to"], 1) }))).toEqual({ names: ["to"], more: 0 });
    for (const details of [null, "x", [], { dataTransferStructured: { kind: "other", fields: ["to"] } }, { dataTransferStructured: { kind: "input_fields", fields: [1, ""] } }])
      expect(hiddenFields(row({ details }))).toBeNull();
  });
  it("escape target in full; the whole question", () => {
    expect(escapeTexts(row({ additionalText: "because", details: { dataTransferStructured: { kind: "sandbox_escape", target: "/a/b" } } }))).toEqual({ target: "/a/b", agentText: "because" });
    expect(escapeTexts(row())).toEqual({ target: null, agentText: null });
    const start = "q".repeat(2_000);
    expect(wholeQuestion({ description: start, metadata: { question: start + " end" } })).toBe(start + " end");
    expect(wholeQuestion({ description: "A", metadata: { question: "Different and longer" } })).toBe("A");
    expect(wholeQuestion({ description: null })).toBeUndefined();
  });
});

const sheet = (a: any) => renderToStaticMarkup(<ApprovalSheet approval={a} t={t} legacyT={t as any} locale="en" usd={String} when="" busy={false} error={null} onDecide={() => {}} onClose={() => {}} />);
const card = (a: any) => renderToStaticMarkup(<ApprovalGroups groups={[{ runId: "r1", runTitle: "J", approvals: [a] }]} busyIds={new Set()} errorByApproval={{}} onDecide={() => {}} t={t} locale="en" />);

describe.each([["sheet", sheet, "app.approvals.approve", "app.approvals.reject"], ["inbox card", card, "app.inbox.approve", "app.inbox.reject"]] as const)("%s", (_n, render, approve, reject) => {
  const button = (html: string, label: string) => html.includes(`>${label}</button>`);
  it("whole content: both answers", () => {
    const html = render(row({ artifact: own() }));
    expect(button(html, approve)).toBe(true);
    expect(button(html, reject)).toBe(true);
    expect(html).not.toContain("approval-reading");
  });
  it.each([
    ["content", { artifact: own({ cut: true }) }],
    ["question", { type: "INPUT", descriptionCut: true }],
    ["agent's words", { additionalText: "x".repeat(2_000) + "…" }],
    ["dangerous", { amountUsd: 5, artifact: own({ cut: true }) }],
  ])("cut %s: no yes, a reason, Reject stays", (_w, over) => {
    const html = render(row(over));
    expect(button(html, approve)).toBe(false);
    expect(button(html, reject)).toBe(true);
    expect(html).toContain("app.approvals.reading.cut");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("approval-danger");
  });
  it("a hidden value is named, not shown, and does not take the yes away", () => {
    const value = randomUUID();
    const html = render(row({ artifact: own(), details: fields(["body", "to"], 3), metadata: { toolName: "send", input: { to: value } } }));
    expect(html).toContain("app.approvals.reading.valuesHidden");
    expect(html).toContain(">to</bdi>");
    expect(html).toContain("valuesUnnamed{&quot;n&quot;:2}");
    expect(html).not.toContain(value);
    expect(button(html, approve)).toBe(true);
  });
});

describe("the classic approvals page (its own code)", () => {
  const page = async (over: object) => {
    const h = screenHarness(resolve(process.cwd(), "components/approvals/ApprovalsLegacy.tsx"), "web", "queue");
    Object.assign(h.row, over);
    await h.mount();
    return h;
  };
  it("cut: no Approve, Reject works", async () => {
    const h = await page({ artifact: own({ cut: true }) });
    expect(() => h.decide("APPROVED")).toThrow("not found");
    await h.decide("REJECTED");
    expect(h.postCount()).toBe(1);
  });
  it("whole: Approve works", async () => {
    const h = await page({ artifact: own() });
    await h.decide("APPROVED");
    expect(h.postCount()).toBe(1);
  });
});

describe("the handlers of both inboxes refuse too", () => {
  it.each(["InboxLegacy", "JobsInbox"])("%s", (name) => {
    expect(readFileSync(resolve(process.cwd(), `components/inbox/${name}.tsx`), "utf8")).toContain('note?: string) => {\n    if (decision === "APPROVED" && contentCut(a)) return;');
  });
});

describe("words", () => {
  const LOCALES = ["ar", "de", "en", "es", "es-419", "fr", "hi", "id", "it", "ja", "ko", "pl", "pt-BR", "tr", "zh-Hans"];
  it.each(LOCALES)("%s has all of them", (locale) => {
    const { app } = JSON.parse(readFileSync(resolve(process.cwd(), `messages/${locale}.json`), "utf8"));
    const all = [
      ...["target", "agentText", "valuesHidden", "valuesUnnamed", "cut"].map((k) => app.approvals.reading[k]),
      ...["showAll", "tags", "changed"].map((k) => app.drafts[k]),
      ...["label", "server", "computer", "unknown"].map((k) => app.runPlace[k]),
    ];
    for (const word of all) expect(word).toEqual(expect.stringMatching(/\S/));
    expect(app.approvals.reading.valuesUnnamed).toContain("{n}");
  });
});
