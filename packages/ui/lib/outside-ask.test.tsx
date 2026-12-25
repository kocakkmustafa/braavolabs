/** OTO-02: an ask of an outside program is never shown as an agent's step, and nobody approves one that is not here whole. */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NextIntlClientProvider, createTranslator } from "next-intl";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ href, children, ...p }: any) => <a href={href} {...p}>{children}</a> }));

import ApprovalReading from "../components/approvals/ApprovalReading";
import ApprovalSheet from "../components/approvals/ApprovalSheet";
import { ApprovalGroups } from "../components/inbox/InboxParts";
import { OutsideAsks } from "../components/connections/OutsideAsks";
import { approvalTitle, askTakenBack, contentCut, outsideAsk } from "./approvalReading";

const dir = resolve(__dirname, "../messages");
const locales = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => [f.slice(0, -5), JSON.parse(readFileSync(resolve(dir, f), "utf8"))] as const);
const row = (over: object = {}): any => ({ id: "a1", runId: "r1", type: "OUTSIDE_ASK", status: "PENDING", description: "An outside program asks\n> Send it?", createdAt: "2026-12-01T00:00:00Z",
  metadata: {}, artifact: null, outsideAsk: { program: "Orders", platform: "N8N", text: "Send it?\nhttps://example.test/yes <b>now</b>" }, ...over });
const wrap = (locale: string, messages: any, node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC">{node}</NextIntlClientProvider>);

describe("an outside ask on the web", () => {
  it.each(locales)("%s: every card says that an outside program asks, which one, and marks its words", (locale, messages) => {
    const t = createTranslator({ locale, messages }) as any;
    const reading = messages.app.approvals.reading;
    const cards = [
      <ApprovalSheet key="s" approval={row()} t={t} legacyT={t} locale={locale} usd={String} when={null} busy={false} error={null} onDecide={() => {}} onClose={() => {}} />,
      <ApprovalGroups key="i" busyIds={new Set()} errorByApproval={{}} onDecide={() => {}} t={t} locale={locale} groups={[{ runId: "r1", runTitle: null, approvals: [row()] }]} />,
      <ApprovalReading key="r" approval={row()} t={t} />,
    ].map((node) => wrap(locale, messages, node));
    for (const html of cards) {
      for (const said of [reading.outsideText, reading.outsideEffect]) expect(html).toContain(said.replaceAll("'", "&#x27;"));
      expect(html).toContain("Orders"); expect(html).toContain("n8n");
      expect(html).toContain("https://example.test/yes &lt;b&gt;now&lt;/b&gt;"); // plain text
      expect(html).not.toContain('href="https://example.test');
      expect(html).not.toContain("An outside program asks\n&gt;"); // our stored line for older clients is not shown twice
    }
    expect(messages.app.approvalCenter.type.OUTSIDE_ASK).toBeTruthy();
    expect(approvalTitle(row(), t)).toBe(reading.outsideTitle.replace("{program}", "Orders"));
  });

  it("without its name or its words there is no yes, and an agent's row is never read as one", () => {
    expect(contentCut(row())).toBe(false);
    for (const outside of [undefined, null, {}, { program: "", platform: "N8N", text: "t" }, { program: "p", platform: "N8N", text: "" }]) expect(contentCut(row({ outsideAsk: outside }))).toBe(true);
    expect(outsideAsk(row({ type: "SPEND" }))).toBeNull();
  });

  it("knows an ask its program took back, and no other", () => {
    const ask = row().outsideAsk;
    expect(askTakenBack(row({ status: "REJECTED", outsideAsk: { ...ask, withdrawn: true } }))).toBe(true);
    for (const other of [row(), row({ outsideAsk: { ...ask, withdrawn: "yes" } }), row({ outsideAsk: null }), row({ type: "SPEND", outsideAsk: { ...ask, withdrawn: true } })]) expect(askTakenBack(other)).toBe(false);
    const page = readFileSync(resolve(__dirname, "../components/runs/RunDetailLegacy.tsx"), "utf8");
    expect(page).toContain('askTakenBack(a) ? t("app.inbox.takenBack") : a.status');
    expect(approvalTitle(row({ type: "SPEND" }), String)).toContain("Send it?");
  });

  it.each(locales)("%s: the connection's part names every state and action", (locale, messages) => {
    expect(wrap(locale, messages, <OutsideAsks token="t" connectionId="c" />)).toContain(messages.app.connections.asksTitle.replaceAll("'", "&#x27;"));
    const keys = Object.keys(messages.app.connections).filter((k) => k.startsWith("asks"));
    expect(keys).toHaveLength(14);
    for (const k of keys) expect(messages.app.connections[k], k).toBeTruthy();
  });

  it("the bell, the dashboard and the run page never put the program's words into a sentence of ours", () => {
    for (const [file, translators] of [["components/NotificationBell.tsx", ["all"]], ["app/dashboard/page.tsx", ["words", "t"]], ["components/runs/RunDetailLegacy.tsx", ["t"]]] as const) {
      const source = readFileSync(resolve(__dirname, "..", file), "utf8");
      expect([...source.matchAll(/outsideAsk\((a|item)\) \? approvalTitle\(\1, (\w+)\) : /g)].map((m) => m[2]), file).toEqual(translators);
    }
  });

  it("a renewed session does not take the key away before it is copied", () => {
    expect(readFileSync(resolve(__dirname, "../components/connections/OutsideAsks.tsx"), "utf8")).toContain("}, [connectionId]);");
  });

  it("after its question the keyboard goes back to the button, or to what came of the change", () => {
    const source = readFileSync(resolve(__dirname, "../components/connections/OutsideAsks.tsx"), "utf8");
    expect(source).toContain("if (!asked && !answer.current) returnFocus(opener.current);");
    expect(source).toContain('setFailed("change"); answer.current = "[role=alert]";');
    expect(source).toContain("<p tabIndex={-1}"); // the line of the company, after its key was taken back
    expect(source.match(/setAsked\((?!null)[^)]*\)/g)).toEqual(["setAsked(next)"]); // only behind the line that remembers the button
    expect(source.match(/\bask\([^=\n]*e\.currentTarget\)/g)).toHaveLength(2); // Safari does not focus a clicked button
  });

  it("the page offers it only when the server says so", () => {
    expect(readFileSync(resolve(__dirname, "../app/connections/page.tsx"), "utf8")).toContain("{c.asks && token && <OutsideAsks");
  });
});
