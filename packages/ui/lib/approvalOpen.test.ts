import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { blockedKey, decideCard, goneKey, onlyNoOf, oneTap, parseOpened, waitingLines, type OpenableCard } from "./approvalOpen";
import { screenHarness } from "./approval-handler-harness";
import en from "../messages/en.json";

const W = "app.approvals.waiting.";
const shown = randomUUID(), other = randomUUID(), windowText = randomUUID();
type Card = OpenableCard & Record<string, unknown>;
const card: Card = { id: "a", type: "SPEND", description: "Send the note", amountUsd: null, createdAt: "2026-12-16T08:00:00.000Z", expiresAt: null, openEnded: true, shown };
const answer = (over: Record<string, unknown> = {}, change: object = {}) =>
  parseOpened({ shown, changed: false, window: windowText, until: "2026-12-25T13:05:00.000Z", ...over, card: { ...card, ...change } }, "a");
const fail = (status: number, code?: string) => Object.assign(new Error("x"), { status, code });
const run = async (open: () => Promise<unknown>, send = vi.fn(async (_c: Card, _w?: string): Promise<unknown> => "ok"), c: Card = card, decision: "APPROVED" | "REJECTED" = "APPROVED") => {
  const opening = vi.fn(open as (id: string, s?: string) => Promise<ReturnType<typeof answer>>);
  const out = await decideCard(c, decision, opening, send).then((value) => value, (error) => ({ kind: "threw" as const, error }));
  return { out, opening, send };
};

