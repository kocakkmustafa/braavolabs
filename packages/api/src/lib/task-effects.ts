import { lockExecution, personRetried } from "../modules/external/person-retry";
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { canonicalize } from "../modules/approval/exact-action";
import { tenantTx } from "./db";
import { toolScope } from "./run-loop-store";
import { mayWork, type RerunStand } from "../modules/run/rerun-stand";

type Scope = { tenantId: string; companyId: string; runId: string; runStepId: string; claimStartedAt?: Date; hierarchical?: string; rerun?: RerunStand };

/** The step may not act now. `waiting`: its run only waits (a pause, an approval). */
export class TaskUnavailable extends Error {
  constructor(readonly waiting: boolean) { super("Task unavailable"); }
}

// A retry can replace the step row, provider call id and approval. Only the
// logical step and scoped action survive. Never persist arguments or outputs.
export async function claimEffect(scope: Scope, tool: string, input: unknown) {
  const { tenantId, companyId, runId, runStepId, claimStartedAt } = scope;
  const where = await toolScope(tenantId, () => tenantTx(async tx => {
    const [step] = await tx.$queryRaw<{ step_index: number; status: string; completed_at: Date | null }[]>`
      SELECT s.step_index, r.status::text AS status, r.completed_at FROM run_steps s JOIN runs r ON r.id = s.run_id
      JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
      WHERE s.id = ${runStepId} AND r.id = ${runId} AND c.id = ${companyId}
        AND c.tenant_id = ${tenantId} AND c.status = 'ACTIVE'
        AND s.status = 'RUNNING'
        AND (${claimStartedAt ?? null}::timestamptz IS NULL OR
             s.started_at = (${claimStartedAt ?? null}::timestamptz AT TIME ZONE 'UTC'))
      FOR UPDATE OF r,s FOR SHARE OF p,c`;
    if (!step) throw new TaskUnavailable(false);
    if (!mayWork(scope.rerun, { status: step.status, completedAt: step.completed_at })) {
      throw new TaskUnavailable(step.status === "PAUSED" || step.status === "WAITING_APPROVAL");
    }
    const effectKey = scope.hierarchical ? runEffectKey(tool, input) : stepEffectKey(step.step_index, tool, input);
    const key = { tenantId, runId, effectKey };
    const inserted = await tx.taskEffect.createMany({ data: [key], skipDuplicates: true });
    if (inserted.count === 1) return key;
    const prior = await tx.taskEffect.findFirstOrThrow({ where: key });
    return prior.completed ? "completed" : "unknown";
  }));
  if (typeof where === "string") return where;
  // Separate commit. A lost response or failed acknowledgement leaves the
  // original claim in place and cannot authorize another external action.
  return {
    acknowledge: () => toolScope(tenantId, () => tenantTx(tx =>
      tx.taskEffect.updateMany({ where, data: { completed: true } }))),
    release: () => releaseEffect(where),
  };
}

/** Only for a call that certainly sent nothing (SW-5): the same action may be asked for again. Binds the tenant itself. */
export async function releaseEffect(key: { tenantId: string; runId: string; effectKey: string }) {
  const gone = await toolScope(key.tenantId, () => tenantTx(tx => tx.taskEffect.deleteMany({ where: { ...key, completed: false } })));
  if (gone.count !== 1) throw new Error("Task mark not found");
}

// A new approval or delegated step is not a fresh external intention.
export function runEffectKey(tool: string, input: unknown) {
  return createHash("sha256").update(canonicalize(["run", tool, input])).digest("hex");
}

/** One action of one logical step. */
export function stepEffectKey(stepIndex: number, tool: string, input: unknown) {
  return createHash("sha256").update(JSON.stringify([stepIndex, canonicalize([tool, input])])).digest("hex");
}

/**
 * Claims an external control for good, inside the transaction that spends its approval
 * (n8n-approval.ts): if that rolls back, no key is left behind.
 *
 * RETRY starts a new execution each time, so its key counts for the whole tenant, not only for this
 * run (ENT-10): a second run cannot retry an execution that another run has already retried. The
 * lock on the mirrored execution puts two runs that ask at the same moment in order.
 *
 * `acknowledge` marks the request as done; with `repeatable` it gives the key back, so that the same
 * action may be asked for again after a clear success. `release` gives it back for a request the platform
 * certainly did not take. Without either the key stays: the outcome is unknown, and a fresh approval does
 * not send the same action a second time in this run.
 */
export async function claimControlIn(tx: Prisma.TransactionClient, tenantId: string, runId: string,
  input: { connectionId: string; action: string; targetId: string }, repeatable = false) {
  const key = { tenantId, runId, effectKey: runEffectKey("external_control", input) };
  const run = await tx.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { id: true } });
  if (!run) throw new Error("Control unavailable");
  if (input.action === "RETRY") {
    if (!await lockExecution(tx, tenantId, input.connectionId, input.targetId)) throw new Error("Control unavailable");
    if (await tx.taskEffect.findFirst({ where: { tenantId, effectKey: key.effectKey }, select: { runId: true } }) ||
        (await personRetried(tx, tenantId, input.connectionId, [input.targetId])).size) throw new Error(REPEATED);
  }
  const inserted = await tx.taskEffect.createMany({ data: [key], skipDuplicates: true });
  if (!inserted.count) throw new Error(REPEATED);
  const release = () => tenantTx(inner => inner.taskEffect.deleteMany({ where: { ...key, completed: false } }));
  return {
    acknowledge: repeatable ? release
      : () => tenantTx(inner => inner.taskEffect.updateMany({ where: key, data: { completed: true } })),
    release,
  };
}
const REPEATED = "Control already requested. Check external state before retrying.";
