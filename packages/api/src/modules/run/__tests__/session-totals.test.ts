import { describe, expect, it } from "vitest";
import { matchSessionTotals, type Hold, type LedgerRow, type RunState } from "../session-totals";

const runs = ["run-a", "run-b"];
const holds: Hold[] = [
  // run-a step 1: turn 0 answered, retried turn 1 answered (two real calls)
  { runId: "run-a", callId: "c1", stepId: "s1", state: "settled", actual: 1200n },
  { runId: "run-a", callId: "c2", stepId: "s1", state: "settled", actual: 800n },
  // run-b: one proven no-charge attempt, one answered
  { runId: "run-b", callId: "c3", stepId: "s2", state: "cancelled", actual: null },
  { runId: "run-b", callId: "c4", stepId: "s2", state: "settled", actual: 500n },
];
const spend = (runId: string, callId: string, stepId: string, actual: string): LedgerRow =>
  ({ resourceId: runId, action: "model.spend", details: { callId, runStepId: stepId, actualMicros: actual } });
const tok = (runId: string, callId: string, stepId: string, i: number, o: number): LedgerRow =>
  ({ resourceId: runId, action: "model.receipt.tokens", details: { callId, runStepId: stepId, inputTokens: i, outputTokens: o } });
const ledger: LedgerRow[] = [
  spend("run-a", "c1", "s1", "1200"), tok("run-a", "c1", "s1", 100, 10),
  spend("run-a", "c2", "s1", "800"), tok("run-a", "c2", "s1", 50, 5),
  spend("run-b", "c4", "s2", "500"), tok("run-b", "c4", "s2", 20, 2),
];
const coverage = { listedRuns: 2, pending: 0, listedSettledMicroUsd: "2500", listedRunsCovered: true };
const states: RunState[] = [
  { id: "run-a", status: "COMPLETED", costUsd: "0.002", stepCostUsd: "0.002", rerunnableSteps: 0 },
  { id: "run-b", status: "CANCELLED", costUsd: "0.0003", stepCostUsd: "0.0005", rerunnableSteps: 0 },
];
const base = { closed: true, runIds: runs, coverage, holds, runs: states, ledger };

