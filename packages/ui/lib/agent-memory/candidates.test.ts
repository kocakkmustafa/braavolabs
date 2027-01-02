/** Waiting entries: one after the other, each decided on its exact text, by a second press. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { candidatePage, candidateReview, type CandidatePort, type CandidateView } from "./candidates";
import { companyId, proof, serverNowMs } from "./testing";

const version = "memory-candidates.v1";
const review = (id: string, change = {}) => {
  const { replaces: _none, ...rest } = proof;
  return { ...rest, version: "memory-consent.v1", expiresAtMs: serverNowMs + 300_000, item: { ...proof.item, id, content: `Text of ${id}`, ...change } };
};
const tick = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

async function setup(ids = ["a", "b"]) {
  const here = { now: true };
  const page = vi.fn<CandidatePort["page"]>().mockResolvedValue({ version, items: ids.map(id => ({ id })), nextCursor: null });
  const preview = vi.fn<CandidatePort["preview"]>(async id => review(id));
  const decide = vi.fn<CandidatePort["decide"]>(async (id, _proof, decision) => ({ version: "memory-consent.v1", id, status: decision === "APPROVE" ? "APPROVED" : "DEPRECATED" }));
  let view: CandidateView = { state: "loading" };
  const waiting = candidateReview({ companyId, port: { page, preview, decide }, valid: () => here.now, publish: next => { view = next; } });
  await waiting.load();
  function at<K extends CandidateView["state"]>(state: K) {
    if (view.state !== state) throw new Error(`Expected ${state}, got ${view.state}`);
    return view as Extract<CandidateView, { state: K }>;
  }
  return { here, page, preview, decide, waiting, at, view: () => view };
}

it("shows the text, asks twice, sends one decision and goes on to the next entry", async () => {
  const h = await setup();
  expect(h.at("review").item.content).toBe("Text of a");
  expect(JSON.stringify(h.view())).not.toContain(proof.review);
  const shown = h.at("review");
  shown.choose("APPROVE");
  expect(h.decide).not.toHaveBeenCalled();
  const confirm = h.at("confirm");
  confirm.confirm();
  confirm.confirm();
  shown.choose("REJECT");
  expect(h.view()).toEqual({ state: "loading" });
  await tick();
  expect(h.decide).toHaveBeenCalledOnce();
  expect(h.decide.mock.calls[0]!.slice(0, 3)).toEqual(["a", { version: "memory-consent.v1", review: proof.review, expiresAtMs: serverNowMs + 300_000 }, "APPROVE"]);
  expect(h.view()).toMatchObject({ state: "review", item: { id: "b" }, outcome: { done: "APPROVE" } });
  h.at("review").choose("REJECT");
  h.at("confirm").confirm();
  await tick();
  expect(h.view()).toEqual({ state: "empty", later: false, outcome: { done: "REJECT" } });
});

it("puts an entry off without a decision and reads the next page at the end", async () => {
  const many = Array.from({ length: 50 }, (_, i) => `m${100 + i}`);
  const h = await setup(many);
  h.page.mockReset().mockResolvedValueOnce({ version, items: many.map(id => ({ id })), nextCursor: "m149" }).mockResolvedValueOnce({ version, items: [{ id: "n1" }], nextCursor: null })
    .mockResolvedValueOnce({ version, items: many.map(id => ({ id })), nextCursor: "m149" }).mockResolvedValueOnce({ version, items: [{ id: "n1" }], nextCursor: null });
  await h.waiting.load();
  for (let i = 0; i < 50; i++) { h.at("review").skip(); await tick(); }
  expect(h.page.mock.calls.map(([cursor]) => cursor)).toEqual([null, "m149"]);
  expect(h.at("review").item.id).toBe("n1");
  h.at("review").skip();
  await tick();
  // Not "nothing": what was put off still waits. The list was read once more from its start.
  expect(h.view()).toEqual({ state: "empty", later: true });
  expect(h.page.mock.calls.map(([cursor]) => cursor)).toEqual([null, "m149", null, "m149"]);
  expect(h.decide).not.toHaveBeenCalled();
});

it("offers an entry that was written while another one was on the screen, wherever it stands in the list", async () => {
  for (const id of ["0", "c"]) {
    const h = await setup(["b"]);
    h.page.mockResolvedValue({ version, items: ["b", id].sort().map(one => ({ id: one })), nextCursor: null });
    h.waiting.added();
    expect(h.at("review").item.id).toBe("b");
    h.at("review").choose("REJECT");
    h.at("confirm").confirm();
    await tick();
    expect(h.view()).toMatchObject({ state: "review", item: { id }, outcome: { done: "REJECT" } });
  }
});

it("looks again when an entry is written after the end, and keeps what it said before", async () => {
  const h = await setup(["a"]);
  h.at("review").choose("REJECT");
  h.at("confirm").confirm();
  await tick();
  expect(h.at("empty").later).toBe(false);
  // Written while the last look is on its way: that look may have missed it.
  let finish!: (value: unknown) => void;
  h.page.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  h.waiting.added();
  await tick();
  expect(h.view()).toEqual({ state: "loading" });
  h.waiting.added();
  h.page.mockResolvedValue({ version, items: [{ id: "a" }, { id: "b" }], nextCursor: null });
  finish({ version, items: [], nextCursor: null });
  await tick();
  expect(h.view()).toMatchObject({ state: "review", item: { id: "b" }, outcome: { done: "REJECT" } });
});

it("shows what was put off again when the list is begun anew", async () => {
  const h = await setup(["a"]);
  h.at("review").skip();
  await tick();
  expect(h.view()).toEqual({ state: "empty", later: true });
  await h.waiting.load();
  expect(h.at("review").item.id).toBe("a");
});

it("goes on with the same entry after an error, not from the start, and says again what happened", async () => {
  const h = await setup();
  h.at("review").skip();
  await tick();
  h.decide.mockRejectedValueOnce({ status: 500 });
  h.preview.mockRejectedValueOnce({ status: 500 });
  h.at("review").choose("REJECT");
  h.at("confirm").confirm();
  await tick();
  expect(h.view()).toEqual({ state: "error", outcome: { failure: "failed" } });
  expect(h.waiting.waits("b")).toBe(true);
  await h.waiting.again();
  expect(h.view()).toMatchObject({ state: "review", item: { id: "b" }, outcome: { failure: "failed" } });
  expect(h.page).toHaveBeenCalledOnce();
});

it.each(["REJECT", "APPROVE", "later"] as const)("knows at once that an entry does not wait any more (%s), also when the next one cannot be read", async way => {
  const h = await setup();
  let finish!: (error: unknown) => void;
  h.preview.mockReturnValueOnce(new Promise((_, reject) => { finish = reject; }));
  expect(h.waiting.waits("a")).toBe(true);
  if (way === "later") h.at("review").skip(); else { h.at("review").choose(way); h.at("confirm").confirm(); }
  const sent = h.view();
  if (way !== "later") expect(h.waiting.waits("a")).toBe(true);
  await tick();
  expect(h.view()).toEqual({ state: "loading" });
  // Shown anew, so that it goes from the screen before the next answer.
  if (way !== "later") expect(h.view()).not.toBe(sent);
  expect(h.waiting.waits("a")).toBe(false);
  finish({ status: 500 });
  await tick();
  const outcome = way === "later" ? {} : { outcome: { done: way } };
  expect(h.view()).toEqual({ state: "error", ...outcome });
  expect(h.waiting.waits("a")).toBe(false);
  await h.waiting.again();
  expect(h.view()).toMatchObject({ state: "review", item: { id: "b" }, ...outcome });
});

it.each(["sign-in", "leave"])("shows nothing of a decision that is answered after %s", async cause => {
  const h = await setup();
  let finish!: (value: unknown) => void;
  h.decide.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  h.at("review").choose("REJECT");
  h.at("confirm").confirm();
  const sent = h.view();
  if (cause === "leave") h.waiting.dispose(); else h.here.now = false;
  finish({ version: "memory-consent.v1", id: "a", status: "DEPRECATED" });
  await tick();
  expect(h.view()).toBe(sent);
});

it("tells that the entry on the screen was decided elsewhere", async () => {
  const h = await setup();
  h.preview.mockRejectedValueOnce({ status: 404 });
  vi.advanceTimersByTime(300_000);
  h.at("review").choose("REJECT");
  await tick();
  expect(h.view()).toMatchObject({ state: "review", item: { id: "b" }, outcome: { failure: "changed" } });
});

it("shows the answer to the newest look only", async () => {
  const h = await setup();
  let finish!: (value: unknown) => void;
  h.page.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockReturnValueOnce(new Promise(() => {}));
  const old = h.waiting.load();
  void h.waiting.load();
  finish({ version, items: [{ id: "a" }], nextCursor: null });
  await old;
  expect(h.view()).toEqual({ state: "loading" });
});

it("passes over an entry somebody else has decided", async () => {
  const h = await setup();
  h.preview.mockRejectedValueOnce({ status: 404 });
  await h.waiting.load();
  expect(h.at("review").item.id).toBe("b");
});

it.each([[409, "MEMORY_USE_REQUIRED", "useRequired"], [409, undefined, "changed"], [500, undefined, "failed"]] as const)(
  "tells why a yes was refused (%s %s) and shows the same entry again", async (status, code, failure) => {
    const h = await setup();
    h.decide.mockRejectedValueOnce({ status, code });
    h.at("review").choose("APPROVE");
    h.at("confirm").confirm();
    await tick();
    expect(h.view()).toMatchObject({ state: "review", item: { id: "a" }, outcome: { failure } });
    expect(h.decide).toHaveBeenCalledOnce();
  });

it("asks again on what the entry says now when the five minutes are over", async () => {
  const h = await setup();
  h.at("review").choose("APPROVE");
  vi.advanceTimersByTime(300_000);
  h.preview.mockResolvedValueOnce(review("a", { content: "Changed" }));
  h.at("confirm").confirm();
  await tick();
  expect(h.decide).not.toHaveBeenCalled();
  expect(h.view()).toMatchObject({ state: "review", item: { content: "Changed" }, outcome: { failure: "changed" } });
});

it.each([{ companyId: "other" }, { id: "b" }, { content: "" }, { type: "X" }])("does not offer a strange entry (%#)", async change => {
  const h = await setup();
  h.preview.mockResolvedValueOnce(review("a", change));
  await h.waiting.load();
  expect(h.view()).toEqual({ state: "error" });
});

it("decides nothing after cancel, another sign-in or leaving", async () => {
  for (const cause of ["cancel", "sign-in", "leave"]) {
    const h = await setup();
    h.at("review").choose("APPROVE");
    const old = h.at("confirm");
    if (cause === "cancel") old.cancel();
    if (cause === "sign-in") h.here.now = false;
    if (cause === "leave") h.waiting.dispose();
    old.confirm();
    await tick();
    expect(h.decide).not.toHaveBeenCalled();
  }
});

it.each(["sign-in", "leave"])("shows nothing that arrives after %s", async cause => {
  const h = await setup();
  let finish!: (value: unknown) => void;
  h.preview.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  h.at("review").skip();
  await tick();
  if (cause === "leave") h.waiting.dispose(); else h.here.now = false;
  finish(review("b"));
  await tick();
  expect(h.view()).toEqual({ state: "loading" });
});

it("refuses a page that is no page", () => {
  const good = { version, items: [{ id: "a" }, { id: "b" }], nextCursor: null };
  expect(candidatePage(good, null).ids).toEqual(["a", "b"]);
  for (const change of [{ items: [{ id: "b" }, { id: "a" }] }, { items: [{ id: "a", content: "x" }] }, { nextCursor: "b" }, { version: "x" }]) expect(() => candidatePage({ ...good, ...change }, null)).toThrow();
  expect(() => candidatePage(good, "a")).toThrow();
});
