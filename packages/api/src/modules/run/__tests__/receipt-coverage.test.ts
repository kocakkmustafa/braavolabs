import { describe, expect, it } from "vitest";
import { classifyCoverage, readRunCoverage, readRunEntries, sessionCoverage, OWN_ENDPOINT_ACTION, UNPRICED_ACTION } from "../receipt-coverage";
import { sessionChanges } from "../../spend-cap/work-session";

const scope = { tenantId: "t", runId: "r" };
const unpriced = (id: string, inputTokens: unknown, outputTokens: unknown) =>
  ({ id, action: UNPRICED_ACTION, details: { runStepId: "s", inputTokens, outputTokens } });

describe("run receipt coverage", () => {
  it("is covered only when recorded cost equals settled receipts and nothing sits outside", () => {
    const held = { heldCalls: 2, pending: 0, settledMicros: 73n };
    expect(classifyCoverage(held, [], { run: "0.000073", steps: "0.000073", terminal: true }, scope)).toEqual({
      version: "run-receipt-coverage.v1", heldCalls: 2, pending: 0, unpricedCalls: 0,
      unpricedTokens: { inputTokens: 0, outputTokens: 0 }, toolCharges: 0, outsideMicroUsd: "0", covered: true,
    });
    // Recorded cost beyond the receipts is outside coverage, never silently dropped.
    expect(classifyCoverage(held, [], { run: "0.000100", steps: null, terminal: true }, scope))
      .toMatchObject({ outsideMicroUsd: "27", covered: false });
    // The higher of run and step sums is the recorded cost (MAL-01 outside-ledger rule).
    expect(classifyCoverage(held, [], { run: "0.000073", steps: "0.000080", terminal: true }, scope))
      .toMatchObject({ outsideMicroUsd: "7", covered: false });
  });

  it("never reports a gap or coverage for a live run, so a stale frame cannot read as covered", () => {
    expect(classifyCoverage({ heldCalls: 2, pending: 0, settledMicros: 73n }, [],
      { run: "0.000073", steps: "0.000073", terminal: false }, scope)).toMatchObject({ outsideMicroUsd: null, covered: false });
  });

  it("leaves the gap unknown while any hold is open, so a retry's estimate is never counted", () => {
    const view = classifyCoverage({ heldCalls: 3, pending: 1, settledMicros: 73n }, [],
      { run: "0.010073", steps: null, terminal: true }, scope);
    expect(view).toMatchObject({ pending: 1, outsideMicroUsd: null, covered: false });
  });

  it("counts a send to the tenant's own endpoint like an unpriced call, so the run is not covered", () => {
    const own = { id: "o", action: OWN_ENDPOINT_ACTION, details: { runStepId: "s", provider: "CUSTOM", inputTokens: 4, outputTokens: 2 } };
    expect(classifyCoverage({ heldCalls: 0, pending: 0, settledMicros: 0n }, [own], { run: null, steps: null, terminal: true }, scope))
      .toMatchObject({ unpricedCalls: 1, unpricedTokens: { inputTokens: 4, outputTokens: 2 }, outsideMicroUsd: "0", covered: false });
  });

  it("reads the own-endpoint rows of the run, not only the unpriced ones", async () => {
    const rows = [{ id: "o", action: OWN_ENDPOINT_ACTION, details: { runStepId: "s" } }];
    const tx = {
      activityLog: { findMany: async (q: { where: { action: { in: string[] } } }) => rows.filter(r => q.where.action.in.includes(r.action)) },
      run: { findFirst: async () => ({ costUsd: null, status: "COMPLETED" }) },
      runStep: { aggregate: async () => ({ _sum: { costUsd: null } }), count: async () => 0 },
    };
    const view = await readRunCoverage(tx as never, "t", "r", { heldCalls: 0, pending: 0, settledMicros: 0n },
      (await readRunEntries(tx as never, "t", "r"))!, null);
    expect(view).toMatchObject({ unpricedCalls: 1, unpricedTokens: null, covered: false });
  });

  it("counts every answered unpriced call with tokens, never as a cost", () => {
    const held = { heldCalls: 0, pending: 0, settledMicros: 0n };
    const both = classifyCoverage(held, [unpriced("a", 10, 5), unpriced("b", 3, 1)], { run: null, steps: null, terminal: true }, scope);
    expect(both).toMatchObject({ unpricedCalls: 2, unpricedTokens: { inputTokens: 13, outputTokens: 6 },
      outsideMicroUsd: "0", covered: false });
    const lost = classifyCoverage(held, [unpriced("a", 10, 5), unpriced("b", null, null)], { run: null, steps: null, terminal: true }, scope);
    expect(lost).toMatchObject({ unpricedCalls: 2, unpricedTokens: null, covered: false });
  });

  it("counts paid tool charges as outside receipts", () => {
    const tool = { id: "x", action: "tool.spend", details: { estimatedMicros: 500 } };
    expect(classifyCoverage({ heldCalls: 1, pending: 0, settledMicros: 73n }, [tool],
      { run: "0.000073", steps: null, terminal: true }, scope)).toMatchObject({ toolCharges: 1, outsideMicroUsd: "500", covered: false });
  });

  it("is not covered when the step and model detail shows a gap that equal totals hide", () => {
    const held = { heldCalls: 1, pending: 0, settledMicros: 73n };
    const equal = { run: "0.000073", steps: "0.000073", terminal: true };
    expect(classifyCoverage(held, [], { ...equal, detail: 0n }, scope)).toMatchObject({ outsideMicroUsd: "0", covered: true });
    expect(classifyCoverage(held, [], { ...equal, detail: 40n }, scope)).toMatchObject({ outsideMicroUsd: "40", covered: false });
    // Detail that could not be told is unknown, never a zero; it never lowers the gap of the totals.
    expect(classifyCoverage(held, [], { ...equal, detail: null }, scope)).toMatchObject({ outsideMicroUsd: null, covered: false });
    expect(classifyCoverage(held, [], { ...equal, run: "0.000100", detail: 5n }, scope)).toMatchObject({ outsideMicroUsd: "27", covered: false });
  });

  it("refuses malformed input instead of guessing", () => {
    const ok = { heldCalls: 1, pending: 0, settledMicros: 0n };
    expect(classifyCoverage({ ...ok, pending: 2 }, [], { run: null, steps: null, terminal: true }, scope)).toBeNull();
    expect(classifyCoverage(ok, [{ id: "z", action: "model.spend", details: {} }], { run: null, steps: null, terminal: true }, scope)).toBeNull();
    expect(classifyCoverage(ok, [], { run: "-1", steps: null, terminal: true }, scope)).toMatchObject({ outsideMicroUsd: null, covered: false });
    const broken = { id: "x", action: "tool.spend", details: { estimatedMicros: -1 } };
    expect(classifyCoverage(ok, [broken], { run: null, steps: null, terminal: true }, scope)).toMatchObject({ outsideMicroUsd: null, covered: false });
  });
});

