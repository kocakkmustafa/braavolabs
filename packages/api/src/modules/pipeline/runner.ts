import { lastStart, markMissed, scheduleClockEnabled, zoneOf } from "./schedule-clock";
import { currentSchedulePolicy, lockSchedule, recordFailurePause } from "./schedule-policy";
import { notifySchedulePaused } from "./schedule-pause-notice";
import { admitToSession, holdScheduleOwner, joinSession, scheduleSession } from "./schedule-session";
import { noteJobPlan, withJobPlan } from "../../lib/member-key-scope";
import { closeLapsedAnchors, draftAnchorPrefix, executionAnchorPrefix, nonExecutableRun, proposalPrefix } from "../run/anchor-run";
import { closeLapsedProposals } from "../run/proposal-end";
import { approvalsWait } from "../approval/wait-switch";
import { heldByWaiting } from "./waiting-schedule";
import { DelayedError, type Job } from "bullmq";
import type { Prisma } from "@prisma/client";
import * as cron from "node-cron";
import { measureRunCpu, startCpuMeter } from "../../lib/hosted-usage";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { redis } from "../../lib/redis";
import { runWithoutTenant, runWithTenant } from "../../lib/tenant-context";
import { withRunOwnerActor } from "../../services/team-model-policy";
import { env } from "../../config/env";
import { assertDatabaseIsReadable, assertRowIsReallyGone } from "../../lib/rls-switches";
import {
  runQueue,
  scheduleQueue,
  createWorker,
  closeWorkers,
} from "../../lib/queue";
import { isWorkerEnabled, resolveRunWorkerConcurrency, resolveWorkerDrainTimeoutMs } from "../../lib/worker-config";
import { executeStep, checkGovernance, planResume, type StepDef, type StepExecutionResult } from "./executor";
import { pausedStepsCostSeed } from "./approval-resume";
import { isOrderedReviewGateEnabled } from "./ordered-review";
import { runReviewedGroup } from "./ordered-review-group";
import { hasOrderedReview } from "./ordered-review-signer";
import { pinMilestonePlan } from "./milestone-evidence";
import { checkScopeLatchForPipeline, STOPPABLE, stopGateEnabled } from "../governance/scope-stop";
import { netOfCounted, readRunCostSeed, startOfPassUsd } from "./step-cost";
import { publishRunEvent } from "../../lib/runEvents";
import { isJobStateDualWriteEnabled } from "../run/transition";
import { writeLifecycle } from "../run/write-lifecycle";
import { currentRunOwner, ownerWhere } from "../run/owner-context";
import { runSingleOwnerEnabled, saveRunCost, takeRun, workAsOwner } from "../run/run-owner";
import { ownRunStep } from "../run/own-run-step";
import { beatRun, forgetBeat } from "../run/heartbeat";
import { isHierarchicalPipeline } from "../run/retry";
import { recoverOrEnd, refuseWithCards, tellHeld } from "../run/ended-cards";
import { holdForMilestone, waitingForMilestone } from "./milestone-park";
import { passStageApproval, stageNeedsApproval } from "./stage-approval";
import { PENDING_MAX_AGE_MS } from "../run/pending-sweeper";
import { jobStaleAfterMs } from "../run/job-bucket-query";
import { parseJobBudget } from "../run/job-budget";
import { runCostConsentEnabled } from "../spend-cap/run-cost-quote";
import { costConsentRefusal } from "../spend-cap/run-cost-consent";
import { afterWork, refusalReason, type RefusalReason } from "../spend-cap/refusal-reason";
import { playbookRunGate } from "../templates/playbook";
import { incrementMeter, checkQuota, claimQuota } from "../billing/metering";
import { admitDigest, digestAdmission, type DigestAdmission, type DigestSkipReason } from "../digest/digest-limit";
import { lockCompanyDigests } from "../digest/digest-lock";
import { onlyOnComputer, targetRunRefused } from "../run/computer-task";
import { admitDigestRun } from "../digest/digest-run-budget";
import { notifyDigestSkipped } from "../digest/digest-skip-notice";
import {
  withSpan,
  runCounter,
  runCompletedCounter,
  runFailedCounter,
  runDurationHistogram,
  runCostHistogram,
  governanceStopCounter,
} from "../../lib/telemetry";

const waitingFor = (results: Array<{ waitReason?: string } | null>) =>
  results.find((r) => r?.waitReason)?.waitReason ?? "interrupted at a turn boundary (pause/handoff)";

type ScheduledScope = Readonly<{ tenantId: string; companyId: string; pipelineId: string }>;

// Supplied only by worker startup, never by a job or a model. Read the
// current schedule revision in this transaction. A step-loop limit is not
// a schedule failure setting. No resolver means no configured auto-pause.
export type ScheduledFailurePolicy = (
  tx: Prisma.TransactionClient, scope: ScheduledScope,
) => Promise<{ threshold: number; activeSince: Date; revision?: string } | null>;

/** True means the tick must stop. The run table, not delivery events, is
 * the source of truth. On replay the same run contributes at most once.
 * Keeping the scheduler registered avoids removing a concurrently resumed
 * schedule. Disabled pipelines are already rejected at fire time. */
export async function stopForScheduledFailures(scope: ScheduledScope, policy: ScheduledFailurePolicy): Promise<boolean> {
  if (policy === currentSchedulePolicy) {
    const told: PausedHere = {};
    const stop = await tenantTx(async tx => {
      await lockSchedule(tx, scope);
      return reconcileSchedule(tx, scope, policy, told);
    }, { isolationLevel: "ReadCommitted" });
    if (told.paused) void notifySchedulePaused(scope);
    return stop;
  }
  return tenantTx(tx => reconcileSchedule(tx, scope, policy), { isolationLevel: "Serializable" });
}

/** Set by the transaction that switched the schedule off; the caller tells people after its commit. */
type PausedHere = { paused?: boolean };

async function reconcileSchedule(tx: Prisma.TransactionClient, scope: ScheduledScope, policy: ScheduledFailurePolicy, told?: PausedHere) {
  const { tenantId, companyId, pipelineId } = scope;
  const active = {
    id: pipelineId, companyId, company: { tenantId, status: "ACTIVE" },
    enabled: true, trigger: "SCHEDULED", schedule: { not: null },
  } as const;
  const pipeline = await tx.pipeline.findFirst({ where: active, select: { updatedAt: true } });
  if (!pipeline) return true;
  const rule = await policy(tx, scope);
  if (rule === null) return false;
  const { threshold, activeSince } = rule;
  if (!Number.isSafeInteger(threshold) || threshold <= 0 || !(activeSince instanceof Date) ||
      !Number.isFinite(activeSince.getTime()) || activeSince.getTime() > Date.now()) {
    throw new Error("Invalid scheduled failure policy");
  }
  const scheduled = { tenantId, workspaceId: companyId, pipelineId, trigger: "scheduled",
    // An action asked for inside a scheduled run is a run of its own (`pca_`), not an attempt of the schedule.
    NOT: { id: { startsWith: proposalPrefix } },
    ...(rule.revision ? { scheduleAttempt: { revision: rule.revision, tenantId } } : {}),
  };
  // Only an uninterrupted tail of failed scheduled runs is evidence.
  // Never infer a failure across a success, cancellation or unresolved
  // run. An ambiguous tie with a non-failure does not count.
  const boundary = await tx.run.findFirst({
    where: { ...scheduled, createdAt: { gte: activeSince }, status: { not: "FAILED" } },
    orderBy: { createdAt: "desc" }, select: { createdAt: true },
  });
  const consecutiveFailures = await tx.run.count({
    where: { ...scheduled, status: "FAILED", createdAt: boundary ? { gt: boundary.createdAt } : { gte: activeSince } },
  });
  if (consecutiveFailures < threshold) return false;

  const paused = await tx.pipeline.updateMany({
    where: { ...active, updatedAt: pipeline.updatedAt,
      ...(rule.revision ? { schedulePolicy: { ...scope, revision: rule.revision } } : {}),
    }, data: { enabled: false },
  });
  if (paused.count === 1) {
    if (told && rule.revision) told.paused = true;
    const binding = rule.revision ? await recordFailurePause(tx, scope, rule.revision) : {};
    await tx.activityLog.create({ data: {
      tenantId, actor: "system", action: "pipeline.schedule.pause", resource: "pipeline",
      resourceId: pipelineId, details: { reason: "consecutive_failures", threshold, consecutiveFailures, ...binding },
    } });
  }
  return true;
}

interface RunJobData {
  runId: string;
  // Snapshot of the run's tenant at enqueue time. Verified against the
  // DB on dequeue so a runId from tenant A cannot be processed under
  // tenant B's context. Optional only for backward compatibility with
  // in-flight jobs queued before this field was introduced — those
  // skip the assertion and rely on the existing per-row tenant scope.
  tenantId?: string;
  // One pickup only. Persist counters, never the processor's lock token.
  managerDelay?: Delay;
  // GUV-03: one pickup only as well; `crashed` = this delivery followed a crash before it had to wait.
  ownerDelay?: Delay & { crashed: boolean; waits?: number };
}
type Delay = { jobId: string; nextStart: number; failed: number; stalled: number };

async function deferBusyManager(job: Job<RunJobData>, token?: string): Promise<never> {
  if (!token || !job.id) throw new Error("A busy manager requires a job id and lock token");
  // BullMQ increments attemptsStarted on every activation. A failed move or
  // a crash after updateData also changes attemptsMade or stalledCounter.
  await job.updateData({
    ...job.data,
    managerDelay: {
      jobId: job.id,
      nextStart: job.attemptsStarted + 1,
      failed: job.attemptsMade,
      stalled: job.stalledCounter,
    },
  });
  await job.moveToDelayed(Date.now() + 30_000, token);
  throw new DelayedError();
}

/** GUV-03: another worker has the run. The job waits for it without using up an attempt. */
async function deferToOwner(job: Job<RunJobData>, token: string | undefined, waitMs: number): Promise<never> {
  if (!token || !job.id) throw new Error("A run held by another worker requires a job id and lock token");
  const next = { jobId: job.id, nextStart: job.attemptsStarted + 1, failed: job.attemptsMade, stalled: job.stalledCounter };
  const waits = isDelay(job, job.data.ownerDelay) ? (job.data.ownerDelay!.waits ?? 0) + 1 : 0;
  await job.updateData({
    ...job.data, ownerDelay: { ...next, crashed: isRedelivered(job), waits }, ...(isManagerDelay(job) ? { managerDelay: next } : {}),
  });
  await job.moveToDelayed(Date.now() + Math.min(Math.max(waitMs, OWNER_WAIT.minMs), OWNER_WAIT.minMs * 2 ** Math.min(waits, 10), OWNER_WAIT.maxMs), token);
  throw new DelayedError();
}

/** Mutable so tests can shorten it. The owner often gives the run back at once, so the first waits are short; each one doubles. */
export const OWNER_WAIT = { minMs: 1_000, maxMs: 30_000 };

function isRedelivered(job: Job<RunJobData>): boolean {
  if (isDelay(job, job.data.ownerDelay)) return job.data.ownerDelay!.crashed;
  return (job.attemptsMade ?? 0) > 0 || (job.attemptsStarted ?? 1) > 1 || ((job as { stalledCounter?: number }).stalledCounter ?? 0) > 0;
}

const isManagerDelay = (job: Job<RunJobData>): boolean => isDelay(job, job.data.managerDelay);

