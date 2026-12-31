import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import { notifyUser } from "../../services/push";
import { DEFAULT_GRANT_TTL_MS, hasOpenApproval, isExactActionApprovalEnabled } from "../approval/exact-action";
import { grantClockIn } from "../approval/grant-clock";
import { endQuestions } from "../approval/open-gate";
import { approvalsWait } from "../approval/wait-switch";
import { ResumeClaimError } from "../agent/resume-claim";
import { lostRunRefusal, ownsRunIn } from "../run/run-owner";
import { isJobStateDualWriteEnabled, transitionRun } from "../run/transition";
import { isFreshResumeClaim, PARK_WAIT, readApprovalPauseMarker, safeCost } from "./approval-resume";
import { consumeOrderedReview, continueOrderedReview, deny, type Executing, isOrderedReviewGateEnabled, isSpent, issuedReviews, latestIssue,
  loadReviewContent, lockReviewScope, OrderedReviewUnavailable, planHash, planSteps, recordOrderedReview, requesterOf,
  requireIssuedInputs, reviewHash, reviewHashV3, sameStep, type ReviewScope, type Signed } from "./ordered-review";
import { closeOpenWork, type ClosedApproval } from "./ordered-review-cleanup";
import { giveTime, givenDeadlines, reviewWaits } from "./ordered-review-time";
import { hasOrderedReview } from "./ordered-review-signer";
import type { StepGateInput, StepGateResult } from "./step-approval";

// EKP-08 c: the sequential run's side of an ordered review (docs/ordered-review.md).
// Reaching a step that names reviewers parks the run at that step and issues the
// review; the re-enqueued run spends the completed review and executes the step
// once. Every other outcome refuses the step.
type Tx = Prisma.TransactionClient;

export { isOrderedReviewGateEnabled };

/**
 * The run's server-side review scope for one step, or a refusal. Nothing here comes from a client.
 * The runner passes the agent it will execute; a reviewer's request takes the agent the review was issued for.
 * `again`: the scope of the next review of the step, after an attempt that did not finish.
 */
export async function currentReviewScope(tx: Tx, tenantId: string, runId: string, stepIndex: number, executingAgentId?: string, again = false) {
  const run = await tx.run.findFirst({
    where: { id: runId, tenantId, pipeline: { company: { tenantId } } },
    select: { status: true, planVersion: true, deadline: true, resumeCursor: true,
      pipeline: { select: { companyId: true } } },
  });
  if (!run) deny();
  const owner = await requesterOf(tx, tenantId, runId);
  const companyId = run.pipeline.companyId;
  const issue = latestIssue(await issuedReviews(tx, tenantId, runId), stepIndex);
  const agentId = executingAgentId ?? issue?.agentId;
  if (typeof agentId !== "string") deny();
  const attempt = !issue ? 1 : again ? issue.attempt + 1 : issue.attempt;
  const { content } = await loadReviewContent(tx, tenantId, { runId, stepIndex, companyId, agentId, attempt });
  const row = await tx.orderedStepReview.findUnique({ where: { tenantId_runId_stepIndex: { tenantId, runId, stepIndex } } });
  let actionHash: string;
  // A value that has no canonical form cannot be signed. A review from before version 4 keeps its hash; the next attempt has another.
  try { actionHash = row?.actionHash === reviewHashV3(content) ? row.actionHash : reviewHash(content); } catch { return deny(); }
  const scope: ReviewScope = { runId, stepIndex, planVersion: run.planVersion, companyId, agentId, attempt, actionHash };
  return { run, owner, scope, row, content };
}

export function notifyReviewer(userId: string, runId: string) {
  void notifyUser(userId, "approval", {
    title: "Approval needed",
    body: "A step is waiting for your signed decision",
    data: { kind: "run", id: runId },
  }).catch(() => undefined);
}

type Outcome = { closed?: ClosedApproval[] } & ({ kind: "consumed"; signed: Signed; resumeOnly?: boolean } | { kind: "waiting"; notify?: string } |
  { kind: "stopped"; status: string } | { kind: "elsewhere" } | { kind: "completed"; stepId: string; output: unknown; costUsd: number });

