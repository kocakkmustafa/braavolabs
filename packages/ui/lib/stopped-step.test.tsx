import { afterEach, describe, expect, it, vi } from "vitest";
import { messagesOf, mountScreen, PIPELINE } from "./run-cost/harness";

// A step whose row still says RUNNING, on the two pages of one run: the real pages over a small renderer.
const PAGES = [
  ["app/companies/[id]/runs/[runId]/page.tsx", { id: "co-1", runId: "run-1" }],
  ["components/runs/RunDetailLegacy.tsx", { id: "run-1" }],
] as const;
const words = messagesOf("en");
const step = {
  id: "s1", name: "Draft", stepIndex: 0, status: "RUNNING", reasoning: "Writing the draft", input: {}, output: null,
  costUsd: 0, error: null, startedAt: "2026-12-23T12:00:00.000Z", completedAt: null, toolCalls: [],
};

afterEach(() => vi.unstubAllGlobals());

async function open(file: string, params: Record<string, string>, status: string, steps = [step]) {
  const run = {
    id: "run-1", status, costUsd: 0, createdAt: "2026-12-23T12:00:00.000Z", completedAt: null, error: null, steps, approvals: [],
    pipeline: { id: PIPELINE, name: "Weekly", company: { id: "co-1", name: "Acme" } },
  };
  const h = mountScreen(file, { params: { ...params }, get: (call) => (call.path === "/runs/run-1" ? run : {}) });
  await h.mount();
  // Everything that marks a step as at work: the pulsing dot, the amber pill and the word itself.
  const marks = () => h.all((n) => /bv-ping|bv-running|bv-pill-amber|animate-blink/.test(String(n.props.className ?? ""))).length;
  const says = (state: "running" | "cancelled") => new RegExp(words.surface.states[state], "i").test(h.text());
  return { marks, says, text: () => h.text() };
}

describe.each(PAGES)("a step whose row says RUNNING (%s)", (file, params) => {
  it("does not show as running when the run is cancelled", async () => {
    const page = await open(file, params, "CANCELLED");
    expect(page.says("running")).toBe(false);
    expect(page.marks()).toBe(0);
    expect(page.says("cancelled")).toBe(true);
  });

  // A step of a run that is over can be run again: the run stays failed or completed while that step works.
  it.each(["RUNNING", "FAILED", "COMPLETED"])("shows as running when the run is %s", async (status) => {
    const page = await open(file, params, status);
    expect(page.says("running")).toBe(true);
    expect(page.marks()).toBeGreaterThan(0);
  });
});

it.each(PAGES)("an attempt put aside for a newer one reads Cancelled, not Unknown (%s)", async (file, params) => {
  const page = await open(file, params, "RUNNING", [{ ...step, status: "ROLLED_BACK" }, { ...step, id: "s2" }]);
  expect(page.says("cancelled")).toBe(true);
  expect(page.text()).not.toMatch(new RegExp(words.surface.states.unknown, "i"));
});