function isDelay(job: Job<RunJobData>, delay: Delay | undefined): boolean {
  return !!delay && !!job.id && delay.jobId === job.id && job.attemptsStarted > 1 &&
    delay.nextStart === job.attemptsStarted && delay.failed === job.attemptsMade && delay.stalled === job.stalledCounter;
}

/**
 * Hard wall-clock limit for a single pipeline run. Prevents a wedged Claude
 * call (slow API, infinite tool loop) from holding a BullMQ worker slot
 * forever. 15 minutes is well above the p99 of healthy runs but short enough
 * that one stuck job doesn't drain a free-plan tenant's monthly quota.
 */
const MAX_RUN_DURATION_MS = 15 * 60 * 1000;

/**
 * Reject pipelines whose step count exceeds this. A pipeline with more than
 * 50 steps is almost always a configuration mistake or a malicious payload
 * (the natural-language builder caps at 8) and would burn budget without
 * delivering value.
 */
const MAX_STEPS_PER_RUN = 50;

/**
 * Pipeline Runner — BullMQ worker that processes pipeline runs.
 *
 * Flow:
 * 1. Load run + pipeline + steps
 * 2. Execute each step sequentially
 * 3. Track cost, check governance at each step
 * 4. Handle approval gates for spend actions
 * 5. Update run status throughout
 */
/** BRA-P0-04d: her çıkışta (pause/cancel/interrupt/crash dahil) kalp atışı throttle girdisini bırak. */
function processRunTracked(policy?: ScheduledFailurePolicy) {
  return async (job: Job<RunJobData>, token?: string): Promise<void> => {
    try {
      // MAL-11: dispatch under team model policy only as the run's own owner.
      await measureRunCpu(job.data.tenantId, () => // EK4-06: measurement only, HOSTED_USAGE_METER
        withRunOwnerActor(job.data.runId, job.data.tenantId, () => withJobPlan(() => processRun(job, token))));
      if (policy && job.data.tenantId) {
        const tenantId = job.data.tenantId;
        // A terminal redelivery can repair a missed pause. Reconciliation
        // failure never retries execution: the tick checks again before quota.
        try {
          const failed = await prisma.run.findFirst({
            where: { id: job.data.runId, tenantId, trigger: "scheduled", status: "FAILED",
              pipeline: { company: { tenantId } } },
            select: { pipelineId: true, workspaceId: true },
          });
          if (failed?.workspaceId) {
            await stopForScheduledFailures({ tenantId, companyId: failed.workspaceId, pipelineId: failed.pipelineId }, policy);
          }
        } catch {
          logger.warn({ runId: job.data.runId }, "Scheduled failure check deferred to next tick");
        }
      }
    } finally {
      forgetBeat(job.data.runId);
    }
  };
}

export async function processRun(job: Job<RunJobData>, token?: string): Promise<void> {
  const { runId, tenantId: enqueuedTenantId } = job.data;
  if (!runSingleOwnerEnabled() || nonExecutableRun(runId)) return executeRun(job, token);
  // GUV-03: only the owner of a run works on it. Everything below reads the run after the take.
  const found = await prisma.run.findUnique({ where: { id: runId }, select: { pipeline: { select: { company: { select: { tenantId: true } } } } } });
  const tenantId = found?.pipeline.company.tenantId;
  if (!tenantId || (enqueuedTenantId && enqueuedTenantId !== tenantId)) return executeRun(job, token, true);
  const taken = await takeRun(tenantId, runId);
  if (taken.kind === "held") return deferToOwner(job, token, taken.waitMs);
  if (taken.kind === "idle") return executeRun(job, token, true);
  if (taken.kind === "ended") {
    logger.warn({ runId }, "Pipeline runner: the last worker stopped inside an outside action, run ended");
    await publishRunEvent(runId, { type: "RUN_FAILED", error: taken.error, costUsd: taken.costUsd });
    runFailedCounter.add(1, { runId });
    return;
  }
  return workAsOwner(taken.owner, () => executeRun(job, token));
}