/** The step's rows changed between looking and locking: another worker has it. */
class AttemptMoved extends Error {}

// A worker may hold a step for the longest run and then some; past that nobody is coming back to it.
const LIVE_ATTEMPT_MS = 30 * 60_000;
// Between spending the signatures and writing its row a worker needs far less than this.
const START_GRACE_MS = 60_000;

const ownRows = (tx: Tx, tenantId: string, runId: string, stepIndex: number) => tx.runStep.findMany({ where: { runId, run: { tenantId }, stepIndex },
  select: { id: true, status: true, startedAt: true, createdAt: true, completedAt: true, output: true, costUsd: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });

const spentAt = (decisions: unknown) => {
  const last = Array.isArray(decisions) ? decisions.find(d => !!d && typeof d === "object" && "consumedAt" in d) as { consumedAt: unknown } | undefined : undefined;
  return Date.parse(String(last?.consumedAt));
};

/**
 * The signatures were spent and the run is at the step again: another worker is on it ("elsewhere"), the same signed
 * attempt goes on after a pause of its own ("continue"), or that attempt was cut and needs new signatures ("again").
 */
function spentStep(rows: Awaited<ReturnType<typeof ownRows>>, decisions: unknown, recovered: boolean): "elsewhere" | "continue" | "again" {
  const now = Date.now();
  // Only an executor that can continue a parked row may; any other would start the step from the top.
  const continues = isExactActionApprovalEnabled() || process.env.RUN_TOOL_LOOP === "true";
  const running = rows.filter(r => r.status === "RUNNING");
  if (recovered && continues && running.some(r => isFreshResumeClaim(r.output))) return "continue";
  if (!recovered && running.some(r => now - (r.startedAt ?? r.createdAt).getTime() < LIVE_ATTEMPT_MS)) return "elsewhere";
  if (continues && rows.some(r => r.status === "PENDING" && readApprovalPauseMarker(r.output))) return "continue";
  const spent = spentAt(decisions);
  if (!recovered && now - spent < START_GRACE_MS && !rows.some(r => r.createdAt.getTime() >= spent)) return "elsewhere";
  return "again";
}

async function settle(tx: Tx, input: StepGateInput): Promise<Outcome> {
  const { tenantId, runId, stepIndex, stepName, agentRole, config, agent, received, companyConfig, delivery } = input;
  if (!agent || typeof agent.id !== "string" || !received) deny();
  const executing: Executing = { name: stepName, agentRole, config, agent, received, companyConfig };
  let closed: ClosedApproval[] = [];
  const { run, owner, scope: current, row } = await currentReviewScope(tx, tenantId, runId, stepIndex, agent.id);
  let scope = current;
  // The run went on without the handoff somebody had opened. Left open it would stop the signed step at its first turn
  // and the signatures would be lost; a signed step never runs on another provider anyway.
  if (run.status === "RUNNING") closed = await closeOpenWork(tx, tenantId, runId, "ordered-review:step", "handoff");
  let restart: string | null = null;
  let late = false;
  if (row?.closed) {
    // Spent, rejected or lapsed, or signed while another approval holds the run: only a running run can spend it.
    if (run.status !== "RUNNING") return { kind: "stopped", status: run.status };
    late = await signaturesOutdated(tx, tenantId, { runId, stepIndex, deadline: run.deadline }, row);
    if (!isSpent(row.decisions) && !late) {
      const signed = await consumeOrderedReview(tx, tenantId, scope, executing).catch(async err => {
        // Another job of this run spent it while this one waited for the lock: that job has the step, nothing is wrong with the run.
        if (!(err instanceof OrderedReviewUnavailable)) throw err;
        const now = await tx.orderedStepReview.findFirst({ where: { tenantId, runId, stepIndex }, select: { decisions: true } });
        throw now && isSpent(now.decisions) ? new AttemptMoved() : err;
      });
      await releaseIssuedDeadline(tx, tenantId, runId, stepIndex, run.deadline);
      await setAsideQueuedSteering(tx, tenantId, runId, stepIndex);
      return { kind: "consumed", signed, closed };
    }
    // A single step that is run again by hand is no attempt of the run.
    if (delivery?.rerunOf) deny();
    const rows = await ownRows(tx, tenantId, runId, stepIndex);
    // Finished by the worker that had it, while this one waited: it is not started again.
    const done = rows.filter(r => r.status === "COMPLETED").at(-1);
    if (done) return { kind: "completed", stepId: done.id, output: done.output, costUsd: safeCost(done.costUsd), closed };
    const next = spentStep(rows, row.decisions, delivery?.recoveryGeneration !== undefined);
    if (!late && next === "elsewhere") return { kind: "elsewhere", closed };
    if (!late && next === "continue") return { kind: "consumed", resumeOnly: true, signed: await continueOrderedReview(tx, tenantId, scope, executing), closed };
    // Every other step before it has completed and none after it began: what is still undecided was asked by the cut attempt.
    if (!late) closed = [...closed, ...await closeOpenWork(tx, tenantId, runId, "ordered-review:attempt-cut")];
    restart = JSON.stringify(rows);
    scope = (await currentReviewScope(tx, tenantId, runId, stepIndex, agent.id, true)).scope;
  }
  const parked = await transitionRun(tx, runId, "NEEDS_APPROVAL", {
    tenantId, onlyIfStatus: ["RUNNING"], extra: { resumeCursor: stepIndex },
  });
  if (!parked.ok) {
    // Paused, stopped or already parked by another delivery: leave the run as it is.
    if (restart !== null) throw new AttemptMoved();
    const now = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { status: true } });
    if (!now || now.status === "RUNNING") deny();
    // Only an open review of this very step is something to wait for (a rerun can reach a finished or paused run).
    const open = now.status === "WAITING_APPROVAL" &&
      await tx.orderedStepReview.count({ where: { tenantId, runId, stepIndex, closed: false } }) > 0;
    return open ? { kind: "waiting", closed } : { kind: "stopped", status: now.status, closed };
  }
  if (restart !== null) {
    const rows = await ownRows(tx, tenantId, runId, stepIndex);
    const same = await tx.orderedStepReview.count({ where: { tenantId, runId, stepIndex, challenge: row!.challenge, closed: true } });
    if (same !== 1 || JSON.stringify(rows) !== restart) throw new AttemptMoved();
    if (late) await setLateSignaturesAside(tx, tenantId, runId, stepIndex, scope.attempt, row!);
    else await endCutAttempt(tx, tenantId, runId, stepIndex, scope.attempt);
  } else if (row) {
    await giveTime(tx, tenantId, runId, stepIndex, "parked");
    // An open review survives a pause or a plain resume; one that can no longer be signed is refused.
    const { inputs, memberships } = await lockReviewScope(tx, tenantId, scope, "waiting");
    if (row.actionHash !== scope.actionHash || row.planVersion !== scope.planVersion ||
        memberships.join() !== row.memberships.join()) deny();
    await requireIssuedInputs(tx, tenantId, scope, inputs);
    return { kind: "waiting", closed };
  }
  const { orderedApprovers } = z.object({ orderedApprovers: z.array(z.string()).min(1) }).parse(config);
  // Reviews are signed against the run deadline. A run without one gets a day
  // for this review, given back when the review is spent.
  const issuedDeadline = run.deadline && !late ? null : new Date(Date.now() + DEFAULT_GRANT_TTL_MS);
  if (issuedDeadline) {
    await tx.run.updateMany({ where: { id: runId, tenantId, deadline: run.deadline }, data: { deadline: issuedDeadline } });
  }
  await recordOrderedReview(tx, { tenantId, userId: owner }, { ...scope, kind: "select", reviewers: orderedApprovers },
    { issuedBy: "runner", issuedDeadline: issuedDeadline?.toISOString() ?? null });
  return { kind: "waiting", notify: orderedApprovers[0], closed };
}

