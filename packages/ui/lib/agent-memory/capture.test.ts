/** SOH-06: nothing is kept without a yes, and a yes covers one text or one question of one run. */
import { expect, it, vi } from "vitest";
import { answerConsent, parseConsent, readConsent, writeMemory, type CapturePort } from "./capture";
import { NO_OPTIONS, noQuestion, parseOptions } from "./options";
import { runMemoryState } from "./run";
import { companyId } from "./testing";

const revision = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const none = { version: "memory-capture.v1", revision: null, expiresAtMs: 0, state: "NONE" };
const accepted = { ...none, revision: revision(1), expiresAtMs: 1_800_000_000_000, state: "ACCEPT" };
const note = { companyId, type: "SEMANTIC", content: "  Synthetic note\n" } as const;
const signal = new AbortController().signal;
function port(...answers: unknown[]) {
  const consent = vi.fn<CapturePort["consent"]>(async () => { const next = answers.shift(); if (next instanceof Error) throw next; return next; });
  const store = vi.fn<CapturePort["store"]>(async () => ({ memoryId: "m1", type: note.type, status: "CANDIDATE" }));
  return { consent, store };
}

it("asks nothing and keeps nothing without a yes", async () => {
  for (const confirmed of [false, undefined, "yes", 1]) {
    const p = port(none, accepted);
    await expect(writeMemory(p, note, confirmed as boolean, signal)).rejects.toThrow();
    expect(p.consent).not.toHaveBeenCalled();
    expect(p.store).not.toHaveBeenCalled();
  }
});

it("binds the yes to exactly the text on the screen and keeps that text", async () => {
  const p = port({ ...none, state: "USED", revision: revision(2) }, accepted);
  await writeMemory(p, note, true, signal);
  const scope = { version: none.version, companyId, origin: "manual", type: note.type };
  expect(p.consent.mock.calls.map(([body]) => body)).toEqual([
    { ...scope, action: "STATUS" }, { ...scope, action: "ACCEPT", confirmed: true, revision: revision(2), candidate: { content: note.content } }]);
  expect(p.store.mock.calls.map(([body]) => body)).toEqual([{ ...note, captureRevision: revision(1) }]);
});

it.each([
  ["a refused yes", [none, new Error("409")]], ["a yes that is none", [none, { ...accepted, state: "REJECT" }]], ["an expired yes", [none, { ...accepted, state: "EXPIRED" }]],
  ["a strange answer", [none, { ...accepted, more: 1 }]], ["no state", [new Error("offline")]],
])("keeps nothing after %s", async (_what, answers) => {
  const p = port(...answers);
  await expect(writeMemory(p, note, true, signal)).rejects.toThrow();
  expect(p.store).not.toHaveBeenCalled();
});

it("keeps nothing once the person has left, and no empty or too long text", async () => {
  const leave = new AbortController();
  const p = port(none, accepted);
  p.consent.mockImplementationOnce(async () => { leave.abort(); return none; });
  await expect(writeMemory(p, note, true, leave.signal)).rejects.toThrow();
  expect(p.consent).toHaveBeenCalledOnce();
  for (const content of ["  ", "a\0b", "x".repeat(8001)]) {
    const other = port(none, accepted);
    await expect(writeMemory(other, { ...note, content }, true, signal)).rejects.toThrow();
    expect(other.consent).not.toHaveBeenCalled();
  }
});

it("says that it is not certain when the answer to the new entry is lost, and does not send it again", async () => {
  const p = port(none, accepted);
  p.store.mockRejectedValueOnce(new Error("lost"));
  await expect(writeMemory(p, note, true, signal)).rejects.toThrow("lost");
  expect(p.store).toHaveBeenCalledOnce();
});

it("answers a question of a run for this run, this kind and the state that was seen", async () => {
  const ask = { origin: "store_memory", type: "PROCEDURAL" } as const;
  const scope = { companyId, runId: "r1", ask };
  const p = port(none, accepted, { ...accepted, state: "REVOKE", revision: revision(3), expiresAtMs: 0 }, accepted);
  const seen = await readConsent(p, scope, signal);
  const yes = await answerConsent(p, scope, seen, true, signal);
  await answerConsent(p, scope, yes, false, signal);
  const base = { version: none.version, companyId, runId: "r1", origin: "store_memory", type: "PROCEDURAL" };
  expect(p.consent.mock.calls.map(([body]) => body)).toEqual([{ ...base, action: "STATUS" },
    { ...base, action: "ACCEPT", confirmed: true, revision: null }, { ...base, action: "REVOKE", confirmed: true, revision: revision(1) }]);
  // The answer to taking back a yes must not say that it still holds.
  await expect(answerConsent(p, scope, yes, false, signal)).rejects.toThrow();
});

it.each([{ ...none, version: "v0" }, { ...none, state: "MAYBE" }, { ...none, state: "ACCEPT" }, { ...accepted, revision: "1" }, { ...accepted, expiresAtMs: "soon" }, null])(
  "refuses a strange answer about consent (%#)", answer => { expect(() => parseConsent(answer)).toThrow(); });

it("opens only what the server names for this company", () => {
  const answer = { version: "memory-options.v1", companyId, read: true, review: false, edit: 1, capture: true, recovery: "yes", roles: 1,
    asks: [{ origin: "store_memory", type: "SEMANTIC" }, { origin: "manual", type: "SEMANTIC" }, { origin: "store_memory", type: "OTHER" }, null] };
  expect(parseOptions(answer, companyId)).toEqual({ read: true, review: false, edit: false, capture: true, recovery: false, roles: false, asks: [{ origin: "store_memory", type: "SEMANTIC" }] });
  for (const other of [null, {}, [], { ...answer, companyId: "other" }, { ...answer, version: "v2" }, { ...answer, asks: undefined }]) expect(parseOptions(other, companyId)).toEqual(NO_OPTIONS);
});

it("reads from a run whether an agent was held back", () => {
  const call = { id: "t1", toolName: "store_memory", status: "FAILED", error: "Memory capture requires current consent" };
  const run = (toolCall: object) => ({ id: "r1", companyId, status: "RUNNING", steps: [{ toolCalls: [toolCall] }] });
  expect(runMemoryState(run(call))).toEqual({ companyId, runId: "r1", status: "RUNNING", mark: "RUNNING,t1:FAILED", refused: true });
  expect(runMemoryState(run({ ...call, status: "COMPLETED", error: null })).refused).toBe(false);
  expect(runMemoryState(run({ ...call, toolName: "web_search" })).refused).toBe(false);
  expect(runMemoryState(run({ ...call, status: "RUNNING" })).mark).not.toBe(runMemoryState(run(call)).mark);
  for (const odd of [null, undefined, "x", {}, { steps: [null, { toolCalls: "x" }] }]) expect(runMemoryState(odd)).toMatchObject({ companyId: "", runId: "", refused: false });
});

it("takes a refusal for the end of the questions, and silence for nothing", () => {
  for (const status of [400, 403, 404]) expect(noQuestion({ status })).toEqual([]);
  for (const error of [{ status: 408 }, { status: 429 }, { status: 500 }, { status: 503 }, new Error("offline"), null, undefined]) expect(noQuestion(error)).toBeNull();
});