describe("OTO-02: a yes opens the card first", () => {
  it("the same card: sent once, with the window and the card the server returned", async () => {
    const { out, opening, send } = await run(async () => answer());
    expect(out).toEqual({ kind: "sent", result: "ok" });
    expect(opening.mock.calls).toEqual([["a", shown]]);
    expect(send.mock.calls).toEqual([[card, windowText]]);
  });
  it("a server without the way: the decision of today, with the card on the screen and no window", async () => {
    const { out, send } = await run(async () => { throw fail(404); });
    expect(out.kind).toBe("sent");
    expect(send.mock.calls).toEqual([[card]]);
  });
  it.each([0, 500, 403, 409])("any other failure of the opening (%s) sends nothing", async (status) => {
    const { out, send } = await run(async () => { throw fail(status); });
    expect(out.kind).toBe("threw");
    expect(send).not.toHaveBeenCalled();
  });
  it("a changed card is shown and not sent", async () => {
    const { out, send } = await run(async () => answer({ changed: true, window: null, shown: other }, { description: "Send two notes" }));
    expect(out).toMatchObject({ kind: "look", say: W + "changed", closed: false, card: { description: "Send two notes", shown: other } });
    expect(send).not.toHaveBeenCalled();
  });
  it("changed wins even if a window came with it", async () => {
    const { out, send } = await run(async () => answer({ changed: true }));
    expect(out.kind).toBe("look");
    expect(send).not.toHaveBeenCalled();
  });
  it("without a value to compare, the texts are compared here", async () => {
    const bare = { ...card, shown: undefined };
    expect((await run(async () => answer({}, { metadata: null }), undefined, bare)).out.kind).toBe("sent");
    for (const change of [{ description: "Other" }, { amountUsd: 5 }, { metadata: { toolName: "wire" } }, { details: { to: "b" } }, { additionalText: "more" }, { controlReview: { action: "PAUSE" } }]) {
      const { out, send } = await run(async () => answer({}, change), undefined, bare);
      expect(out).toMatchObject({ kind: "look", say: W + "changed" });
      expect(send).not.toHaveBeenCalled();
    }
  });
  it("no window and no reason: look again, nothing sent", async () => {
    const { out, send } = await run(async () => answer({ window: null }));
    expect(out).toMatchObject({ kind: "look", say: W + "openAgain" });
    expect(send).not.toHaveBeenCalled();
  });
  it.each(["run_over", "workspace_gone", "connection_gone", "step_gone", "takeover_gone"])("%s: closed by the server, own sentence", async (blocked) => {
    const id = `gone-${blocked}`;
    const { out, send } = await run(async () => ({ ...answer({ window: null, blocked }), card: { ...card, id } }), undefined, { ...card, id });
    expect(out).toMatchObject({ kind: "look", say: W + blocked, closed: true });
    // Until the server took the card away it can come with the next list: it still says so and takes only a no.
    expect(onlyNoOf({ id: "a" })).toBeNull();
    expect(onlyNoOf({ id: `gone-${blocked}` })).toBe(blocked);
    expect(send).not.toHaveBeenCalled();
  });
  it.each([["plan_changed", "plan_changed"], ["connection_changed", "connection_changed"], ["asks_off", "asks_off"], ["not_yours", "not_yours"], ["other_device", "other_device"], ["permission_over", "permission_over"], ["something_new", "onlyNo"], ["constructor", "onlyNo"]])("%s: stays, only a no", async (blocked, key) => {
    const { out, send } = await run(async () => answer({ blocked }));
    expect(out).toMatchObject({ kind: "look", say: W + key, closed: false, card: { onlyNo: blocked } });
    expect(send).not.toHaveBeenCalled();
  });
  it.each([["APPROVAL_CHANGED", "changed"], ["APPROVAL_WINDOW_OVER", "openAgain"], ["APPROVAL_OPEN_AGAIN", "openAgain"]])("%s: opened again, shown, never sent again by itself", async (code, key) => {
    const { out, opening, send } = await run(async () => answer(), vi.fn(async () => { throw fail(409, code); }));
    expect(out).toMatchObject({ kind: "look", say: W + key, closed: false });
    expect(opening).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("no connection while opening again: the card stays, nothing is sent", async () => {
    let n = 0;
    const { out, send } = await run(async () => { if (n++) throw fail(0); return answer(); }, vi.fn(async () => { throw fail(409, "APPROVAL_CHANGED"); }));
    expect(out).toMatchObject({ kind: "look", say: W + "changed" });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("decided by somebody else in between: the 409 without a code goes on as today", async () => {
    let n = 0;
    const { out } = await run(async () => { if (n++) throw fail(409); return answer(); }, vi.fn(async () => { throw fail(409, "APPROVAL_CHANGED"); }));
    expect(out).toMatchObject({ kind: "threw", error: { status: 409, code: undefined } });
    const direct = await run(async () => answer(), vi.fn(async () => { throw fail(409); }));
    expect(direct.out.kind).toBe("threw");
    expect(direct.opening).toHaveBeenCalledTimes(1);
  });
  it.each([["RUN_BUDGET_NO_ROOM", "noRoom"], ["RUN_BUDGET_UNREADABLE", "unreadable"]])("%s: still open, own sentence, not opened again", async (code, key) => {
    const { out, opening, send } = await run(async () => answer(), vi.fn(async () => { throw fail(409, code); }));
    expect(out).toMatchObject({ kind: "look", say: W + key, closed: false });
    expect(opening).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("an answer the budget has no room for: still open, own sentence, sent once; anything else goes on as today", async () => {
    const question = { ...card, type: "INPUT" };
    const { out, opening, send } = await run(async () => answer(), vi.fn(async () => { throw fail(409, "RUN_BUDGET_NO_ROOM"); }), question);
    expect(out).toEqual({ kind: "look", card: question, say: W + "noRoom", closed: false });
    expect(opening).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect((await run(async () => answer(), vi.fn(async () => { throw fail(409); }), question)).out.kind).toBe("threw");
  });
  it("a no and an answer to a question are never opened first, however old or blocked", async () => {
    const no = await run(async () => answer(), undefined, { ...card, onlyNo: "plan_changed" }, "REJECTED");
    expect(no.opening).not.toHaveBeenCalled();
    expect(no.send.mock.calls[0]).toHaveLength(1);
    const reply = await run(async () => answer(), undefined, { ...card, type: "INPUT" });
    expect(reply.opening).not.toHaveBeenCalled();
    expect(reply.send.mock.calls[0]).toHaveLength(1);
  });
  it.each([null, {}, { card: null }, { card: { id: "b" }, changed: false }, { card: { id: "a" } }])("an answer that is not this card is refused: %j", (raw) => {
    expect(() => parseOpened(raw, "a")).toThrow();
  });
});

describe("OTO-02: one tap", () => {
  it("each request takes the token of its own moment", () => {
    let now: string | null = "first";
    const tap = oneTap(() => now, () => true);
    expect(tap.token()).toBe("first");
    now = "renewed";
    expect(tap.yes()).toBe("renewed");
    now = null; // another sign-in
    expect(() => tap.token()).toThrow();
    expect(() => tap.yes()).toThrow();
  });
  it("nothing leaves after the person left the page", async () => {
    let here = true;
    const tap = oneTap(() => "t", () => here), sent = vi.fn();
    const { out } = await run(async () => { tap.token(); here = false; return answer(); }, vi.fn(async () => { sent(tap.yes()); }));
    expect(out.kind).toBe("threw");
    expect(sent).not.toHaveBeenCalled();
  });
  it.each([true, false])("an old tap sends nothing and asks for a new one (the server opens cards: %s)", async (opens) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const tap = oneTap(() => "t", () => true), sent = vi.fn();
      const { out } = await run(async () => { vi.setSystemTime(Date.now() + 61_000); if (!opens) throw fail(404); return answer(); }, vi.fn(async () => { sent(tap.yes()); }));
      expect(out).toMatchObject({ kind: "look", say: W + "openAgain" });
      expect(sent).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it("work is stopped: only a no, also from a server that does not open cards", async () => {
    const stopped = () => vi.fn(async () => { throw Object.assign(new Error("Work of this company is stopped; this can only be refused"), { status: 409 }); });
    expect((await run(async () => answer(), stopped())).out).toMatchObject({ kind: "look", say: W + "onlyNo", card: { onlyNo: "onlyNo" } });
    expect((await run(async () => { throw fail(404); }, stopped())).out).toMatchObject({ kind: "look", say: W + "onlyNo", closed: false, card: { id: card.id, onlyNo: "onlyNo" } });
    const decided = vi.fn(async () => { throw Object.assign(new Error("Approval already decided"), { status: 409 }); });
    expect((await run(async () => { throw fail(404); }, decided)).out.kind).toBe("threw");
  });
});

describe("OTO-02: words and times", () => {
  const t = (key: string, v: { value: string }) => `${key.slice(W.length)} ${v.value}`;
  const when = (iso: string) => iso.slice(0, 10);
  const later = "2026-12-30T00:00:00Z";
  it("since when for a waiting card, a date only for an outside program, nothing for the rest", () => {
    expect(waitingLines(card, when, t)).toEqual(["since 2026-12-16"]);
    expect(waitingLines({ ...card, expiresAt: later }, when, t)).toEqual(["since 2026-12-16"]);
    expect(waitingLines({ ...card, type: "OUTSIDE_ASK", expiresAt: later }, when, t)).toEqual(["since 2026-12-16", "programUntil 2026-12-30"]);
    expect(waitingLines({ ...card, openEnded: undefined }, when, t)).toBeNull();
  });
  it("every key it can name has a text", () => {
    const words = en.app.approvals.waiting as Record<string, string>;
    const closed = ["run_over", "workspace_gone", "connection_gone", "step_gone", "takeover_gone"];
    const keys = [
      ...[...closed, "plan_changed", "connection_changed", "asks_off", "not_yours", "other_device", "permission_over", "x"].map(blockedKey),
      ...[...closed, "program_deadline", "x"].map((gone) => goneKey({ gone })!),
      ...["since", "programUntil", "changed", "openAgain", "noRoom", "unreadable"].map((k) => W + k),
    ];
    for (const key of keys) expect(words[key.slice(W.length)], key).toBeTruthy();
    expect([goneKey({}), goneKey({ gone: "" }), goneKey({ gone: null })]).toEqual([null, null, null]);
  });
});

describe("OTO-02 on the approvals page", () => {
  const page = async (row: object = {}) => {
    const h = screenHarness(resolve(process.cwd(), "components/approvals/ApprovalsLegacy.tsx"), "web", "queue");
    Object.assign(h.row, card, { id: h.row.id }, row);
    await h.mount();
    return h;
  };
  const opened = (h: any, over: object = {}, change: object = {}) => async (_token: string, id: string) =>
    parseOpened({ shown, changed: false, window: windowText, ...over, card: { ...h.row, ...change, shown: undefined } }, id);
  const posts = (h: any) => h.calls.filter((c: any[]) => c[0] === "post");
  it("sends the window of the opening", async () => {
    const h = await page();
    h.open = opened(h);
    await h.decide();
    expect(posts(h)[0].slice(2, 4)).toEqual([h.row.id, "APPROVED"]);
    expect(posts(h)[0].at(-1)).toBe(windowText);
    expect(h.rows()).toHaveLength(0);
  });
  it("OTO-02: a token renewed by the opening is the one the yes goes out with", async () => {
    const h = await page();
    const open = opened(h);
    h.open = async (token: string, id: string) => { h.session.token = "renewed"; return open(token, id); };
    await h.decide();
    expect(posts(h)[0][1]).toBe("renewed");
  });
  it("OTO-02: left while it was opened: nothing is sent", async () => {
    const h = await page();
    const open = opened(h);
    h.open = async (token: string, id: string) => { h.unmount(); return open(token, id); };
    await h.decide();
    expect(h.postCount()).toBe(0);
  });
  it("an older server: exactly the call of today", async () => {
    const h = await page({ openEnded: undefined, shown: undefined, expiresAt: "2026-12-30T00:00:00Z" });
    await h.decide();
    expect(posts(h)[0].filter((x: unknown) => x !== undefined)).toEqual(["post", "synthetic-token", h.row.id, "APPROVED"]);
  });
  it("a changed card takes the place of the old one, and only the next tap sends", async () => {
    const h = await page();
    const change = { description: "Send two notes" };
    h.open = opened(h, { shown: other, changed: true, window: null }, change);
    await h.decide();
    h.render();
    expect(h.postCount()).toBe(0);
    expect(h.rows()).toMatchObject([{ description: "Send two notes", shown: other }]);
    expect(h.shows(W + "changed")).toBe(true);
    expect(h.feedback).not.toContain("success");
    h.open = opened(h, { shown: other }, change);
    await h.decide();
    expect(h.calls.filter((c: any[]) => c[0] === "open").at(-1).slice(2)).toEqual([h.row.id, other]);
    expect(h.postCount()).toBe(1);
  });
  it("a card that can only be refused keeps its no", async () => {
    const h = await page();
    h.open = opened(h, { window: null, blocked: "plan_changed" });
    await h.decide();
    h.render();
    expect(h.postCount()).toBe(0);
    expect(h.rows()).toMatchObject([{ onlyNo: "plan_changed" }]);
    h.response = { success: true, decision: "REJECTED" };
    await h.decide("REJECTED");
    expect(posts(h).map((c: any[]) => c[3])).toEqual(["REJECTED"]);
    expect(h.rows()).toHaveLength(0);
  });
});