describe("work session coverage", () => {
  const run = (over: Partial<ReturnType<typeof base>> = {}) => ({ ...base(), ...over });
  const base = () => ({
    version: "run-receipt-coverage.v1" as const, heldCalls: 1, pending: 0, unpricedCalls: 0,
    unpricedTokens: { inputTokens: 0, outputTokens: 0 }, toolCharges: 0, outsideMicroUsd: "0", covered: true, settledMicros: 10n,
  });

  it("sums settled receipts of listed runs and is covered only when closed and every run is covered", () => {
    expect(sessionCoverage(true, [run(), run({ settledMicros: 5n })])).toMatchObject({
      version: "work-session-coverage.v1", listedRuns: 2, listedSettledMicroUsd: "15", heldCalls: 2, outsideMicroUsd: "0",
      listedRunsCovered: true,
    });
    expect(sessionCoverage(false, [run()]).listedRunsCovered).toBe(false);
    expect(sessionCoverage(true, []).listedRunsCovered).toBe(false);
    expect(sessionCoverage(true, [run(), run({ pending: 1, outsideMicroUsd: null, covered: false })]))
      .toMatchObject({ pending: 1, outsideMicroUsd: null, listedRunsCovered: false, listedSettledMicroUsd: "20" });
    expect(sessionCoverage(true, [run({ unpricedCalls: 1, covered: false })])).toMatchObject({ unpricedCalls: 1, listedRunsCovered: false });
  });

  it("replaces a changed session body at an unchanged membership revision, but not a repeat", () => {
    const view = {
      version: "work-session-usage.v1", operation: "replace", sessionId: "s", revision: 3, closed: false,
      complete: false, status: "unknown", totalMicroUsd: null, tokens: null, jobs: [],
    } as const;
    const next = sessionChanges();
    expect(next(view)).toEqual(view);
    expect(next({ ...view })).toBeUndefined();
    const settled = { ...view, coverage: { listedSettledMicroUsd: "5" } };
    expect(next(settled)).toEqual(settled);
    expect(next({ ...view, revision: 2, coverage: { listedSettledMicroUsd: "9" } })).toBeUndefined();
  });
});
