/** KOD-02: a draft is approved only after all of it was open, and only in the version that was read. */
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { screenHarness } from "./approval-handler-harness";
import { readDraft } from "./draftReading";

describe("readDraft", () => {
  it("only text is simple; everything else has to be opened", () => {
    for (const content of ["Hi", { body: "Hi" }, { body: "Hi", hashtags: ["#a"] }, null]) expect(readDraft({ content }).simple).toBe(true);
    for (const draft of [{ content: { body: "Hi", to: "x" } }, { content: { body: "Hi", hashtags: ["a"] } }, { content: ["Hi"] }, { content: { body: 5 } }, { content: "Hi", metadata: { a: 1 } }, { content: "Hi", scheduledAt: "soon" }])
      expect(readDraft(draft).simple).toBe(false);
  });
  it("nothing is lost", () => {
    const r = readDraft({ content: { body: "Hi", to: "x", hashtags: ["a b"] }, metadata: { k: 1 } });
    expect(r.text).toBe("Hi");
    expect(JSON.parse(r.rest!)).toEqual({ to: "x", hashtags: ["a b"] });
    expect(JSON.parse(r.extras!)).toEqual({ metadata: { k: 1 } });
  });
  it("another state is another version", () => {
    const d = { id: "1", content: { body: "Hi", to: "x" }, updatedAt: "1" };
    expect(readDraft(d).version).toBe(readDraft({ ...d }).version);
    for (const other of [{ id: "2" }, { updatedAt: "2" }, { content: { body: "Hi", to: "y" } }]) expect(readDraft({ ...d, ...other }).version).not.toBe(readDraft(d).version);
  });
});

describe("the drafts page (its own code)", () => {
  const draft = (over: object = {}) => ({ id: "d1", companyId: "c1", title: "Mail", type: "EMAIL", status: "PENDING", content: { body: "Hello", to: "person" }, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z", ...over });
  const page = async (d: any) => {
    const h: any = screenHarness(resolve(process.cwd(), "app/drafts/page.tsx"), "web", "queue");
    h.companies = [{ id: "c1", name: "C", status: "ACTIVE" }];
    h.drafts = [d];
    h.response = { ...d, status: "APPROVED" };
    for (let i = 0; i < 3; i++) { h.render(); await new Promise((r) => setTimeout(r)); }
    h.render();
    h.calls = [];
    return h;
  };
  const approvals = (h: any) => h.calls.filter((c: any[]) => c[0] === "approveDraft").map((c: any[]) => c.slice(2));
  it("more than text: open first, then approve that version; Reject stays all the time", async () => {
    const h = await page(draft());
    expect(h.press("app.drafts.approve")).toBe(false);
    expect(h.press("app.drafts.approveAndSend")).toBe(false);
    expect(h.shows("app.drafts.reject")).toBe(true);
    expect(h.shows("person")).toBe(false);
    h.press("app.drafts.showAll");
    h.render();
    expect(h.shows("person")).toBe(true);
    await h.press("app.drafts.approve");
    expect(approvals(h)).toEqual([["d1", false, "2026-12-02T00:00:00Z"]]);
  });
  it("the time of an approved post is a wish that nothing carries out, never a schedule", async () => {
    const h = await page(draft({ content: { body: "Hello" }, type: "SOCIAL_POST", status: "APPROVED", scheduledAt: "2027-01-05T09:00:00Z" }));
    expect(h.shows("app.drafts.approvedTimeLabel")).toBe(true);
    expect(h.shows("app.drafts.wishedLabel")).toBe(false);
  });
  it("only text: approve at once", async () => {
    const h = await page(draft({ content: { body: "Hello" }, type: "SOCIAL_POST" }));
    expect(h.shows("app.drafts.showAll")).toBe(false);
    await h.press("app.drafts.approve");
    expect(approvals(h)).toHaveLength(1);
  });
  it("changed meanwhile: says so and asks to open the new one", async () => {
    const h = await page(draft());
    h.press("app.drafts.showAll");
    h.render();
    h.reject = { status: 409, code: "DRAFT_CHANGED" };
    h.drafts = [draft({ content: { body: "Other", to: "else" }, updatedAt: "2026-12-03T00:00:00Z" })];
    await h.press("app.drafts.approve");
    h.render();
    expect(h.shows("app.drafts.changed")).toBe(true);
    expect(h.shows("Other")).toBe(true);
    expect(h.press("app.drafts.approve")).toBe(false);
    expect(h.shows("app.drafts.showAll")).toBe(true);
  });
});
