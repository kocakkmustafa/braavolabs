import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect, vi } from "vitest";

vi.mock("../api", () => ({ api: { listApprovals: vi.fn(), inboxRuns: vi.fn() } }));

import { WaitingView, type WaitingState } from "../../components/inbox/WaitingStrip";
import type { T } from "../../components/inbox/InboxParts";
import { approvalsRedirectsToInbox, uxInboxEnabled, UX_INBOX_ENV } from "./flag";
import { STUCK_WINDOW_MS, bucketFromQuery, jumpTab, recentStuck, waitingTotal } from "./waiting";
import { INBOX_TABS, type InboxRun } from "../inbox";

const t: T = (key, v) => (v ? `${key}:${Object.values(v).join(",")}` : key);
const noop = () => {};
const NOW = Date.parse("2026-12-05T12:00:00Z");
const run = (id: string, updatedAt: string): InboxRun => ({
  id, pipelineId: "p", status: "FAILED", state: null, resultStatus: null, createdAt: updatedAt, updatedAt, bucket: "stuck", pipeline: null,
});
const view = (state: WaitingState) => renderToStaticMarkup(<WaitingView state={state} t={t} onJump={noop} onRetry={noop} />);

describe("BRA-240 bayrağı", () => {
  it("varsayılan KAPALI; yalnız 1/true (büyük-küçük harf ve boşluk fark etmez) açar", () => {
    expect(UX_INBOX_ENV).toBe("NEXT_PUBLIC_UX_INBOX");
    for (const v of [undefined, "", "0", "false", "yes", "on", "2"]) expect(uxInboxEnabled({ [UX_INBOX_ENV]: v })).toBe(false);
    for (const v of ["1", "true", " TRUE ", "True"]) expect(uxInboxEnabled({ [UX_INBOX_ENV]: v })).toBe(true);
  });
  it("/approvals yalnız bayrak AÇIK ve ?view=classic YOKKEN yönlenir", () => {
    expect(approvalsRedirectsToInbox(false, undefined)).toBe(false);
    expect(approvalsRedirectsToInbox(false, "classic")).toBe(false);
    expect(approvalsRedirectsToInbox(true, undefined)).toBe(true);
    expect(approvalsRedirectsToInbox(true, "other")).toBe(true);
    expect(approvalsRedirectsToInbox(true, "classic")).toBe(false);
    expect(approvalsRedirectsToInbox(true, ["classic", "x"])).toBe(false);
  });
});

describe("beni bekleyenler mantığı", () => {
  it("son 24 saat: sınır dâhil; eski, geçersiz ve gelecekteki (>1 dk) tarih dışarıda", () => {
    const at = (ms: number) => new Date(NOW - ms).toISOString();
    const runs = [run("new", at(1000)), run("edge", at(STUCK_WINDOW_MS)), run("old", at(STUCK_WINDOW_MS + 1000)), run("bad", "not-a-date"), run("future", new Date(NOW + 120_000).toISOString())];
    expect(recentStuck(runs, NOW).map((r) => r.id)).toEqual(["new", "edge"]);
  });
  it("sayılar ve sekme geçişi", () => {
    expect(waitingTotal({ approvals: 2, stuck: 3 })).toBe(5);
    expect(jumpTab("approvals")).toBe("needs_approval");
    expect(jumpTab("stuck")).toBe("stuck");
  });
  it("?bucket= yalnız geçerli kovaysa kabul edilir (dış girdi güvenli)", () => {
    expect(bucketFromQuery("needs_approval", INBOX_TABS)).toBe("needs_approval");
    for (const v of [null, undefined, "", "classic", "../x", "NEEDS_APPROVAL"]) expect(bucketFromQuery(v, INBOX_TABS)).toBeNull();
  });
});

describe("WaitingView işaretlemesi", () => {
  it("yükleniyor: başlık + durum, sayı düğmesi yok", () => {
    const html = view({ status: "loading" });
    expect(html).toContain("app.inbox.waitingTitle");
    expect(html).toContain("app.inbox.loading");
    expect(html).not.toContain("waiting-approvals");
    expect(html).not.toContain("waiting-stuck");
  });
  it("hazır ve boş: açık 'hiçbir şey beklemiyor' metni", () => {
    const html = view({ status: "ready", summary: { approvals: 0, stuck: 0 } });
    expect(html).toContain("app.inbox.waitingNone");
    expect(html).not.toContain("<button");
  });
  it("hazır: yalnız sıfırdan büyük sayılar düğme olur, sayı mesaja geçer", () => {
    const both = view({ status: "ready", summary: { approvals: 3, stuck: 1 } });
    expect(both).toContain('data-testid="waiting-approvals"');
    expect(both).toContain('app.inbox.waitingApprovals:3');
    expect(both).toContain('data-testid="waiting-stuck"');
    expect(both).toContain('app.inbox.waitingStuck:1');
    expect(both).not.toContain("app.inbox.waitingNone");
    const onlyStuck = view({ status: "ready", summary: { approvals: 0, stuck: 2 } });
    expect(onlyStuck).not.toContain("waiting-approvals");
    expect(onlyStuck).toContain("waiting-stuck");
  });
  it("hata sessiz boş liste olmaz: uyarı + yeniden dene; önceki sayılar korunur", () => {
    const noData = view({ status: "error", last: null });
    expect(noData).toContain('role="alert"');
    expect(noData).toContain("app.inbox.waitingError");
    expect(noData).toContain('data-testid="waiting-retry"');
    expect(noData).not.toContain("app.inbox.waitingNone");
    const stale = view({ status: "error", last: { approvals: 4, stuck: 0 } });
    expect(stale).toContain('app.inbox.waitingApprovals:4');
    expect(stale).toContain("app.inbox.waitingError");
  });
});
