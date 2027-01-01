import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTranslator } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ href, children, ...p }: any) => <a href={href} {...p}>{children}</a> }));
vi.mock("next/navigation", () => ({
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); }, redirect: () => { throw new Error("NEXT_REDIRECT"); },
  useRouter: () => ({ replace: () => {}, push: () => {} }), usePathname: () => "/",
}));

import ApprovalsPage from "../../app/approvals/page";
import InboxPage from "../../app/inbox/page";
import RunPage from "../../app/runs/[id]/page";
import OrderedReviewsRoute from "../../app/ordered-reviews/page";
import OrderedReviewRoute from "../../app/ordered-reviews/[runId]/page";
import { forSession, OrderedReviewList, OrderedReviewPage, OrderedReviewsNotice, ReviewRows } from "../../components/ordered-reviews/OrderedReviews";
import ReviewBody from "../../components/ordered-reviews/ReviewBody";
import { locales } from "../../i18n/locales";
import { orderedReviewsEnabled } from "./flag";
import { parseReviewCard, parseReviewList, parseReviewView } from "./parse";

const sha = "a".repeat(64);
const view = (over: object = {}) => ({
  runId: "run1", stepIndex: 1, position: 1, reviewerCount: 2, attempt: 2,
  step: { name: "publish", agentRole: "writer", config: { orderedApprovers: ["u1", "u2"] } },
  agent: { id: "a1", name: "Pen", role: "writer", systemPrompt: "Write <b>well</b>", tools: ["send_note"], model: null, maxTokens: 100 },
  companyName: "Acme", inputFrom: ["draft"], input: { text: "abc", length: 25_000, cut: true, redacted: true, sha256: null },
  memory: [{ key: "facts", text: "the facts", length: 9, cut: false, redacted: false, sha256: sha }],
  models: { mode: "CASCADE", autoSelection: true, localEngine: false, ownerProviders: ["ANTHROPIC"], providers: [{ provider: "OLLAMA", model: "small", endpoint: "http://models.example.invalid" }] },
  connectors: [{ name: "mcp_notes", title: "Notes / sales", description: "Sends a note", server: "https://mcp.example.invalid",
    parameters: { text: "note: what to send", length: 18, cut: false, redacted: false, sha256: sha } }],
  earlierAttempts: [{ endedAt: "2026-12-23T10:00:00.000Z", tools: [{ name: "send_email", status: "COMPLETED" }] }],
  requester: { userId: "u0", name: "Ada" },
  reviewers: [{ userId: "u1", name: "Bo", decision: "APPROVED", at: "2026-12-23T10:00:00.000Z" }, { userId: "u2", name: null, decision: null, at: null }],
  runStatus: "WAITING_APPROVAL", state: "waiting", outdated: false, changed: false, myTurn: true, expiresAt: "2026-12-24T10:00:00.000Z", ...over,
});
const row = { runId: "run 1", stepIndex: 1, position: 1, reviewerCount: 2, stepName: "publish", pipelineName: "News", companyName: "Acme",
  runStatus: "PAUSED", expiresAt: "2026-12-24T10:00:00.000Z", myTurn: true, requester: true };
const messages = (locale: string) => JSON.parse(readFileSync(new URL(`../../messages/${locale}.json`, import.meta.url), "utf8"));
const translator = (locale: string) => createTranslator({ locale, messages: messages(locale), namespace: "app.orderedReviews", onError: e => { throw e; } }) as any;
const format = { number: (n: number) => String(n), time: (at: string) => `at ${at.slice(0, 10)}` };
const card = (over: object = {}, locale = "en") => renderToStaticMarkup(<ReviewBody review={parseReviewView(view(over))} t={translator(locale)} format={format} />);

afterEach(() => { delete process.env.ORDERED_REVIEW_GATE; });