/** `refuseOnly` (GUV-03): the run could not be taken, so nothing may start, whatever its state is by now. */
async function executeRun(job: Job<RunJobData>, token?: string, refuseOnly = false): Promise<void> {
  const { runId, tenantId: enqueuedTenantId } = job.data;
  // Review-only tasks cannot be executed by resume, retry or redelivery.
  if (nonExecutableRun(runId)) return;
  const runStartTime = Date.now();

  // Load run with pipeline and company
  const run = await prisma.run.findUnique({
    where: { id: runId },
    include: {
      pipeline: {
        include: {
          company: { include: { agents: true } },
        },
      },
    },
  });

  if (!run) {
    await assertRowIsReallyGone();
    logger.error({ runId }, "Run not found");
    return;
  }

  const tenantId = run.pipeline.company.tenantId;

  // Defence-in-depth: if the enqueuer captured a tenantId (every code
  // path after the SEC-024 fix does), refuse to run when it disagrees
  // with the DB's view. A mismatch means either a stale job from
  // before a tenant transfer or a leaked Redis connection that
  // injected someone else's runId. Either way, refusing is the right
  // call — the run will be picked up again on retry only if the new
  // job carries the correct tenantId.
  if (enqueuedTenantId && enqueuedTenantId !== tenantId) {
    logger.error(
      { runId, enqueuedTenantId, dbTenantId: tenantId, jobId: job.id },
      "Pipeline runner: tenant mismatch — refusing to execute run",
    );
    return;
  }

  // BRA-P0-03e-b: second barrier against double execution. Only PENDING (fresh) and RUNNING
  // (resume/approval/retry commit RUNNING BEFORE they enqueue; BullMQ redelivery) may execute.
  // A terminal or paused run (COMPLETED/FAILED/CANCELLED/PAUSED/WAITING_APPROVAL) with a stray
  // job must not be dragged back to RUNNING (flag off: `legacyUnchecked` would force it).
  // NOT a run-level lock. Two jobs for the SAME PENDING run are separated by the single-winner PENDING->RUNNING claim below;
  // a duplicate for a RUNNING run (indistinguishable from a legit resume job) passes here and is decided by the step claim.
  // The sweeper's fixed jobId `run-<id>` (BullMQ dedupe) + live-job scan remain the first line.
  if (refuseOnly || (run.status !== "PENDING" && run.status !== "RUNNING")) {
    if (run.status === "PAUSED" && process.env.RUN_TOOL_LOOP === "true") {
      const { deliverToolNotice } = await import("../governance/tool-notice");
      await deliverToolNotice(tenantId,runId);
    }
    logger.warn({ runId, status: run.status, jobId: job.id }, "Pipeline runner: run is not PENDING/RUNNING — refusing to execute");
    return;
  }

  // EK1-08: a playbook executes only as a hand-started replay within its inherited cap, whatever path enqueued it
  // (a webhook or the scheduler never passes POST /pipelines/:id/run). Fail closed, before any step.
  const playbookRefusal = await playbookRunGate(run, tenantId);
  if (playbookRefusal) {
    const failed = await refuseWithCards(tenantId, runId, playbookRefusal, {
      where: { id: runId, status: { in: ["PENDING", "RUNNING"] }, ...ownerWhere(runId), pipeline: { company: { tenantId } } },
      data: { status: "FAILED", ...(run.state ? { state: "FAILED" as const } : {}), error: `Playbook replay refused (${playbookRefusal}).`, completedAt: new Date() },
    });
    if (failed.count) {
      await publishRunEvent(runId, { type: "RUN_FAILED", error: `Playbook replay refused (${playbookRefusal}).`, costUsd: Number(run.costUsd ?? 0) });
    }
    logger.warn({ runId, reason: playbookRefusal }, "Pipeline runner: playbook replay refused");
    return;
  }

  // MAL-02: a person approved a verified cost limit; if nothing enforces it any more, no step may spend under that approval.
  const costRefusal = runCostConsentEnabled() ? await costConsentRefusal(tenantId, runId) : null;
  if (costRefusal) {
    const error = `${costRefusal}: The approved cost limit can no longer be guaranteed, so nothing more was spent. Start the run again to see the current limit.`;
    const failed = await refuseWithCards(tenantId, runId, costRefusal, {
      where: { id: runId, status: { in: ["PENDING", "RUNNING"] }, ...ownerWhere(runId), pipeline: { company: { tenantId } } },
      data: { status: "FAILED", ...(run.state ? { state: "FAILED" as const } : {}), error, completedAt: new Date() },
    });
    if (failed.count) {
      await publishRunEvent(runId, { type: "RUN_FAILED", error, costUsd: Number(run.costUsd ?? 0) });
    }
    logger.warn({ runId, reason: costRefusal }, "Pipeline runner: approved cost limit not enforced, refused");
    return;
  }

  // SOH-09 b: every run of a digest pipeline keeps the digest's own ceiling, whatever started it. A malformed marker
  // never runs unbounded: the run fails before any step.
  const digestRefusal = await admitDigestRun(run, tenantId);
  if (digestRefusal) {
    const { error, reason } = digestRefusal;
    const failed = await refuseWithCards(tenantId, runId, reason, {
      where: { id: runId, status: { in: ["PENDING", "RUNNING"] }, ...ownerWhere(runId), pipeline: { company: { tenantId } } },
      data: { status: "FAILED", ...(run.state ? { state: "FAILED" as const } : {}), error, completedAt: new Date() },
    });
    if (failed.count) {
      await publishRunEvent(runId, { type: "RUN_FAILED", error, costUsd: Number(run.costUsd ?? 0) });
    }
    logger.warn({ runId, reason }, "Pipeline runner: digest run refused");
    return;
  }

  // KOD-02: a run started for one computer never starts work on the server: its pipeline was changed since the launch.
  if (targetRunRefused(run)) {
    const error = "This run was started for a computer, and its workflow is no longer a computer task. Nothing was run.";
    const failed = await refuseWithCards(tenantId, runId, "computer_task_changed", {
      where: { id: runId, status: { in: ["PENDING", "RUNNING"] }, ...ownerWhere(runId), pipeline: { company: { tenantId } } },
      data: { status: "FAILED", ...(run.state ? { state: "FAILED" as const } : {}), error, completedAt: new Date() },
    });
    if (failed.count) {
      await publishRunEvent(runId, { type: "RUN_FAILED", error, costUsd: Number(run.costUsd ?? 0) });
    }
    logger.warn({ runId }, "Pipeline runner: run for a computer refused");
    return;
  }

  noteJobPlan(run.pipeline.steps); // EKP-03: a member's key pays only for the plan its owner accepted
  const dispatchManager = async () => {
    const { processHierarchicalRun } = await import("./hierarchical-runner");
    const end = await processHierarchicalRun({
      spentUsd: Number(run.costUsd ?? 0),
      lastAttempt: (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1),
      runId,
      tenantId,
      pipeline: run.pipeline,
      input: run.input,
      origin: { trigger: run.trigger, ownerUserId: run.ownerUserId, idempotencyKey: run.idempotencyKey },
      jobId: job.id,
      deferBusy: () => deferBusyManager(job, token),
      ownerFinished: async (id) => {
        if (!id || id === job.id) return false;
        try {
          const owner = await runQueue.getJob(id);
          // BullMQ evicts terminal jobs once the retention count is reached.
          if (!owner) return true;
          if (owner.data.runId !== runId || owner.data.tenantId !== tenantId) return false;
          const state = await owner.getState();
          return state === "completed" || state === "failed";
        } catch {
          // A queue outage is not evidence the owner's lease has ended.
          return false;
        }
      },
      attempt: Math.max(job.attemptsStarted ?? 1, (job.attemptsMade ?? 0) + 1),
    });
    // AJS-09: only the delivery that ended the run says so; who follows it live would otherwise wait for good.
    if (!end) return;
    await publishRunEvent(runId, end.type === "RUN_COMPLETED" ? { ...end, durationMs: Date.now() - runStartTime } : end);
    (end.type === "RUN_COMPLETED" ? runCompletedCounter : runFailedCounter).add(1, { runId });
  };

  // The intentional delay continues the same run leg. Do not charge a crash,
  // reset the timeout, or emit another RUN_STARTED while waiting for the park.
  if (run.status === "RUNNING" && isHierarchicalPipeline(run.pipeline) && isManagerDelay(job) && !currentRunOwner(runId)?.takenOver) {
    return dispatchManager();
  }

  // Counted only for jobs that actually execute (a refused job is not a run).
  logger.info({ runId, jobId: job.id }, "Pipeline run started");
  runCounter.add(1, { runId });

  // NOTE: Run quota is now claimed atomically at the enqueue site (POST
  // /pipelines/:id/run, webhook trigger, scheduled cron) via claimQuota().
  // The runner used to check + increment here, but doing both at enqueue
  // and again at execution time double-counted the run AND introduced a
  // false-negative (the runner's read would see the already-incremented
  // value and fail the run). See ISS-010.

  // BRA-P0-02c-4 crash recovery (flag on only): BullMQ re-delivered this job
  // (retry/stall) while the run is RUNNING/RESUMING → consume one retry or fail.
  // BRA-227 PR-2b-2 (O2): which delivery this is, and whether crash recovery authorised it (the single CAS winner): then a step
  // row another delivery claimed for resumption and never finished belongs to a worker that died, and is taken over.
  const stepDelivery: { workerId: string; redelivered: boolean; recoveryGeneration?: number } = {
    workerId: `${String(job.id ?? "job")}#${job.attemptsMade ?? 0}`, redelivered: isRedelivered(job),
  };
  const redelivered = isRedelivered(job) || currentRunOwner(runId)?.takenOver;
  if (redelivered) {
    const parsedBudget = parseJobBudget((run as { jobBudget?: unknown }).jobBudget);
    const maxRetries = !parsedBudget.ok ? 0 : (parsedBudget.budget?.maxRetries ?? Number.MAX_SAFE_INTEGER);
    const rec = await recoverOrEnd(runId, { tenantId, maxRetries });
    if (rec.action === "lost") {
      logger.warn({ runId }, "Crash recovery lost the race — exiting without side effects");
      return;
    }
    if (rec.action === "failed") {
      // This worker moved the run to FAILED: same bookkeeping as a normal failed finish (rule #9).
      logger.warn({ runId, reason: "retries_exhausted" }, "Crash recovery: retries exhausted — run failed");
      await prisma.activityLog.create({
        data: {
          tenantId,
          actor: "system",
          action: "run.failed",
          resource: "run",
          resourceId: runId,
          details: { reason: "retries_exhausted", maxRetries },
        },
      });
      await publishRunEvent(runId, { type: "RUN_FAILED", error: "Run crashed and the retry allowance is exhausted (retries_exhausted).", costUsd: Number(run.costUsd ?? 0) });
      runFailedCounter.add(1, { runId });
      return;
    }
    if (rec.action === "resumed") {
      stepDelivery.recoveryGeneration = rec.retryCount;
      logger.info({ runId, retryCount: rec.retryCount }, "Crash recovery: resuming from persisted steps");
    }
  }

  // Update status to RUNNING (RESUMING→RUNNING is advanced here too, ADR-0001 (e))
  const startedAt = new Date();
  // BRA-211: a FRESH start (PENDING) is a single-winner status claim: of two jobs for the same PENDING run only the one whose
  // PENDING->RUNNING write lands executes; the other re-reads RUNNING (or loses the CAS) and exits without side effects.
  // A run already RUNNING (resume / redelivery) may only still be RUNNING: one that ended or was paused since the read above
  // is not started again. Between two such jobs the step-row claim decides.
  if (!(await writeLifecycle(runId, tenantId, "RUNNING", { startedAt }, { onlyIfStatus: [run.status] }))) return;
  if (isJobStateDualWriteEnabled()) {
    // Graph mode treats RUNNING→RUNNING as a noop (no write), but `timeoutMs`
    // is a per-leg bound measured from started_at (ADR-0002): refresh it on
    // every pickup exactly as the flag-off path does. Not a lifecycle column.
    await prisma.run.updateMany({ where: { id: runId, status: "RUNNING", ...ownerWhere(runId) }, data: { startedAt } });
  }

  await publishRunEvent(runId, {
    type: "RUN_STARTED",
    pipelineId: run.pipelineId,
    pipelineName: run.pipeline.name,
  });

  // Log activity
  await prisma.activityLog.create({
    data: {
      tenantId: run.pipeline.company.tenantId,
      actor: "system",
      action: "run.execute",
      resource: "run",
      resourceId: runId,
      details: { pipelineId: run.pipelineId, trigger: run.trigger },
    },
  });

  // Hierarchical pipelines have no flat `steps` array — the manager
  // agent synthesises steps at runtime via the delegate tool. Hand
  // off to the hierarchical executor and bail out here. The
  // sequential path below is unchanged for SEQUENTIAL pipelines so
  // every existing customer keeps the exact same behaviour.
  if (isHierarchicalPipeline(run.pipeline)) return dispatchManager();

  // Sort steps and group by order for parallel execution.
  // Defence-in-depth (E5/T2): coalesce a missing `order` to the array index so
  // a legacy/partial step list without explicit orders can't produce NaN
  // comparisons (unstable sort) or collapse every step into one parallel group.
  const allSteps = (run.pipeline.steps as unknown as StepDef[])
    .map((s, idx) => ({ ...s, order: s.order ?? idx }))
    .sort((a, b) => a.order - b.order);

  // ── Step count guard (ISS-009) ─────────────────────────────────────────────
  // Reject pathologically large pipelines before doing any work. The natural
  // language builder caps generated pipelines at 8 steps; a hand-built one
  // can reasonably go higher but 50 is the upper bound of "this is still a
  // workflow, not an abuse pattern."
  if (allSteps.length > MAX_STEPS_PER_RUN) {
    logger.warn(
      { runId, stepCount: allSteps.length, max: MAX_STEPS_PER_RUN },
      "Run rejected — step count exceeds maximum",
    );
    if (
      !(await writeLifecycle(runId, tenantId, "FAILED", {
        error: `Pipeline has ${allSteps.length} steps; maximum is ${MAX_STEPS_PER_RUN}.`,
        completedAt: new Date(),
      }))
    ) {
      return;
    }
    await prisma.activityLog.create({
      data: {
        tenantId,
        actor: "system",
        action: "run.rejected_step_count",
        resource: "run",
        resourceId: runId,
        details: { stepCount: allSteps.length, max: MAX_STEPS_PER_RUN },
      },
    });
    runFailedCounter.add(1, { runId });
    return;
  }

  // AJS-09 b (MILESTONE_EVIDENCE_GATE, default OFF): pin the plan this job is about to run before any step starts.
  // An unreadable pin throws: no step of this job ran, so the queue retries it. The last attempt fails the run instead
  // of leaving it RUNNING with nobody to pick it up.
  const pin = await pinMilestonePlan({ runId, tenantId, steps: run.pipeline.steps }).catch((err) => {
    if ((job.attemptsMade ?? 0) + 1 < (job.opts?.attempts ?? 1)) throw err;
    logger.error({ runId, err }, "milestone plan pin unreadable on the last attempt; run refused");
    return { proceed: false as const, message: "Milestone check could not read this run's plan; nothing was run." };
  });
  if (!pin.proceed) {
    const spentUsd = Number(run.costUsd ?? 0);
    if (!(await writeLifecycle(runId, tenantId, "FAILED", { error: pin.message, completedAt: new Date() }, { onlyIfStatus: ["RUNNING"] }))) return;
    await prisma.activityLog.create({
      data: {
        tenantId, actor: "system", action: "run.milestone_plan_refused", resource: "run", resourceId: runId,
        details: { reason: pin.message },
      },
    });
    await publishRunEvent(runId, { type: "RUN_FAILED", error: pin.message, costUsd: spentUsd });
    runFailedCounter.add(1, { runId });
    return;
  }

  // Group steps by order index — same order = run in parallel
  const stepGroups = new Map<number, StepDef[]>();
  for (const step of allSteps) {
    const group = stepGroups.get(step.order) ?? [];
    group.push(step);
    stepGroups.set(step.order, group);
  }

  const sortedOrders = Array.from(stepGroups.keys()).sort((a, b) => a - b);

  let totalCost = 0;
  let previousOutput: unknown = run.input;
  let failed = false;
  // First failed step's reason — surfaces on run.error so the API and UI
  // show *why* a run failed without forcing callers to fetch run_steps.
  let failureReason: string | null = null;
  // The code beside it when the text alone would say less (spend-cap/refusal-reason.ts).
  let failureSaid: RefusalReason | undefined;

  // Shared memory map — agents can write outputs for subsequent agents to read
  const sharedMemory = new Map<string, unknown>();

  // ── Resume idempotency ───────────────────────────────────────────────
  // A run that paused on ask_user (WAITING_APPROVAL) is re-enqueued from the
  // top. Without this, every already-COMPLETED step would re-execute on
  // resume — re-spending, re-sending, re-charging. So: load prior COMPLETED
  // steps, seed cost from them, and below SKIP + restore them (feeding their
  // persisted output into previousOutput / sharedMemory) instead of re-running.
  // Only the not-yet-completed step (the one that paused) actually re-runs.
  const priorCompleted = await prisma.runStep.findMany({
    where: { runId, status: "COMPLETED", ...ownRunStep(tenantId) },
    select: { id: true, stepIndex: true, output: true, costUsd: true },
    // The newest result of a step wins; an ordered review shows and signs the same one (ordered-review-content.ts).
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const priorByIndex = new Map<number, { id: string; output: unknown; costUsd: number }>();
  for (const ps of priorCompleted) {
    priorByIndex.set(ps.stepIndex, { id: ps.id, output: ps.output, costUsd: Number(ps.costUsd ?? 0) });
  }
  // BRA-227 PR-1: a step parked for approval (EXACT_ACTION_APPROVAL ON) is PENDING with its paid leg(s) on the row; that
  // spend is real and, without this seed, the next pass would forget it (only COMPLETED rows were seeded). Rows without
  // the approval-pause marker (flag OFF = every row) add nothing, so the live behaviour is unchanged.
  const pausedRows = await prisma.runStep.findMany({
    where: { runId, status: "PENDING", run: { pipeline: { company: { tenantId } } } },
    select: { stepIndex: true, output: true, costUsd: true },
  });
  const pausedCost = pausedStepsCostSeed(pausedRows);
  // BRA-335 PR-3: the total of this pass starts from the amounts of ALL step rows of the run (any status), summed in the database, and
  // never below the total the previous pass wrote on the run. The old start counted only COMPLETED + approval-parked rows, so a
  // pause-resume, a retry or a redelivery lost the amounts of FAILED, cut, crashed and replaced rows. The recorded total is a floor
  // because runs of earlier versions hold spend that no row shows (a total is never lowered). `pausedStepsCostSeed` above only feeds
  // the log; which step is skipped is decided as before. `seedCounted` = what the start counted for each row that another delivery
  // can hand to this pass (see `addLeg`).
  const seedRead = await readRunCostSeed(runId, tenantId);
  // KNOWN LIMIT (closed in PR-4; not a regression against the code before PR-3): when the recorded total holds spend that no row shows (X)
  // and the rows hold spend the recorded total never took in (L: a crashed worker's live amount, a single-step rerun), the start is below
  // the real spend by min(X, L); only after a crash (at most one turn) or a rerun. Details: `readRunCostSeed`. The retry gate
  // (`run/router.ts`) starts from the same figure (`startOfPassUsd`).
  const seedCounted = seedRead.counted;
  const seededTotal = startOfPassUsd((run as { costUsd?: unknown }).costUsd, seedRead.totalUsd);
  if (priorByIndex.size > 0 || pausedCost > 0 || seededTotal > 0) {
    totalCost = seededTotal;
    logger.info({ runId, restoredSteps: priorByIndex.size, pausedCost, seededCost: totalCost }, "Resume: restoring completed steps (idempotent skip — no re-execution)");
  }
  // What a step result adds to the run total: its cost minus the part of its own row that the start already counted (a taken-over row's
  // carried amount, a row another worker finished); what was added to that row after the start stays in.
  const addLeg = (result: StepExecutionResult): number =>
    netOfCounted(result.costUsd, result.priorPortionUsd, seedCounted.get(result.stepId), () =>
      logger.warn({ runId, runStepId: result.stepId }, "run total: an unreadable amount on a carried step row; nothing taken out (counted in full)"),
    );
  // Synthetic COMPLETED result for a restored step (no re-run; its cost is
  // already in the seed above, so costUsd: 0 to avoid double-counting).
  const restoredResult = (stepDef: StepDef, prior: { id: string; output: unknown }): StepExecutionResult => ({
    stepId: prior.id,
    status: "COMPLETED",
    reasoning: "(resumed — step already completed before the pause)",
    output: prior.output,
    costUsd: 0,
    toolCallIds: [],
    memoryKey: stepDef.writeMemoryKey,
  });

  // A step can still be at work in a run that is already over (a hard stop); that run keeps its own end and its own reason.
  // Without a stop gate a run that FAILED in another way (a refused takeover beside a step at work) still gets its last write.
  const writeEnd = async (to: "FAILED" | "COMPLETED", extra: Parameters<typeof writeLifecycle>[3]): Promise<boolean> =>
    await writeLifecycle(runId, tenantId, to, extra, { onlyIfStatus: [...STOPPABLE] }) ||
    (!stopGateEnabled() && !isJobStateDualWriteEnabled() && !(await (await import("../governance/engine")).hardStopped(tenantId, runId)) && await writeLifecycle(runId, tenantId, to, extra, { onlyIfStatus: ["FAILED"] }));

  let globalStepIndex = 0;

  for (const orderIndex of sortedOrders) {
    const stepsAtOrder = stepGroups.get(orderIndex)!;

    // Check if run was cancelled/paused externally
    const currentRun = await prisma.run.findUnique({
      where: { id: runId },
      select: { status: true },
    });
    if (
      currentRun?.status === "CANCELLED" ||
      currentRun?.status === "PAUSED" ||
      currentRun?.status === "WAITING_APPROVAL"
    ) {
      // WAITING_APPROVAL is set by tool-executor.ts when it spawns an
      // Approval row — exiting here lets the BullMQ job complete cleanly
      // and waits for /approvals/:id/decide to call enqueueRun() again.
      // Asked before the clock below: the time a person takes is not the run's.
      logger.info({ runId, status: currentRun.status }, "Run stopped externally");
      await publishRunEvent(runId, { type: "RUN_STATUS", status: currentRun.status, reason: "stopped externally" });
      return;
    }

    // ── Wall-clock timeout check (ISS-009) ───────────────────────────────
    // Soft cap: bail before launching the next step group if we're already
    // past the budget. Prevents a slow Claude call inside an in-flight step
    // from being followed by another in-flight step that pushes the run far
    // beyond the limit.
    const elapsed = Date.now() - runStartTime;
    if (elapsed > MAX_RUN_DURATION_MS) {
      logger.warn(
        { runId, elapsedMs: elapsed, limitMs: MAX_RUN_DURATION_MS },
        "Run timed out — wall-clock limit exceeded",
      );
      if (
        !(await writeEnd("FAILED", {
          error: `Run timed out after ${Math.round(elapsed / 1000)}s (limit: ${Math.round(MAX_RUN_DURATION_MS / 1000)}s).`,
          costUsd: totalCost,
          completedAt: new Date(),
        }))
      ) {
        return;
      }
      await prisma.activityLog.create({
        data: {
          tenantId,
          actor: "system",
          action: "run.timeout",
          resource: "run",
          resourceId: runId,
          details: { elapsedMs: elapsed, limitMs: MAX_RUN_DURATION_MS, costUsd: totalCost },
        },
      });
      await publishRunEvent(runId, { type: "RUN_FAILED", error: `Run timed out after ${Math.round(elapsed / 1000)}s.`, costUsd: totalCost });
      runFailedCounter.add(1, { runId });
      return;
    }

    // Check governance rules before each order group
    const governance = await checkGovernance(runId, tenantId, totalCost);
    if (!governance.allowed) {
      governanceStopCounter.add(1, { reason: governance.reason ?? "unknown" });
      logger.warn({ runId, reason: governance.reason }, "Governance stop triggered");

      if (
        !(await writeEnd("FAILED", {
          error: governance.reason,
          costUsd: totalCost,
          completedAt: new Date(),
        }))
      ) {
        return;
      }

      await prisma.activityLog.create({
        data: {
          tenantId: run.pipeline.company.tenantId,
          actor: "system",
          action: "run.governance_stop",
          resource: "run",
          resourceId: runId,
          details: { reason: governance.reason, costUsd: totalCost },
        },
      });

      await publishRunEvent(runId, { type: "RUN_FAILED", error: governance.reason ?? "Governance stop", costUsd: totalCost });
      return;
    }

    // BRA-P0-04d: adım grubu başı kalp atışı (bayrak kapalıysa no-op, 30 sn kısıtlı).
    await beatRun(runId, tenantId);

    // AJS-09 (MILESTONE_EVIDENCE_GATE, default OFF): a person approves this stage before any of its steps starts. The evidence of
    // the earlier stages comes first, so nobody is asked about a stage that cannot run. A stage that is already done asks nothing.
    let stageApproved = false; // only a passed approval; the executor refuses a step of a gated stage without it
    const isOpen = stepsAtOrder.every((_s, idx) => priorByIndex.has(globalStepIndex + idx));
    if (!isOpen && stageNeedsApproval(run.pipeline.steps, globalStepIndex)) {
      const name = stepsAtOrder[0].name;
      const held = await holdForMilestone({
        tenantId, companyId: run.pipeline.companyId, runId, ownerUserId: run.ownerUserId ?? null, planVersion: run.planVersion,
        steps: run.pipeline.steps, stepIndex: globalStepIndex, stepName: name,
      }, name, false);
      const approval = held ? null : await passStageApproval({ tenantId, runId, firstIndex: globalStepIndex, steps: run.pipeline.steps });
      if (held?.status === "FAILED" || approval?.kind === "refused") {
        failed = true;
        failureReason = held?.reasoning ?? (approval?.kind === "refused" ? approval.message : null);
        break;
      }
      if (approval?.kind !== "open") {
        const current = await prisma.run.findUnique({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { status: true } });
        await publishRunEvent(runId, {
          type: "RUN_STATUS",
          status: current?.status ?? "PAUSED",
          reason: approval?.kind === "waiting" ? approval.reason : waitingFor([held]),
        });
        return;
      }
      stageApproved = true;
    }

    const isParallel = stepsAtOrder.length > 1;

    if (isParallel) {
      // ── Parallel execution ──────────────────────────────────────────────────
      logger.info(
        { runId, order: orderIndex, count: stepsAtOrder.length },
        `Executing ${stepsAtOrder.length} parallel steps at order ${orderIndex}`,
      );

      // which steps of the group are restored from the snapshot taken at this job's start (they ran nowhere in this job)
      const fromSnapshot = stepsAtOrder.map((_s, idx) => priorByIndex.has(globalStepIndex + idx));
      const budget = { spentUsd: totalCost, counted: seedCounted, activeSteps: fromSnapshot.filter((done) => !done).length };
      const start = (stepDef: StepDef, idx: number, memory = sharedMemory) => {
        const prior = priorByIndex.get(globalStepIndex + idx);
        // Resume: a step already COMPLETED before the pause is restored, not re-run.
        return prior
          ? Promise.resolve(restoredResult(stepDef, prior))
          : executeStep(runId, stepDef, globalStepIndex + idx, previousOutput, memory, { ...stepDelivery, stageApproved, budget });
      };
      const parallelResults = isOrderedReviewGateEnabled() && stepsAtOrder.some(hasOrderedReview)
        ? await runReviewedGroup(stepsAtOrder, start, new Map(sharedMemory))
        : await Promise.allSettled(stepsAtOrder.map((stepDef, idx) => start(stepDef, idx)));

      globalStepIndex += stepsAtOrder.length;

      // BRA-360: a replacement worker owns the next run write, including the group total.
      const lostOwnership = parallelResults.some((r) => r.status === "fulfilled" && r.value.lostOwnership);

      // Collect parallel outputs — merge into an array for next sequential step
      const parallelOutputs: unknown[] = [];
      let stepFailed = false;
      let interrupted = false;
      // teyit #391 r2 Y-r2-1: a sibling that another worker COMPLETED while this one waited (`lateCompleted`). If this job itself
      // ran, resumed or failed a step of the group it is the one that carries the run on (the finisher exits on its own parked
      // sibling): the finished sibling is restored. If it did nothing itself, the finisher carries the run: stand down.
      const lateCount = parallelResults.filter((pr) => pr.status === "fulfilled" && pr.value.lateCompleted).length;
      const didWork = parallelResults.some(
        (pr, j) => pr.status === "rejected" || (!fromSnapshot[j] && !pr.value.lateCompleted && pr.value.status !== "INTERRUPTED"),
      );
      const standDownLate = lateCount > 0 && !didWork;

      for (let j = 0; j < parallelResults.length; j++) {
        const pr = parallelResults[j];
        const stepDef = stepsAtOrder[j];

        if (pr.status === "rejected") {
          logger.error({ runId, step: stepDef.name, err: pr.reason }, "Parallel step threw unexpectedly");
          stepFailed = true;
          // Capture first parallel failure as the run-level reason. Multiple
          // parallel failures are logged individually but only the first
          // surfaces on run.error to keep the field readable.
          if (!failureReason) {
            failureReason = pr.reason instanceof Error
              ? `Parallel step "${stepDef.name}" threw: ${pr.reason.message}`
              : `Parallel step "${stepDef.name}" threw unexpectedly.`;
          }
          continue;
        }

        const result = pr.value;

        if (result.lateCompleted) {
          // finished by another worker: its cost and tool calls are counted there (the cost seed of this job predates it, so it
          // is added here only when this job carries the run on); the run_step.complete record was written by the finisher
          if (standDownLate) {
            interrupted = true;
            continue;
          }
          totalCost += addLeg(result);
          parallelOutputs.push(result.output);
          if (result.memoryKey) sharedMemory.set(result.memoryKey, result.output);
          continue;
        }

        totalCost += addLeg(result);

        // E3/T2 (§2.3a-2): a turn-boundary interrupt is neither a completion
        // nor a failure — the step is back at PENDING, the run stays
        // PAUSED/CANCELLED for a takeover. Skip the completion bookkeeping.
        if (result.status === "INTERRUPTED") {
          interrupted = true;
          continue;
        }

        if (result.status === "FAILED") {
          stepFailed = true;
          if (!failureReason) {
            failureReason = result.reasoning ?? `Parallel step "${stepDef.name}" failed.`;
            failureSaid = result.errorReason;
          }
          logger.error({ runId, step: stepDef.name, reason: result.reasoning }, "Parallel step failed");
        } else {
          parallelOutputs.push(result.output);

          // Write to shared memory if key specified
          if (result.memoryKey) {
            sharedMemory.set(result.memoryKey, result.output);
          }
        }

        // Track tool calls
        if (result.toolCallIds.length > 0) {
          await incrementMeter(tenantId, "tool_calls", result.toolCallIds.length);
        }

        await prisma.activityLog.create({
          data: {
            tenantId,
            actor: "system",
            action: "run_step.complete",
            resource: "run_step",
            resourceId: result.stepId,
            details: { runId, step: stepDef.name, costUsd: result.costUsd, parallel: true },
          },
        });
      }

      // teyit #391 r3 (Codex P2): a job that stands down carries nothing — its cost seed predates what the carrier added, so
      // writing it would overwrite the carrier's run cost with a stale value.
      if (lostOwnership) return;
      if (!standDownLate && !(await saveRunCost(runId, totalCost))) return;
      await beatRun(runId, tenantId); // BRA-P0-04d: adım sonu

      // E3/T2 (§2.3a-2): exit exactly like the order-group boundary check —
      // WITHOUT the finalize block below, which would overwrite the paused
      // run with COMPLETED/FAILED (the last-order-group case never reaches
      // another boundary check). The run keeps whatever status the interrupt
      // requester set (PAUSED/CANCELLED).
      if (interrupted) {
        const current = await prisma.run.findUnique({ where: { id: runId }, select: { status: true } });
        logger.info(
          { runId, order: orderIndex, status: current?.status },
          "Run interrupted at a turn boundary (pause/handoff) — exiting without finalize",
        );
        await publishRunEvent(runId, {
          type: "RUN_STATUS",
          status: current?.status ?? "PAUSED",
          reason: standDownLate && !parallelResults.some((pr) => pr.status === "fulfilled" && pr.value.status === "INTERRUPTED")
            ? "another worker finished the step and carries the run"
            : waitingFor(parallelResults.map((pr) => pr.status === "fulfilled" ? pr.value : null)),
        });
        return;
      }

      if (stepFailed) {
        failed = true;
        break;
      }

      // Pass merged parallel outputs to next step
      previousOutput = parallelOutputs.length === 1 ? parallelOutputs[0] : parallelOutputs;

    } else {
      // ── Sequential execution (single step at this order) ────────────────────
      const stepDef = stepsAtOrder[0];

      logger.info(
        { runId, step: stepDef.name, order: orderIndex },
        `Executing step ${globalStepIndex + 1}/${allSteps.length}`,
      );

      // Resume: skip + restore an already-COMPLETED step instead of re-running it.
      const priorSeq = priorByIndex.get(globalStepIndex);
      const result = priorSeq
        ? restoredResult(stepDef, priorSeq)
        : await executeStep(runId, stepDef, globalStepIndex, previousOutput, sharedMemory, {
            ...stepDelivery, stageApproved, budget: { spentUsd: totalCost, counted: seedCounted, activeSteps: 1 },
          });
      globalStepIndex += 1;

      if (result.lostOwnership) return;

      // BRA-227 PR-2b-2 O1 (sequential group): the step was completed by ANOTHER worker while this one waited for its park. That
      // worker carries the run on (one run = one live job); this one did nothing and exits without finalizing. (A parallel group
      // decides this per group above: there the finisher can be the one that exits.)
      if (result.lateCompleted) {
        logger.info({ runId, step: stepDef.name }, "Step was completed by another worker while this one waited — standing down (that worker carries the run)");
        return;
      }
      totalCost += addLeg(result);

      if (!(await saveRunCost(runId, totalCost))) return;
      await beatRun(runId, tenantId); // BRA-P0-04d: adım sonu

      // E3/T2 (§2.3a-2): turn-boundary interrupt — the step is back at
      // PENDING, the run stays PAUSED/CANCELLED. Exit like the order-group
      // boundary check does, and crucially BEFORE the finalize block (a
      // last-group interrupt would otherwise flip the paused run to
      // COMPLETED and fire RUN_COMPLETED).
      if (result.status === "INTERRUPTED") {
        const current = await prisma.run.findUnique({ where: { id: runId }, select: { status: true } });
        logger.info(
          { runId, step: stepDef.name, status: current?.status },
          "Run interrupted at a turn boundary (pause/handoff) — exiting without finalize",
        );
        await publishRunEvent(runId, {
          type: "RUN_STATUS",
          status: current?.status ?? "PAUSED",
          reason: waitingFor([result]),
        });
        return;
      }

      if (result.status === "FAILED") {
        failed = true;
        // Capture the failed step's reason so the run-level error field reflects
        // why the run died — without this users see {status:"FAILED", error:null}
        // and have no way to tell whether it was BYOK missing, governance stop,
        // or an upstream Anthropic 429. Run.error is the single field most UI
        // surfaces show by default.
        failureReason = result.reasoning ?? `Step "${stepDef.name}" failed.`;
        failureSaid = result.errorReason;
        logger.error({ runId, step: stepDef.name, reason: result.reasoning }, "Step failed");
        break;
      }

      // Write to shared memory if key specified
      if (result.memoryKey) {
        sharedMemory.set(result.memoryKey, result.output);
      }

      previousOutput = result.output;

      if (result.toolCallIds.length > 0) {
        await incrementMeter(tenantId, "tool_calls", result.toolCallIds.length);
      }

      await prisma.activityLog.create({
        data: {
          tenantId,
          actor: "system",
          action: "run_step.complete",
          resource: "run_step",
          resourceId: result.stepId,
          details: {
            runId,
            step: stepDef.name,
            costUsd: result.costUsd,
            toolCalls: result.toolCallIds.length,
          },
        },
      });
    }
  }

  // BRA-155: the budget gate above runs BEFORE each order group, so the last group's spend was never
  // checked: a run whose final step overshot the job budget ended COMPLETED. Re-check the FINAL total
  // strictly (only an overshoot stops it; reaching the limit while finishing is a success), like the
  // hierarchical runner. Inert for a run with no jobBudget.
  // A run that waits for a person is not measured either: the job that ends it later does it.
  const waits = !failed && (await prisma.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { status: true } }))?.status === "WAITING_APPROVAL";
  if (!failed && !waits) {
    const finalBudget = await checkGovernance(runId, tenantId, totalCost, { finalJobBudget: true });
    if (!finalBudget.allowed) {
      failed = true;
      failureReason = finalBudget.reason ?? "Job budget exceeded";
      failureSaid = afterWork(refusalReason(failureReason)) ?? undefined; // the work ran and was paid
      governanceStopCounter.add(1, { reason: finalBudget.reason ?? "unknown" });
      logger.warn({ runId, reason: finalBudget.reason, costUsd: totalCost }, "Final job-budget check failed — run marked FAILED");
    }
  }

  // Finalize run. Not measured above: it ends here only while it still waits. After a yes in between, the job of that decision
  // measures and ends it.
  const end = (extra: Parameters<typeof writeLifecycle>[3]): Promise<boolean> => waits
    ? writeLifecycle(runId, tenantId, "COMPLETED", extra, { onlyIfStatus: ["WAITING_APPROVAL"] }) : writeEnd(failed ? "FAILED" : "COMPLETED", extra);
  if (
    !(await end({
      output: { lastStepOutput: previousOutput } as any,
      costUsd: totalCost,
      // Surface the first failed step's reasoning at run-level. Without this,
      // callers see {status:"FAILED", error:null} and must fetch run_steps to
      // learn the cause. Truncate at 500 chars — reset emails / governance
      // stop messages tend to fit; full step output stays in run_steps.error.
      error: failed ? (failureReason ?? "Run failed for an unspecified reason.").slice(0, 500) : null,
      completedAt: new Date(),
    }))
  ) {
    // Run was paused/cancelled/moved from outside: no completion side effects.
    if (!failed) await tellHeld(runId, tenantId);
    return;
  }

  await prisma.activityLog.create({
    data: {
      tenantId: run.pipeline.company.tenantId,
      actor: "system",
      action: failed ? "run.failed" : "run.completed",
      resource: "run",
      resourceId: runId,
      details: { totalCost, stepCount: allSteps.length },
    },
  });

  // Record metrics
  const runDuration = Date.now() - runStartTime;
  if (failed) {
    await publishRunEvent(runId, { type: "RUN_FAILED", error: (failureReason ?? "Run failed for an unspecified reason.").slice(0, 500), costUsd: totalCost, ...(failureSaid ? { errorReason: failureSaid } : {}) });
  } else {
    await publishRunEvent(runId, { type: "RUN_COMPLETED", costUsd: totalCost, durationMs: runDuration });
  }
  runDurationHistogram.record(runDuration, { status: failed ? "FAILED" : "COMPLETED" });
  runCostHistogram.record(totalCost, { runId });
  if (failed) {
    runFailedCounter.add(1, { runId });
  } else {
    runCompletedCounter.add(1, { runId });
  }

  logger.info(
    { runId, status: failed ? "FAILED" : "COMPLETED", totalCost, durationMs: runDuration },
    "Pipeline run finished",
  );
}

