/** SOH-07: the open corrections of a person and the version before the last one (mobile lib/memoryRecovery.test.ts). */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pendingPage } from "./edit";
import { savedReader, type SavedView } from "./reader";
import { companyId, parent, proof, proposal, stageOf } from "./testing";

const version = proposal.version;
const pending = { id: parent.id, candidateId: "p_demo", status: "CANDIDATE" };
const page = { version, items: [pending], nextCursor: null };
const first = { version, items: Array.from({ length: 50 }, (_, i) => ({ ...pending, id: `m${i}`, candidateId: `p${100 + i}` })), nextCursor: "p149" };
const previous = { id: "m_old", content: proof.item.content, updatedAt: "2026-12-17T00:00:00.000Z" };
const history = { version, id: parent.id, updatedAt: parent.updatedAt, previous };
const tick = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

async function setup(offered = true) {
  const here = { now: true };
  const lookup = vi.fn().mockResolvedValue(page), prior = vi.fn().mockResolvedValue(history), detail = vi.fn().mockResolvedValue(parent);
  const edit = vi.fn().mockResolvedValue(proposal), preview = vi.fn().mockResolvedValue(proof);
  const decide = vi.fn().mockResolvedValue({ version: proof.version, id: pending.candidateId, status: "APPROVED" });
  let view: SavedView = { state: "loading" };
  const reader = savedReader(companyId, { list: async () => [parent], detail,
    edits: { edit, preview, decide, ...(offered ? { recovery: { pending: lookup, previous: prior } } : {}) } }, () => here.now, next => { view = next; });
  await reader.list();
  return { here, lookup, prior, detail, edit, preview, decide, reader, stage: <K extends Parameters<typeof stageOf>[1]>(name: K) => stageOf(view, name),
    open: () => reader.open(view, parent.id), pending: () => reader.pending!(view), view: () => view };
}

it("is there only where the server offers it", async () => {
  const h = await setup(false);
  expect(h.reader.pending).toBeUndefined();
  await h.open();
  expect(h.stage("draft").previous).toBeUndefined();
});

it("finds a correction whose answer was lost, also on a later page, and shows it before it is withdrawn", async () => {
  const h = await setup();
  await h.open();
  h.edit.mockRejectedValueOnce(new Error("lost"));
  h.stage("draft").propose(proof.item.content);
  h.stage("confirm").confirm();
  await tick();
  expect(h.edit).toHaveBeenCalledOnce();
  h.lookup.mockResolvedValueOnce(first);
  await h.pending();
  const old = h.view();
  expect(h.lookup.mock.calls[0]![0]).toBeNull();
  await h.pending();
  expect(h.lookup.mock.calls[1]![0]).toBe("p149");
  // A button of the page before, and the last page: nothing more is asked.
  await h.reader.pending!(old);
  await h.pending();
  expect(h.lookup).toHaveBeenCalledTimes(2);
  await h.open();
  expect(h.detail).toHaveBeenCalledTimes(2);
  expect(h.preview.mock.calls[0]![0]).toBe("p_demo");
  expect(h.stage("review").content).toBe(proof.item.content);
  h.stage("review").withdraw();
  h.edit.mockResolvedValueOnce({ ...proposal, status: "DEPRECATED" });
  h.stage("confirm").confirm();
  await tick();
  expect(h.edit.mock.calls[1]![1]).toEqual({ version, action: "UNDO", candidateId: "p_demo", companyId, confirmed: true });
  expect(h.decide).not.toHaveBeenCalled();
});

it.each([
  { items: [...first.items, pending] }, { nextCursor: "p_demo" }, { ...first, nextCursor: "wrong" }, { items: [pending, pending] },
  { items: [{ ...pending, content: "leak" }] }, { items: [{ ...pending, status: "APPROVED" }] }, { items: [first.items[2], first.items[1]] },
])("refuses a strange page (%#)", change => { expect(() => pendingPage({ ...page, ...change }, null)).toThrow(); });
it("refuses a page that does not go on, and takes an empty last one", () => {
  expect(() => pendingPage(page, pending.candidateId)).toThrow();
  expect(pendingPage({ ...page, items: [] }, null)).toEqual({ items: [], nextCursor: null });
});

it("goes back to the earlier version by its id and date only, with a yes to each step", async () => {
  const h = await setup();
  await h.open();
  h.stage("draft").previous!();
  await tick();
  const confirm = h.stage("confirm");
  expect([confirm.action, confirm.content]).toEqual(["RESTORE", previous.content]);
  expect(h.edit).not.toHaveBeenCalled();
  confirm.confirm();
  confirm.confirm();
  await tick();
  expect(h.edit).toHaveBeenCalledOnce();
  expect(h.edit.mock.calls[0]!.slice(0, 2)).toEqual([parent.id, { companyId, version, action: "RESTORE", confirmed: true, updatedAt: parent.updatedAt,
    previousId: previous.id, previousUpdatedAt: previous.updatedAt }]);
  h.stage("pending").review();
  await tick();
  h.stage("review").choose("APPROVE");
  expect(h.decide).not.toHaveBeenCalled();
  h.stage("confirm").confirm();
  await tick();
  expect(h.decide.mock.calls[0]![2]).toBe("APPROVE");
  expect(h.view()).toMatchObject({ state: "list", outcome: { done: "APPROVE" } });
});

it.each([
  ["another entry", { ...history, id: "other" }], ["the entry itself", { ...history, previous: { ...previous, id: parent.id } }],
  ["an older state of the entry", { ...history, updatedAt: previous.updatedAt }], ["the same text", { ...history, previous: { ...previous, content: parent.content } }],
])("does not offer an earlier version of %s", async (_what, answer) => {
  const h = await setup();
  await h.open();
  h.prior.mockResolvedValueOnce(answer);
  h.stage("draft").previous!();
  await tick();
  expect(h.view()).toMatchObject({ state: "list", outcome: { failure: "failed" } });
  expect(h.edit).not.toHaveBeenCalled();
});

it("says so when the person has no earlier version of the entry", async () => {
  const h = await setup();
  await h.open();
  h.prior.mockRejectedValueOnce({ status: 404 });
  h.stage("draft").previous!();
  await tick();
  expect(h.view()).toMatchObject({ state: "list", outcome: { failure: "noPrevious" } });
});

it.each(["cancel", "too late", "another sign-in"])("does not go back after %s", async cause => {
  const h = await setup();
  await h.open();
  h.stage("draft").previous!();
  await tick();
  const confirm = h.stage("confirm");
  if (cause === "cancel") confirm.cancel();
  if (cause === "too late") vi.advanceTimersByTime(300_000);
  if (cause === "another sign-in") h.here.now = false;
  confirm.confirm();
  await tick();
  expect(h.edit).not.toHaveBeenCalled();
});

it("drops an open correction that shows another text than the one proposed", async () => {
  const h = await setup();
  await h.open();
  h.stage("draft").propose("Mine");
  h.stage("confirm").confirm();
  await tick();
  h.stage("pending").review();
  await tick();
  expect(h.view()).toMatchObject({ state: "list", outcome: { failure: "changed" } });
  expect(h.decide).not.toHaveBeenCalled();
});

it.each(["another sign-in", "leaving"])("an answer that comes after %s shows nothing", async cause => {
  const h = await setup();
  await h.pending();
  let finish!: (value: unknown) => void;
  h.preview.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const opened = h.open();
  await tick();
  if (cause === "leaving") h.reader.dispose(); else h.here.now = false;
  const before = h.view();
  finish(proof);
  await opened;
  await tick();
  expect(h.view()).toBe(before);
  expect(before.state).not.toBe("list");
});
