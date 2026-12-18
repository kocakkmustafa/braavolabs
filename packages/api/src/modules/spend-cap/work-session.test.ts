import { expect, it } from "vitest";
import { projectWorkSession, sessionChanges } from "./work-session";

const member = { sessionId: "s", companyId: "c", revision: 5, closed: true, runIds: ["r", "b"], complete: false as const };
const runs = member.runIds.map((id) => ({ id, pipelineId: "p" }));
const receipt = {
  tenantId: "t",
  companyId: "c",
  projectId: "p",
  runId: "r",
  callId: "private",
  agentId: "a",
  model: "model",
  actual: 20n,
  state: "settled",
};
const view = projectWorkSession("t", "r", member, runs, [
  receipt,
  { ...receipt, callId: "retry", actual: 0n },
  { ...receipt, callId: "cut", state: "open", actual: null },
])!;

it("exposes only scoped partial receipts even after close and preserves unknown jobs", () => {
  expect(view).toMatchObject({
    complete: false,
    closed: true,
    totalMicroUsd: null,
    tokens: null,
    jobs: [{ pending: 1, settled: { calls: 2, totalMicroUsd: "20" } }, { settled: null }],
  });
  expect(JSON.stringify(view)).not.toContain("private");
  expect(projectWorkSession("t", "r", member, runs, [])?.totalMicroUsd).toBeNull();
});

it("rejects ambiguous or foreign evidence", () => {
  for (const patch of [{ tenantId: "x" }, { companyId: "x" }, { projectId: "x" }, { runId: "x" }, { actual: null }])
    expect(projectWorkSession("t", "r", member, runs, [{ ...receipt, ...patch }])).toBeNull();
  expect(projectWorkSession("t", "r", member, runs, [receipt, receipt])).toBeNull();
  expect(projectWorkSession("t", "x", member, runs, [])).toBeNull();
  expect(projectWorkSession("t", "r", member, runs.slice(1), [])).toBeNull();
  expect(projectWorkSession("t", "r", { ...member, revision: 2 ** 53 }, runs, [])).toBeNull();
});

it("replaces, revokes and recovers without accepting stale snapshots", () => {
  const next = sessionChanges();
  expect(next(view)).toEqual(view);
  expect(next(view)).toBeUndefined();
  expect(next(null)).toBeNull();
  expect(next({ ...view, revision: 4 })).toBeUndefined();
  expect(next(view)).toEqual(view);
  expect(next({ ...view, revision: 6 })?.revision).toBe(6);
  expect(next({ ...view, sessionId: "other", revision: 7 })).toBeNull();
});