/**
 * APPROVALS_WAIT: every reviewer signed, but another approval held the run for longer than a signature counts, or the key of an
 * early signature was withdrawn while the later reviewers took their time. The run is not lost for it: the step is not started,
 * its reviewers are asked again. (Whether each of them is still a member with the right to decide is looked at in lockReviewScope.)
 */
async function signaturesOutdated(tx: Tx, tenantId: string, place: { runId: string; stepIndex: number; deadline: Date | null },
  row: { decisions: unknown; position: number; memberships: string[] }): Promise<boolean> {
  const answers = Array.isArray(row.decisions) ? row.decisions as Array<{ decision?: unknown; userId?: unknown; deviceId?: unknown; keyId?: unknown }> : [];
  if (isSpent(answers) || answers.length !== row.memberships.length - 1 || answers.some(d => d?.decision !== "APPROVED")) return false;
  if (!await reviewWaits(tx, tenantId, place)) return false;
  if (place.deadline! <= await grantClockIn(tx)) return true;
  // Withdrawn, not merely older than its pairing session: a session ends by itself after some days, also on a phone that is in use.
  for (const { userId, deviceId, keyId } of answers) {
    if (await tx.deviceCredential.count({ where: { tenantId, userId: String(userId), deviceId: String(deviceId), keyId: String(keyId), revokedAt: null } }) !== 1) return true;
  }
  return false;
}