/**
 * Enqueue a pipeline run for processing.
 *
 * attempts=2 — single retry with 30s backoff covers transient Anthropic
 * 529 / 503 / network blips. The agent loop already retries the LLM
 * request internally; this outer retry only re-fires if the worker
 * itself crashed mid-run (rare but expensive for the user when it
 * happens). Set removeOnFail.count high enough that operators have
 * something to inspect when investigating real failures.
 */
export async function enqueueRun(runId: string, opts: { jobId?: string } = {}): Promise<string> {
  // Capture tenantId at enqueue time so the worker can assert it back
  // out of the job payload before doing any DB work — defence-in-depth
  // against a leaked Redis connection or a future code path that
  // accidentally lifts a runId from one tenant into another tenant's
  // request context. See processRun() for the verification step.
  const run = await prisma.run.findUnique({
    where: { id: runId },
    select: { pipeline: { select: { company: { select: { tenantId: true } } } } },
  });
  const tenantId = run?.pipeline?.company?.tenantId;
  if (!tenantId) {
    throw new Error(`enqueueRun: run ${runId} not found or has no tenant`);
  }

  const job = await runQueue.add(
    "execute-run",
    { runId, tenantId },
    {
      // BRA-P0-03e: yalnız PENDING süpürücüsü sabit jobId verir (aynı koşu için ikinci ekleme
      // BullMQ'da mevcut işi döndürür, yinelenen iş yaratmaz). Diğer çağıranlar otomatik id
      // kullanmaya devam eder: retry/onay sonrası yeniden kuyruğa alma engellenmesin.
      ...(opts.jobId ? { jobId: opts.jobId } : {}),
      attempts: 2,
      backoff: { type: "exponential", delay: 30_000 },
      removeOnComplete: { count: 100 },
      removeOnFail: { count: 200 },
    },
  );
  logger.info({ runId, jobId: job.id }, "Run enqueued");
  return job.id!;
}

