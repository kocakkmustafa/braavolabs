import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it, expect, vi } from "vitest";

vi.mock("next/link", () => ({ default: ({ href, children }: any) => <a href={href}>{children}</a> }));

import { ApprovalGroups } from "../../components/inbox/InboxParts";
import type { T } from "../../components/inbox/InboxParts";
import type { InboxApproval, InboxApprovalGroup } from "../inbox";

// Mock `t`: anahtar:değerler biçimi (renderToStaticMarkup tırnakları kaçırır; anahtar sabit kalır).
const t: T = (key, v) => (v ? `${key}:${Object.values(v).join(",")}` : key);
const noop = () => {};
const approval = (extra: Record<string, unknown>): InboxApproval => ({
  id: "a1", runId: "r1", type: "SPEND", status: "PENDING", description: "Do the thing", createdAt: "2026-12-05T10:00:00Z", ...extra,
} as InboxApproval);
const render = (a: InboxApproval, dangerGate?: boolean) => {
  const groups: InboxApprovalGroup[] = [{ runId: "r1", runTitle: "Weekly report", approvals: [a] }];
  return renderToStaticMarkup(
    <ApprovalGroups groups={groups} busyIds={new Set()} errorByApproval={{}} onDecide={noop} t={t} locale="en" dangerGate={dangerGate} />,
  );
};
const approveDisabled = (html: string) => /<button[^>]*disabled=""[^>]*>app\.inbox\.approve<\/button>/.test(html);

describe("BRA-240 — onay güvencesi (#386 Ş1): bayrak açıkken İşler'deki onay düğmesi de onay ifadesi ister", () => {
  it("harcamalı onay: onay ifadesi kutusu görünür, ifade yazılana dek Approve devre dışı", () => {
    const html = render(approval({ amountUsd: "12.50" }), true);
    expect(html).toContain('data-testid="approval-danger"');
    expect(html).toContain('data-testid="approval-confirm-input"');
    expect(html).toContain("app.approvalCenter.danger.phraseLabel:app.approvalCenter.danger.phraseAction");
    expect(approveDisabled(html)).toBe(true);
  });
  it("a disabled Approve looks disabled, an open one does not", () => {
    const style = (html: string) => /<button[^>]*style="([^"]*)"[^>]*>app\.inbox\.approve</.exec(html)![1];
    expect(style(render(approval({ amountUsd: "12.50" }), true))).toMatch(/cursor:not-allowed.*opacity:0\.6/);
    const open = style(render(approval({ amountUsd: null }), true));
    expect(open).toContain("cursor:pointer");
    expect(open).not.toContain("opacity");
  });
  it("yüksek risk ya da geri alınamaz: aynı güvence", () => {
    for (const details of [{ risk: "high" }, { reversible: false }]) {
      const html = render(approval({ amountUsd: null, details }), true);
      expect(html).toContain('data-testid="approval-danger"');
      expect(approveDisabled(html)).toBe(true);
    }
  });
  it("okunamayan tutar (\"12,50\") bilinmeyen para riski sayılır: kapalı-başarısız", () => {
    const html = render(approval({ amountUsd: "12,50" }), true);
    expect(html).toContain('data-testid="approval-danger"');
    expect(approveDisabled(html)).toBe(true);
  });
  it("tehlikesiz onay (tutar yok/0, düşük risk, geri alınabilir): ek adım yok, Approve açık", () => {
    for (const a of [approval({ amountUsd: null }), approval({ amountUsd: 0, details: { risk: "low", reversible: true } })]) {
      const html = render(a, true);
      expect(html).not.toContain("approval-danger");
      expect(approveDisabled(html)).toBe(false);
    }
  });
  it("bayrak KAPALI (dangerGate verilmedi): eski davranış birebir, tehlikeli onayda bile ek adım yok", () => {
    const html = render(approval({ amountUsd: "12.50" }));
    expect(html).not.toContain("approval-danger");
    expect(html).not.toContain("approval-confirm-input");
    expect(approveDisabled(html)).toBe(false);
    expect(render(approval({ amountUsd: "12.50" }), false)).toBe(html);
  });
});