describe("matchSessionTotals (EK1-04)", () => {
  it("matches a closed, covered session call by call", () => {
    expect(matchSessionTotals(base)).toEqual({
      version: "work-session-totals.v1", status: "matched", final: true, totalMicroUsd: "2500", calls: 3,
      tokens: { inputTokens: 170, outputTokens: 17 },
    });
  });

  it("is unknown while the session is open, unread or not covered", () => {
    expect(matchSessionTotals({ ...base, closed: false })).toMatchObject({ status: "unknown", reason: "open", totalMicroUsd: null });
    expect(matchSessionTotals({ ...base, coverage: null })).toMatchObject({ status: "unknown", reason: "unreadable" });
    expect(matchSessionTotals({ ...base, coverage: { ...coverage, listedRuns: 1 } })).toMatchObject({ reason: "unreadable" });
    expect(matchSessionTotals({ ...base, coverage: { ...coverage, listedRunsCovered: false } })).toMatchObject({ reason: "not-covered" });
    expect(matchSessionTotals({ ...base, coverage: { ...coverage, pending: 1 } })).toMatchObject({ reason: "not-covered" });
    expect(matchSessionTotals({ ...base, ledger: null })).toMatchObject({ reason: "unreadable" });
    expect(matchSessionTotals({ ...base, runIds: [], coverage: { ...coverage, listedRuns: 0 } })).toMatchObject({ reason: "unreadable" });
  });

  it("never counts an open hold (a late result not yet settled)", () => {
    const late = holds.map(h => h.callId === "c2" ? { ...h, state: "open", actual: null } : h);
    expect(matchSessionTotals({ ...base, holds: late })).toMatchObject({ status: "unknown", reason: "not-covered" });
  });

  it("treats a second posting as a mismatch and a repeated token row as unknown tokens", () => {
    expect(matchSessionTotals({ ...base, ledger: [...ledger, spend("run-a", "c1", "s1", "1200")] })).toMatchObject({ status: "mismatch" });
    expect(matchSessionTotals({ ...base, ledger: [...ledger, tok("run-a", "c1", "s1", 100, 10)] }))
      .toMatchObject({ status: "matched", totalMicroUsd: "2500", tokens: null });
  });

  it("never shows a worst-case settlement as a matched total", () => {
    const swept = [...ledger, { resourceId: "run-b", action: "model.hold.settled-worst-case", details: { callId: "c4", runStepId: "s2" } }];
    expect(matchSessionTotals({ ...base, ledger: swept })).toMatchObject({ status: "unknown", reason: "estimated", totalMicroUsd: null });
    const stray = [...ledger, { resourceId: "run-b", action: "model.hold.settled-worst-case", details: { callId: "zz", runStepId: "s2" } }];
    expect(matchSessionTotals({ ...base, ledger: stray })).toMatchObject({ status: "mismatch" });
  });

  it("requires each recorded run cost to equal its settled receipts", () => {
    // Run total lagging (takeover, step rerun) but the step sum matches: still matched.
    expect(matchSessionTotals({ ...base, runs: states.map(r => r.id === "run-b" ? { ...r, costUsd: null } : r) }))
      .toMatchObject({ status: "matched", totalMicroUsd: "2500" });
    const low = states.map(r => r.id === "run-b" ? { ...r, costUsd: null, stepCostUsd: "0.0004" } : r);
    expect(matchSessionTotals({ ...base, runs: low })).toMatchObject({ status: "unknown", reason: "not-covered", totalMicroUsd: null });
    expect(matchSessionTotals({ ...base, runs: states.slice(0, 1) })).toMatchObject({ status: "unknown", reason: "unreadable" });
    expect(matchSessionTotals({ ...base, runs: [states[0], states[0]] })).toMatchObject({ status: "unknown", reason: "unreadable" });
    expect(matchSessionTotals({ ...base, runs: states.map(r => ({ ...r, costUsd: "x" })) })).toMatchObject({ reason: "unreadable" });
  });

  it("is not final while a member run or step can be retried", () => {
    expect(matchSessionTotals({ ...base, runs: states.map(r => r.id === "run-a" ? { ...r, status: "FAILED" } : r) }))
      .toMatchObject({ status: "matched", final: false, totalMicroUsd: "2500" });
    expect(matchSessionTotals({ ...base, runs: states.map(r => r.id === "run-b" ? { ...r, rerunnableSteps: 1 } : r) }))
      .toMatchObject({ status: "matched", final: false });
  });

  it("reports mismatch for conflicting or unplaceable postings", () => {
    expect(matchSessionTotals({ ...base, ledger: [...ledger, spend("run-a", "c1", "s1", "1300")] })).toMatchObject({ status: "mismatch", totalMicroUsd: null });
    expect(matchSessionTotals({ ...base, ledger: [...ledger, spend("run-a", "zz", "s1", "1")] })).toMatchObject({ status: "mismatch" });
    expect(matchSessionTotals({ ...base, ledger: [...ledger, spend("run-b", "c3", "s2", "1")] })).toMatchObject({ status: "mismatch" });
    expect(matchSessionTotals({ ...base, ledger: ledger.filter(r => !(r.action === "model.spend" && (r.details as { callId: string }).callId === "c4")) }))
      .toMatchObject({ status: "mismatch" });
    const wrongStep = ledger.map(r => r.action === "model.spend" && (r.details as { callId: string }).callId === "c1"
      ? spend("run-a", "c1", "other", "1200") : r);
    expect(matchSessionTotals({ ...base, ledger: wrongStep })).toMatchObject({ status: "mismatch" });
    const wrongRun = ledger.map(r => r.action === "model.spend" && (r.details as { callId: string }).callId === "c4"
      ? spend("run-a", "c4", "s2", "500") : r);
    expect(matchSessionTotals({ ...base, ledger: wrongRun })).toMatchObject({ status: "mismatch" });
    expect(matchSessionTotals({ ...base, ledger: [...ledger, spend("run-a", "c1", "s1", "x")] })).toMatchObject({ status: "mismatch" });
  });

  it("reports mismatch for a repeated call id or a sum that disagrees with coverage", () => {
    expect(matchSessionTotals({ ...base, holds: [...holds, { ...holds[0] }] })).toMatchObject({ status: "mismatch" });
    expect(matchSessionTotals({ ...base, holds: [...holds, { ...holds[0], runId: "run-z", callId: "c9" }] })).toMatchObject({ status: "mismatch" });
    expect(matchSessionTotals({ ...base, coverage: { ...coverage, listedSettledMicroUsd: "2400" } })).toMatchObject({ status: "mismatch" });
  });

  it("keeps the total but drops tokens when any call's tokens are missing or conflict", () => {
    const missing = ledger.filter(r => !(r.action === "model.receipt.tokens" && (r.details as { callId: string }).callId === "c2"));
    expect(matchSessionTotals({ ...base, ledger: missing })).toMatchObject({ status: "matched", totalMicroUsd: "2500", tokens: null });
    expect(matchSessionTotals({ ...base, ledger: [...ledger, tok("run-a", "c1", "s1", 101, 10)] })).toMatchObject({ status: "matched", tokens: null });
    expect(matchSessionTotals({ ...base, ledger: [...ledger, tok("run-x", "zz", "s1", 1, 1)] })).toMatchObject({ status: "mismatch" });
    expect(matchSessionTotals({ ...base, ledger: [...ledger, tok("run-b", "c3", "s2", 1, 1)] })).toMatchObject({ status: "mismatch" });
    const misplaced = ledger.map(r => r.action === "model.receipt.tokens" && (r.details as { callId: string }).callId === "c4"
      ? tok("run-b", "c4", "other", 20, 2) : r);
    expect(matchSessionTotals({ ...base, ledger: misplaced })).toMatchObject({ status: "matched", tokens: null });
  });

  it("matches a covered session whose only attempts were no-charge", () => {
    const none = holds.filter(h => h.state === "cancelled");
    expect(matchSessionTotals({ ...base, holds: none, ledger: [], coverage: { ...coverage, listedSettledMicroUsd: "0" },
      runs: states.map(r => ({ ...r, costUsd: "0", stepCostUsd: null })) }))
      .toEqual({ version: "work-session-totals.v1", status: "matched", final: true, totalMicroUsd: "0", calls: 0, tokens: { inputTokens: 0, outputTokens: 0 } });
  });
});
