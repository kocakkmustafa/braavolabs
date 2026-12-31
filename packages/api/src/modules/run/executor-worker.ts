import { readWorkSession } from "../../lib/work-session";
import type { Actor, AttemptBinding } from "./executor-contract";
import {
  dispatchEffect, executorContractEnabled, readDispatch, readSettlement, runRefused,
  stepPrior, takeBackEffect, withoutSeat,
} from "./executor-dispatch";
import { scoped } from "./execution-assignment";
import { executionGrantsRequired, onlySent, resultBound } from "./execution-gate";
import { isProposal, liveProposal } from "./proposal-run";
import { lookSchema, sightSchema } from "./look-input";
import { effectInputRefused, effectInputSchema } from "./effect-input";

// BRA-428 G21 worker side. A pipeline step whose definition says
// `config.executionHost: "computer"` never runs on the server: the worker
// waits for the owner's enrolled computer to claim and acknowledge this exact
// attempt, dispatches the one effect through dispatchEffect and waits for the
// computer's signed settlement. Nothing here grants spend, approval or review
// authority. OFF unless EXECUTOR_CONTRACT and its prerequisites are on.

type StepConfig = { config?: Record<string, unknown> } | null | undefined;
export const isComputerStep = (def: StepConfig) => def?.config?.executionHost === "computer";

export type ComputerOutcome =
  | { status: "succeeded" | "failed"; effectId: string; effectHash: string; resultHash: string; computerId: string;
      adopted?: boolean; /** Carried out, but nobody saw what the app did with it (`onlySent`). */ onlySent?: true }
  // Dispatched, never settled in time (or abandoned by the owner): the effect
  // may have happened. Never success, never permission to dispatch again.
  | { status: "unknown"; effectId: string; effectHash: string; computerId: string; /** Released by the owner: the step may be tried again. */ abandoned?: true }
  // Nothing was dispatched: no computer claimed and acknowledged in time.
  | { status: "unclaimed" | "disabled" }
  // Nothing was dispatched: a supervised effect not in the current form (BIL-02).
  | { status: "invalid" }
  // Nothing was dispatched: an effect of this run is still unknown.
  | { status: "blocked" }
  // Nothing reached the computer: the run began by itself and its owner has no seat (EK4-04).
  | { status: "no_seat" }
  // The run was not RUNNING when the attempt began (for example a rerun of a finished run).
  | { status: "not_running" }
  // The run left RUNNING (pause, cancel) while the step row is still this attempt.
  | { status: "interrupted"; effectId?: string }
  // The attempt is no longer this worker's (step replaced or finished).
  | { status: "lost"; effectId?: string }
  // MOB-04 b: settled, but no consumed execution grant binds this effect
  // (EXECUTION_GRANTS on). The result is not believed; never success.
  | { status: "unbound"; effectId: string; effectHash: string; computerId: string };

const bounded = (name: string, fallback: number, max: number) => {
  const v = Number(process.env[name]);
  return Number.isInteger(v) && v > 0 && v <= max ? v : fallback;
};
export const waits = () => ({
  claimMs: bounded("EXECUTOR_CLAIM_WAIT_MS", 120_000, 240_000),
  settleMs: bounded("EXECUTOR_SETTLE_WAIT_MS", 600_000, 600_000),
  pollMs: bounded("EXECUTOR_POLL_MS", 1_000, 10_000),
});

type Target = Actor & { runId: string; stepId: string; attempt: Date };
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// "owned": the step row is still this attempt and the run is RUNNING;
// "interrupted": still this attempt but the run left RUNNING; else "lost".
async function ownership(t: Target): Promise<"owned" | "interrupted" | "lost"> {
  const row = await scoped(t.tenantId, tx => tx.runStep.findFirst({ where: { id: t.stepId, runId: t.runId,
    status: "RUNNING", startedAt: t.attempt, run: { tenantId: t.tenantId, ownerUserId: t.userId } },
  select: { run: { select: { status: true } } } }));
  if (!row) return "lost";
  return row.run.status === "RUNNING" ? "owned" : "interrupted";
}

// An acknowledged live assignment of exactly this attempt, if any.
async function acknowledged(t: Target) {
  return scoped(t.tenantId, tx => tx.executionAssignment.findFirst({ where: {
    tenantId: t.tenantId, userId: t.userId, runId: t.runId, stepId: t.stepId, attempt: t.attempt,
    ended: false, sequence: { gt: 0 },
  }, select: { id: true } }));
}

