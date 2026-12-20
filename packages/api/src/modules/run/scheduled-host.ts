import { computerLocation, scoped } from "./execution-assignment";
import { executorContractEnabled } from "./executor-dispatch";

// BRA-515 OTO-06. Read projection for GET /api/v1/runs/:id (any run,
// scheduled runs included) once the MOB-04 executor contract is on. It only
// reads what the contract wrote; it never claims, dispatches or settles.
// A computer is reported only while the live assignment belongs to an
// enrolled, non-revoked executor credential of the same tenant and user.
// An offline, ended or revoked executor and an unsettled effect are never
// shown as success. See scheduled-host.md.
type Actor = { tenantId: string; userId: string };
type Snapshot = { id: string; status: string; steps: { id: string; status: string; startedAt: Date | null }[] };
type Session = { sessionId: string; revision: number; closed: boolean } | null | undefined;

export type ExecutorState = "online" | "offline" | "revoked" | "unverified" | "none";
export type EffectStatus = "unknown" | "succeeded" | "failed";

export const scheduledHostEnabled = () => executorContractEnabled();

// Host of the one running step attempt. Fails closed to "unknown".
export async function verifiedHost(actor: Actor, run: Snapshot, session: Session) {
  if (!scheduledHostEnabled()) return null;
  const active = run.steps.filter(s => s.status === "RUNNING");
  const step = active.length === 1 ? active[0] : undefined;
  if (run.status !== "RUNNING" || !step?.startedAt) return { executionHost: "unknown", executorState: "none" as ExecutorState };
  const attempt = step.startedAt;
  // Location first, credential second: a revocation that commits in between
  // ends the assignment and revokes the key, so the second read fails closed.
  const location = await computerLocation(actor, run, session);
  try {
    const state = await scoped(actor.tenantId, async tx => {
      const a = await tx.executionAssignment.findFirst({
        where: { tenantId: actor.tenantId, userId: actor.userId, runId: run.id, stepId: step.id, attempt },
        select: { computerId: true },
      });
      if (!a) return "none" as const;
      const key = await tx.executorCredential.findFirst({
        where: { computerId: a.computerId, tenantId: actor.tenantId, userId: actor.userId },
        select: { revokedAt: true },
      });
      // An assignment without an enrolled key is not a verified executor.
      if (!key) return "unverified" as const;
      if (key.revokedAt) return "revoked" as const;
      return location ? "online" as const : "offline" as const;
    });
    if (state === "online" && location) return { ...location, executorState: state };
    return { executionHost: "unknown", executorState: state };
  } catch {
    return { executionHost: "unknown", executorState: "none" as ExecutorState };
  }
}

// Settlement of every dispatched effect of the run, tenant scoped, without
// computer identity. successVerified is true only when every step's latest
// effect settled "succeeded" and no effect of the run is still unknown.
// Omitted (null) when no effect was ever dispatched for the run.
export async function executorSettlement(actor: Pick<Actor, "tenantId">, runId: string) {
  if (!scheduledHostEnabled()) return null;
  try {
    const effects = await scoped(actor.tenantId, tx => tx.executionEffect.findMany({
      where: { tenantId: actor.tenantId, assignment: { tenantId: actor.tenantId, runId } },
      select: { settledAt: true, outcome: true, resultHash: true, assignment: { select: { stepId: true, attempt: true } } },
    }));
    if (!effects.length) return null;
    const steps = effects.map(e => ({
      stepId: e.assignment.stepId,
      attempt: e.assignment.attempt.toISOString(),
      status: (e.settledAt && e.resultHash && (e.outcome === "succeeded" || e.outcome === "failed")
        ? e.outcome : "unknown") as EffectStatus,
    })).sort((x, y) => x.stepId < y.stepId ? -1 : x.stepId > y.stepId ? 1 : x.attempt < y.attempt ? -1 : x.attempt > y.attempt ? 1 : 0);
    const latest = new Map<string, EffectStatus>();
    for (const s of steps) latest.set(s.stepId, s.status);
    const successVerified = !steps.some(s => s.status === "unknown") &&
      [...latest.values()].every(s => s === "succeeded");
    return { executorSettlement: { steps, successVerified } };
  } catch {
    // Unreadable settlement is unknown, never success.
    return { executorSettlement: { steps: [], successVerified: false } };
  }
}
