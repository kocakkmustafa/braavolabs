/** ENT-10, OTO-03: the approval of an n8n or Make control in words, with the exact target; what is transferred without the words of one language. */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ href, children, ...p }: any) => <a href={href} {...p}>{children}</a> }));
vi.mock("next-intl", () => ({ useTranslations: () => (k: string) => k, useLocale: () => "en" }));

import ApprovalReading from "../components/approvals/ApprovalReading";
import ApprovalSheet from "../components/approvals/ApprovalSheet";
import { ApprovalGroups } from "../components/inbox/InboxParts";
import { approvalTitle, externalControl, lineInWords, titleInWords } from "./approvalReading";
import { focusIfLost } from "./focusLost";
import { readDetails } from "./ux-approvals/approval";

const t = (key: string, v?: Record<string, string | number>) => (v ? `${key}${JSON.stringify(v)}` : key);
const row = (over: object = {}): any => ({ id: "a1", runId: "r1", type: "EXTERNAL_CONTROL", status: "PENDING", description: "PAUSE N8N · conn-1 · wf-7 · r1", amountUsd: null, createdAt: "2026-12-01T00:00:00Z", metadata: null, ...over });
const sheet = (a: any, error: string | null = null) => renderToStaticMarkup(<ApprovalSheet approval={a} t={t} legacyT={t as any} locale="en" usd={String} when={null} busy={false} error={error} onDecide={() => {}} onClose={() => {}} />);
const inbox = (a: any) => renderToStaticMarkup(<ApprovalGroups busyIds={new Set()} errorByApproval={{}} onDecide={() => {}} t={t} locale="en" groups={[{ runId: "r1", runTitle: null, approvals: [a] }]} />);

describe("the title of a control", () => {
  it("is a question in words with the platform", () => {
    for (const [action, key] of [["PAUSE", "askPause"], ["RESUME", "askResume"], ["RETRY", "askRetry"], ["STOP", "askStop"]]) {
      expect(approvalTitle(row({ description: `${action} MAKE · conn-1 · 7 · r1` }), t)).toBe(`app.connections.${key} · Make`);
    }
    expect(approvalTitle(row({ description: "TRIGGER N8N webhook abc" }), t)).toBe("app.connections.askTriggerWebhook · n8n");
    expect(approvalTitle(row({ description: 'TRIGGER ZAPIER automation "Weekly"' }), t)).toBe("app.connections.askTrigger · Zapier");
  });
  it("names the exact target, without the run", () => {
    expect(externalControl(row())).toMatchObject({ action: "PAUSE", platform: "n8n", target: "conn-1 · wf-7" });
    expect(externalControl(row({ description: "PAUSE N8N webhook abc" }))?.target).toBe("abc");
    expect(externalControl(row({ description: 'PAUSE MAKE automation "Weekly report"' }))?.target).toBe('"Weekly report"'); // a name somebody gave, not an id
  });
  it("a name that somebody gave is told apart by the ids behind it", () => {
    const named = (connectionId: unknown) => row({ description: 'TRIGGER MAKE automation "My Make"', details: { dataTransferStructured: { kind: "external_control", connectionId, targetId: "9" } } });
    expect(externalControl(named("c1"))?.target).toBe('"My Make" · c1 · 9');
    expect(lineInWords(named("c1"), t)).not.toBe(lineInWords(named("c2"), t));
    expect(externalControl(named(7))?.target).toBe('"My Make" · 9');
    expect(sheet(named("c1")).split("c1 · 9").length - 1).toBe(1);
  });
  it("one line that stands alone tells two controls apart", () => {
    expect(lineInWords(row(), t)).toBe("app.connections.askPause · n8n · conn-1 · wf-7");
    expect(lineInWords(row({ description: "PAUSE N8N · conn-1 · wf-8 · r1" }), t)).not.toBe(lineInWords(row(), t));
    expect(lineInWords(row({ type: "TOOL" }), t)).toBeNull();
  });
  it("leaves every other approval and every unknown form as it is", () => {
    for (const other of [row({ type: "TOOL" }), row({ description: "WIPE N8N · c · 7 · r1" }), row({ description: "PAUSE OTHER · c · 7 · r1" }), row({ description: "PAUSE N8N · c" }), row({ description: null })]) {
      expect(externalControl(other)).toBeNull();
      expect(titleInWords(other, t)).toBeNull();
      expect(approvalTitle(other, t)).toBe(other.description ?? "");
    }
  });
  it("stands on the sheet and in the inbox, the target below it", () => {
    for (const draw of [sheet, inbox]) {
      const html = draw(row());
      expect(html).toContain("app.connections.askPause · n8n");
      expect(html).not.toContain("PAUSE N8N");
      expect(html).toContain("app.approvals.reading.target");
      expect(html).toContain("conn-1 · wf-7");
    }
    expect(renderToStaticMarkup(<ApprovalReading approval={row({ type: "TOOL" })} t={t} />)).toBe("");
  });
  it("says the target once: the line of the data goes only where it is the same", () => {
    const withTarget = (targetId: string) => sheet(row({ details: { dataTransferStructured: { kind: "external_control", connectionId: "conn-1", targetId } } }));
    expect(withTarget("wf-7").split("conn-1 · wf-7").length - 1).toBe(1);
    expect(withTarget("wf-7")).not.toContain("app.approvalCenter.field.data");
    expect(withTarget("wf-8")).toContain("conn-1 · wf-8");
    expect(sheet(row({ details: null }))).toContain("app.approvalCenter.field.data");
  });
  it("a question about a site has its title in the language of the reader, wherever it stands", () => {
    const site = row({ type: "SITE_PERMISSION", description: "Site permission", siteQuestion: { surface: "desktop", mine: true } });
    expect(titleInWords(site, t)).toBe("app.approvals.reading.siteTitle");
    expect(lineInWords(site, t)).toBe("app.approvals.reading.siteTitle");
    for (const draw of [sheet, inbox]) {
      expect(draw(site)).toContain("app.approvals.reading.siteTitle");
      expect(draw(site)).not.toContain("Site permission");
    }
    const files = readdirSync(resolve(__dirname, "../messages")).filter((file) => file.endsWith(".json"));
    const said = files.map((file) => JSON.parse(readFileSync(resolve(__dirname, "../messages", file), "utf8")).app.approvals.reading.siteTitle);
    expect(said.every((text) => typeof text === "string" && text.trim())).toBe(true);
    // The two kinds of Spanish say the same.
    expect(new Set(said).size).toBe(files.length - 1);
  });
  it("stands wherever an outside ask already had its own title", () => {
    for (const file of ["components/NotificationBell.tsx", "app/dashboard/page.tsx", "components/runs/RunDetailLegacy.tsx", "components/approvals/ApprovalCenter.tsx"]) {
      expect(readFileSync(resolve(__dirname, "..", file), "utf8")).toContain("lineInWords(");
    }
  });
});