/** Takes the signatures of `signaturesOutdated` out of use. They were given for this step only, so no other approval is touched. */
async function setLateSignaturesAside(tx: Tx, tenantId: string, runId: string, stepIndex: number, next: number, row: { challenge: string; decisions: Prisma.JsonValue }) {
  const { count } = await tx.orderedStepReview.updateMany({ where: { tenantId, runId, stepIndex, challenge: row.challenge, closed: true },
    data: { decisions: [...(row.decisions as Prisma.InputJsonArray), { consumedAt: new Date().toISOString(), late: true }] } });
  if (count !== 1) deny();
  await tx.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId, action: "orderedReview.askedAgain",
    details: { stepIndex, nextAttempt: next } } });
}

/** Ends the rows of an attempt that was cut (a crash, a stop in the middle) and takes back every approval it did not use. */
async function endCutAttempt(tx: Tx, tenantId: string, runId: string, stepIndex: number, next: number) {
  const now = new Date();
  const error = "The step was cut before it finished. Its reviewers are asked again before it starts over.";
  const ended = await tx.runStep.updateMany({ where: { runId, run: { tenantId }, stepIndex, status: { in: ["PENDING", "RUNNING"] } },
    data: { status: "FAILED", reasoning: error, error, completedAt: now } });
  const revoked = await tx.approval.updateMany({ where: { tenantId, runId, status: "APPROVED", consumedAt: null }, data: { consumedAt: now } });
  await tx.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId, action: "orderedReview.attemptCut",
    details: { stepIndex, nextAttempt: next, rowsEnded: ended.count, approvalsRevoked: revoked.count } } });
}

/** Messages and answers queued before the step starts were never shown to the reviewers, so they must not reach the signed step. */
async function setAsideQueuedSteering(tx: Tx, tenantId: string, runId: string, stepIndex: number) {
  const { count } = await tx.steeringMessage.updateMany({
    where: { runId, run: { tenantId }, consumedAt: null }, data: { consumedAt: new Date() } });
  if (count > 0) await tx.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId,
    action: "orderedReview.steeringSetAside", details: { stepIndex, count } } });
}

async function releaseIssuedDeadline(tx: Tx, tenantId: string, runId: string, stepIndex: number, deadline: Date | null) {
  if (deadline && (await givenDeadlines(tx, tenantId, [runId]))({ runId, stepIndex, deadline })) await tx.run.updateMany({ where: { id: runId, tenantId, deadline }, data: { deadline: null } });
}

/**
 * For a step that names no reviewers: once a run holds a review, its plan is
 * frozen. Otherwise removing the reviewers, or moving the step, would run it unsigned.
 */
export async function reviewedPlanUnchanged({ tenantId, runId, stepIndex, stepName, agentRole, config }: StepGateInput): Promise<boolean> {
  try {
    return await runWithTenant(tenantId, () => tenantTx(async tx => {
      const reviews = await tx.orderedStepReview.findMany({ where: { tenantId, runId }, select: { stepIndex: true } });
      if (reviews.length === 0) return true;
      const issued = await issuedReviews(tx, tenantId, runId);
      const run = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { pipeline: { select: { steps: true } } } });
      if (!run) return false;
      // The caller's copy counts too: the plan may have been edited, loaded and restored.
      const stored = planSteps(run.pipeline.steps)[stepIndex];
      const plan = planHash(run.pipeline.steps);
      return !!stored && sameStep({ name: stepName, agentRole, config }, stored) && reviews.every(r => {
        const records = issued.filter(d => d.stepIndex === r.stepIndex);
        return r.stepIndex !== stepIndex && records.length > 0 && records.every(d => d.planHash === plan);
      });
    }));
  } catch (err) {
    if (err instanceof z.ZodError) return false;
    throw err;
  }
}