describe("switch", () => {
  const search = { searchParams: Promise.resolve({}) }, params = Promise.resolve({ id: "run1" });
  it("is off unless it is literally true, and then no page and no other screen changes", async () => {
    for (const v of [undefined, "", "1", "TRUE", " true"]) expect(orderedReviewsEnabled({ ORDERED_REVIEW_GATE: v })).toBe(false);
    expect(() => OrderedReviewsRoute()).toThrow("NEXT_NOT_FOUND");
    await expect(OrderedReviewRoute({ params: Promise.resolve({ runId: "run1" }) })).rejects.toThrow("NEXT_NOT_FOUND");
    for (const page of [await ApprovalsPage(search), InboxPage(), await RunPage({ params, ...search })]) expect((page as React.ReactElement).type).not.toBe(React.Fragment);
  });
  it("on: both pages, and a way in from approvals, inbox and the run", async () => {
    process.env.ORDERED_REVIEW_GATE = "true";
    expect(OrderedReviewsRoute().type).toBe(OrderedReviewList);
    const page = await OrderedReviewRoute({ params: Promise.resolve({ runId: "run1" }) });
    expect([page.type, page.props.runId]).toEqual([OrderedReviewPage, "run1"]);
    for (const [screen, runId] of [[await ApprovalsPage(search), undefined], [InboxPage(), undefined], [await RunPage({ params, ...search }), "run1"]] as const) {
      const [notice, body] = (screen as React.ReactElement<any>).props.children;
      expect([notice.type, notice.props.runId]).toEqual([OrderedReviewsNotice, runId]);
      expect(body).toBeTruthy();
    }
  });
});

describe("card", () => {
  it("names the model mode in the person's language and keeps the signed word beside it", () => {
    const modes = createTranslator({ locale: "de", messages: messages("de"), namespace: "app.jobs.kaput.modes", onError: e => { throw e; } }) as any;
    const html = renderToStaticMarkup(<ReviewBody review={parseReviewView(view())} t={translator("de")} format={format} modeName={modes} />);
    expect(html).toContain(`${messages("de").app.jobs.kaput.modes.CASCADE} · CASCADE`);
    const other = renderToStaticMarkup(<ReviewBody review={parseReviewView(view())} t={translator("de")} format={format} modeName={() => null} />);
    expect(other).toContain(">CASCADE<");
  });
  it("an agent without instructions says there are none", () => {
    const html = card({ agent: { ...view().agent, systemPrompt: null } });
    expect(html).not.toContain("null");
    expect(html).toContain(messages("en").app.orderedReviews.none);
  });
  it("shows all that is signed, says what is cut or hidden, and has nothing to press", () => {
    // The marks that keep each part's own reading direction do not change the words.
    const html = card().replaceAll(/<\/?bdi>/g, "");
    for (const text of ["publish", "Acme", "Write &lt;b&gt;well&lt;/b&gt;", "send_note", "the facts", "facts", "OLLAMA · small · http://models.example.invalid", "CASCADE",
      "mcp_notes · https://mcp.example.invalid · Notes / sales · Sends a note", "note: what to send", "ANTHROPIC", "send_email · COMPLETED", "From: draft", sha, "Only the first 3 of 25000 characters", "Some values are hidden",
      "1 of 2 signed", "Bo", "Approved: at 2026-12-23", "Unknown person", "Not signed yet", "Ada", "Open until at 2026-12-24", "orderedApprovers", "maxTokens: 100"]) expect(html).toContain(text);
    expect(html).toContain("It is your turn to sign. Signing needs the key on your phone.");
    expect(html).not.toMatch(/<(button|form|input|a)\b/);
  });
  it("keeps the date of an earlier attempt in one piece beside a Latin tool name", () => {
    for (const locale of ["en", "ar"]) expect(card({}, locale)).toContain("<bdi>send_email</bdi> · <bdi>COMPLETED</bdi> · <bdi>at 2026-12-23</bdi></li>");
    expect(card({ earlierAttempts: [{ endedAt: null, tools: [{ name: "send_email", status: "RUNNING" }] }] })).toContain("<bdi>RUNNING</bdi></li>");
  });
  it("never invites to sign an outdated, foreign or ended review", () => {
    expect(card({ outdated: true })).toContain("can no longer be signed");
    for (const over of [{ outdated: true }, { myTurn: false }, { state: "used", myTurn: false }]) expect(card(over)).not.toContain("ordered-review-turn");
    expect(card()).not.toContain("changed after this review ended");
    expect(card({ state: "used", myTurn: false, changed: true })).toContain("changed after this review ended");
    // Hidden values have no fingerprint: only the memory value and the parameters do.
    expect(card().split("Fingerprint").length).toBe(3);
    const plain = card({ attempt: 1, earlierAttempts: [], input: { text: "abc", length: 3, cut: false, redacted: false, sha256: sha }, inputFrom: [] });
    expect(plain).toContain("From the start of the run");
    for (const text of ["Only the first", "Some values", "interrupted"]) expect(plain).not.toContain(text);
  });
  it("draws no fingerprint beside a hidden value, also when one is sent", () => {
    const hidden = { text: "abc", length: 3, cut: false, redacted: true, sha256: "b".repeat(64) };
    const connector = view().connectors[0]!;
    for (const over of [{ input: hidden }, { memory: [{ key: "facts", ...hidden }] }, { connectors: [{ ...connector, parameters: hidden }] }]) {
      const html = card(over);
      expect(html).toContain("Some values are hidden");
      expect(html).not.toContain(hidden.sha256);
    }
    const all = card({ input: hidden, memory: [{ key: "facts", ...hidden }], connectors: [{ ...connector, parameters: hidden }] });
    expect(all).not.toContain("Fingerprint");
    // A value shown in full keeps its own.
    expect(card({ input: { ...hidden, redacted: false }, memory: [], connectors: [] })).toContain(hidden.sha256);
  });
  it("renders in every language without a missing text", () => {
    for (const locale of locales) {
      expect(card({}, locale)).toContain("publish");
      const html = renderToStaticMarkup(<ReviewRows items={[row]} more t={translator(locale)} time={format.time} />);
      expect(html).toContain('href="/ordered-reviews/run%201"');
      if (locale !== "en") expect(messages(locale).app.orderedReviews.cut).not.toBe(messages("en").app.orderedReviews.cut);
    }
  });
});

