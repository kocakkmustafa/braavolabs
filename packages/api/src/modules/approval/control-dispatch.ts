// What follows an approved EXTERNAL_CONTROL, once its decision is committed: the order goes to the connected
// platform once, its outcome goes to the agent, and the run gets its job. Used by the decide route (router.ts) and
// by a decision signed on the paired phone (phone-control.ts).
import type { ExternalConnection } from "@prisma/client";
import type { z } from "zod";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { AppError } from "../../middleware/error";
import { needsPinnedApproval } from "../external/adapters/types";
import { controlFailureOf, runControlAction } from "../external/control";
import { matchesN8n, spendControl, type controlReview } from "../external/n8n-approval";
import { boundTarget, companyScope } from "../external/webhook";
import { isOrderedReviewGateEnabled } from "../pipeline/ordered-review";
import { toLegacyStatus, type JobState } from "../run/job-state";
import { revertRunAfterEnqueueFailure } from "../run/resume";
import { closeResume, enqueueResume, QueueTimeoutError } from "../run/resume-job";
import { resultForAgent } from "../run/steering";

export type Review = z.infer<typeof controlReview>;
export type ControlActor = { tenantId: string; userId: string; role: string };
type Control = { id: string; runId: string; tenantId: string | null; metadata: unknown };

/** The run was working or waiting for a human, not paused, failed or finished. */
export const isActiveRun = (s: JobState) => ["RUNNING", "WAITING_APPROVAL"].includes(toLegacyStatus(s));

const metaOf = ({ metadata }: Control) =>
  metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Record<string, unknown>) : {};

/** 409 on deciding a control that nobody else decided: it expired, changed or is not this person's to approve. The code, not the text, tells the clients. */
export const controlRefused = (message: string) => new AppError(409, message, undefined, "CONTROL_REFUSED");

/** Refuses (409) a control that needs a pinned review when that review is missing or no longer true. */
export async function requirePinned(approval: Control, actor: ControlActor, companyId: string, conn: ExternalConnection, review?: Review) {
  const meta = metaOf(approval);
  if (!needsPinnedApproval(conn.platform, String(meta.action)) && !meta.n8n && !review) return;
  if (approval.tenantId !== actor.tenantId || !["ADMIN", "OWNER"].includes(actor.role) ||
      !await matchesN8n(approval, actor, companyId, conn, review)) {
    throw controlRefused(`Fresh ${conn.platform === "MAKE" ? "Make" : "n8n"} approval required`);
  }
}

/**
 * Sends one approved control (trigger / pause / resume / retry / stop) and tells the agent how it ended, as a
 * SteeringMessage(INPUT). OUTSIDE any transaction, since it does network I/O. Never throws: the run continues also
 * after a failure, the agent sees the error and decides next. `from`: the state the decision found the run in.
 */
