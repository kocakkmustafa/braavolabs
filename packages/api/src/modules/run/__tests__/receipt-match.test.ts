import { describe, expect, it } from "vitest";
import { matchReceipts, toMicros, type Charge, type Step } from "../receipt-match";

const step = (id: string, agentId: string | null, costUsd: unknown, name = "work", stepIndex = 1): Step => ({
  id,
  agentId,
  name,
  stepIndex,
  costUsd,
});
const paid = (callId: string, stepId: string, agentId: string, actual: bigint | null, state = "settled"): Charge => ({
  callId,
  stepId,
  agentId,
  state,
  actual,
});
const sequential = { pipelineType: "SEQUENTIAL", managerAgentId: null };
const hierarchical = { pipelineType: "HIERARCHICAL", managerAgentId: "mgr" };
const done = (costUsd: unknown, pipeline = sequential) => ({ costUsd, finished: true, pipeline });

describe("run receipt match (GOZ-04)", () => {
  it("matches settled receipts to recorded cost per step and agent", () => {
    const steps = [step("s1", "a", "0.000047"), step("s2", "b", "0.000013"), step("s3", "a", "0.00001")];
    const charges = [
      paid("c1", "s1", "a", 40n),
      paid("c2", "s1", "a", 7n),
      paid("c3", "s2", "b", 13n),
      paid("c4", "s3", "a", 10n),
      paid("c5", "s3", "a", null, "cancelled"),
    ];
    expect(matchReceipts(charges, steps, done("0.00007"))).toEqual({
      version: "run-receipt-match.v1",
      status: "matched",
      settledMicroUsd: "70",
      runRecordedMicroUsd: "70",
      unassignedMicroUsd: "0",
      stepsOverRunMicroUsd: "0",
      agents: [
        { agentId: "a", settledMicroUsd: "57", recordedMicroUsd: "57", outsideMicroUsd: "0", shortMicroUsd: "0", matched: true },
        { agentId: "b", settledMicroUsd: "13", recordedMicroUsd: "13", outsideMicroUsd: "0", shortMicroUsd: "0", matched: true },
      ],
    });
  });

  it("does not let a missing settlement on one step hide an equal outside cost on another", () => {
    // Totals agree (20 settled, 20 recorded), steps do not: MAL-03 gap 3.
    const steps = [step("s1", "a", "0"), step("s2", "b", "0.00002")];
    const result = matchReceipts([paid("c1", "s1", "a", 20n)], steps, done("0.00002"));
    if (!result) throw new Error("unreadable");
    expect(result).toMatchObject({ status: "differs", settledMicroUsd: "20", runRecordedMicroUsd: "20", unassignedMicroUsd: "0" });
    expect(result.agents).toEqual([
      { agentId: "a", settledMicroUsd: "20", recordedMicroUsd: "0", outsideMicroUsd: "0", shortMicroUsd: "20", matched: false },
      { agentId: "b", settledMicroUsd: "0", recordedMicroUsd: "20", outsideMicroUsd: "20", shortMicroUsd: "0", matched: false },
    ]);
    // Same agent, two steps: per-step shortfall and excess are both shown, not netted.
    const same = matchReceipts([paid("c1", "s1", "a", 20n)], [step("s1", "a", "0"), step("s2", "a", "0.00002")], done("0.00002"));
    expect(same?.agents).toEqual([
      { agentId: "a", settledMicroUsd: "20", recordedMicroUsd: "20", outsideMicroUsd: "20", shortMicroUsd: "20", matched: false },
    ]);
  });

  it("gives a hierarchical manager's run-only cost to its dispatch rows only", () => {
    const steps = [step("m", "mgr", null, "manager:dispatch", 0), step("w", "wrk", "0.00003")];
    const charges = [paid("c1", "m", "mgr", 12n), paid("c2", "w", "wrk", 30n)];
    expect(matchReceipts(charges, steps, done("0.000042", hierarchical))).toMatchObject({ status: "matched", unassignedMicroUsd: "0" });
    // A retry opens a second dispatch row for the same manager: still one unit.
    const retried = [...steps, step("m2", "mgr", null, "manager:dispatch", 0)];
    const again = [...charges, paid("c3", "m2", "mgr", 8n)];
    expect(matchReceipts(again, retried, done("0.00005", hierarchical))).toMatchObject({
      status: "matched",
      agents: [{ agentId: "mgr", settledMicroUsd: "20", recordedMicroUsd: "20" }, { agentId: "wrk" }],
    });
    // The name alone is not enough: a sequential run, or a row of another agent, owns no run-only cost.
    for (const [rows, pipeline] of [
      [steps, sequential],
      [steps, { pipelineType: "HIERARCHICAL", managerAgentId: "other" }],
      [[step("m", "mgr", null, "manager:dispatch", 1), steps[1]], hierarchical],
    ] as const) {
      expect(matchReceipts(charges, rows, done("0.000042", pipeline))).toMatchObject({
        status: "differs",
        unassignedMicroUsd: "12",
        agents: [
          { agentId: "mgr", shortMicroUsd: "12", matched: false },
          { agentId: "wrk", matched: true },
        ],
      });
    }
    // Steps recording more than the run: the records disagree.
    expect(matchReceipts([paid("c2", "w", "wrk", 30n)], [step("w", "wrk", "0.00003")], done("0.00002"))).toMatchObject({
      status: "differs",
      unassignedMicroUsd: "0",
      stepsOverRunMicroUsd: "10",
      agents: [{ agentId: "wrk", matched: true }],
    });
  });

  it("does not let the manager unit absorb a worker's lost cost write", () => {
    // The worker's receipt is paid but its row recorded nothing; the run total still holds it.
    const steps = [step("m", "mgr", null, "manager:dispatch", 0), step("w", "wrk", null)];
    const charges = [paid("c1", "m", "mgr", 12n), paid("c2", "w", "wrk", 30n)];
    expect(matchReceipts(charges, steps, done("0.000042", hierarchical))).toMatchObject({
      status: "differs",
      agents: [
        { agentId: "mgr", recordedMicroUsd: "42", outsideMicroUsd: "30", matched: false },
        { agentId: "wrk", recordedMicroUsd: "0", shortMicroUsd: "30", matched: false },
      ],
    });
  });

  it("never nets steps over the run against cost on a step with no agent", () => {
    // Steps record 7, run 5; the 2 on the agentless step must not cancel the gap.
    const result = matchReceipts([paid("c1", "s1", "a", 5n)], [step("s1", "a", "0.000005"), step("x", null, "0.000002")], done("0.000005"));
    expect(result).toMatchObject({ status: "differs", unassignedMicroUsd: "2", stepsOverRunMicroUsd: "2" });
  });

  it("shows recorded cost outside receipts, including on steps with no agent", () => {
    const result = matchReceipts([paid("c1", "s1", "a", 5n)], [step("s1", "a", "0.000008"), step("x", null, "0.000002")], done("0.00001"));
    expect(result).toMatchObject({
      status: "differs",
      unassignedMicroUsd: "2",
      agents: [{ agentId: "a", settledMicroUsd: "5", recordedMicroUsd: "8", outsideMicroUsd: "3", matched: false }],
    });
  });

  it("compares nothing while the run or a hold is still open", () => {
    const steps = [step("s1", "a", "0.0001")];
    const pending = {
      status: "pending",
      runRecordedMicroUsd: null,
      unassignedMicroUsd: null,
      stepsOverRunMicroUsd: null,
      agents: [{ agentId: "a", settledMicroUsd: "5", recordedMicroUsd: null, matched: false }],
    };
    expect(matchReceipts([paid("c1", "s1", "a", 5n)], steps, { costUsd: "0.0001", finished: false, pipeline: sequential })).toMatchObject(
      pending,
    );
    expect(matchReceipts([paid("c1", "s1", "a", 5n), paid("c2", "s1", "a", null, "open")], steps, done("0.0001"))).toMatchObject(pending);
  });

  it("refuses to attribute a receipt whose step is gone or names another agent", () => {
    const steps = [step("s1", "a", "0.000005")];
    expect(matchReceipts([paid("c1", "s1", "b", 5n)], steps, done("0.000005"))).toMatchObject({
      status: "conflict",
      runRecordedMicroUsd: null,
    });
    expect(matchReceipts([paid("c1", "gone", "a", 5n)], steps, done("0.000005"))).toMatchObject({ status: "conflict" });
    // A conflict wins over an open hold: attribution is broken whatever the run's state.
    expect(matchReceipts([paid("c1", "s1", "b", 5n), paid("c2", "s1", "a", null, "open")], steps, done("0.000005"))).toMatchObject({
      status: "conflict",
    });
  });

  it("is unreadable rather than wrong on malformed recorded cost", () => {
    expect(matchReceipts([], [step("s1", "a", "-1")], done("0"))).toBeNull();
    expect(matchReceipts([], [], done("0.0000001"))).toBeNull();
    expect(toMicros(null)).toBe(0n);
    expect(toMicros("12.5")).toBe(12_500_000n);
    expect(matchReceipts([], [], done(null))).toMatchObject({ status: "matched", agents: [] });
  });
});