describe("the data that is transferred", () => {
  const data = (structured: unknown) => readDetails({ details: { dataTransfer: ["the server's sentence"], dataTransferStructured: structured } as any }).dataTransfer;
  it("comes from the fields, not from the server's sentence", () => {
    expect(data({ kind: "input_fields", tool: "send", fields: ["to", "subject"] })).toEqual(["to, subject"]);
    expect(data({ kind: "external_control", action: "PAUSE", connectionId: "c", targetId: "7" })).toEqual(["c · 7"]);
    expect(data({ kind: "handoff", provider: "openai", model: "m-1" })).toEqual(["openai / m-1"]);
    expect(data({ kind: "handoff", provider: "openai" })).toEqual(["openai"]);
    expect(data({ kind: "external_control", connectionId: "c" })).toEqual(["c"]);
  });
  it("an older server, another kind or an empty one keeps the sentence", () => {
    for (const s of [undefined, null, { kind: "other" }, { kind: "input_fields", fields: [] }, { kind: "external_control", connectionId: 3 }, { kind: "handoff" }]) expect(data(s)).toEqual(["the server's sentence"]);
  });
});

describe("the sheet after an answer that was not sent", () => {
  it("says once why only a no is possible", () => {
    const a = row({ onlyNo: "CONNECTION_GONE" });
    const said = /data-testid="approval-only-no"[^>]*>([^<]+)</.exec(sheet(a))![1]!;
    expect(sheet(a, said).split(said).length - 1).toBe(1);
    expect(sheet(a, "other")).toContain("other");
  });
  it("focus that fell to the page comes back, focus elsewhere stays", () => {
    const body = {}, seen: string[] = [], target = { focus: () => { seen.push("focus"); } };
    focusIfLost(target, { body, activeElement: {} } as any);
    expect(seen).toEqual([]);
    focusIfLost(target, { body, activeElement: body } as any);
    focusIfLost(target, { body, activeElement: null } as any);
    focusIfLost(null, { body, activeElement: body } as any);
    expect(seen).toEqual(["focus", "focus"]);
  });
  it("both places call it", () => {
    for (const file of ["components/approvals/ApprovalSheet.tsx", "components/inbox/JobsInbox.tsx"]) expect(readFileSync(resolve(__dirname, "..", file), "utf8")).toContain("focusIfLost(");
  });
});

// Triggering starts one run now. In Italian and Arabic the word was the one for switching on, next to "active" on the same row.
describe("the words for a trigger", () => {
  it.each([["it", "Avvia", "Richiama webhook", "Trigger"], ["ar", "استدعاء", "استدعاء الويب هوك", "مُشغّل"]])("%s: do not read as switching on", (locale, trigger, webhook, step) => {
    const { app: { connections }, uiCopy } = JSON.parse(readFileSync(resolve(__dirname, "../messages", `${locale}.json`), "utf8"));
    expect([connections.trigger, connections.triggerWebhook, uiCopy.m8a14bed991c3]).toEqual([trigger, webhook, step]);
    for (const other of [connections.activeTag, connections.resume, connections.pause]) expect(other).not.toBe(connections.trigger);
  });
});