/**
 * A manager delegates freely and cannot stop at a named step, so a plan that asks for ordered
 * signatures never runs under one, with the flag ON or OFF. With the flag ON neither does a run
 * that already holds a review (its pipeline was switched to a manager afterwards).
 */
export async function hierarchicalReviewRefusal(tenantId: string, runId: string, steps: unknown): Promise<string | null> {
  if (Array.isArray(steps) && steps.some(hasOrderedReview)) {
    return "Ordered signatures cannot be enforced in hierarchical pipelines; run refused.";
  }
  if (!isOrderedReviewGateEnabled()) return null;
  const held = await runWithTenant(tenantId, () => tenantTx(tx => tx.orderedStepReview.count({ where: { tenantId, runId } })));
  return held > 0 ? "The plan changed after an ordered review was issued; start a new run" : null;
}

const LAPSED_PAGE = 200;

/**
 * Hourly, from the approval expiry cron: a run that still waits, or was paused, at a review after its deadline is
 * cancelled and the review closed, like an expired approval; what else the run asked for is closed with it. That
 * includes a fully signed review whose run was never started; one held by another approval is left to that
 * approval. The step never starts. Returns how many. With APPROVALS_WAIT a review that nobody has decided stays open,
 * unless the run has a deadline of its own, its company is archived, or nobody could answer it any more: a changed plan, agent,
 * input or reviewer makes every signature useless, a no as well, and only the end of the run is left.
 */
export async function closeLapsedReviews(now: Date, only?: string[]): Promise<number> {
  if (!isOrderedReviewGateEnabled() || !isJobStateDualWriteEnabled()) return 0;
  let closed = 0;
  let after = "";
  for (;;) {
    // System scope. The reviews themselves are readable only inside their tenant, so they are checked per run below.
    const runs = await prisma.run.findMany({
      where: { id: { gt: after }, status: { in: ["WAITING_APPROVAL", "PAUSED"] }, deadline: { lte: now }, resumeCursor: { not: null },
        ...(only ? { pipeline: { company: { tenantId: { in: only } } } } : {}) },
      select: { id: true, resumeCursor: true, pipeline: { select: { company: { select: { tenantId: true } } } } },
      orderBy: { id: "asc" }, take: LAPSED_PAGE,
    });
    for (const run of runs) {
      try {
        const { tenantId } = run.pipeline.company;
        // In a transaction of its own: it locks the run first, closing locks the approvals first.
        const useless = approvalsWait() && await runWithTenant(tenantId, () => tenantTx(tx => unanswerable(tx, tenantId, run.id, run.resumeCursor!)));
        const ended = await runWithTenant(tenantId, () => tenantTx(tx => closeLapsed(tx, tenantId, run.id, run.resumeCursor!, now, useless)));
        if (!ended) continue;
        closed += 1;
        await runWithTenant(tenantId, () => endQuestions(tenantId, ended));
      } catch (err) {
        logger.error({ runId: run.id, err }, "Closing a lapsed ordered review failed");
      }
    }
    if (runs.length < LAPSED_PAGE) return closed;
    after = runs[runs.length - 1].id;
  }
}

/** An open review of a waiting run for which no new reading could be signed. A paused run is looked at when it goes on. */
async function unanswerable(tx: Tx, tenantId: string, runId: string, stepIndex: number): Promise<boolean> {
  const open = await tx.orderedStepReview.count({ where: { tenantId, runId, stepIndex, closed: false, run: { tenantId, status: "WAITING_APPROVAL" } } });
  if (open === 0) return false;
  try {
    const { scope, row } = await currentReviewScope(tx, tenantId, runId, stepIndex);
    const { inputs, memberships } = await lockReviewScope(tx, tenantId, scope, "lapsed");
    await requireIssuedInputs(tx, tenantId, scope, inputs);
    return !row || row.actionHash !== scope.actionHash || row.planVersion !== scope.planVersion || memberships.join() !== row.memberships.join();
  } catch (err) {
    if (err instanceof OrderedReviewUnavailable || err instanceof z.ZodError) return true;
    throw err; // not known: the next hour looks again
  }
}

