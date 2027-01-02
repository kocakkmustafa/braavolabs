import type { Prisma } from "@prisma/client";
import { RESUME_MAX_AGE_MS } from "./sweep-batch";
import { prisma, tenantTx } from "../../lib/db";
import { wakeAfterClose } from "../../lib/lock-wake";
import { publishRunEvent } from "../../lib/runEvents";
import { hasGate, isPermissionQuestion } from "../approval/open-gate";
import { approvalsWait } from "../approval/wait-switch";
import { closeOpenApprovals, type ClosedApproval } from "../governance/scope-stop";
import { recoverCrashedRun, type CrashRecoveryOutcome } from "./crash-recovery";
import { isJobStateDualWriteEnabled, transitionRun, type TransitionOptions, type TransitionOutcome } from "./transition";

/**
 * The open approvals of a run that ends by itself (a failed step, the time limit, a limit of cost or steps, a refusal, a crash)
 * end in the same transaction: nobody is asked about work that is over, and a later yes finds nothing to start.
 *
 * LOCK ORDER as on every decision path: the approvals first (`lockOpenCards`), then the run. The rows are only written once the
 * run has really ended, so an end that is refused leaves them as they are.
 */
type Tx = Prisma.TransactionClient;
type End = "FAILED" | "COMPLETED";

/** Holds the undecided approvals of the run against a decision until this transaction is over. Call before the run is locked. */
export async function lockOpenCards(tx: Tx, tenantId: string, runId: string): Promise<void> {
  await tx.$queryRaw`
    SELECT a.id FROM approvals a JOIN runs r ON r.id = a.run_id
    JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
    WHERE a.run_id = ${runId} AND c.tenant_id = ${tenantId} AND a.status = 'PENDING'
    ORDER BY a.id FOR UPDATE OF a`;
}

/**
 * Closes them after the run was written. Two kinds stay: a site question says nothing about the run (open-gate.ts), and the offer
 * to go on with another provider is about a run that FAILED; only a good end takes that one with it. True when it closed one:
 * the caller then calls `wakeAfterClose` after the commit (lib/lock-wake.ts).
 */
export async function closeCardsOf(tx: Tx, tenantId: string, runId: string, end: End): Promise<boolean> {
  const keep = (a: ClosedApproval) => isPermissionQuestion(a) || (end === "FAILED" && a.type === "HANDOFF");
  const closed = await closeOpenApprovals(tx, tenantId, runId, keep);
  for (const a of closed) {
    await tx.activityLog.create({ data: { tenantId, actor: "system", action: "approval.closed_by_end", resource: "approval", resourceId: a.id,
      details: { runId, closedBy: "system:run_ended", end } } });
  }
  return closed.length > 0;
}

/**
 * The end of a run, with its approvals. A good end waits for an approval that is still open, whether the run is parked for it or
 * was already sent on by another one: the run stays (or becomes) WAITING_APPROVAL, and the job that follows the decision restores
 * the finished steps and ends it. A run that already FAILED is not brought back for one.
 */
export async function endWithCards(tx: Tx, runId: string, to: End, opts: TransitionOptions):
  Promise<TransitionOutcome & { cardsClosed?: true }> {
  const { tenantId } = opts;
  await lockOpenCards(tx, tenantId, runId);
  if (to === "COMPLETED") {
    const live = await tx.run.findFirst({
      where: { id: runId, status: { in: ["RUNNING", "PAUSED", "WAITING_APPROVAL"] }, pipeline: { company: { tenantId } } }, select: { status: true },
    });
    if (live && await hasGate(tx, { runId, status: "PENDING", type: { not: "HANDOFF" }, run: { pipeline: { company: { tenantId } } } })) {
      const parked = live.status !== "RUNNING" ? null
        : await transitionRun(tx, runId, "NEEDS_APPROVAL", { tenantId, legacyUnchecked: true, onlyIfStatus: ["RUNNING"] });
      if (parked && !parked.ok) return parked;
      return { ok: false, reason: "illegal_transition", from: "NEEDS_APPROVAL", to };
    }
    // Signed on the phone a moment ago, and its order is not sent yet: whoever sends it also continues the run (approval/phone-control.ts).
    if (approvalsWait() && live?.status === "WAITING_APPROVAL" && await signedAndNotSent(tx, tenantId, runId)) {
      return { ok: false, reason: "illegal_transition", from: "NEEDS_APPROVAL", to };
    }
  }
  const o = await transitionRun(tx, runId, to, opts);
  if (o.ok && !o.noop && await closeCardsOf(tx, tenantId, runId, to)) return { ...o, cardsClosed: true };
  return o;
}

/** Hold the locks of the run: an order signed on the phone whose sender has still to come. */
export async function signedAndNotSent(tx: Tx, tenantId: string, runId: string): Promise<boolean> {
  // Only as long as the sweeper would still send the run on: after that nobody does, and the run may end.
  const signed = await tx.approval.findMany({ where: { runId, type: "EXTERNAL_CONTROL", status: "APPROVED", consumedAt: null,
    decidedAt: { gte: new Date(Date.now() - RESUME_MAX_AGE_MS) },
    run: { pipeline: { company: { tenantId } } } }, select: { id: true } });
  return signed.length > 0 && await tx.activityLog.count({ where: { tenantId, resource: "approval", resourceId: { in: signed.map(a => a.id) },
    AND: [{ details: { path: ["resume"], equals: "open" } }, { details: { path: ["channel"], equals: "phone" } }] } }) > 0;
}

/**
 * A run that is refused before its first step: one guarded write of its end (`count` 0: it was not there any more). The record of
 * the reason stands or falls with it: nobody sees the end without it, and a worker that stops in between leaves both for the retry.
 */
export async function refuseWithCards(tenantId: string, runId: string, reason: string, write: Prisma.RunUpdateManyArgs): Promise<{ count: number }> {
  let closed = false;
  const refused = await tenantTx(async (tx) => {
    await lockOpenCards(tx, tenantId, runId);
    const { count } = await tx.run.updateMany(write);
    if (count) {
      closed = await closeCardsOf(tx, tenantId, runId, "FAILED");
      await tx.activityLog.create({ data: { tenantId, actor: "system", action: "run.failed", resource: "run", resourceId: runId, details: { reason } } });
    }
    return { count };
  });
  if (closed) wakeAfterClose(tenantId);
  return refused;
}

/** Crash recovery of a redelivered job (crash-recovery.ts); when no retry is left the run ends here. */
export async function recoverOrEnd(runId: string, opts: { tenantId: string; maxRetries: number }): Promise<CrashRecoveryOutcome> {
  if (!isJobStateDualWriteEnabled()) return { action: "none" };
  let closed = false;
  const recovered = await tenantTx(async (tx) => {
    await lockOpenCards(tx, opts.tenantId, runId);
    const rec = await recoverCrashedRun(tx, runId, opts);
    if (rec.action === "failed") closed = await closeCardsOf(tx, opts.tenantId, runId, "FAILED");
    return rec;
  });
  if (closed) wakeAfterClose(opts.tenantId);
  return recovered;
}

/** After the commit of a good end that did not happen: whoever follows the run live is told when it waits for a person instead. */
export async function tellHeld(runId: string, tenantId: string): Promise<void> {
  const run = await prisma.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { status: true } });
  if (run?.status === "WAITING_APPROVAL") await publishRunEvent(runId, { type: "RUN_STATUS", status: run.status, reason: "waiting for approval" });
}
