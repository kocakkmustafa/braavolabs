/** SOH-07: correct an entry and take that back. The cases are those of the phone (mobile lib/memoryEdit.test.ts). */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { changed, type EditPort } from "./edit";
import { savedReader, type SavedView } from "./reader";
import { companyId, parent, proof, proposal, serverNowMs, stageOf } from "./testing";

const tick = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

async function setup(offered = true) {
  const here = { now: true, /** Something beside the editor is open. */ stays: false };
  const list = vi.fn().mockResolvedValue([parent]);
  const edit = vi.fn<EditPort["edit"]>().mockResolvedValue(proposal);
  const preview = vi.fn<EditPort["preview"]>().mockResolvedValue(proof);
  const decide = vi.fn<EditPort["decide"]>().mockResolvedValue({ version: proof.version, id: proof.item.id, status: "APPROVED" });
  let view: SavedView = { state: "loading" };
  const reader = savedReader(companyId, { list, detail: async () => parent, ...(offered ? { edits: { edit, preview, decide } } : {}) }, () => here.now, next => { view = next; }, () => here.stays);
  await reader.list();
  await reader.open(view, parent.id);
  const stage = <K extends Parameters<typeof stageOf>[1]>(name: K) => stageOf(view, name);
  function propose(content = proof.item.content) {
    stage("draft").propose(content);
    const confirmation = stage("confirm");
    expect(edit).not.toHaveBeenCalled();
    confirmation.confirm();
    confirmation.confirm();
  }
  async function pending() { propose(); await tick(); return stage("pending"); }
  async function review() { (await pending()).review(); await tick(); return stage("review"); }
  return { here, list, edit, preview, decide, reader, stage, propose, pending, review, view: () => view };
}

it("offers a correction only where the server does", async () => {
  const h = await setup(false);
  expect(h.view()).toEqual({ state: "detail", entry: parent });
  expect(h.edit).not.toHaveBeenCalled();
});

it("sends neither the same nor an empty, hidden or too long text, and cuts none", async () => {
  const h = await setup();
  for (const text of ["", "  ", parent.content, "a\0b", "\ud800", "a\u202eb", "😀".repeat(4001)]) {
    h.stage("draft").propose(text);
    expect(changed(parent.content, text)).toBe(false);
  }
  expect(h.stage("draft")).toBeTruthy();
  expect(changed(parent.content, "😀".repeat(4000))).toBe(true);
  h.stage("draft").propose("  New text  ");
  const old = h.stage("confirm");
  expect(old.content).toBe("  New text  ");
  old.cancel();
  old.confirm();
  expect(h.stage("draft")).toBeTruthy();
  expect(h.edit).not.toHaveBeenCalled();
});

it("proposes once, withdraws only its own open version and reads the list again", async () => {
  const h = await setup();
  const p = await h.pending();
  expect(h.edit).toHaveBeenCalledTimes(1);
  expect(h.edit.mock.calls[0]!.slice(0, 2)).toEqual([parent.id, {
    action: "PROPOSE", version: proposal.version, companyId, confirmed: true, updatedAt: parent.updatedAt, content: "New text",
  }]);
  h.edit.mockResolvedValueOnce({ ...proposal, status: "DEPRECATED" });
  p.withdraw();
  expect(h.edit).toHaveBeenCalledTimes(1);
  const confirmation = h.stage("confirm");
  confirmation.confirm();
  await tick();
  p.withdraw();
  confirmation.confirm();
  expect(h.edit).toHaveBeenCalledTimes(2);
  expect(h.edit.mock.calls[1]!.slice(0, 2)).toEqual([parent.id, { action: "UNDO", version: proposal.version, companyId, confirmed: true, candidateId: "p_demo" }]);
  expect(h.view()).toEqual({ state: "list", rows: [parent], outcome: { done: "UNDO" } });
  expect(h.decide).not.toHaveBeenCalled();
});

it.each(["APPROVE", "REJECT"] as const)("asks once more before %s", async action => {
  const h = await setup();
  const p = await h.pending();
  expect(h.preview).not.toHaveBeenCalled();
  p.review();
  await tick();
  expect(h.preview.mock.calls[0]![0]).toBe("p_demo");
  const review = h.stage("review");
  expect(JSON.stringify(review)).not.toContain(proof.review);
  review.choose(action);
  expect(h.decide).not.toHaveBeenCalled();
  h.decide.mockResolvedValueOnce({ version: proof.version, id: "p_demo", status: action === "APPROVE" ? "APPROVED" : "DEPRECATED" });
  const confirmation = h.stage("confirm");
  confirmation.confirm();
  await tick();
  p.withdraw();
  confirmation.confirm();
  expect(h.edit).toHaveBeenCalledTimes(1);
  expect(h.decide).toHaveBeenCalledTimes(1);
  expect(h.decide.mock.calls[0]!.slice(0, 3)).toEqual(["p_demo", { version: proof.version, expiresAtMs: proof.expiresAtMs, review: proof.review }, action]);
  expect(h.list).toHaveBeenCalledTimes(2);
  expect(h.view()).toEqual({ state: "list", rows: [parent], outcome: { done: action } });
});

it.each([
  { version: "memory-consent.v1" }, { replaces: null }, { replaces: { ...proof.replaces, id: "another" } },
  { replaces: { ...proof.replaces, updatedAt: proof.item.updatedAt } }, { review: "missing" }, { extra: 1 },
  { expiresAtMs: serverNowMs }, { expiresAtMs: serverNowMs + 300_001 }, { serverNowMs: null },
  ...[{ content: "substitution" }, { content: parent.content }, { id: "wrong" }, { type: "EPISODIC" }, { companyId: "other" }, { confidence: NaN }]
    .map(change => ({ item: { ...proof.item, ...change } })),
])("a review of something else (%#) decides nothing", async change => {
  const h = await setup();
  h.preview.mockResolvedValueOnce({ ...proof, ...change });
  (await h.pending()).review();
  await tick();
  expect(h.view()).toMatchObject({ state: "list", rows: [parent], outcome: { failure: expect.any(String) } });
  expect(h.decide).not.toHaveBeenCalled();
});

