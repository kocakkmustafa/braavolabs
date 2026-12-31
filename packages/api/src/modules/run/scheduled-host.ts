import { createHash } from "node:crypto";
import { computerLocation, scoped } from "./execution-assignment";
import { notChecked } from "./executor-contract";
import { executorContractEnabled } from "./executor-dispatch";

// BRA-515 OTO-06. Read projection for GET /api/v1/runs/:id (any run,
// scheduled runs included) once the MOB-04 executor contract is on. It only
// reads what the contract wrote; it never claims, dispatches or settles.
// A computer is reported only while the live assignment was claimed through
// the signed contract by an enrolled, non-revoked executor credential of the
// same tenant and user. An offline, ended, revoked or unverified executor and
// an unsettled effect are never shown as success. See scheduled-host.md.
type Actor = { tenantId: string; userId: string };
type Step = { id: string; status: string; startedAt: Date | null; output?: unknown };
type Snapshot = { id: string; status: string; steps: Step[] };
type Session = { sessionId: string; revision: number; closed: boolean } | null | undefined;

export type ExecutorState = "online" | "offline" | "revoked" | "unverified" | "none";
export type EffectStatus = "unknown" | "succeeded" | "failed";

export const scheduledHostEnabled = () => executorContractEnabled();

// Same audit reference executor-dispatch.ts writes for a signed claim.
const claimRef = (assignmentId: string) =>
  createHash("sha256").update("braavo.audit.executor.v1:" + assignmentId).digest("hex");

const unknown = (executorState: ExecutorState) => ({ executionHost: "unknown", executorState });

// Host of the one running step attempt. Fails closed to "unknown".
export async function verifiedHost(actor: Actor, run: Snapshot, session: Session) {
  if (!scheduledHostEnabled()) return null;
  const active = run.steps.filter(s => s.status === "RUNNING");
  const step = active.length === 1 ? active[0] : undefined;
  // No work session (scheduled runs, or session read off): nothing can be claimed.
  if (run.status !== "RUNNING" || !step?.startedAt || !session) return unknown("none");
  const attempt = step.startedAt;
  // Location first, credential second: a revocation that commits in between
  // ends the assignment and revokes the key, so the second read fails closed.
  const location = await computerLocation(actor, run, session);
  try {
    const state = await scoped(actor.tenantId, async (tx): Promise<ExecutorState> => {
      const a = await tx.executionAssignment.findFirst({
        where: { tenantId: actor.tenantId, userId: actor.userId, runId: run.id, stepId: step.id, attempt },
        select: { id: true, computerId: true, ended: true, expiresAt: true },
      });
      if (!a) return "none";
      const key = await tx.executorCredential.findFirst({
        where: { computerId: a.computerId, tenantId: actor.tenantId, userId: actor.userId },
        select: { revokedAt: true },
      });
      if (key?.revokedAt) return "revoked";
      // No credential, or an assignment not made by a signed claim (the bare
      // reserveComputer path), is not a verified executor.
      const signed = key && await tx.activityLog.findFirst({
        where: { tenantId: actor.tenantId, actor: actor.userId, action: "executor.claim", resource: "executor",
          resourceId: claimRef(a.id) },
        select: { id: true },
      });
      if (!signed) return "unverified";
      return location && !a.ended && a.expiresAt.getTime() > Date.now() ? "online" : "offline";
    });
    if (state === "online" && location) return { ...location, executorState: state };
    return unknown(state);
  } catch {
    return unknown("unverified");
  }
}

// Settlement of every dispatched effect of the run, tenant scoped, without
// computer identity. Covers computer effects only: server-only steps have
// none. successVerified is true only when the run is COMPLETED, no effect of
// the run is unknown, and every step with an effect has a succeeded effect
// for its current attempt and no step says that its effect was only sent
// (`notChecked`). Omitted (null) when no effect was ever dispatched.
export async function executorSettlement(actor: Pick<Actor, "tenantId">, run: Snapshot) {
  if (!scheduledHostEnabled()) return null;
  try {
    const effects = await scoped(actor.tenantId, tx => tx.executionEffect.findMany({
      where: { tenantId: actor.tenantId, assignment: { tenantId: actor.tenantId, runId: run.id } },
      select: { id: true, settledAt: true, outcome: true, resultHash: true, assignment: { select: { stepId: true, attempt: true } } },
    }));
    if (!effects.length) return null;
    // A later attempt that found the effect already done takes that result over (executor-worker.ts, `adopted`)
    // and names it in the step's output; it never runs it a second time.
    const onlySent = run.steps.some(s => (s.output as { executor?: { reaction?: unknown } } | null | undefined)?.executor?.reaction === notChecked.reaction);
    const adopted = new Set(run.steps.flatMap(s => {
      const id = s.status === "COMPLETED" ? (s.output as { executor?: { effectId?: unknown } } | null | undefined)?.executor?.effectId : undefined;
      return effects.some(e => e.id === id && e.assignment.stepId === s.id && e.settledAt && e.resultHash && e.outcome === "succeeded") ? [s.id] : [];
    }));
    const steps = effects.map(e => ({
      stepId: e.assignment.stepId,
      attempt: e.assignment.attempt.toISOString(),
      status: (e.settledAt && e.resultHash && (e.outcome === "succeeded" || e.outcome === "failed")
        ? e.outcome : "unknown") as EffectStatus,
    })).sort((x, y) => x.stepId < y.stepId ? -1 : x.stepId > y.stepId ? 1 : x.attempt < y.attempt ? -1 : x.attempt > y.attempt ? 1 : 0);
    const current = new Map(run.steps.map(s => [s.id, s.startedAt?.toISOString()]));
    const stepIds = new Set(steps.map(s => s.stepId));
    const successVerified = run.status === "COMPLETED" && !onlySent && !steps.some(s => s.status === "unknown") &&
      [...stepIds].every(id => adopted.has(id) || steps.some(s => s.stepId === id && s.attempt === current.get(id) && s.status === "succeeded"));
    return { executorSettlement: { steps, successVerified } };
  } catch {
    // Unreadable settlement is unknown, never success.
    return { executorSettlement: { steps: [], successVerified: false } };
  }
}
