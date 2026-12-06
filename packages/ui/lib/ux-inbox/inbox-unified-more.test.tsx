import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect, vi } from "vitest";

vi.mock("../api", () => ({ api: { listApprovals: vi.fn(), inboxRuns: vi.fn(), waitingCount: vi.fn() } }));

import { WaitingView, type WaitingState } from "../../components/inbox/WaitingStrip";
import type { T } from "../../components/inbox/InboxParts";
import { nothingWaiting } from "./waiting";

const t: T = (key, v) => (v ? `${key}:${Object.values(v).join(",")}` : key);
const view = (state: WaitingState) => renderToStaticMarkup(<WaitingView state={state} t={t} onJump={() => {}} onRetry={() => {}} />);

describe("BRA-240 PR-B2 — kesin sayı (sunucudan); PR-A'daki 'N+' ve '100+' alt sınırları kalktı", () => {
  it("'hiçbir şey beklemiyor' yalnız iki sayı da sıfırken", () => {
    expect(nothingWaiting({ approvals: 0, stuck: 0 })).toBe(true);
    expect(nothingWaiting({ approvals: 1, stuck: 0 })).toBe(false);
    expect(nothingWaiting({ approvals: 0, stuck: 1 })).toBe(false);
  });
  it("100'ün üstündeki onay sayısı (eski sayfasız uç 100'de keserdi) kesin gösterilir, '+' yok", () => {
    const html = view({ status: "ready", summary: { approvals: 137, stuck: 26 } });
    expect(html).toContain("app.inbox.waitingApprovals:137");
    expect(html).toContain("app.inbox.waitingStuck:26");
    expect(html).not.toContain("+");
  });
  it("hata: son kesin sayı korunur ve hata uyarısı çıkar; ilk yüklemede hata 'boş' denmez", () => {
    const withLast = view({ status: "error", last: { approvals: 4, stuck: 0 } });
    expect(withLast).toContain("app.inbox.waitingApprovals:4");
    expect(withLast).toContain("app.inbox.waitingError");
    const first = view({ status: "error", last: null });
    expect(first).toContain("app.inbox.waitingError");
    expect(first).not.toContain("app.inbox.waitingNone");
  });
});