it.each(["too late", "cancel", "another sign-in", "back to the list", "leaving"])("a confirmation is void after %s", async cause => {
  const h = await setup();
  (await h.review()).choose("APPROVE");
  const old = h.stage("confirm");
  if (cause === "too late") vi.advanceTimersByTime(1000);
  if (cause === "cancel") old.cancel();
  if (cause === "another sign-in") h.here.now = false;
  if (cause === "back to the list") void h.reader.list(h.view());
  if (cause === "leaving") h.reader.dispose();
  old.confirm();
  await tick();
  expect(h.decide).not.toHaveBeenCalled();
});

it.each([[400, undefined, "failed"], [401, undefined, "failed"], [404, undefined, "failed"], [409, undefined, "changed"],
  [409, "MEMORY_EDIT_PENDING", "editPending"], [undefined, undefined, "failed"]] as const)("a refused correction (%s %s) is told and not sent again", async (status, code, failure) => {
  const h = await setup();
  h.edit.mockRejectedValueOnce({ status, code });
  h.propose();
  await tick();
  expect(h.list).toHaveBeenCalledTimes(2);
  expect(h.edit).toHaveBeenCalledTimes(1);
  expect(h.view()).toEqual({ state: "list", rows: [parent], outcome: { failure } });
});

it("says why an unused entry cannot be allowed yet", async () => {
  const h = await setup();
  (await h.review()).choose("APPROVE");
  h.decide.mockRejectedValueOnce({ status: 409, code: "MEMORY_USE_REQUIRED" });
  h.stage("confirm").confirm();
  await tick();
  expect(h.view()).toMatchObject({ state: "list", outcome: { failure: "useRequired" } });
});

it.each([{ ...proposal, id: "other" }, { ...proposal, candidateId: parent.id }, { ...proposal, status: "APPROVED" }, { ...proposal, more: 1 }, null])(
  "does not go on with an answer about something else (%#)", async answer => {
    const h = await setup();
    h.edit.mockResolvedValueOnce(answer);
    h.propose();
    await tick();
    expect(h.view()).toMatchObject({ state: "list", outcome: { failure: "failed" } });
  });

it("lets a person write as long as they like, but not leave the last question open", async () => {
  const h = await setup();
  vi.advanceTimersByTime(3_600_000);
  h.stage("draft").propose("Slow text");
  const old = h.stage("confirm");
  vi.advanceTimersByTime(300_000);
  old.confirm();
  await tick();
  expect(h.edit).not.toHaveBeenCalled();
  expect(h.view()).toMatchObject({ state: "list", outcome: { failure: "changed" } });
});

it("counts the time also when the timer of a sleeping page has not run", async () => {
  const h = await setup();
  (await h.review()).choose("APPROVE");
  const late = performance.now() + 1000;
  const clock = vi.spyOn(performance, "now").mockReturnValue(late);
  h.stage("confirm").confirm();
  clock.mockRestore();
  await tick();
  expect(h.decide).not.toHaveBeenCalled();
  expect(h.view()).toMatchObject({ state: "list", outcome: { failure: "changed" } });
});

it("ignores the answer to a correction once the person has left", async () => {
  const h = await setup();
  h.propose();
  h.reader.dispose();
  const left = h.view();
  await tick();
  expect(h.view()).toBe(left);
});

it("ends the editor only, and keeps the entry, when time runs out or a step is refused beside something open", async () => {
  const ways: [string, string, (h: Awaited<ReturnType<typeof setup>>) => Promise<unknown>][] = [
    ["the review ran out", "changed", async h => { await h.review(); h.here.stays = true; await vi.advanceTimersByTimeAsync(1000); }],
    ["the second press ran out", "changed", async h => { (await h.review()).choose("APPROVE"); h.here.stays = true; await vi.advanceTimersByTimeAsync(1000); }],
    ["the proposal ran out", "changed", async h => { h.stage("draft").propose("New text"); h.here.stays = true; await vi.advanceTimersByTimeAsync(300_000); }],
    ["the proposal was refused", "editPending", async h => { h.here.stays = true; h.edit.mockRejectedValueOnce({ status: 409, code: "MEMORY_EDIT_PENDING" }); h.propose(); await tick(); }],
    ["the review was refused", "failed", async h => { const p = await h.pending(); h.here.stays = true; h.preview.mockRejectedValueOnce({ status: 500 }); p.review(); await tick(); }],
  ];
  for (const [name, failure, end] of ways) {
    const h = await setup();
    await end(h);
    expect(h.view(), name).toEqual({ state: "detail", entry: parent, outcome: { failure } });
    expect(h.list, name).toHaveBeenCalledOnce();
    expect(h.decide, name).not.toHaveBeenCalled();
    // The way back reads the list again.
    await h.reader.list(h.view());
    expect(h.view(), name).toEqual({ state: "list", rows: [parent] });
  }
});

it("leaves the entry after a decision, whatever is open beside it", async () => {
  const h = await setup();
  (await h.review()).choose("APPROVE");
  h.here.stays = true;
  h.stage("confirm").confirm();
  await tick();
  expect(h.view()).toEqual({ state: "list", rows: [parent], outcome: { done: "APPROVE" } });
});
