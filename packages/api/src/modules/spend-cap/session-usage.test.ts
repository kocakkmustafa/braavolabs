import { expect, it } from "vitest";
import { reconcileSession, type UsageSnapshot } from "./session-usage";

const scope = { tenantId: "t", sessionId: "s", runId: "a" };
const job = { ...scope, cost: 9n };
const step = { ...job, stepId: "one", promptTokens: 11, completionTokens: 3 };
const first = { ...scope, stepId: "one", callId: "x", agentId: "worker", model: "m", state: "settled" as const, actual: 5n };
const retry = { ...first, callId: "y", actual: 4n };
const snapshot: UsageSnapshot = { ...scope, revision: 2, complete: true, jobs: [job], steps: [step], charges: [first, retry] };

it("replaces a partial snapshot and counts retried calls but cumulative step usage once", () => {
  const partial = { ...snapshot, revision: 1, complete: false };
  expect(reconcileSession(partial)).toEqual({ version: "session-usage.v1", status: "unknown" });
  const replay = { ...snapshot, jobs: [job, job], steps: [step, step], charges: [retry, first, retry] };
  expect(reconcileSession(replay)).toEqual(reconcileSession(snapshot));
  expect(reconcileSession(replay)).toMatchObject({
    revision: 2,
    totalMicroUsd: "9",
    calls: 2,
    tokens: { prompt: "11", completion: "3", total: "14" },
  });
});

it("adds independent jobs once and preserves exact totals", () => {
  const cost = 9007199254740993n;
  const b = { ...job, runId: "b", cost };
  expect(
    reconcileSession({
      ...snapshot,
      jobs: [job, b],
      steps: [step, { ...step, ...b, stepId: "two" }],
      charges: [first, retry, { ...first, runId: "b", stepId: "two", callId: "z", actual: cost }],
    }),
  ).toMatchObject({
    totalMicroUsd: "9007199254741002",
    calls: 3,
    tokens: { total: "28" },
    runs: [{ runId: "a" }, { runId: "b" }],
  });
});

it("rejects offsetting step drift even when the job total agrees", () => {
  expect(
    reconcileSession({
      ...snapshot,
      steps: [
        { ...step, cost: 4n },
        { ...step, stepId: "two", cost: 5n },
      ],
      charges: [first, { ...retry, stepId: "two" }],
    }),
  ).toEqual({ version: "session-usage.v1", status: "mismatch" });
  expect(reconcileSession({ ...snapshot, jobs: [{ ...job, cost: 8n }] }).status).toBe("mismatch");
});

it("does not infer absent usage from prices or retry counts", () => {
  for (const n of [null, NaN, -1, 1.2]) {
    expect(reconcileSession({ ...snapshot, steps: [{ ...step, promptTokens: n }] })).toMatchObject({ tokens: null, totalMicroUsd: "9" });
  }
  expect(reconcileSession({ ...snapshot, steps: [{ ...step, promptTokens: 0, completionTokens: 0 }] })).toMatchObject({
    tokens: { total: "0" },
  });
});

it("withholds totals on conflict, missing attribution or foreign scope", () => {
  for (const patch of [
    { jobs: [{ ...job, tenantId: "other" }] },
    { jobs: [job, { ...job, cost: 0n }] },
    { steps: [{ ...step, sessionId: "other" }] },
    { steps: [step, { ...step, completionTokens: 4 }] },
    { charges: [first, retry, { ...retry, agentId: "other" }] },
    { charges: [first, retry, { ...retry, runId: "other" }] },
    { charges: [first, { ...retry, stepId: "missing" }] },
    { steps: [step, { ...step, stepId: "two", cost: 0n }], charges: [first, retry, { ...first, stepId: "two" }] },
    { charges: [first, { ...retry, tenantId: "foreign" }] },
    { revision: -1 },
  ]) {
    expect(reconcileSession({ ...snapshot, ...patch })).toEqual({ version: "session-usage.v1", status: "unknown" });
  }
});

it("classifies conflicting duplicate amounts as unknown in either order", () => {
  const altered = { ...first, actual: 6n };
  for (const charges of [
    [first, altered, retry],
    [altered, first, retry],
  ]) {
    expect(reconcileSession({ ...snapshot, charges })).toEqual({ version: "session-usage.v1", status: "unknown" });
  }
});