export async function sendApprovedControl({ approval, actor, companyId, review, from }: {
  approval: Control; actor: ControlActor; companyId: string; review?: Review; from: JobState;
}): Promise<void> {
  const meta = metaOf(approval);
  const connectionId = typeof meta.connectionId === "string" ? meta.connectionId : "";
  const action = (typeof meta.action === "string" ? meta.action : "") as "TRIGGER" | "PAUSE" | "RESUME" | "RETRY" | "STOP";
  const targetId = typeof meta.targetId === "string" ? meta.targetId : "";
  let resultText: string;
  // False until the approval is spent, directly before the platform is called: a refusal up to there
  // certainly sent nothing and leaves the approval unspent.
  let attempted = false;
  let effect: Awaited<ReturnType<typeof spendControl>>["effect"];
  const settleEffect = (how: "acknowledge" | "release") =>
    effect?.[how]().catch(() => logger.warn({ runId: approval.runId, how }, "Control effect could not be settled"));
  try {
    const conn = await prisma.externalConnection.findFirst({
      where: { id: connectionId, tenantId: actor.tenantId, OR: companyScope(companyId) },
    });
    if (!conn) throw new Error("connection not found");
    // ENT-10 d: `from` is the state the decision found the run in. With JOB_STATE_DUAL_WRITE off a decision also
    // restarts a paused or failed run, so the send-time check alone would see it RUNNING. Such a control is not sent.
    if (!isActiveRun(from)) {
      throw new Error("The run was not active when this was approved");
    }
    // AJS-12: re-verify right before the credential is decrypted for the call.
    if (!boundTarget(conn, meta)) throw new Error("control target changed");
    if (!review) await requirePinned(approval, actor, companyId, conn);
    // Everything that can refuse is checked again in the spend itself (n8n-approval.ts).
    const beforeSend = async () => {
      const spent = await spendControl(approval, actor, companyId, conn, review);
      effect = spent.effect;
      attempted = true;
      return spent.permit;
    };
    const r = await runControlAction({ conn, actor: actor.userId, type: action, targetId, beforeSend });
    await settleEffect("acknowledge");
    resultText = `External control ${action} executed: ${r.detail ?? "ok"}`;
  } catch (err) {
    // A database error text can name hosts and code paths; the agent only needs to know that it was internal.
    const internal = err instanceof Error && err.name.startsWith("Prisma");
    if (internal) logger.warn({ runId: approval.runId, err: err.name }, "External control stopped by a database error");
    const reason = (internal ? "Internal error" : err instanceof Error ? err.message : String(err)).replace(/\.+$/, "");
    const failure = attempted ? controlFailureOf(err) : "NOT_REACHED";
    // Certainly not done: a fresh approval may ask for the same action again. An unknown outcome keeps the key.
    if (failure !== "UNKNOWN") await settleEffect("release");
    resultText = failure === "REFUSED"
      ? `External control ${action} failed: ${reason}`
      : failure === "NOT_REACHED"
        ? `External control ${action} was not run: ${reason}. This approval sent nothing to the platform.`
        : `External control ${action}: outcome unknown. ${reason}. It is not sent again by itself${effect ? ", and the same action is refused for the rest of this run" : ""}.`;
  }
  // The run must continue even if this message cannot be saved: without it the agent is told that the outcome is
  // unknown and that it must not repeat the call (pipeline/approval-resume.ts).
  const tell = async () => {
    const message = { runId: approval.runId, kind: "INPUT" as const, content: resultText.slice(0, 4000), createdBy: actor.userId };
    // EKP-08: a signed step gets only the results of what it asked for itself.
    if (isOrderedReviewGateEnabled()) {
      await tenantTx(async (tx) => tx.steeringMessage.create({
        data: { ...message, ...await resultForAgent(tx, actor.tenantId, approval.runId, approval.id) } }));
    } else await prisma.steeringMessage.create({ data: message });
  };
  await tell().catch(tell).catch((err) => logger.error({ runId: approval.runId, approvalId: approval.id,
    err: (err as Error)?.name }, "External control result could not be saved for the agent"));
}

/** Queues the job of a run that a decision set RUNNING. Never throws: enqueue failures are recoverable and logged. */
export async function queueApprovedRun(runId: string, approvalId: string, tenantId: string, from: JobState): Promise<void> {
  try {
    await enqueueResume(runId, approvalId, tenantId);
  } catch (err) {
    // 02c-3: a RUNNING run without a job cannot be resumed (/resume is a 400 on
    // RUNNING) — put it back where this decision found it, only while it is still
    // RUNNING (a /stop, completion or failure in the meantime is never undone).
    // ENT-10: no answer in time is no failure: the job may still arrive. The run stays RUNNING, and the open mark
    // lets approval-resume-sweeper.ts look for the job and queue it when there is none.
    const late = err instanceof QueueTimeoutError;
    const reverted = !late && await tenantTx(async (tx) => {
      const back = await revertRunAfterEnqueueFailure(tx, runId, tenantId, from);
      // A run that goes back to waiting has no open approval left, so nobody would be asked again: its mark stays
      // open. One that was paused or failed before is continued by hand, as before.
      if (back && from !== "NEEDS_APPROVAL") await closeResume(tx, approvalId, tenantId, "put_back");
      return back;
    }).catch(() => false);
    logger.error(
      { runId, reverted, late, err },
      "Run not re-enqueued after approval — the resume sweeper continues it once the queue answers; a run put back to paused or failed needs /resume",
    );
  }
}