describe("parsing", () => {
  it("draws what one session read for that session only", () => {
    const [mine, next] = [crypto.randomUUID(), crypto.randomUUID()];
    const held = { token: mine, load: { status: "ready" as const, data: 1 } };
    expect(forSession(held, mine)).toBe(held.load);
    for (const other of [next, null]) expect(forSession(held, other)).toEqual({ status: "loading" });
  });

  it("refuses a card or list with a missing or odd part instead of showing it as whole", () => {
    for (const over of [{ input: { text: "abc", length: 3, cut: true, redacted: false, sha256: sha } }, { input: { text: "abc", length: 9, cut: false, redacted: false, sha256: sha } },
      { input: undefined }, { memory: null }, { models: {} }, { connectors: [{ name: "x" }] }, { connectors: [{ name: "x", title: "t", description: "d", server: "s" }] }, { input: { text: "abc", length: 3, cut: false, redacted: false, sha256: null } }, { reviewers: [] }, { position: 3 }, { state: "odd" }, { inputFrom: [1] }, { expiresAt: "soon" }]) {
      expect(() => parseReviewView(view(over)), JSON.stringify(over)).toThrow("Unexpected ordered review");
    }
    expect(parseReviewCard(view()).reviewers).toHaveLength(2);
    expect(parseReviewList({ items: [row], more: false }).items).toEqual([row]);
    for (const bad of [null, [], {}, { items: [{}], more: false }, { items: [row] }]) expect(() => parseReviewList(bad)).toThrow("Unexpected ordered review");
  });
});
