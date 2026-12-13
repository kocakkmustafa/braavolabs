import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../api", () => ({ api: { listApprovals: vi.fn(), inboxRuns: vi.fn(), inboxApprovalGroups: vi.fn() } }));
vi.mock("next/link", () => ({ default: ({ href, children }: any) => <a href={href}>{children}</a> }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw Object.assign(new Error("NEXT_REDIRECT"), { to }); },
  useRouter: () => ({ replace: () => {}, push: () => {} }),
  usePathname: () => "/",
}));

import InboxPage from "../../app/inbox/page";
import ApprovalsPage from "../../app/approvals/page";
import JobsInbox from "../../components/inbox/JobsInbox";
import InboxLegacy from "../../components/inbox/InboxLegacy";
import ApprovalCenter from "../../components/approvals/ApprovalCenter";
import ApprovalsLegacy from "../../components/approvals/ApprovalsLegacy";

const FLAGS = ["NEXT_PUBLIC_UX_INBOX", "NEXT_PUBLIC_UX_JOBS", "NEXT_PUBLIC_UX_APPROVALS", "NEXT_PUBLIC_UX_CODE"] as const;
const saved = Object.fromEntries(FLAGS.map((k) => [k, process.env[k]]));
const set = (env: Partial<Record<(typeof FLAGS)[number], string>>) => {
  for (const k of FLAGS) { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }
};
afterEach(() => { for (const k of FLAGS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
const page = async (view?: string) => ApprovalsPage({ searchParams: Promise.resolve({ view }) });

describe("BRA-240 /inbox", () => {
  it("bayrak KAPALI: bu biletten önceki davranış (UX_JOBS kapalı → eski ekran, açık → İşler, şeritsiz)", () => {
    set({});
    expect((InboxPage() as React.ReactElement).type).toBe(InboxLegacy);
    set({ NEXT_PUBLIC_UX_JOBS: "1" });
    const el = InboxPage() as React.ReactElement<any>;
    expect(el.type).toBe(JobsInbox);
    expect(el.props.waitingStrip).toBeUndefined();
  });
  it("bayrak AÇIK: UX_JOBS ne olursa olsun İşler ekranı + 'Waiting on you' şeridi", () => {
    for (const jobs of [undefined, "1"]) {
      set({ NEXT_PUBLIC_UX_INBOX: "true", ...(jobs ? { NEXT_PUBLIC_UX_JOBS: jobs } : {}) });
      const el = InboxPage() as React.ReactElement<any>;
      expect(el.type).toBe(JobsInbox);
      expect(el.props.waitingStrip).toBe(true);
    }
  });
});

describe("BRA-240 /approvals", () => {
  it("bayrak KAPALI: birebir eski sayfalar (UX_APPROVALS kapalı → eski, açık → onay merkezi, classic → eski)", async () => {
    set({});
    expect(((await page()) as React.ReactElement).type).toBe(ApprovalsLegacy);
    set({ NEXT_PUBLIC_UX_APPROVALS: "1" });
    expect(((await page()) as React.ReactElement).type).toBe(ApprovalCenter);
    expect(((await page("classic")) as React.ReactElement).type).toBe(ApprovalsLegacy);
  });
  it("bayrak AÇIK: /inbox onay sekmesine yönlenir; ?view=classic eski sayfaya kaçış yolu olarak kalır", async () => {
    set({ NEXT_PUBLIC_UX_INBOX: "1" });
    await expect(page()).rejects.toMatchObject({ message: "NEXT_REDIRECT", to: "/inbox?bucket=needs_approval" });
    expect(((await page("classic")) as React.ReactElement).type).toBe(ApprovalsLegacy);
  });
});
