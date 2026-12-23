import { describe, expect, it } from "vitest";
import { explainReceipts, type ModelCharge, type ModelCost } from "../receipt-causes";
import { matchReceipts, type Step } from "../receipt-match";
import { OWN_ENDPOINT_ACTION, UNPRICED_ACTION } from "../receipt-coverage";

// GOZ-04 / MAL-03: what stands behind a gap between recorded cost and receipts.
const scope = { tenantId: "t", runId: "r" };
const step = (id: string, agentId: string | null, costUsd: unknown, name = "work", stepIndex = 1): Step => ({ id, agentId, name, stepIndex, costUsd });
let n = 0;
const paid = (stepId: string, agentId: string, model: string, actual: bigint): ModelCharge =>
  ({ callId: `c${n++}`, stepId, agentId, model, state: "settled", actual });
const row = (stepId: string | null, model: string, costUsd: string): ModelCost => ({ stepId, model, costUsd });
type Entry = { id: string; action: string; details: Record<string, unknown> };
const tool = (stepId: string | undefined, micros: unknown): Entry =>
  ({ id: `e${n++}`, action: "tool.spend", details: { estimatedMicros: micros, ...(stepId ? { runStepId: stepId } : {}) } });
const unpriced = (stepId: string | undefined, model?: string, outputTokens: number | null = 5): Entry =>
  ({ id: `e${n++}`, action: UNPRICED_ACTION, details: { inputTokens: 9, outputTokens, ...(stepId ? { runStepId: stepId } : {}), ...(model ? { model } : {}) } });
const sequential = { pipelineType: "SEQUENTIAL", managerAgentId: null };
const hierarchical = { pipelineType: "HIERARCHICAL", managerAgentId: "mgr" };

function explain(o: { charges?: ModelCharge[]; steps: Step[]; cost: string; models?: ModelCost[] | null; entries?: Entry[];
  pipeline?: typeof hierarchical | typeof sequential; finished?: boolean }) {
  const run = { costUsd: o.cost, pipeline: o.pipeline ?? sequential };
  const charges = o.charges ?? [];
  const match = matchReceipts(charges, o.steps, { ...run, finished: o.finished ?? true })!;
  return { match, result: explainReceipts(match, charges, o.steps, run, { models: o.models === undefined ? [] : o.models, entries: o.entries ?? [] }, scope) };
}