async function closeLapsed(tx: Tx, tenantId: string, runId: string, stepIndex: number, now: Date, useless: boolean): Promise<ClosedApproval[] | null> {
  const key = { tenantId, runId, stepIndex };
  const row = await tx.orderedStepReview.findFirst({ where: key, select: { closed: true, challenge: true, decisions: true } });
  if (!row || isSpent(row.decisions) || (row.closed && await hasOpenApproval(tx, runId, tenantId))) return null;
  if (!row.closed && !useless) {
    const run = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { deadline: true, pipeline: { select: { company: { select: { status: true } } } } } });
    if (run && run.pipeline.company.status !== "ARCHIVED" && await reviewWaits(tx, tenantId, { runId, stepIndex, deadline: run.deadline })) return null;
  }
  // Its siblings first: nothing of a cancelled run may still wait for an answer.
  const siblings = await closeOpenWork(tx, tenantId, runId, "ordered-review:lapsed");
  // Then the run row, before the review as in a decision. A signature can no longer land: it needs a live deadline.
  // Paused since it was looked at: it stays as it is, it is looked at again when it goes on.
  const cancelled = await transitionRun(tx, runId, "CANCELLED", { tenantId, onlyIfStatus: useless ? ["WAITING_APPROVAL"] : ["WAITING_APPROVAL", "PAUSED"], extra: { completedAt: new Date() } });
  const still = await tx.run.count({ where: { id: runId, tenantId, resumeCursor: stepIndex, deadline: { lte: now } } });
  const ended = await tx.orderedStepReview.updateMany({ where: { ...key, challenge: row.challenge }, data: { closed: true } });
  if (!cancelled.ok || still !== 1 || ended.count !== 1) deny(); // decided or moved meanwhile: roll the cancel back
  await tx.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId,
    action: "orderedReview.expired", details: { stepIndex, ...(useless ? { outdated: true } : {}) } } });
  return siblings;
}

/**
 * Requeues signed steps that nobody works on: the job of the last signature was lost, their worker died, or their run was resumed before that worker had parked
 * them, and the job of the resume found the step taken and ended. `live`: the runs that have a job. From the
 * sweeper of waiting runs, every five minutes. The new job continues the step or asks for new signatures. Returns the run ids.
 */
export async function abandonedReviews(live: ReadonlySet<string>, now = Date.now()): Promise<string[]> {
  if (!isOrderedReviewGateEnabled() || !isJobStateDualWriteEnabled()) return [];
  const found: string[] = [];
  let after = "";
  for (;;) {
    // System scope, as above. A run that was touched just now may be between its status and its job.
    const runs = await prisma.run.findMany({
      where: { id: { gt: after }, status: "RUNNING", resumeCursor: { not: null }, updatedAt: { lt: new Date(now - START_GRACE_MS) } },
      select: { id: true, resumeCursor: true, pipeline: { select: { company: { select: { tenantId: true } } } } },
      orderBy: { id: "asc" }, take: LAPSED_PAGE,
    });
    for (const { id: runId, resumeCursor, pipeline: { company: { tenantId } } } of runs) {
      if (live.has(runId)) continue;
      const stepIndex = resumeCursor!;
      try {
        const left = await runWithTenant(tenantId, () => tenantTx(async tx => {
          const row = await tx.orderedStepReview.findFirst({ where: { tenantId, runId, stepIndex, closed: true }, select: { runId: true } });
          if (!row) return false;
          const rows = await ownRows(tx, tenantId, runId, stepIndex);
          return !rows.some(r => r.status === "COMPLETED" || (r.status === "RUNNING" && now - (r.startedAt ?? r.createdAt).getTime() < LIVE_ATTEMPT_MS));
        }));
        if (left) found.push(runId);
      } catch (err) {
        logger.error({ runId, err }, "Looking at a signed step without a worker failed");
      }
    }
    if (runs.length < LAPSED_PAGE) return found;
    after = runs[runs.length - 1].id;
  }
}