// dispatchEffect refuses such an input too; asked here, the step fails at once
// with its real reason instead of waiting for a computer.
async function inputRefused(t: Target) {
  const row = await scoped(t.tenantId, tx => tx.runStep.findFirst({ where: { id: t.stepId, runId: t.runId,
    run: { tenantId: t.tenantId } }, select: { input: true } }));
  return effectInputRefused(row?.input);
}

// A transient database error while waiting is retried until the deadline;
// it never turns an unknown effect into a plain step failure.
async function attempt<T>(f: () => Promise<T>): Promise<T | undefined> {
  try { return await f(); } catch { return undefined; }
}

const sentOnly = async (t: Target, effectId: string) => await onlySent(t, effectId) ? { onlySent: true as const } : {};

// `stopped` throws once a global Stop or an agent lock covers the run (ONY-05).
// It is asked only while nothing is dispatched: what a computer already holds
// is waited for and recorded.
export async function runStepOnComputer(t: Target, opts = waits(), wait: (ms: number) => Promise<void> = sleep,
  stopped?: () => Promise<void>): Promise<ComputerOutcome> {
  if (!executorContractEnabled()) return { status: "disabled" };
  const claimBy = Date.now() + opts.claimMs;
  let effect: { effectId: string; effectHash: string; computerId: string } | null = null;
  let assignmentId = "";
  let blocked = false;
  let first = true;
  while (!effect) {
    const own = await attempt(() => ownership(t));
    if (own === "lost") return { status: "lost" };
    if (own === "interrupted") return { status: first ? "not_running" : "interrupted" };
    first = false;
    await stopped?.();
    if (own && await attempt(() => inputRefused(t))) return { status: "invalid" };
    const prior = own ? await attempt(() => stepPrior(t, t.runId, t.stepId)) : undefined;
    // An earlier attempt of this step already succeeded (perhaps late): adopt
    // that settled effect; it is never run again.
    // MOB-04 b: with grants required, a result counts only under a consumed
    // grant bound to the same effect; a read error is retried until the deadline.
    const bound = prior?.succeeded && executionGrantsRequired() ? await resultBound(t, prior.succeeded.effectId) : true;
    if (prior?.succeeded && bound === false) {
      const p = prior.succeeded;
      return { status: "unbound", effectId: p.effectId, effectHash: p.effectHash, computerId: p.computerId };
    }
    if (prior?.succeeded && bound) {
      const p = prior.succeeded;
      return { status: "succeeded", adopted: true, effectId: p.effectId, effectHash: p.effectHash,
        resultHash: p.resultHash, computerId: p.computerId, ...await sentOnly(t, p.effectId) };
    }
    // Not while an earlier effect is unknown: that is what a person has to look at first.
    if (prior && !prior.unknown && await attempt(() => withoutSeat(t, t.runId))) return { status: "no_seat" };
    blocked = prior?.unknown ?? blocked;
    const a = prior && !prior.unknown ? await attempt(() => acknowledged(t)) : undefined;
    if (a) {
      // A lost dispatch reply is recovered by reading back, never by dispatching again.
      const d = await attempt(() => dispatchEffect(t, a.id)) ?? await attempt(() => readDispatch(t, a.id));
      if (d && "effectId" in d && d.assignmentId === a.id) {
        effect = { effectId: d.effectId, effectHash: d.effectHash, computerId: d.computerId };
        assignmentId = d.assignmentId;
      }
    }
    if (!effect) {
      if (Date.now() >= claimBy) return { status: blocked ? "blocked" : "unclaimed" };
      await wait(opts.pollMs);
    }
  }
  const settleBy = Date.now() + opts.settleMs;
  for (;;) {
    const r = await attempt(() => readSettlement(t, effect.effectId));
    const bound = r?.status === "settled" && executionGrantsRequired() ? await resultBound(t, r.effectId) : true;
    if (r?.status === "settled" && bound === false) return { status: "unbound", ...effect };
    if (r?.status === "settled" && bound) {
      return { status: r.outcome, effectId: r.effectId, effectHash: r.effectHash, resultHash: r.resultHash,
        computerId: r.computerId, ...(r.outcome === "succeeded" ? await sentOnly(t, r.effectId) : {}) };
    }
    if (r?.status === "abandoned") return { status: "unknown", ...effect, abandoned: true };
    // A late settlement still lands on the effect; this attempt stops waiting.
    const own = await attempt(() => ownership(t));
    if (own === "lost" || own === "interrupted") return { status: own, effectId: effect.effectId };
    // The seat went after the dispatch. What the computer already has is waited for; the rest is taken back and said at
    // once. An action an agent asked for is closed by its own end instead (computer-proposal.ts).
    if (own && !isProposal(t.runId) && await attempt(() => withoutSeat(t, t.runId)) &&
        await attempt(() => takeBackEffect(t, effect.effectId, assignmentId))) {
      await attempt(async () => (await import("./computer-proposal")).closeAnchors(t));
      return { status: "no_seat" };
    }
    if (Date.now() >= settleBy) return { status: "unknown", ...effect };
    await wait(opts.pollMs);
  }
}