/**
 * Initialize the pipeline runner worker.
 * Call this on server startup.
 *
 * lockDuration / stalledInterval / maxStalledCount come from the
 * createWorker DEFAULT_WORKER_OPTS in lib/queue.ts — pipeline runs hit
 * Claude with potentially long tool-use loops, and the BullMQ default
 * 30s lock would expire mid-run and trigger re-pickup mid-execution
 * (double-billing the tenant + duplicate side effects).
 *
 * Concurrency comes from RUN_WORKER_CONCURRENCY (default 1). With
 * RUN_WORKER_ENABLED=false this process does not consume the queue (API-only;
 * a separate worker process owns it — see runStandaloneWorker).
 */
export function initPipelineRunner(policy?: ScheduledFailurePolicy): void {
  if (!isWorkerEnabled()) {
    logger.info("Pipeline runner worker disabled (RUN_WORKER_ENABLED=false)");
    return;
  }
  const concurrency = resolveRunWorkerConcurrency();
  createWorker<RunJobData>("pipeline-runs", processRunTracked(policy), { concurrency });
  logger.info({ concurrency }, "Pipeline runner worker initialized");
}

/**
 * Entry for a dedicated worker process (no HTTP server). Starts both workers
 * regardless of RUN_WORKER_ENABLED and drains them on SIGTERM/SIGINT so an
 * in-flight run is finished (or re-queued by BullMQ's stall check), not lost.
 * afterDrain (e.g. telemetry flush) runs once the workers have drained or the
 * drain timed out. Returns the shutdown function for callers/tests.
 */
