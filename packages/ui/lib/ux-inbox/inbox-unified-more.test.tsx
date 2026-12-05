import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect, vi } from "vitest";

vi.mock("../api", () => ({ api: { listApprovals: vi.fn(), inboxRuns: vi.fn() } }));

import { WaitingView, type WaitingState } from "../../components/inbox/WaitingStrip";
import type { T } from "../../components/inbox/InboxParts";
import { approvalsCountLabel, approvalsTruncated, nothingWaiting, stuckCountLabel, APPROVALS_LIST_CAP } from "./waiting";

const t: T = (key, v) => (v ? `${key}:${Object.values(v).join(",")}` : key);
const view = (state: WaitingState) => renderToStaticMarkup(<WaitingView state={state} t={t} onJump={() => {}} onRetry={() => {}} />);

describe("BRA-240 — takılan sayısı alt sınır (#386 Ş3)", () => {
  it("sonraki sayfa varsa etiket 'N+' olur, kesinse düz sayı", () => {
    expect(stuckCountLabel({ approvals: 0, stuck: 3, stuckMore: true })).toBe("3+");
    expect(stuckCountLabel({ approvals: 0, stuck: 3, stuckMore: false })).toBe("3");
    expect(stuckCountLabel({ approvals: 0, stuck: 3 })).toBe("3");
  });
  it("'hiçbir şey beklemiyor' yalnız sayı sıfır VE sonraki sayfa yokken", () => {
    expect(nothingWaiting({ approvals: 0, stuck: 0 })).toBe(true);
    expect(nothingWaiting({ approvals: 0, stuck: 0, stuckMore: false })).toBe(true);
    expect(nothingWaiting({ approvals: 0, stuck: 0, stuckMore: true })).toBe(false);
    expect(nothingWaiting({ approvals: 1, stuck: 0 })).toBe(false);
  });
  it("görünüm: ilk sayfada 0 ama sonraki sayfa var → yanlış 'boş' denmez, 'takılan: 0+' düğmesi çıkar", () => {
    const html = view({ status: "ready", summary: { approvals: 0, stuck: 0, stuckMore: true } });
    expect(html).not.toContain("app.inbox.waitingNone");
    expect(html).toContain('data-testid="waiting-stuck"');
    expect(html).toContain("app.inbox.waitingStuck:0+");
  });
  it("görünüm: 25+ takılan → 'N+'; kesin sayıda '+' yok", () => {
    expect(view({ status: "ready", summary: { approvals: 0, stuck: 4, stuckMore: true } })).toContain("app.inbox.waitingStuck:4+");
    const exact = view({ status: "ready", summary: { approvals: 0, stuck: 4, stuckMore: false } });
    expect(exact).toContain("app.inbox.waitingStuck:4");
    expect(exact).not.toContain("4+");
  });
});

describe("BRA-240 — onay sayısı API'de 100'de kesilir (#386 Codex dizisi)", () => {
  it("sunucu listesi en çok 100 satır döner: 100 ve üstü alt sınırdır → 'N+'", () => {
    expect(APPROVALS_LIST_CAP).toBe(100);
    expect(approvalsTruncated(99)).toBe(false);
    expect(approvalsTruncated(100)).toBe(true);
    expect(approvalsTruncated(101)).toBe(true);
  });
  it("etiket: 99 → '99'; 100 → '100+'; yardımcı takılanla aynı biçimi üretir", () => {
    expect(approvalsCountLabel({ approvals: 99, stuck: 0, approvalsMore: false })).toBe("99");
    expect(approvalsCountLabel({ approvals: 100, stuck: 0, approvalsMore: true })).toBe("100+");
    expect(approvalsCountLabel({ approvals: 100, stuck: 0 })).toBe("100");
  });
  it("görünüm: 100 onay kesin sayı gibi gösterilmez ('100+'); 7 onayda '+' yok", () => {
    expect(view({ status: "ready", summary: { approvals: 100, stuck: 0, approvalsMore: true } })).toContain("app.inbox.waitingApprovals:100+");
    const few = view({ status: "ready", summary: { approvals: 7, stuck: 0, approvalsMore: false } });
    expect(few).toContain("app.inbox.waitingApprovals:7");
    expect(few).not.toContain("7+");
  });
});