/**
 * Waits until the worker that has the step parked or finished it, or the time is up. False: the step failed there. That
 * worker is about to end the run too; asking for new signatures in between would call a reviewer to a failed run.
 */
async function worthAnotherLook({ tenantId, runId, stepIndex }: StepGateInput, until: number): Promise<boolean> {
  const look = async () => (await runWithTenant(tenantId, () => tenantTx(tx => ownRows(tx, tenantId, runId, stepIndex)))).map(r => `${r.id} ${r.status}`);
  const before = (await look()).join();
  while (Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, PARK_WAIT.pollMs));
    const now = await look();
    if (now.join() !== before) return !now.at(-1)?.endsWith(" FAILED");
  }
  return true;
}

/** Called by the step gate before a step with named reviewers runs. */
export async function passOrderedReview(input: StepGateInput): Promise<StepGateResult> {
  const refuse = { proceed: false, reason: "gate_unavailable", message: "Ordered review unavailable" } as const;
  // The review is bound to the lifecycle state, which only dual write maintains.
  if (!isJobStateDualWriteEnabled()) return refuse;
  let outcome: Outcome;
  // A decision or a resume can come before the worker that has the step parked it. As for every other step (PARK_WAIT) this
  // job then waits a little for that, or the run would go on without anybody.
  const until = Date.now() + PARK_WAIT.maxMs;
  let last: boolean;
  do {
    // Once more when the time is up: the step may have been parked between the first look and the waiting.
    last = Date.now() >= until;
    try {
      // The worker is system-scoped; bind the run's tenant for the whole unit.
      outcome = await runWithTenant(input.tenantId, () => tenantTx(async tx => {
        // GUV-03: only the owner spends signatures. Locked last (approvals before the run, as everywhere); a refusal undoes the rest.
        if (await lostRunRefusal(tx, input.runId)) throw new ResumeClaimError(true);
        const settled = await settle(tx, input);
        if (!await ownsRunIn(tx, input.runId)) throw new ResumeClaimError(true);
        return settled;
      }));
    } catch (err) {
      if (err instanceof AttemptMoved) outcome = { kind: "elsewhere" };
      else if (!(err instanceof OrderedReviewUnavailable) && !(err instanceof z.ZodError)) throw err;
      else {
        // Paused or stopped between looking and locking: the run keeps that state instead of failing.
        const now = input.delivery && !input.delivery.rerunOf ? await runWithTenant(input.tenantId, async () =>
          await prisma.run.findFirst({ where: { id: input.runId, tenantId: input.tenantId }, select: { status: true } })) : null;
        if (now?.status === "PAUSED" || now?.status === "CANCELLED") outcome = { kind: "stopped", status: now.status };
        else {
          logger.warn({ runId: input.runId, stepIndex: input.stepIndex }, "Ordered review refused the step");
          return refuse;
        }
      }
    }
    const { closed } = outcome;
    if (closed?.length) await runWithTenant(input.tenantId, () => endQuestions(input.tenantId, closed));
  } while (outcome.kind === "elsewhere" && !last && await worthAnotherLook(input, until));
  if (outcome.kind === "completed") {
    return { proceed: false, reason: "step_completed", stepId: outcome.stepId, output: outcome.output, costUsd: outcome.costUsd };
  }
  if (outcome.kind === "consumed") return { proceed: true, gated: true, signed: outcome.signed, ...(outcome.resumeOnly ? { resumeOnly: true } : {}) };
  if (outcome.kind === "elsewhere") return { proceed: false, reason: "step_running", message: "Another worker is on this signed step" };
  if (outcome.kind === "stopped") {
    return { proceed: false, reason: "run_not_running",
      message: `The step was not run: its run is ${outcome.status} and no signature is being waited for` };
  }
  if (outcome.notify) notifyReviewer(outcome.notify, input.runId);
  return { proceed: false, reason: "awaiting_approval", approvalId: `ordered-review:${input.stepIndex}` };
}