export function runStandaloneWorker(afterDrain?: () => Promise<void>, policy?: ScheduledFailurePolicy): () => Promise<void> {
  startCpuMeter(); // EK4-06: this process does nothing but runs
  createWorker<RunJobData>("pipeline-runs", processRunTracked(policy), {
    concurrency: resolveRunWorkerConcurrency(),
  });
  initScheduledTickWorker(policy);
  const shutdown = async () => {
    logger.info("Worker shutting down — draining in-flight jobs");
    await closeWorkers();
    if (afterDrain) await afterDrain().catch(() => undefined);
  };
  let signalled = false;
  const onSignal = () => {
    // A repeated signal while draining is ignored (one drain, not a second kill);
    // the force-exit timer below bounds the whole shutdown, including afterDrain.
    if (signalled) return;
    signalled = true;
    const force = setTimeout(() => {
      logger.error("Forced worker exit — shutdown did not finish in time");
      process.exit(1);
    }, resolveWorkerDrainTimeoutMs() + 5_000);
    force.unref();
    void shutdown().finally(() => process.exit(0));
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  return shutdown;
}

// ─── Scheduled pipelines — BullMQ JobScheduler (E4) ───────────────────────
//
// Replaces the previous in-process node-cron Map. The old design registered
// crons ONLY at boot (initScheduledPipelines) and dropped them on SIGTERM, so
// runtime create/patch/delete never took effect until a restart (G1) and a
// process bounce could silently drop a fire (G4). BullMQ JobScheduler holds
// the repeat state in Redis, so:
//   - register/remove happen at request time from the router (G1 closed),
//   - the schedule survives a process restart (G4 closed),
//   - a fixed jobSchedulerId=pipeline.id makes re-registration idempotent, so
//     even two API processes sharing one Redis produce ONE scheduler (G2).
//
// CRITICAL durability contract: SIGTERM must NOT touch the schedulers.
// removeJobScheduler is called ONLY on pipeline delete/disable, never on
// shutdown — see stopScheduledPipelines() below.

/** Name given to every scheduled-tick job produced by a JobScheduler. */
export const SCHEDULED_TICK_JOB = "scheduled-run";

interface ScheduledTickData {
  pipelineId: string;
}

/**
 * Register (or update) the BullMQ repeat schedule for a SCHEDULED pipeline.
 *
 * Idempotent by construction: jobSchedulerId = pipeline.id. Calling this again
 * with a changed pattern updates the existing scheduler in place; it never
 * spawns a second one. Invalid cron patterns are logged and skipped (no
 * scheduler created) so a bad PATCH can't wedge the queue.
 *
 * The firing timezone is the schedule's own (OTO-04, schedule-clock.ts), else
 * pinned to env.SCHEDULER_TZ (default "UTC") so the
 * wall-clock firing time is deterministic and matches the old node-cron
 * behavior on the (TZ-unpinned → UTC) prod container.
 */
export async function registerSchedule(pipeline: {
  id: string;
  schedule: string | null;
  scheduleTimeZone: string | null;
}): Promise<void> {
  if (!pipeline.schedule || !cron.validate(pipeline.schedule)) {
    logger.warn(
      { pipelineId: pipeline.id, schedule: pipeline.schedule },
      "registerSchedule skipped — invalid cron pattern",
    );
    return;
  }

  const tz = zoneOf(pipeline);
  // Target the DEDICATED schedule queue — NOT runQueue. See scheduleQueue's
  // doc in lib/queue.ts: keeping schedulers off the run queue is what prevents
  // the two workers from racing (and the execute-run regression where a tick
  // worker no-op-ACKs a real run job).
  await scheduleQueue.upsertJobScheduler(
    pipeline.id,
    { pattern: pipeline.schedule, tz },
    {
      name: SCHEDULED_TICK_JOB,
      data: { pipelineId: pipeline.id } satisfies ScheduledTickData,
    },
  );
  logger.info(
    { pipelineId: pipeline.id, schedule: pipeline.schedule, tz },
    "Scheduled pipeline registered (BullMQ JobScheduler)",
  );
}

/**
 * Remove the BullMQ repeat schedule for a pipeline. Safe to call when no
 * scheduler exists (BullMQ returns false; we don't treat that as an error).
 * This is the ONLY place a scheduler is torn down — pipeline delete/disable.
 */
export async function removeSchedule(pipelineId: string): Promise<void> {
  const removed = await scheduleQueue.removeJobScheduler(pipelineId);
  logger.info({ pipelineId, removed }, "Scheduled pipeline scheduler removed");
}

/** TTL for the per-slot tick dedup key: longer than a daily slot, not forever. */
const TICK_SLOT_TTL_SECONDS = 25 * 60 * 60;

/** Process-local counter of fail-closed skips caused by Redis dedup errors. */
let tickDedupErrorCount = 0;
export function getTickDedupErrorCount(): number {
  return tickDedupErrorCount;
}

/**
 * The planned fire time of a tick, in exact epoch ms (NO rounding: a
 * sub-minute cron such as a 6-field node-cron pattern would otherwise collapse
 * two real fires into one slot).
 *
 * BullMQ JobScheduler creates each tick job at the previous fire with
 * `delay` = ms until the next planned fire, so `timestamp + delay` is stable
 * across redeliveries of the same fire. Returns null when the job carries no
 * timestamp; there is then no stable slot (a `Date.now()` fallback would make
 * every delivery unique and dedup would silently do nothing).
 */
export function tickSlotMs(job: Job<ScheduledTickData>): number | null {
  if (typeof job.timestamp !== "number") return null;
  const delay = typeof job.opts?.delay === "number" ? job.opts.delay : 0;
  return job.timestamp + delay;
}

/** Max wait for the dedup SET. lib/redis uses maxRetriesPerRequest:null + an
 * offline queue, so with Redis down `set` never rejects; it just waits. */
const TICK_DEDUP_TIMEOUT_MS = 3_000;

/**
 * Claim (pipelineId, slot) with Redis SET NX EX. true = we own the slot.
 * FAIL-CLOSED: a Redis error or a timeout skips the tick (a double run spends
 * money; a missed scheduled run is visible and recoverable by a manual run).
 * Narrowest acceptable exception: no stable slot (slotMs null) -> warn and
 * proceed WITHOUT dedup, since there is nothing to key on.
 * At-most-once by design: if the process dies after the key is taken but
 * before run.create, that slot is lost. No DEL on failure paths, because
 * claimQuota has no rollback.
 */
type TickSlotClaim = "claimed" | "duplicate" | "unavailable";

async function claimTickSlot(pipelineId: string, slotMs: number | null): Promise<TickSlotClaim> {
  if (slotMs === null) {
    logger.warn(
      { pipelineId },
      "Scheduled tick has no stable slot (job.timestamp missing) — running WITHOUT dedup",
    );
    return "claimed";
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      redis.set(`pipeline:tick:${pipelineId}:${slotMs}`, "1", "EX", TICK_SLOT_TTL_SECONDS, "NX"),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`tick dedup SET timed out after ${TICK_DEDUP_TIMEOUT_MS}ms`)),
          TICK_DEDUP_TIMEOUT_MS,
        );
      }),
    ]);
    return res === "OK" ? "claimed" : "duplicate";
  } catch (err) {
    tickDedupErrorCount += 1;
    logger.warn(
      { pipelineId, slotMs, err, tickDedupErrors: tickDedupErrorCount },
      "Scheduled tick skipped — Redis dedup unavailable (fail-closed)",
    );
    return "unavailable";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Coarse skip-log dedup window: at most 1 row per (pipeline, reason) per hour. */
const TICK_SKIP_LOG_TTL_SECONDS = 3600;

/** Reasons a scheduled tick is deliberately skipped (activity_log details.reason). */
export type TickSkipReason =
  | "paused"
  | "not_scheduled"
  | "company_inactive"
  | "missed_slot"
  | "duplicate_tick"
  | "dedup_unavailable"
  | "quota_exhausted"
  | "waiting_approval"
  | "waiting_milestone"
  | "overlap"
  | "admission_lost"
  | "scope_stop"
  | "computer_task"
  | DigestSkipReason;

/**
 * Persist a deliberate tick skip to activity_log (rule #9). Best-effort: a log
 * failure is swallowed (warn) and never changes the skip decision or throws
 * into the scheduler. details carry ids/reason only — no prompt/content/secrets.
 * Log dedup via Redis SET NX (key carries no tenant info): duplicate_tick ->
 * one row per (pipelineId, slot); every other reason -> coarse key
 * (pipelineId, reason) with a 1h TTL, so a persistent skip cause (paused
 * company, exhausted quota) writes at most 1 row/hour/reason instead of one per
 * tick. dedup_unavailable skips dedup (Redis is the thing that is down), and so
 * does scope_stop: every tick a safety stop refused is on record with its latch. A
 * failing/slow dedup key fails OPEN for the log only (the row is written anyway).
 */
async function logTickSkip(
  tenantId: string,
  pipelineId: string,
  reason: TickSkipReason,
  extra: Record<string, unknown> = {},
  dedupSlotMs: number | null = null,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    let dedupKey: string | null = null;
    let dedupTtl = TICK_SKIP_LOG_TTL_SECONDS;
    if (reason === "duplicate_tick" && dedupSlotMs !== null) {
      dedupKey = `pipeline:tick-skip:${pipelineId}:${dedupSlotMs}`;
      dedupTtl = TICK_SLOT_TTL_SECONDS;
    } else if (reason !== "dedup_unavailable" && reason !== "duplicate_tick" && reason !== "scope_stop") {
      dedupKey = `pipeline:tick-skip:${pipelineId}:${reason}`;
    }
    if (dedupKey !== null) {
      try {
        const res = await Promise.race([
          redis.set(dedupKey, "1", "EX", dedupTtl, "NX"),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("tick-skip log dedup timed out")), TICK_DEDUP_TIMEOUT_MS);
          }),
        ]);
        if (res !== "OK") return; // this skip is already logged (slot / hour window)
      } catch (err) {
        logger.warn({ pipelineId, err }, "Tick-skip log dedup unavailable — logging anyway");
      }
    }
    await prisma.activityLog.create({
      data: {
        tenantId,
        actor: "system",
        action: "pipeline.schedule.skip",
        resource: "pipeline",
        resourceId: pipelineId,
        details: { pipelineId, reason, ...extra },
      },
    });
  } catch (err) {
    logger.warn({ pipelineId, reason, err }, "Failed to write pipeline.schedule.skip activity log");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * BRA-P2-06 — freshness filter for the overlap guard's PENDING/RUNNING arm. A
 * stuck run (dead worker, lost job) must not lock the pipeline forever, so only
 * runs with recent liveness count. Thresholds are derived from the run module's
 * own constants (no new magic numbers):
 *  - PENDING: fresh while younger than PENDING_MAX_AGE_MS (the sweeper requeues
 *    it, then fails it as pending_orphaned past that age).
 *  - RUNNING, dual-write ON: heartbeatAt within jobStaleAfterMs() (the inbox
 *    "stuck" threshold, so a long step/hierarchical run that keeps beating is
 *    never stale); heartbeatAt NULL falls back to updatedAt within
 *    PENDING_MAX_AGE_MS.
 *  - RUNNING, dual-write OFF: no heartbeat is written and the column is not even
 *    named (pre-migration schema safe) → updatedAt within PENDING_MAX_AGE_MS, the
 *    same generous bound, so a normal long run is never mistaken for stale.
 *  - Dual-write ON, PENDING arm: only state NULL or READY (a real run waiting to
 *    start). DRAFT/PLANNED also map to legacy PENDING (job-state.ts TO_LEGACY) but
 *    are not started by the sweeper/worker, so they must not block ticks.
 *  - Known trade-off: with the flag ON a single step longer than jobStaleAfterMs()
 *    stops heartbeating → the run turns stale and the guard lifts (same as the
 *    inbox "stuck" definition).
 */
function liveRunFreshness(nowMs: number): Prisma.RunWhereInput {
  const maxAgeCutoff = new Date(nowMs - PENDING_MAX_AGE_MS);
  if (!isJobStateDualWriteEnabled()) {
    return { status: { in: ["PENDING", "RUNNING"] }, updatedAt: { gte: maxAgeCutoff } };
  }
  const hbCutoff = new Date(nowMs - jobStaleAfterMs());
  return {
    OR: [
      {
        status: "PENDING",
        OR: [{ state: null }, { state: "READY" }],
        updatedAt: { gte: maxAgeCutoff },
      },
      {
        status: "RUNNING",
        OR: [
          { heartbeatAt: { gte: hbCutoff } },
          { heartbeatAt: null, updatedAt: { gte: maxAgeCutoff } },
        ],
      },
    ],
  };
}

/**
 * The tick body a scheduled JobScheduler enqueues on each fire. Exported so it
 * can be unit-tested directly (the old inline node-cron callback could not be).
 *
 * Fire-time re-checks (G3): the pipeline may have been disabled, re-scheduled,
 * or switched away from SCHEDULED trigger since the scheduler was registered,
 * and the company may have been paused. All are re-loaded from the DB here so a
 * stale scheduler that briefly outlives a mutation cannot produce a run.
 *
 * Idempotency (A2): this worker MUST be registered with attempts:1 (see
 * initScheduledTickWorker). claimQuota has no rollback, so a retry after a
 * post-claim throw would double-bill. We never retry the tick.
 */
export async function processScheduledTick(
  job: Job<ScheduledTickData>,
  policy?: ScheduledFailurePolicy,
  workerStartedAt?: number,
): Promise<void> {
  const { pipelineId } = job.data;

  const pipeline = await prisma.pipeline.findUnique({
    where: { id: pipelineId },
    select: {
      id: true,
      ...(policy === currentSchedulePolicy ? { schedulePolicy: { select: { revision: true } } } : {}),
      enabled: true,
      trigger: true,
      schedule: true,
      scheduleTimeZone: true,
      companyId: true,
      pipelineType: true, steps: true, // KOD-02: whether it is a task for a computer
      company: { select: { status: true, tenantId: true } },
    },
  });

  if (!pipeline) await assertRowIsReallyGone();

  // G3 — pipeline gone / disabled / no longer SCHEDULED / schedule cleared.
  if (
    !pipeline ||
    !pipeline.enabled ||
    pipeline.trigger !== "SCHEDULED" ||
    !pipeline.schedule
  ) {
    // A deleted pipeline has no tenant to scope a row to: logger only.
    if (pipeline?.company?.tenantId) {
      await logTickSkip(
        pipeline.company.tenantId,
        pipelineId,
        pipeline.enabled ? "not_scheduled" : "paused",
      );
    }
    logger.info(
      {
        pipelineId,
        exists: !!pipeline,
        enabled: pipeline?.enabled,
        trigger: pipeline?.trigger,
      },
      "Scheduled tick skipped — pipeline not an enabled SCHEDULED pipeline",
    );
    return;
  }

  // Re-check company status at fire time — a paused/archived workspace
  // shouldn't keep burning scheduled runs.
  if (!pipeline.company || pipeline.company.status !== "ACTIVE") {
    if (pipeline.company?.tenantId) {
      await logTickSkip(pipeline.company.tenantId, pipelineId, "company_inactive", {
        companyStatus: pipeline.company.status,
      });
    }
    logger.info(
      { pipelineId, companyStatus: pipeline.company?.status ?? "missing" },
      "Scheduled run skipped — company not active",
    );
    return;
  }

  // Idempotency (BRA-P1-04c): one run per (pipeline, planned slot). Taken
  // before the quota claim so a duplicate tick never burns quota.
  const slotMs = tickSlotMs(job);
  // Boot reconciliation replaces overdue jobs with the next future fire.
  // Cron selects strictly after startup, including when a slot equals it.
  // Compare against a fixed boundary, never processing time: normal queue
  // latency after startup must not suppress a valid fire.
  if (slotMs !== null && workerStartedAt !== undefined && slotMs <= workerStartedAt) {
    await logTickSkip(pipeline.company.tenantId, pipelineId, "missed_slot", { slotMs, workerStartedAt });
    await markMissed({ tenantId: pipeline.company.tenantId, pipelineId }, lastStart(slotMs, workerStartedAt, pipeline.schedule, zoneOf(pipeline)));
    return;
  }
  const slotClaim = await claimTickSlot(pipelineId, slotMs);
  if (slotClaim !== "claimed") {
    logger.info(
      { pipelineId, slotMs },
      "Scheduled tick skipped — slot already claimed or dedup unavailable",
    );
    await logTickSkip(
      pipeline.company.tenantId,
      pipelineId,
      slotClaim === "duplicate" ? "duplicate_tick" : "dedup_unavailable",
      { slotMs },
      // Redis is the thing that is down for "unavailable": no NX key to use.
      slotClaim === "duplicate" ? slotMs : null,
    );
    if (slotClaim === "unavailable" && slotMs !== null) await markMissed({ tenantId: pipeline.company.tenantId, pipelineId }, slotMs);
    return;
  }

  // BRA-P1-04-N2 / BRA-P2-06 overlap guard: the same pipeline already has a run
  // parked in WAITING_APPROVAL (reason waiting_approval) or an unfinished
  // PENDING/RUNNING run that is not stale (reason overlap) → do NOT open a second
  // run and do NOT burn quota. Placed AFTER the slot claim and BEFORE the quota
  // claim: the slot stays consumed (at-most-once per slot — a redelivered/
  // duplicate tick can never start a late run once the run resolves) and a skipped
  // tick costs no quota. Tenant-scoped; a query error propagates (tick never
  // retried, no run is created = fail-closed).
  // Two ordered queries so the reason is deterministic: WAITING_APPROVAL first
  // (approval-parked run is the operator-actionable cause), then PENDING/RUNNING.
  // OTO-02 (APPROVALS_WAIT, default OFF): one waiting run is passed by once (waiting-schedule.ts).
  const findWaiting = () => approvalsWait() ? heldByWaiting(prisma, { tenantId: pipeline.company.tenantId, pipelineId: pipeline.id }) : prisma.run.findFirst({
    // A plan or spec being read on the phone (KOD-07) starts nothing, so it holds nothing back either.
    where: { pipelineId: pipeline.id, tenantId: pipeline.company.tenantId, status: "WAITING_APPROVAL", NOT: { id: { startsWith: draftAnchorPrefix } } },
    select: { id: true },
  });
  let waitingRun = await findWaiting();
  // An anchor of a phone question is no run of the user: past its deadline it holds nothing.
  if (waitingRun && waitingRun.id.startsWith(executionAnchorPrefix)) {
    const { tenantId } = pipeline.company;
    await runWithTenant(tenantId, () => tenantTx(tx => closeLapsedAnchors(tx, { tenantId, pipelineId: pipeline.id })));
    waitingRun = await findWaiting();
  }
  if (waitingRun) {
    logger.info(
      { pipelineId, waitingRunId: waitingRun.id, slotMs },
      "Scheduled tick skipped — previous run is waiting for approval",
    );
    await logTickSkip(pipeline.company.tenantId, pipelineId, "waiting_approval", {
      slotMs,
      waitingRunId: waitingRun.id,
    });
    return;
  }
  const milestoneRunId = await waitingForMilestone(prisma, pipeline.company.tenantId, pipelineId);
  if (milestoneRunId) {
    logger.info({ pipelineId, waitingRunId: milestoneRunId, slotMs }, "Scheduled tick skipped — previous run waits for its milestone record");
    await logTickSkip(pipeline.company.tenantId, pipelineId, "waiting_milestone", { slotMs, waitingRunId: milestoneRunId });
    return;
  }
  const findActive = () => prisma.run.findFirst({
    where: {
      pipelineId: pipeline.id,
      tenantId: pipeline.company.tenantId,
      ...liveRunFreshness(Date.now()),
    },
    select: { id: true, status: true },
  });
  let activeRun = await findActive();
  if (activeRun?.id.startsWith(proposalPrefix)) {
    const { tenantId } = pipeline.company;
    await runWithTenant(tenantId, () => tenantTx(tx => closeLapsedProposals(tx, { tenantId, pipelineId: pipeline.id })));
    activeRun = await findActive();
  }
  if (activeRun) {
    logger.info(
      { pipelineId, activeRunId: activeRun.id, status: activeRun.status, slotMs },
      "Scheduled tick skipped — previous run still PENDING/RUNNING (overlap)",
    );
    await logTickSkip(pipeline.company.tenantId, pipelineId, "overlap", {
      slotMs,
      activeRunId: activeRun.id,
      activeRunStatus: activeRun.status,
    });
    return;
  }

  const scope = { tenantId: pipeline.company.tenantId, companyId: pipeline.companyId, pipelineId };
  // KOD-02 (COMPUTER_TARGET, default OFF): a person chooses the computer of such a task; a schedule has nobody to ask.
  if (await onlyOnComputer(pipeline)) {
    logger.info({ pipelineId, slotMs }, "Scheduled tick skipped — a computer task is started by a person");
    await logTickSkip(scope.tenantId, pipelineId, "computer_task", { slotMs });
    return;
  }
  // ONY-05 b (GOVERNANCE_SCOPE_STOP, default OFF): under a global Stop or a lock on an agent this pipeline can reach,
  // no run is created: it would only be refused, burn quota and count toward the scheduled-failure pause.
  const stop = await checkScopeLatchForPipeline(pipelineId, scope.tenantId);
  if (!stop.allowed) {
    logger.info({ pipelineId, latchId: stop.latch?.id, slotMs }, "Scheduled tick skipped — global stop or agent lock");
    await logTickSkip(scope.tenantId, pipelineId, "scope_stop", { slotMs, latchId: stop.latch?.id ?? null, stopReason: stop.reason });
    return;
  }
  // SOH-09: a digest pipeline's frequency and cost are bound to the shared
  // limit before quota or run. First look without a lock, in its own
  // tenant-bound transaction (spend holds are tenant-only); an admitted digest
  // is decided again below, under the lock.
  type DigestSkip = Extract<DigestAdmission, { kind: "skip" }>;
  const skipDigest = async (skip: DigestSkip) => {
    logger.info({ pipelineId, reason: skip.reason, slotMs }, "Scheduled digest skipped — frequency or shared limit");
    await logTickSkip(scope.tenantId, pipelineId, skip.reason, { slotMs, ...skip.details });
    // Best effort and at most one per digest gap; a slow push never holds up the next tick.
    void notifyDigestSkipped(scope, skip.reason);
  };
  const digest = await admitDigest(scope);
  if (digest.kind === "skip") return skipDigest(digest);
  const isDigest = digest.kind === "admit";
  const data = {
    pipelineId, trigger: "scheduled", status: "PENDING" as const, input: {},
    tenantId: scope.tenantId, workspaceId: scope.companyId,
  };
  const underPolicy = policy === currentSchedulePolicy;
  // OTO-06: this schedule runs for a person, whose computer may take its computer steps.
  const bound = await scheduleSession(scope);
  // Configured workers, and every digest, lock and recheck before admission. The quota claim
  // and run insert roll back together. Redis is never called under this lock.
  const told: PausedHere = {};
  const admitLocked = () => tenantTx(async tx => {
    if (bound) await holdScheduleOwner(tx, scope, bound);
    // SOH-09 b: digests of one company queue on one lock, taken before the pipeline's own.
    if (isDigest && !(await lockCompanyDigests(tx, scope))) {
      return { skip: { kind: "skip", reason: "digest_budget_unreadable", details: { cause: "digest_set_changed" } } satisfies DigestSkip };
    }
    await lockSchedule(tx, scope);
    const current = await tx.pipeline.findFirst({
      where: { id: pipelineId, companyId: scope.companyId, company: { tenantId: scope.tenantId, status: "ACTIVE" },
        enabled: true, trigger: "SCHEDULED", schedule: pipeline.schedule },
      select: { id: true, schedule: true, scheduleTimeZone: true, steps: true, ...(underPolicy ? { schedulePolicy: { select: { revision: true } } } : {}) },
    });
    if (!current || current.schedulePolicy?.revision !== pipeline.schedulePolicy?.revision) return null;
    // Another slot may have admitted a run while this tick waited for the lock.
    const waits = approvalsWait();
    const overlap = (waits && await heldByWaiting(tx, scope)) || await tx.run.findFirst({
      where: { pipelineId, tenantId: scope.tenantId, OR: [...(waits ? [] : [{ status: "WAITING_APPROVAL" as const }]), liveRunFreshness(Date.now())],
        NOT: { id: { startsWith: draftAnchorPrefix } } },
      select: { id: true },
    });
    if (overlap || await waitingForMilestone(tx, scope.tenantId, pipelineId) || (underPolicy && await reconcileSchedule(tx, scope, policy, told))) return null;
    // Frequency, company cap and remaining room again, now that no other digest of this company can be admitted.
    const decided = isDigest ? await digestAdmission(tx, scope) : null;
    if (decided?.kind === "skip") return { skip: decided };
    const claim = await claimQuota(scope.tenantId, "runs", tx);
    // Model-spend allowance only: a job budget bounds model calls (MAL-01) and
    // never unlocks paid tools, which still need a run budget.
    const jobBudget = decided?.kind === "admit" && decided.jobBudget ? { jobBudget: decided.jobBudget } : {};
    const session = bound && claim.claimed ? await admitToSession(tx, scope, current) : null;
    if (session) await joinSession(tx, session.sessionId);
    const owner = session ? { ownerUserId: session.ownerUserId } : {};
    return { claim, run: claim.claimed ? await tx.run.create({ data: { ...data, ...jobBudget, ...owner } }) : null };
  // Read the latest policy after acquiring the lock. Distinct pipelines can
  // safely serialize on the meter UPSERT without losing a claimed tick.
  }, { isolationLevel: "ReadCommitted" });
  const admitted = underPolicy && !isDigest && !bound ? await admitLocked() : await (async () => {
    if (policy && !underPolicy && await stopForScheduledFailures(scope, policy)) return null;
    // Bound to the tenant: spend holds are invisible to the system scope.
    if (isDigest || bound) return runWithTenant(scope.tenantId, admitLocked);
    const claim = await claimQuota(scope.tenantId, "runs");
    return { claim, run: claim.claimed ? await prisma.run.create({ data }) : null };
  })();
  if (told.paused) void notifySchedulePaused(scope);
  if (!admitted) {
    // The slot is used up: a digest that lost it under the lock (another run, an edit, a pause) leaves a record too.
    if (isDigest) await logTickSkip(scope.tenantId, pipelineId, "admission_lost", { slotMs });
    return;
  }
  if (admitted.skip) return skipDigest(admitted.skip);
  const { claim, run } = admitted;
  if (!run) {
    logger.warn(
      { pipelineId, tenantId: scope.tenantId, value: claim.value, limit: claim.limit },
      "Scheduled run skipped — quota exhausted",
    );
    await logTickSkip(scope.tenantId, pipelineId, "quota_exhausted", { slotMs });
    return;
  }

  await enqueueRun(run.id);

  // Persist last fire time for the dashboard (T5). Best-effort: a failure to
  // stamp lastRunAt must not fail the tick (the run is already enqueued).
  await prisma.pipeline
    .update({ where: { id: pipeline.id }, data: { lastRunAt: new Date() } })
    .catch((err) => logger.warn({ pipelineId, err }, "Failed to stamp lastRunAt"));

  logger.info({ pipelineId, runId: run.id }, "Scheduled pipeline run enqueued");
}

/**
 * Start the worker that consumes scheduled-tick jobs.
 *
 * Runs on the DEDICATED "pipeline-schedules" queue — NOT the "pipeline-runs"
 * queue that initPipelineRunner's execute-run worker consumes. This isolation
 * is load-bearing: BullMQ delivers each job to exactly one worker per queue
 * regardless of job.name, so if this worker shared "pipeline-runs" with the
 * execute-run worker they would race for every job. That race caused two
 * failures: (1) a scheduled-tick job grabbed by the execute-run worker →
 * runId=undefined and the scheduled run is dropped; (2) FAR worse, an
 * execute-run job grabbed by this tick worker → it isn't a SCHEDULED_TICK_JOB,
 * so the job is ACK'd but the pipeline never runs, silently swallowing manual
 * POST /:id/run, webhook, and approval-resume runs at random. Separate queues
 * mean each queue has one worker and the two job types can never cross-consume.
 *
 * The scheduled tick itself does NOT execute the pipeline — it creates a Run
 * and calls enqueueRun(), which puts an "execute-run" job on runQueue where
 * processRun (the sole "pipeline-runs" consumer) picks it up.
 *
 * attempts is NOT overridable per-job for scheduler-produced jobs the way
 * enqueueRun sets it, so we hard-cap retries at the worker's own default of 1.
 * See processScheduledTick doc (A2): claimQuota has no rollback, so a
 * post-claim throw must not be retried by BullMQ.
 */
export function initScheduledTickWorker(policy?: ScheduledFailurePolicy): void {
  const workerStartedAt = Date.now();
  createWorker<ScheduledTickData>("pipeline-schedules", async (job) => {
    // Defensive: the schedule queue only ever carries SCHEDULED_TICK_JOB jobs
    // (registerSchedule is the only producer). This guard is belt-and-braces
    // against a future producer accidentally targeting this queue — a foreign
    // job is left alone rather than mis-processed as a tick.
    if (job.name !== SCHEDULED_TICK_JOB) {
      logger.warn(
        { jobId: job.id, jobName: job.name },
        "Scheduled-tick worker received an unexpected job name on pipeline-schedules — ignoring",
      );
      return;
    }
    await processScheduledTick(job as Job<ScheduledTickData>, policy, workerStartedAt);
  });
  logger.info("Scheduled-tick worker initialized (queue=pipeline-schedules)");
}

/**
 * Reconcile Redis schedulers against the DB on boot (replaces the old
 * boot-only registration). Registers every enabled SCHEDULED pipeline of an
 * ACTIVE company, and removes any orphan scheduler in Redis whose pipeline is
 * gone / disabled / no longer SCHEDULED (G1/SCHED-04 — a deleted pipeline must
 * not keep a live scheduler after a restart).
 */
export async function initScheduledPipelines(): Promise<void> {
  // BR-P0-004: boot-time reconciliation across every tenant's pipelines.
  return runWithoutTenant("boot:init-scheduled-pipelines", () => initScheduledPipelinesImpl());
}

async function initScheduledPipelinesImpl(): Promise<void> {
  // A process that sees no pipelines would take every schedule for an orphan and remove it below.
  await assertDatabaseIsReadable();
  const pipelines = await prisma.pipeline.findMany({
    where: {
      enabled: true,
      trigger: "SCHEDULED",
      schedule: { not: null },
      company: { status: "ACTIVE" },
    },
    select: { id: true, schedule: true, scheduleTimeZone: true, company: { select: { tenantId: true } } },
  });

  const desired = new Set(pipelines.map((p) => p.id));
  await markMissedStarts(new Map(pipelines.map((p) => [p.id, p.company?.tenantId])));

  // Register/refresh all desired schedules.
  for (const pipeline of pipelines) {
    await registerSchedule(pipeline);
  }

  // Remove orphan schedulers: anything in Redis not in the desired set.
  // Enumerate the DEDICATED schedule queue (schedulers live there now, not on
  // runQueue).
  const existing = await scheduleQueue.getJobSchedulers(0, -1);
  let orphans = 0;
  for (const sched of existing) {
    const id = sched.key ?? sched.id;
    if (id && !desired.has(id)) {
      await removeSchedule(id);
      orphans++;
    }
  }

  logger.info(
    { registered: desired.size, orphansRemoved: orphans },
    "Scheduled pipelines reconciled (BullMQ JobScheduler)",
  );
}

/**
 * OTO-04: registering a schedule again replaces a planned start that has passed by the next one. Before that,
 * note it: nobody was there to start it. Best effort, it never holds the schedules up.
 */
async function markMissedStarts(tenants: Map<string, string | undefined>): Promise<void> {
  if (!scheduleClockEnabled()) return;
  try {
    const now = Date.now();
    for (const held of await scheduleQueue.getJobSchedulers(0, -1)) {
      const pipelineId = held.key ?? held.id;
      const tenantId = pipelineId ? tenants.get(pipelineId) : undefined;
      if (!pipelineId || !tenantId || held.next === undefined || held.next > now) continue;
      // By the clock it was registered with: the schedule may have another one now.
      const missed = held.pattern ? lastStart(held.next, now, held.pattern, held.tz ?? env.SCHEDULER_TZ) : held.next;
      await logTickSkip(tenantId, pipelineId, "missed_slot", { slotMs: missed });
      await markMissed({ tenantId, pipelineId }, missed);
    }
  } catch (err) {
    logger.warn({ err }, "Missed starts of schedules not marked");
  }
}

/**
 * SIGTERM hook. Under BullMQ JobScheduler the repeat state lives in Redis, so
 * a graceful shutdown MUST NOT remove the schedulers — doing so would delete
 * every schedule on every deploy. This is intentionally a no-op; schedulers
 * are only torn down by pipeline delete/disable via removeSchedule().
 */
export function stopScheduledPipelines(): void {
  logger.info("stopScheduledPipelines — no-op (JobScheduler state is durable in Redis)");
}
