/**
 * BRA-111 P2 — the pure part of "resume an interrupted delegation": which PENDING rows are resumable, in what order,
 * each at most once, and which checkpoints are refused. (The two-attempt behaviour is in hierarchical-approval-resume.)
 */
import { describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ stepFindMany: vi.fn(), runFindFirst: vi.fn() }));
vi.mock("../../../lib/db", () => ({ prisma: { runStep: { findMany: m.stepFindMany }, run: { findFirst: m.runFindFirst } } }));

import { loadDelegationResumePlan, planDelegationResume, readCheckpointMessages, takeInterrupted } from "../hierarchical-resume";

const cp = (...roles: string[]) => ({ messages: roles.map((role) => ({ role, content: `${role} msg` })), turn: roles.length, costSoFarUsd: 0.1, truncated: false });
const row = (over: Record<string, unknown>) => ({
  id: "r1", stepIndex: 1, status: "PENDING", agentId: "w1", input: { agentId: "w1", task: "t" }, output: null, costUsd: 0.25,
  transcript: cp("user", "assistant", "tool"), ...over,
});

describe("readCheckpointMessages — what may be resumed", () => {
  it("accepts a checkpoint that ends on a tool result or the first user message", () => {
    expect(readCheckpointMessages(cp("user", "assistant", "tool"))).toHaveLength(3);
    expect(readCheckpointMessages(cp("user"))).toHaveLength(1);
  });
  it("accepts a size-truncated checkpoint (first user message + last turns are still a valid transcript)", () => {
    expect(readCheckpointMessages({ ...cp("user", "assistant", "tool"), truncated: true })).toHaveLength(3);
  });
  it("a size-truncated checkpoint is flagged so the runner can tell the model", () => {
    const plan = planDelegationResume([row({ transcript: { ...cp("user", "assistant", "tool"), truncated: true } })] as never);
    expect(takeInterrupted(plan, "w1", "t")?.truncated).toBe(true);
    expect(takeInterrupted(planDelegationResume([row({})] as never), "w1", "t")?.truncated).toBe(false);
  });
  it("refuses anything unreadable: null, no messages, bad shapes, an ending assistant message with open tool calls", () => {
    for (const bad of [null, undefined, "x", 7, {}, { messages: [] }, { messages: "no" }, { messages: [null] }, { messages: [{ content: "x" }] },
      { messages: [{ role: "user" }] }, cp("user", "assistant")]) {
      expect(readCheckpointMessages(bad as never), JSON.stringify(bad)).toBeNull();
    }
  });
});

describe("planDelegationResume — interrupted rows", () => {
  it("only PENDING rows with a readable checkpoint and a (worker, task) identity are resumable; cost still sums every row", () => {
    const plan = planDelegationResume([
      row({ id: "ok", stepIndex: 1 }),
      row({ id: "no-transcript", stepIndex: 2, transcript: null }),
      row({ id: "bad-input", stepIndex: 3, input: {} }),
      row({ id: "failed", stepIndex: 4, status: "FAILED" }),
      row({ id: "running", stepIndex: 5, status: "RUNNING" }),
    ] as never);
    expect([...plan.interrupted.values()].flat().map((r) => r.id)).toEqual(["ok"]);
    expect(plan.delegationCost).toBeCloseTo(5 * 0.25, 9); // the resume floor still counts every row (nothing is lost)
    expect(plan.maxStepIndex).toBe(5);
  });

  it("two identical delegations: each interrupted row is taken at most once, lowest stepIndex first; the third asks for a new row", () => {
    const plan = planDelegationResume([row({ id: "b", stepIndex: 4 }), row({ id: "a", stepIndex: 2 })] as never);
    expect(takeInterrupted(plan, "w1", "t")?.id).toBe("a");
    expect(takeInterrupted(plan, "w1", "t")?.id).toBe("b");
    expect(takeInterrupted(plan, "w1", "t")).toBeNull();
  });

  it("the key is the exact (worker, task): another worker or another task never takes the row", () => {
    const plan = planDelegationResume([row({})] as never);
    expect(takeInterrupted(plan, "w2", "t")).toBeNull();
    expect(takeInterrupted(plan, "w1", "t2")).toBeNull();
    expect(takeInterrupted(plan, "w1", "t")?.id).toBe("r1");
  });

  it("a COMPLETED twin is reused, an interrupted one resumed: they never mix", () => {
    const plan = planDelegationResume([
      row({ id: "done", stepIndex: 1, status: "COMPLETED", output: { text: "x" }, transcript: null }),
      row({ id: "paused", stepIndex: 2 }),
    ] as never);
    expect(plan.completedCount).toBe(1);
    expect(takeInterrupted(plan, "w1", "t")?.id).toBe("paused");
  });
});

describe("loadDelegationResumePlan — tenant scope (rule #10)", () => {
  it("reads rows and the run cost only through the tenant's pipeline/company", async () => {
    m.stepFindMany.mockResolvedValue([row({ id: "mine" })]);
    m.runFindFirst.mockResolvedValue({ costUsd: 1.5 });
    const plan = await loadDelegationResumePlan("run-1", "tenant-A");
    expect(m.stepFindMany.mock.calls[0][0].where).toMatchObject({ runId: "run-1", run: { pipeline: { company: { tenantId: "tenant-A" } } } });
    expect(m.stepFindMany.mock.calls[0][0].select).toMatchObject({ transcript: true });
    expect(m.runFindFirst.mock.calls[0][0].where).toMatchObject({ id: "run-1", pipeline: { company: { tenantId: "tenant-A" } } });
    expect(takeInterrupted(plan, "w1", "t")?.id).toBe("mine");
    expect(plan.priorRunCost).toBe(1.5);
  });
});
