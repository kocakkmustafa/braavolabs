import { readWorkSession } from "../../lib/work-session";
import type { Actor, AttemptBinding } from "./executor-contract";
import { dispatchEffect, executorContractEnabled, readSettlement } from "./executor-dispatch";
import { scoped } from "./execution-assignment";

// BRA-428 G21 worker side. A pipeline step whose definition says
// `config.executionHost: "computer"` never runs on the server: the worker
// waits for the owner's enrolled computer to claim and acknowledge this exact
// attempt, dispatches the one effect through dispatchEffect and waits for the
// computer's signed settlement. Nothing here grants spend, approval or review
// authority. OFF unless EXECUTOR_CONTRACT and its prerequisites are on.

type StepConfig = { config?: Record<string, unknown> } | null | undefined;
export const isComputerStep = (def: StepConfig) => def?.config?.executionHost === "computer";

export type ComputerOutcome =
  | { status: "succeeded" | "failed"; effectId: string; effectHash: string; resultHash: string; computerId: string }
  // Dispatched, never settled in time (or abandoned by the owner): the effect
  // may have happened. Never success, never permission to dispatch again.
  | { status: "unknown"; effectId: string; effectHash: string; computerId: string }
  // Nothing was dispatched: no computer claimed and acknowledged in time.
  | { status: "unclaimed" | "disabled" }
  // The attempt is no longer this worker's (run stopped, step replaced).
  | { status: "lost"; effectId?: string };

const bounded = (name: string, fallback: number, max: number) => {
  const v = Number(process.env[name]);
  return Number.isInteger(v) && v > 0 && v <= max ? v : fallback;
};
export const waits = () => ({
  claimMs: bounded("EXECUTOR_CLAIM_WAIT_MS", 120_000, 3_600_000),
  settleMs: bounded("EXECUTOR_SETTLE_WAIT_MS", 600_000, 86_400_000),
  pollMs: bounded("EXECUTOR_POLL_MS", 1_000, 60_000),
});

type Target = Actor & { runId: string; stepId: string; attempt: Date };
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// The step row is still this worker's claim and still running.
async function stillOwned(t: Target) {
  return Boolean(await scoped(t.tenantId, tx => tx.runStep.findFirst({ where: { id: t.stepId, runId: t.runId,
    status: "RUNNING", startedAt: t.attempt, run: { tenantId: t.tenantId, ownerUserId: t.userId, status: "RUNNING" } },
  select: { id: true } })));
}

// An acknowledged live assignment of exactly this attempt, if any.
async function acknowledged(t: Target) {
  return scoped(t.tenantId, tx => tx.executionAssignment.findFirst({ where: {
    tenantId: t.tenantId, userId: t.userId, runId: t.runId, stepId: t.stepId, attempt: t.attempt,
    ended: false, sequence: { gt: 0 },
  }, select: { id: true } }));
}

export async function runStepOnComputer(t: Target, opts = waits(), wait: (ms: number) => Promise<void> = sleep):
Promise<ComputerOutcome> {
  if (!executorContractEnabled()) return { status: "disabled" };
  const claimBy = Date.now() + opts.claimMs;
  let effect: { effectId: string; effectHash: string; computerId: string } | null = null;
  while (!effect) {
    if (!await stillOwned(t)) return { status: "lost" };
    const a = await acknowledged(t);
    if (a) {
      const d = await dispatchEffect(t, a.id);
      if (d) effect = { effectId: d.effectId, effectHash: d.effectHash, computerId: d.computerId };
    }
    if (!effect) {
      if (Date.now() >= claimBy) return { status: "unclaimed" };
      await wait(opts.pollMs);
    }
  }
  const settleBy = Date.now() + opts.settleMs;
  for (;;) {
    const r = await readSettlement(t, effect.effectId);
    if (r?.status === "settled") {
      return { status: r.outcome, effectId: r.effectId, effectHash: r.effectHash, resultHash: r.resultHash,
        computerId: r.computerId };
    }
    if (r?.status === "abandoned") return { status: "unknown", ...effect };
    // A late settlement still lands on the effect; this attempt stops waiting.
    if (!await stillOwned(t)) return { status: "lost", effectId: effect.effectId };
    if (Date.now() >= settleBy) return { status: "unknown", ...effect };
    await wait(opts.pollMs);
  }
}

// Work a computer can claim: the owner's running steps configured for a
// computer, with the exact attempt binding the computer must sign. Every
// value comes from server state. Unclaimed attempts only.
export async function computerOffers(actor: Actor, runId?: string): Promise<Omit<AttemptBinding, "tenantId" | "userId">[]> {
  if (!executorContractEnabled()) return [];
  const runs = await scoped(actor.tenantId, tx => tx.run.findMany({ where: { tenantId: actor.tenantId, ownerUserId: actor.userId, status: "RUNNING",
    completedAt: null, ...(runId ? { id: runId } : {}) },
  select: { id: true, pipeline: { select: { steps: true } },
    steps: { where: { status: "RUNNING", completedAt: null },
      select: { id: true, stepIndex: true, name: true, startedAt: true } } },
  orderBy: { createdAt: "asc" }, take: 20 }));
  const out: Omit<AttemptBinding, "tenantId" | "userId">[] = [];
  for (const run of runs) {
    const defs = Array.isArray(run.pipeline?.steps)
      ? (run.pipeline.steps as { name?: string; order?: number; config?: Record<string, unknown> }[])
        .map((s, idx) => ({ ...s, order: s?.order ?? idx })).sort((x, y) => x.order - y.order)
      : [];
    for (const step of run.steps) {
      // Same order the runner executes in; the stored step name must match too.
      const def = defs[step.stepIndex];
      if (!step.startedAt || !isComputerStep(def) || def.name !== step.name) continue;
      const binding = await scoped(actor.tenantId, async tx => {
        const session = await readWorkSession(tx, actor, run.id);
        if (!session || session.closed) return null;
        const taken = await tx.executionAssignment.findFirst({ where: { tenantId: actor.tenantId, stepId: step.id,
          attempt: step.startedAt! }, select: { id: true } });
        return taken ? null : { runId: run.id, stepId: step.id, attempt: step.startedAt!, sessionId: session.sessionId,
          revision: session.revision };
      });
      if (binding) out.push(binding);
    }
  }
  return out;
}