// Work a computer can claim: the owner's running steps configured for a
// computer, with the exact attempt binding the computer must sign. Every
// value comes from server state. Unclaimed attempts only. `about` is what the
// owner reads before starting the step (BIL-02): names, and for a supervised
// effect the app and the operation, never the text or the point. It is not
// signed and binds nothing.
export type Offer = Omit<AttemptBinding, "tenantId" | "userId"> & {
  // op "look": an agent asked for a click, and the computer takes its picture first (POST .../click); no effect
  // follows that step. A desktop from before it shows it as a step it cannot carry out.
  about: { task: string; step: string; effect: { app: string; op: string } | null;
    /** op "picture" and "open" (docs/computer-look.md): who asks, so that one yes covers one attempt; the named window; for a picture its number and who gets it. */
    look?: { runId: string; attempt: string; window: string | null; number?: number; provider?: string } } };
export async function computerOffers(actor: Actor, runId?: string, looks = false): Promise<Offer[]> {
  if (!executorContractEnabled()) return [];
  const runs = await scoped(actor.tenantId, tx => tx.run.findMany({ where: { tenantId: actor.tenantId, ownerUserId: actor.userId, status: "RUNNING",
    completedAt: null, ...(runId ? { id: runId } : {}) },
  select: { id: true, pipeline: { select: { name: true, steps: true } },
    steps: { where: { status: "RUNNING", completedAt: null },
      select: { id: true, stepIndex: true, name: true, startedAt: true, input: true } } },
  orderBy: { createdAt: "desc" }, take: 20 }));
  const out: Offer[] = [];
  for (const run of runs) {
    if (run.steps.length && await runRefused(actor, run.id)) continue;
    const defs = Array.isArray(run.pipeline?.steps)
      ? (run.pipeline.steps as { name?: string; order?: number; config?: Record<string, unknown> }[])
        .map((s, idx) => ({ ...s, order: s?.order ?? idx })).sort((x, y) => x.order - y.order)
      : [];
    for (const step of run.steps) {
      // Same order the runner executes in; the stored step name must match too.
      // BIL-02: an action an agent asked for is written by the server, not in the pipeline.
      const def = defs[step.stepIndex];
      if (!step.startedAt || (!isProposal(run.id) && (!isComputerStep(def) || def.name !== step.name ||
          defs.filter(d => d.name === step.name).length !== 1))) continue;
      const binding = await scoped(actor.tenantId, async tx => {
        const session = await readWorkSession(tx, actor, run.id);
        const proposal = session && !session.closed ? await liveProposal(tx, actor, run.id) : null;
        if (!session || !proposal) return null;
        const taken = await tx.executionAssignment.findFirst({ where: { tenantId: actor.tenantId, stepId: step.id,
          attempt: step.startedAt! }, select: { id: true } }) ?? await tx.executionEffect.findFirst({ where: {
          tenantId: actor.tenantId, settledAt: null, assignment: { tenantId: actor.tenantId, runId: run.id,
            step: { runId: run.id, name: step.name } } },
          select: { id: true } });
        return taken ? null : { runId: run.id, stepId: step.id, attempt: step.startedAt!, sessionId: session.sessionId,
          revision: session.revision, marker: proposal === "other" ? null : proposal };
      });
      if (!binding) continue;
      const { marker, ...signed } = binding;
      if (marker?.sight) {
        const sight = sightSchema.safeParse(step.input);
        // A client that did not ask for them cannot read a list with them.
        if (!looks || !sight.success) continue;
        const { app, kind: _kind, ...more } = sight.data;
        out.push({ ...signed, about: { task: run.pipeline?.name ?? "", step: step.name, effect: { app, op: marker.sight },
          look: { runId: marker.parentRunId, attempt: new Date(marker.parentAttemptMs).toISOString(), window: marker.window, ...more } } });
        continue;
      }
      const effect = effectInputSchema.safeParse(step.input);
      const look = isProposal(run.id) ? lookSchema.safeParse(step.input) : null;
      out.push({ ...signed, about: { task: run.pipeline?.name ?? "", step: step.name,
        effect: effect.success ? { app: effect.data.app, op: effect.data.op } : look?.success ? { app: look.data.app, op: "look" } : null } });
    }
  }
  return out;
}