describe("run receipt causes", () => {
  it("never lets a call on the tenant's own endpoint, which records no cost, explain or hide a gap", () => {
    const own = (stepId?: string): Entry => ({ id: `e${n++}`, action: OWN_ENDPOINT_ACTION, details: { provider: "CUSTOM", model: "own", ...(stepId ? { runStepId: stepId } : {}) } });
    for (const at of ["s1", undefined]) {
      // Nothing else to explain: what the call cost the tenant is not known.
      expect(explain({ steps: [step("s1", "a", "0")], cost: "0", entries: [own(at)] }).result!.causes)
        .toMatchObject({ status: "unknown", unexplainedMicroUsd: null, modelStatus: "unknown" });
      // A gap in another step, or on a model of the same name, stays a gap.
      const { result } = explain({ steps: [step("s1", "a", "0"), step("s2", "a", "0.0005")], cost: "0.0005", models: [row("s2", "m1", "0.0005")], entries: [own(at)] });
      expect(result).toMatchObject({ outside: 500n, causes: { status: "unexplained", unexplainedMicroUsd: "500" } });
      expect(explain({ steps: [step("s1", "a", "0.0005")], cost: "0.0005", models: [row("s1", "own", "0.0005")], entries: [own(at)] }).result!.causes)
        .toMatchObject({ status: "unexplained", unexplainedMicroUsd: "500" });
    }
  });

  it("explains nothing when every model of every step equals its receipts", () => {
    const { match, result } = explain({
      charges: [paid("s1", "a", "m1", 40n), paid("s1", "a", "m2", 7n), paid("s2", "a", "m1", 3n)],
      steps: [step("s1", "a", "0.000047"), step("s2", "a", "0.000003")], cost: "0.00005",
      models: [row("s1", "m1", "0.00004"), row("s1", "m2", "0.000007"), row("s2", "m1", "0.000003")],
    });
    expect(match.status).toBe("matched");
    expect(result).toEqual({ outside: 0n, causes: {
      version: "run-receipt-causes.v1", status: "none", toolMicroUsd: "0", unpricedMicroUsd: "0", unexplainedMicroUsd: "0",
      modelStatus: "matched", manager: null,
      agents: [{ agentId: "a", otherMicroUsd: "0", models: [
        { model: "m1", settledMicroUsd: "43", recordedMicroUsd: "43", outsideMicroUsd: "0", shortMicroUsd: "0" },
        { model: "m2", settledMicroUsd: "7", recordedMicroUsd: "7", outsideMicroUsd: "0", shortMicroUsd: "0" },
      ] }],
    } });
  });

  it("tells a paid tool apart from a recording error", () => {
    const base = { charges: [paid("s1", "a", "m1", 40n)], models: [row("s1", "m1", "0.00004")] };
    const known = explain({ ...base, steps: [step("s1", "a", "0.00054")], cost: "0.00054", entries: [tool("s1", 500)] });
    expect(known.match.status).toBe("differs");
    expect(known.result).toMatchObject({ outside: 500n, causes: { status: "expected", toolMicroUsd: "500", unexplainedMicroUsd: "0", modelStatus: "matched" } });
    // The same gap without a tool row, or with one that covers a part of it, is not explained.
    const without = explain({ ...base, steps: [step("s1", "a", "0.00054")], cost: "0.00054" });
    expect(without.result!.causes).toMatchObject({ status: "unexplained", toolMicroUsd: "0", unexplainedMicroUsd: "500", modelStatus: "differs" });
    const part = explain({ ...base, steps: [step("s1", "a", "0.00054")], cost: "0.00054", entries: [tool("s1", 450)] });
    expect(part.result!.causes).toMatchObject({ status: "unexplained", toolMicroUsd: "450", unexplainedMicroUsd: "50" });
    // A tool that was paid but whose cost never reached the step.
    const lost = explain({ ...base, steps: [step("s1", "a", "0.00004")], cost: "0.00004", entries: [tool("s1", 500)] });
    expect(lost.result!.causes).toMatchObject({ status: "unexplained", unexplainedMicroUsd: "500" });
  });

  it("explains a run of paid tools only, with no model called at all", () => {
    const { result } = explain({ steps: [step("s1", "a", "0.0005")], cost: "0.0005", entries: [tool("s1", 500)] });
    expect(result!.causes).toMatchObject({ status: "expected", modelStatus: "matched", unexplainedMicroUsd: "0" });
  });

  it("tells an unpriced call apart, by its step and model", () => {
    const base = { charges: [paid("s1", "a", "m1", 40n)], steps: [step("s1", "a", "0.00006")], cost: "0.00006",
      models: [row("s1", "m1", "0.00004"), row("s1", "new-model", "0.00002")] };
    expect(explain({ ...base, entries: [unpriced("s1", "new-model")] }).result!.causes)
      .toMatchObject({ status: "expected", unpricedMicroUsd: "20", unexplainedMicroUsd: "0" });
    // A row that names another model explains nothing here.
    expect(explain({ ...base, entries: [unpriced("s1", "other")] }).result!.causes)
      .toMatchObject({ status: "unexplained", unexplainedMicroUsd: "20" });
    // A call of unknown cost that left no cost at all: never "none".
    const quiet = { ...base, steps: [step("s1", "a", "0.00004")], cost: "0.00004", models: [row("s1", "m1", "0.00004")] };
    // Also when its model has a priced call beside it, whose receipt is all that stands on the model.
    for (const e of [unpriced("s1", "other"), unpriced("s1"), unpriced("s1", "m1")]) {
      expect(explain({ ...quiet, entries: [e] }).result!.causes).toMatchObject({ status: "unknown", modelStatus: "unknown", unpricedMicroUsd: null, unexplainedMicroUsd: null });
    }
    // The same model once with an estimate and once without its usage: the second one's cost is not known.
    expect(explain({ ...base, entries: [unpriced("s1", "new-model"), unpriced("s1", "new-model", null)] }).result!.causes)
      .toMatchObject({ status: "unknown", unpricedMicroUsd: null, unexplainedMicroUsd: null });
    // One that names no step could belong anywhere: unknown, never "expected".
    expect(explain({ ...base, entries: [unpriced(undefined, "new-model")] }).result!.causes)
      .toMatchObject({ status: "unknown", unpricedMicroUsd: null, unexplainedMicroUsd: null });
  });

  it("shows a lost write that an equal unheld cost hides in the totals", () => {
    // m1 paid 40 and was never recorded; m2 cost 40 without a hold. Step, agent and run totals are equal.
    const { match, result } = explain({
      charges: [paid("s1", "a", "m1", 40n)], steps: [step("s1", "a", "0.00004")], cost: "0.00004", models: [row("s1", "m2", "0.00004")],
    });
    expect(match.status).toBe("matched");
    expect(result).toMatchObject({ outside: 40n, causes: { status: "unexplained", unexplainedMicroUsd: "40", modelStatus: "differs" } });
    expect(result!.causes.agents[0].models).toEqual([
      { model: "m1", settledMicroUsd: "40", recordedMicroUsd: "0", outsideMicroUsd: "0", shortMicroUsd: "40" },
      { model: "m2", settledMicroUsd: "0", recordedMicroUsd: "40", outsideMicroUsd: "40", shortMicroUsd: "0" },
    ]);
    // The same between two steps of one run.
    const steps = explain({
      charges: [paid("s1", "a", "m1", 40n)], steps: [step("s1", "a", "0"), step("s2", "a", "0.00004")], cost: "0.00004",
      models: [row("s2", "m1", "0.00004")],
    });
    expect(steps.result).toMatchObject({ outside: 40n, causes: { status: "unexplained" } });
  });

  it("reads run cost on no step as a short step's lost row write only with proof, and never as covered without it", () => {
    const base = { charges: [paid("s1", "a", "m1", 40n)], steps: [step("s1", "a", null)], models: [row("s1", "m1", "0.00004")] };
    expect(explain({ ...base, cost: "0.00004" })).toMatchObject({ match: { status: "differs" }, result: { outside: 0n, causes: { status: "unexplained" } } });
    expect(explain({ ...base, cost: "0.00014" }).result).toMatchObject({ outside: 100n });
    expect(explain({ ...base, models: [], cost: "0.00014" }).result).toMatchObject({ outside: 100n });
    // No model rows, other model rows, or less than the shortfall: it may be another cost. Not known, never zero.
    for (const o of [{ models: [], cost: "0.00004" }, { models: [row("s1", "m2", "0.00004")], cost: "0.00004" }, { cost: "0.00003" }]) {
      const { result } = explain({ ...base, ...o });
      expect(result!.causes!.status, JSON.stringify(o)).toBe("unexplained");
      expect(result!.outside === null || result!.outside > 0n, JSON.stringify(o)).toBe(true);
    }
    expect(explain({ ...base, cost: "0.00003" }).result!.outside).toBeNull();
    // The same for a worker of a manager whose own figure is known; not when it is unknown.
    const team = { charges: [paid("d", "mgr", "m1", 12n), paid("s1", "w", "m2", 30n)], cost: "0.000042", pipeline: hierarchical,
      steps: [step("d", "mgr", null, "manager:dispatch", 0), step("s1", "w", null)] };
    expect(explain({ ...team, models: [row(null, "m1", "0.000012"), row("s1", "m2", "0.00003")] }).result).toMatchObject({ outside: 0n });
    expect(explain({ ...team, models: [row("s1", "m2", "0.00003")] }).result).toMatchObject({ outside: null });
    expect(explain({ ...team, cost: "0.00005", models: [row("s1", "m2", "0.00003")] }).result).toMatchObject({ outside: 8n });
  });

  it("counts one lost write once, as an amount and as cost outside the receipts", () => {
    const base = { charges: [paid("s1", "a", "m1", 40n)], steps: [step("s1", "a", null)] };
    // The step's row write was lost: 40 is missing there and stands on the run, one amount.
    for (const models of [[row("s1", "m1", "0.00004")], []]) {
      expect(explain({ ...base, models, cost: "0.00004" }).result!.causes, String(models.length)).toMatchObject({ status: "unexplained", unexplainedMicroUsd: "40" });
    }
    const team = { charges: [paid("d", "mgr", "m1", 12n), paid("s1", "w", "m2", 30n)], cost: "0.000042", pipeline: hierarchical,
      steps: [step("d", "mgr", null, "manager:dispatch", 0), step("s1", "w", null)] };
    expect(explain({ ...team, models: [row(null, "m1", "0.000012"), row("s1", "m2", "0.00003")] }).result!.causes)
      .toMatchObject({ status: "unexplained", unexplainedMicroUsd: "30" });
    // m2 cost 10 without a hold on that same step: 10 is outside, not 20. Unexplained: those 10 and one lost write of 50.
    expect(explain({ ...base, models: [row("s1", "m1", "0.00004"), row("s1", "m2", "0.00001")], cost: "0.00005" }).result)
      .toMatchObject({ outside: 10n, causes: { status: "unexplained", unexplainedMicroUsd: "60" } });
    // Two different gaps stay two: 40 missing on the step, 100 more on the run.
    expect(explain({ ...base, models: [row("s1", "m1", "0.00004")], cost: "0.00014" }).result!.causes).toMatchObject({ unexplainedMicroUsd: "140" });
  });

  it("counts one lost step write once beside an unpriced call too", () => {
    const { result } = explain({ charges: [paid("s1", "a", "m1", 40n)], steps: [step("s1", "a", null)], cost: "0.00004", entries: [unpriced("s1", "new")] });
    expect(result!.causes).toMatchObject({ status: "unexplained", unexplainedMicroUsd: "40" });
  });

  it("does not call a partly lost model row outside cost, and does not read it as covered either", () => {
    const base = { charges: [paid("s1", "a", "m1", 40n)], models: [row("s1", "m1", "0.000033")] };
    expect(explain({ ...base, steps: [step("s1", "a", "0.00004")], cost: "0.00004" }))
      .toMatchObject({ match: { status: "matched" }, result: { outside: null, causes: { status: "unexplained", unexplainedMicroUsd: "7", modelStatus: "differs" } } });
    // What is beyond that doubt is still shown.
    expect(explain({ ...base, steps: [step("s1", "a", "0.00005")], cost: "0.00005" }).result).toMatchObject({ outside: 10n });
    // A paid tool on the step is not in doubt.
    expect(explain({ ...base, steps: [step("s1", "a", "0.00054")], cost: "0.00054", entries: [tool("s1", 500)] }).result).toMatchObject({ outside: 500n });
  });

  it("gives the manager two figures: its own calls and the run-level cost", () => {
    const steps = [step("d", "mgr", null, "manager:dispatch", 0), step("s1", "w", "0.00003")];
    const charges = [paid("d", "mgr", "m1", 12n), paid("s1", "w", "m2", 30n)];
    const models = [row(null, "m1", "0.000012"), row("s1", "m2", "0.00003")];
    const good = explain({ charges, steps, cost: "0.000042", models, pipeline: hierarchical });
    expect(good.result!.causes).toMatchObject({ status: "none", modelStatus: "matched", manager: { agentId: "mgr", ownMicroUsd: "12", runLevelMicroUsd: "12" } });
    // Run-only cost the manager did not record itself.
    const extra = explain({ charges, steps, cost: "0.00005", models, pipeline: hierarchical });
    expect(extra.result!.causes).toMatchObject({ status: "unexplained", unexplainedMicroUsd: "8", manager: { ownMicroUsd: "12", runLevelMicroUsd: "20" } });
    // No rows for the manager: its own figure is unknown, never zero.
    const old = explain({ charges, steps, cost: "0.000042", models: [models[1]], pipeline: hierarchical });
    expect(old.result!.causes).toMatchObject({ modelStatus: "unknown", manager: { ownMicroUsd: null, runLevelMicroUsd: "12" } });
  });

  it("says unknown per model for a run from before the record, and keeps the step comparison", () => {
    const base = { charges: [paid("s1", "a", "m1", 40n)], steps: [step("s1", "a", "0.00004")], cost: "0.00004" };
    const { result } = explain(base);
    expect(result!.causes).toMatchObject({ status: "none", modelStatus: "unknown" });
    expect(result!.causes.agents[0]).toEqual({ agentId: "a", otherMicroUsd: null,
      models: [{ model: "m1", settledMicroUsd: "40", recordedMicroUsd: null, outsideMicroUsd: null, shortMicroUsd: null }] });
    // Over the read cap, or a figure that cannot be read, is the same: unknown.
    for (const models of [null, [row("s1", "m1", "broken")]]) {
      expect(explain({ ...base, models }).result!.causes.modelStatus).toBe("unknown");
    }
  });

  it("does not guess with an unreadable tool charge, and compares nothing before the run finished", () => {
    const base = { charges: [paid("s1", "a", "m1", 40n)], steps: [step("s1", "a", "0.00004")], cost: "0.00004", models: [row("s1", "m1", "0.00004")] };
    expect(explain({ ...base, entries: [tool("s1", -1)] }).result!.causes).toMatchObject({ status: "unknown", toolMicroUsd: null, unexplainedMicroUsd: null });
    expect(explain({ ...base, finished: false }).result).toBeNull();
    // Conflict (the agent was deleted, or is another one): no cause, but the cost is still compared by step.
    for (const agentId of [null, "b"]) {
      expect(explain({ ...base, steps: [step("s1", agentId, "0.00004")] })).toEqual({ match: expect.objectContaining({ status: "conflict" }), result: { causes: null, outside: 0n } });
      expect(explain({ ...base, steps: [step("s1", agentId, "0.00005")], cost: "0.00005" }).result).toEqual({ causes: null, outside: 10n });
    }
    expect(explain({ ...base, steps: [step("s2", "a", "0.00004")] }).result).toBeNull(); // the receipt's step is gone
  });

  it("counts steps recording more than the run, and run cost on no step", () => {
    const base = { charges: [paid("s1", "a", "m1", 40n)], steps: [step("s1", "a", "0.00004")], models: [row("s1", "m1", "0.00004")] };
    expect(explain({ ...base, cost: "0.00003" }).result!.causes).toMatchObject({ status: "unexplained", unexplainedMicroUsd: "10", modelStatus: "differs" });
    expect(explain({ ...base, cost: "0.00005" }).result).toMatchObject({ outside: 10n, causes: { status: "unexplained", unexplainedMicroUsd: "10", modelStatus: "differs" } });
    expect(explain({ ...base, cost: "0.00005", entries: [tool(undefined, 10)] }).result!.causes).toMatchObject({ status: "expected", toolMicroUsd: "10" });
  });
});
