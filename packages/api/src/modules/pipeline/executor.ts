import { fenceForeignData, isMemberInput } from "./foreign-data";
import { stepAgent } from "./step-agent";
import { tenantKeyProviderAuthority } from "../../lib/provider-authority";
import { createResumeGuard, ResumeClaimError } from "../agent/resume-claim";
import { stopGateEnabled } from "../governance/scope-stop";
import { createScopeStopGuard } from "./scope-stop-guard";
import { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { auditToolInput } from "../memory/capture-log";
import { publishRunEvent } from "../../lib/runEvents";
import {
  runAgentLoop,
  HandoffInterrupt,
  ApprovalPauseInterrupt,
  buildHandoffResumeNote,
  type AgentGovContext,
  type Author,
  type AgentLoopResult,
} from "../agent/claude";
import { isHandoffTriggerEligible } from "../../services/provider-chain";
import { resolveTakeoverConfig } from "../../services/takeover-config";
import type { AIClientConfig, ChatMessage } from "../../services/ai-client";
import { maybeOpenAutoHandoff } from "../run/handoff.trigger";
import { AppError } from "../../middleware/error";
import { agentEffort } from "../../services/reasoning-effort";
import { spendStopEventFields } from "../spend-cap/spend-stop";
import type { RefusalReason } from "../spend-cap/refusal-reason";
import { markThrown } from "../spend-cap/refusal-mark";
import { withSpan, toolCallCounter, stepDurationHistogram } from "../../lib/telemetry";
import { listConnectorToolsForTenant, selectAgentConnectorTools } from "../marketplace/dynamic-tools";
import type { ToolDefinition } from "../agent/registry";
import { ActionRefusedError } from "../agent/action-refused";
import { requireToolNames, storedToolNames } from "./stored-tools";
import { TARGET_LIST_TOOL } from "../external/agent-targets";
import { keepSignedConnectors, readMemory } from "./ordered-review-content";
import { hasOrderedReview } from "./ordered-review-signer";
import { requireStepApproval } from "./step-approval";
import { holdForMilestone } from "./milestone-park";
import { STAGE_NOT_APPROVED, stageNeedsApproval } from "./stage-approval";
import { runStepWithModelMode } from "./model-mode-runner";
import { keptAnswer, stoppedAnswerField } from "./stopped-answer";
import { isExactActionApprovalEnabled } from "../approval/exact-action";
import { approvalsWait } from "../approval/wait-switch";
import { authorsIn, readResult } from "./second-read";
import { readerOf, secondReadEnabled, stepCapUsd, withoutReader } from "./second-read-choice";
import { localFallbackNote } from "../spend-cap/local-fallback";
import { modelAllowanceMicros, runLimitOf, stepAllowanceMicros, type GroupBudget } from "./loop-budget";
import { createPaidSpend, loadSpendBudget, priorCostUnreadable } from "../approval/paid-spend";
import {
  buildApprovalPauseMarker,
  buildApprovalResumeGuidance,
  buildResumeClaimMarker,
  isFreshResumeClaim,
  PARK_WAIT,
  readApprovalPauseMarker,
  readCheckpointMessages,
  readResumeClaim,
  safeCost,
  toolNameOfApproval,
  type PausedApprovalView,
} from "./approval-resume";
import { approvedNotDone, followAskedAgain, notDoneText, runApprovedPausedCalls, type ReplayOutcome } from "./approved-calls";
import { createStepCostTail, writeStepCostFloor } from "./step-cost";
import { createModelCosts, type ModelCosts } from "./model-cost";
import { currentRunOwner } from "../run/owner-context";
import { ownRunStep } from "../run/own-run-step";
import { runWithTenant } from "../../lib/tenant-context";
import type { RerunStand } from "../run/rerun-stand";
import { endRepeatNobodyTakes, endReplacedRepeats, hasAnswer, NOT_BEGUN, RUN_CANCELLED, RUN_CHANGED, RUN_STOPPED } from "../run/waiting-repeat";
import { asksInTurns, hearAgain, lastAttempt, type LastAttempt } from "./goes-on";
import { outsideActionSaved, ownedWrite, stillOwnsRun } from "../run/run-owner";
import type { ComputerOutcome } from "../run/executor-worker";

/**
 * E3/T6 takeover plan (§2.5): a CLAIMED handoff for THIS run+stepIndex means the
 * agent loop must resume the leaving provider's transcript on the tenant-chosen
 * takeover provider instead of starting the step fresh. Resolved once at the top
 * of executeStep; null on every normal (non-handoff) step.
 */
interface StepTakeover {
  /** The row the handoff interrupted; the leg after it has a row of its own. */
  leftStepId: string | null;
  claimedAt: Date | null;
  ledgerId: string;
  aiConfig: AIClientConfig;
  /** The model picked for the handoff, when the provider does not list it and `aiConfig.model` runs instead. */
  unknownModel?: string;
  resumeMessages: ChatMessage[];
  /** KOD-10: who wrote those messages. */
  wroteBefore: Author[];
}

/**
 * Resolve a CLAIMED handoff for this run+stepIndex into a takeover plan (§2.5).
 * Returns null when there's no claimed handoff for this step (the overwhelming
 * common case) OR when the takeover config can't be resolved (a vanished cloud
 * link / prod keyless-local without baseUrl) — in that case the ledger is marked
 * FAILED and the step runs fresh rather than stalling, so the run doesn't hang on
 * an unresolvable takeover. resumeMessages = frozen checkpoint messages + the
 * handoff-note user turn the loop resumes from; a step-boundary handoff
 * (empty messages) yields an empty resume set → the step runs fresh under the
 * takeover provider.
 */
async function resolveStepTakeover(
  runId: string,
  stepIndex: number,
): Promise<StepTakeover | null> {
  const ledger = await prisma.handoffLedger.findFirst({
    where: { runId, stepIndex, status: "CLAIMED" },
    orderBy: { claimedAt: "desc" },
  });
  if (!ledger) return null;

  let aiConfig: AIClientConfig;
  try {
    aiConfig = await resolveTakeoverConfig(ledger);
  } catch (err) {
    // The claim already validated the target (T5 assertValidTakeoverTarget), so
    // this is the rare "config drifted after claim" path. Mark the ledger FAILED
    // and let the step run fresh — never hang the run on an unresolvable takeover.
    logger.warn(
      { runId, stepIndex, handoffId: ledger.id, err },
      "takeover config unresolvable — marking handoff FAILED, running step fresh",
    );
    await prisma.handoffLedger
      .update({ where: { id: ledger.id }, data: { status: "FAILED", completedAt: new Date() } })
      .catch(() => { /* best-effort */ });
    return null;
  }

  // Frozen checkpoint messages + the handoff note (§2.5). A step-boundary
  // handoff froze { messages: [] } → no resume context; the step runs fresh
  // under the takeover provider (still a valid takeover).
  const checkpoint = ledger.checkpoint as unknown as
    | { messages?: ChatMessage[]; turn?: number }
    | null;
  const frozen = checkpoint?.messages ?? [];
  const resumeMessages: ChatMessage[] =
    frozen.length > 0
      ? [
          ...frozen,
          {
            role: "user",
            content: buildHandoffResumeNote(
              ledger.fromProvider,
              checkpoint?.turn ?? 0,
              ledger.contextSummary ?? "No prior context captured.",
            ),
          },
        ]
      : [];

  const picked = ledger.toModel?.trim();
  return { ledgerId: ledger.id, leftStepId: ledger.runStepId, claimedAt: ledger.claimedAt, aiConfig, resumeMessages, wroteBefore: authorsIn(checkpoint),
    ...(picked && picked !== aiConfig.model ? { unknownModel: picked.slice(0, 200) } : {}) };
}

/**
 * BRA-227 PR-1 (EXACT_ACTION_APPROVAL ON only): a step that paused for approval is PENDING on its own row with the
 * approval-pause marker in `output`. When the run is re-enqueued after the decision, this claims that row (PENDING ->
 * RUNNING, atomically) so the step resumes on the SAME row from its persisted checkpoint plus a guidance note that states
 * the CURRENT status of each paused approval. Returns:
 *   - { kind: "none" }      no paused row: the step starts fresh (the overwhelming common case),
 *   - { kind: "resume" }    the claimed row + messages + the cost the paused leg(s) already used,
 *   - { kind: "lost" }      another worker claimed it first: this one must not run the step again (at most one resumption).
 * An unreadable checkpoint is default-deny: the paused row is closed FAILED with the reason and the step starts fresh
 * (a fresh run asks for a NEW approval; nothing runs silently).
 */
type PausedStepClaim =
  | { kind: "none" }
  | { kind: "lost" | "waiting" }
  /**
   * the step already COMPLETED while this worker waited for its park (another worker finished it): this worker must NOT run it
   * again. Whether it must also stand down is the RUNNER's call (it knows the group, teyit #391 r2 Y-r2-1): in a sequential group
   * the worker that finished the step carries the run on, so this one stands down; in a parallel group the finisher usually
   * exits (a sibling of its own is parked), so the worker that DID claim a paused sibling carries the run and restores this row.
   * `output`/`costUsd` are the finished row's, for that restore.
   */
  | { kind: "completed"; rowId: string; output: unknown; costUsd: number }
  | {
      kind: "resume";
      rowId: string;
      resumeMessages: ChatMessage[];
      checkpointMessages: ChatMessage[];
      approvalViews: PausedApprovalView[];
      approvalIds: string[];
      priorCostUsd: number;
      /** BRA-227 PR-3 r4 P2: the stored paused-leg cost was negative / not a number (`safeCost` made it 0; the paid-call budget treats it as unknown) */
      priorCostUnreadable: boolean;
      /** the `startedAt` this claim wrote: the CAS key of the re-park write (teyit r4 B-5), so only the CURRENT claimant parks the row again */
      claimedAt: Date;
      /**
       * the row was the RUNNING, dead worker's claim (O2): the run-cost seed skips RUNNING rows, so the caller carries the row's
       * earlier legs itself (teyit #391 Dizi-2).
       */
      takenOver: boolean;
    };

/**
 * `delivery` (BRA-227 PR-2b-2, O2): who is claiming. `workerId` (job id + attempt) is stamped on the claim; `crashRecovered` says
 * crash recovery (recoverCrashedRun 'resumed' = the single CAS winner, `recoveryGeneration` = its retryCount) authorised THIS
 * delivery, so a FRESH claim of an EARLIER generation belongs to a worker that died after claiming: it is taken over (CAS on
 * started_at) instead of standing down.
 */
export interface StepDelivery {
  budget?: GroupBudget;
  /** The row a manual rerun set RUNNING while this call works (run/router.ts): it is not another worker's attempt to wait for. */
  rerunOf?: string;
  /** The run as the person found it who asked for the rerun; only when it was over (run/rerun-stand.ts). */
  rerunStand?: RerunStand;
  /** The runner passed the approval of this step's stage in this job, or the stage needs none (stage-approval.ts). */
  stageApproved?: boolean;
  workerId?: string;
  /** The queue gives this job out again. */
  redelivered?: boolean;
  /** run.retryCount returned by recoverCrashedRun('resumed'); undefined = this delivery was NOT crash-recovered. */
  recoveryGeneration?: number;
  /**
   * run.retryCount as the step starts. An ORDINARY delivery stamps its claim with it, so a crash-recovered delivery (generation =
   * the retryCount recovery produced) never takes a LIVE claim made after that recovery for a dead worker's (teyit #391 Dizi-1).
   */
  currentGeneration?: number;
}

/** Same BullMQ job (id before the `#attempt`): a redelivery of the job whose earlier attempt made the claim. */
function sameJob(by: string | undefined, workerId: string | undefined): boolean {
  if (!by || !workerId) return false;
  const id = (w: string) => (w.includes("#") ? w.slice(0, w.lastIndexOf("#")) : w);
  return id(by) === id(workerId);
}

/**
 * PROVIDER_SPEND_CAP: a rerun on a run that is over writes `rerun_claim` = `started_at` on the row it works on. Only with that mark does
 * the ledger take its reservations (guard_spend_hold).
 */
const claimsHold = (delivery: StepDelivery) => !!delivery.rerunStand && process.env.PROVIDER_SPEND_CAP === "true";

async function claimPausedStepRow(
  runId: string, stepIndex: number, tenantId: string, delivery: StepDelivery = {},
  /** Only this parked row (lastAttempt), without waiting for another one. Gone or taken meanwhile: another worker has the step. */
  only: string | null = null,
): Promise<PausedStepClaim> {
  const tenantScope = { run: { pipeline: { company: { tenantId } } } };
  let takenOver: { approvalIds: string[] } | null = null;
  let takeoverAt: Date | null = null;
  // An approval can be decided before the ORIGINAL worker parked its row (another tool of the same turn still running): the
  // row is then RUNNING without a marker. Wait (bounded) for the park instead of starting a second execution next to it.
  const deadline = Date.now() + PARK_WAIT.maxMs;
  let waited = false;
  let row: { id: string; startedAt: Date | null; output: unknown; transcript: unknown; costUsd: unknown } | undefined;
  for (;;) {
    const candidates = await prisma.runStep.findMany({
      where: { runId, stepIndex, status: { in: ["PENDING", "RUNNING"] }, ...(only ? { id: only } : delivery.rerunOf ? { id: { not: delivery.rerunOf } } : {}), ...tenantScope },
      orderBy: { createdAt: "desc" },
      select: { id: true, status: true, output: true, transcript: true, costUsd: true, startedAt: true, createdAt: true },
    });
    // another worker already claimed the paused row and is resuming it right now: stand down (at most one resumption)
    const live = candidates.find((c) => c.status === "RUNNING" && isFreshResumeClaim(c.output));
    if (live) {
      const claim = readResumeClaim(live.output);
      // stand down unless crash recovery authorised THIS delivery AND the claim is from an EARLIER generation (a dead worker's):
      // an ordinary duplicate job, an old-format claim (no approvals to resume from), our own or a same-generation live claim
      // ... AND the claim is this very job's own earlier attempt (same BullMQ job id): another job's live claim is never ours to
      // take, even when it is of an older generation (teyit #391 r2 O-yeni-1: the redelivered J1 must not take over J2's LIVE claim)
      if (delivery.recoveryGeneration === undefined || !claim?.approvalIds || claim.gen >= delivery.recoveryGeneration) return { kind: "lost" };
      if (!sameJob(claim.by, delivery.workerId)) return { kind: "lost" };
      // A takeover in the same millisecond must still invalidate the previous key.
      takeoverAt = new Date(Math.max(Date.now(), (live.startedAt?.getTime() ?? 0) + 1));
      const won = await prisma.runStep.updateMany({
        where: { id: live.id, status: "RUNNING", startedAt: live.startedAt, ...tenantScope },
        data: { startedAt: takeoverAt, output: buildResumeClaimMarker(takeoverAt, delivery.workerId, claim.approvalIds, delivery.recoveryGeneration) as unknown as Prisma.InputJsonValue },
      });
      if (won.count !== 1) return { kind: "lost" };
      logger.warn({ runId, stepIndex, runStepId: live.id, deadClaim: claim.by ?? null, by: delivery.workerId }, "Crash-recovered delivery took over the paused row of a worker that died after claiming it");
      // A final turn may have landed between the candidate read and takeover.
      const current = await prisma.runStep.findFirst({
        where: { id: live.id, status: "RUNNING", startedAt: takeoverAt, ...tenantScope },
        select: { id: true, startedAt: true, output: true, transcript: true, costUsd: true },
      });
      if (!current) return { kind: "lost" };
      row = current;
      takenOver = { approvalIds: claim.approvalIds };
      break;
    }
    row = candidates.find((c) => c.status === "PENDING" && readApprovalPauseMarker(c.output));
    if (row) {
      // teyit #391 r2 Y-r2-2: a parked row whose approval is still PENDING is NOT ours to resume. The model would be told
      // "not decided yet, do not call it" and could finish the step without the action; the later approval then restores that
      // step as COMPLETED and the human-approved action never runs. The decision of THAT approval enqueues its own job.
      const pending = await prisma.approval.count({
        where: { id: { in: (await followAskedAgain({ runId, tenantId, approvalIds: readApprovalPauseMarker(row.output)!.approvalIds, messages: [] })).approvalIds }, runId, tenantId, status: "PENDING" },
      });
      if (pending > 0) {
        logger.info({ runId, stepIndex, runStepId: row.id, pending }, "Paused row still has an undecided approval — standing down (that decision resumes it)");
        return { kind: "waiting" };
      }
      break;
    }
    const since = Date.now() - PARK_WAIT.runningWindowMs;
    const racing = candidates.some((c) => c.status === "RUNNING" && (c.startedAt ?? c.createdAt).getTime() >= since);
    if (!racing || Date.now() >= deadline) {
      // O1 (BRA-227 PR-2b-2): a step that COMPLETED while we WAITED (the original worker finished it) is no longer a candidate, but
      // it must not start a second time. Whether this worker carries the run on is decided by the runner (see the claim type).
      // Only after a real wait: a step started on its own (no racing row) is not touched by an older COMPLETED row of the index
      // (a re-run of the step, teyit #391 D-4).
      if (waited) {
        const done = await prisma.runStep.findFirst({
          where: { runId, stepIndex, status: "COMPLETED", ...tenantScope },
          orderBy: { createdAt: "desc" },
          select: { id: true, output: true, costUsd: true },
        });
        if (done) return { kind: "completed", rowId: done.id, output: done.output, costUsd: safeCost(done.costUsd) };
      }
      return { kind: only ? "lost" : "none" };
    }
    waited = true;
    await new Promise((resolve) => setTimeout(resolve, PARK_WAIT.pollMs));
  }
  // a taken-over row is RUNNING and its output is the dead worker's claim (it carries the approval ids)
  const marker = takenOver ?? readApprovalPauseMarker(row.output)!;
  let messages = readCheckpointMessages(row.transcript);
  const parkedWith = marker.approvalIds;
  if (messages) ({ approvalIds: marker.approvalIds, messages } = await followAskedAgain({ runId, tenantId, approvalIds: marker.approvalIds, messages }));
  if (!messages) {
    if (process.env.RUN_TOOL_LOOP === "true") throw new ResumeClaimError(false);
    const closed = await prisma.runStep.updateMany({
      where: { id: row.id, status: takenOver ? "RUNNING" : "PENDING", startedAt: takeoverAt ?? row.startedAt, ...tenantScope },
      data: {
        status: "FAILED",
        reasoning: "Approval-pause checkpoint unreadable — the step is re-run from scratch and asks for a new approval.",
        error: "approval-pause checkpoint unreadable",
        completedAt: new Date(),
      },
    });
    if (closed.count !== 1) return { kind: "lost" };
    // The approved, not yet consumed grant belonged to the step that just lost its checkpoint. The fresh run could otherwise
    // consume it for the same action without a new approval. Revoke = mark consumed (consumeGrant takes only consumedAt NULL
    // rows); the human's decision itself stays untouched.
    const revoked = await prisma.approval.updateMany({
      where: { id: { in: marker.approvalIds }, runId, status: "APPROVED", consumedAt: null, ...tenantScope },
      data: { consumedAt: new Date() },
    });
    logger.warn({ runId, stepIndex, runStepId: row.id, revokedGrants: revoked.count }, "Approval-pause checkpoint unreadable — closing the paused row FAILED, revoking its grants, step runs fresh (default-deny)");
    return { kind: "none" };
  }
  let claimedAt = takeoverAt ?? new Date();
  if (!takenOver) {
    // Asked again since it was parked: the claim names the new cards, so the messages it leaves behind have to name them too.
    // A worker that takes over from this one would not find its call in them otherwise.
    const followed = parkedWith.some((id) => !marker.approvalIds.includes(id));
    claimedAt = new Date();
    const claimed = await ownedWrite(runId, (db) => db.runStep.updateMany({
      where: { id: row!.id, status: "PENDING", ...tenantScope },
      data: { status: "RUNNING", startedAt: claimedAt, ...(claimsHold(delivery) ? { rerunClaim: claimedAt } : {}), reasoning: "", error: null, output: buildResumeClaimMarker(claimedAt, delivery.workerId, marker.approvalIds, delivery.recoveryGeneration ?? delivery.currentGeneration ?? 0) as unknown as Prisma.InputJsonValue,
        ...(followed ? { transcript: { ...row!.transcript as Prisma.JsonObject, messages } as unknown as Prisma.InputJsonValue } : {}) },
    }));
    if (claimed.count !== 1) return { kind: "lost" };
  }
  const approvals = await prisma.approval.findMany({
    where: { id: { in: marker.approvalIds }, runId, tenantId },
    select: { id: true, status: true, type: true, metadata: true },
  });
  const byId = new Map(approvals.map((a) => [a.id, a]));
  const approvalViews = marker.approvalIds.flatMap((id) => {
    const a = byId.get(id);
    return a ? [{ id: a.id, status: a.status, type: a.type, toolName: toolNameOfApproval(a.metadata) }] : [];
  });
  const guidance = buildApprovalResumeGuidance(approvalViews, marker.approvalIds.length === 0,
    only !== null && marker.approvalIds.length === 0 && asksInTurns(messages))
    + (messages.some((m) => m.refused === "later") ? " A result above that says the action was not started is not finished: if it is still needed, call it again with exactly the same input." : "");
  return {
    kind: "resume",
    rowId: row.id,
    resumeMessages: [...messages, { role: "user", content: guidance }],
    // BRA-227 PR-2b-1 (R): the pieces executeStep needs to let the executor run the approved calls BEFORE the model is asked
    checkpointMessages: messages,
    approvalViews,
    approvalIds: marker.approvalIds,
    priorCostUsd: safeCost(row.costUsd),
    priorCostUnreadable: priorCostUnreadable(row.costUsd),
    claimedAt,
    takenOver: takenOver !== null,
  };
}

export interface StepDef {
  name: string;
  agentRole: string;
  order: number;
  config?: Record<string, unknown>;
  /** If true, this step runs in parallel with other steps at the same order index */
  parallel?: boolean;
  /** Memory keys this step should read from shared run context */
  readMemoryKeys?: string[];
  /** Memory key to store this step's output under (for subsequent steps) */
  writeMemoryKey?: string;
}

export interface StepExecutionResult {
  stepId: string;
  /** INTERRUPTED (E3/T2 §2.3a-2): the loop exited gracefully at a turn
   * boundary (pause/handoff) — the step went back to PENDING, the run must
   * NOT be finalized. Neither a completion nor a failure. */
  status: "COMPLETED" | "FAILED" | "INTERRUPTED";
  reasoning: string;
  /** AJS-09: INTERRUPTED because the run waits for this; said to whoever follows the run live. */
  waitReason?: string;
  output: unknown;
  costUsd: number;
  toolCallIds: string[];
  memoryKey?: string;
  /**
   * COMPLETED, but by ANOTHER worker while this one waited for the step's park (BRA-227 PR-2b-2 O1): nothing ran here. `output` and
   * `costUsd` are the finished row's. The runner either restores it (this job carries the run) or stands down (the finisher does).
   */
  lateCompleted?: boolean;
  /** FAILED: the code of the refusal behind `reasoning`, when the text alone would say less. */
  errorReason?: RefusalReason;
  /** BRA-360: we ran but our row changed owners. Only the winner may update the run. */
  lostOwnership?: boolean;
  /**
   * BRA-335 PR-3: how much of `costUsd` is the step row's EARLIER amount (not paid by this call): a taken-over row's carried amount
   * (`carriedCostUsd`), or the finished amount of the row another worker completed (`lateCompleted`). Absent/0 everywhere else. `costUsd`
   * itself is unchanged; the runner takes out the part its pass start already counted (`netOfCounted`) so that part is never added twice.
   */
  priorPortionUsd?: number;
}

/**
 * Resume idempotency contract (pure — unit-tested).
 *
 * When a run that paused on `ask_user` is re-enqueued, the runner restarts from
 * step 0. Given the run's already-COMPLETED steps, this returns which step
 * indexes to SKIP (restore from their persisted output instead of re-running —
 * so completed sends/spends/agent-calls don't repeat) and the cost to SEED so
 * already-incurred spend isn't double-counted.
 */
// The stored definition at this position (runner order) runs on a computer.
function storedOnComputer(steps: unknown, stepIndex: number, name: string) {
  if (!Array.isArray(steps)) return false;
  const def = (steps as { name?: string; order?: number; config?: Record<string, unknown> }[])
    .map((s, idx) => ({ ...s, order: s?.order ?? idx })).sort((a, b) => a.order - b.order)[stepIndex];
  return def?.name === name && def.config?.executionHost === "computer";
}

// Plain, secret-free step error for a computer step that did not succeed.
function computerFailure(o: ComputerOutcome): string {
  switch (o.status) {
    case "failed": return `Computer ${o.computerId.slice(-12)} settled this step as failed.`;
    // EK2-04: also a computer that gave the step back before it began (no approval in time, stopped by its user).
    case "unknown": return o.abandoned ? `The effect on computer ${o.computerId.slice(-12)} was released without a result; the step can be tried again.`
      : `Computer ${o.computerId.slice(-12)} did not settle this step in time; its effect is unknown ` +
      "and the step cannot be dispatched again until it settles or the owner abandons it.";
    case "unbound": return `Computer ${o.computerId.slice(-12)} settled this step, but no consumed execution grant ` +
      "binds that effect; the result is not accepted.";
    case "unclaimed": return "No enrolled computer claimed this step in time; nothing was dispatched.";
    case "no_seat": return "The person whose computer this run uses has no seat in this team any more, so a run that starts by itself " +
      "cannot use it. Nothing was handed to the computer. Ask a workspace admin for a seat, then retry the run.";
    case "invalid": return "This step's computer effect is not in the current form (version 2 with the approved picture) " +
      "or is one no phone can show for review yet (typing, keys, scrolling), or its remote command is not one that can be reviewed; " +
      "nothing was dispatched.";
    case "blocked": return "An earlier computer effect of this step is still unknown; nothing was dispatched. " +
      "It must settle or the owner must abandon it first.";
    case "not_running": return "Computer steps run only inside a running run; nothing was dispatched. Retry the run instead.";
    default: return "Computer execution is not available for this run.";
  }
}

export function planResume(
  priorCompleted: Array<{ stepIndex: number; costUsd?: number | null }>,
): { skip: Set<number>; seededCost: number } {
  const skip = new Set<number>();
  let seededCost = 0;
  for (const ps of priorCompleted) {
    skip.add(ps.stepIndex);
    seededCost += Number(ps.costUsd ?? 0);
  }
  return { skip, seededCost };
}

/**
 * Execute a single pipeline step using the assigned agent.
 * Handles tool call logging, reasoning enforcement, and cost tracking.
 * Supports shared memory context between agents via sharedMemory map.
 */
export async function executeStep(
  runId: string,
  stepDef: StepDef,
  stepIndex: number,
  input: unknown,
  sharedMemory: Map<string, unknown> = new Map(),
  delivery: StepDelivery = {},
): Promise<StepExecutionResult> {
  // Find the run and its pipeline/company
  const run = await prisma.run.findUnique({
    where: { id: runId },
    include: {
      pipeline: {
        include: {
          company: {
            // In the order of teamOf (run/computer-scope.ts): of two agents a step's role fits, both take the same one.
            include: { agents: { orderBy: { id: "asc" } } },
          },
        },
      },
    },
  });

  if (!run) throw new AppError(404, "Run not found");

  // Find the agent for this step — match by role, name, or case-insensitive partial match
  const agentRole = stepDef.agentRole;
  const stepLabel = stepDef.name ?? `step ${stepIndex + 1}`;
  if (!agentRole) {
    // A step without an agent assignment can't execute — and calling
    // .toLowerCase() on undefined below would crash with a worse error.
    throw new AppError(
      400,
      `Step "${stepLabel}" has no agent assigned. Open the pipeline editor and pick an agent for this step.`,
    );
  }
  const agent = stepAgent(run.pipeline.company.agents, agentRole);
  if (!agent) {
    const available = run.pipeline.company.agents
      .map((a) => `${a.name} (${a.role.slice(0, 40)})`)
      .join(", ");
    throw new AppError(
      400,
      available.length > 0
        ? `Step "${stepLabel}" needs an agent matching "${agentRole}", but this workspace has: ${available}. Edit the step or rename an agent to match.`
        : `Step "${stepLabel}" needs an agent matching "${agentRole}", but this workspace has no agents yet. Add agents to the workspace, then re-run.`,
    );
  }

  // AJS-09 (MILESTONE_EVIDENCE_GATE, default OFF): a later stage never starts while an earlier milestone step lacks
  // independent evidence bound to its current result. Checked before the approval gate, so no approval is asked for a
  // stage that cannot run. The stored pipeline decides which steps are milestones, never the caller's stepDef.
  const held = await holdForMilestone({
    tenantId: run.pipeline.company.tenantId,
    companyId: run.pipeline.companyId,
    runId,
    ownerUserId: run.ownerUserId ?? null,
    planVersion: run.planVersion,
    steps: run.pipeline.steps,
    stepIndex,
    stepName: stepDef.name,
  }, stepLabel, !!delivery.rerunOf);
  if (held) return held;
  // Same switch: only the runner asks a person before a stage. Any other way to a step of such a stage is refused.
  if (!delivery.stageApproved && stageNeedsApproval(run.pipeline.steps, stepIndex)) {
    return { stepId: "", status: "FAILED", reasoning: STAGE_NOT_APPROVED, output: null, costUsd: 0, toolCallIds: [] };
  }

  // BRA-P0-03d: adım-düzeyi onay kapısı (STEP_APPROVAL_GATE, varsayılan KAPALI).
  // Tüm yürütme yolları (sıralı/paralel runner, /resume, /continue, retry,
  // /steps/:id/rerun) buradan geçer: onay olmadan adım çalışmaz, RunStep satırı bile açılmaz.
  // autonomy / araç meta'sından bağımsızdır. Kapalıyken no-op.
  const gate = await requireStepApproval({
    tenantId: run.pipeline.company.tenantId,
    runId,
    stepIndex,
    stepName: stepLabel,
    agentRole,
    config: stepDef.config,
    agent,
    delivery,
    ...(hasOrderedReview(stepDef) ? {
      received: { input, memory: readMemory(stepDef, sharedMemory), companyName: run.pipeline.company.name, memberInput: isMemberInput(run, input) },
      companyConfig: run.pipeline.company.config } : {}),
  }).catch((err) => { if (err instanceof ResumeClaimError && err.lost) return null; throw err; });
  if (!gate) {
    return { stepId: "", status: "INTERRUPTED", lostOwnership: true, reasoning: "Another worker has the run", output: null, costUsd: 0, toolCallIds: [] };
  }
  // The finished row's own output and cost (its tool calls were counted by the worker that finished it): the runner restores it
  // when THIS job carries the run (a parallel group whose finisher exits on a parked sibling), or stands down (`lateCompleted`).
  const finishedElsewhere = (stepId: string, output: unknown, costUsd: number) => ({
    stepId,
    status: "COMPLETED" as const,
    reasoning: "(completed by another worker while this one waited)",
    output,
    costUsd,
    toolCallIds: [],
    lateCompleted: true,
    priorPortionUsd: costUsd,
    ...(stepDef.writeMemoryKey ? { memoryKey: stepDef.writeMemoryKey } : {}),
  });
  if (!gate.proceed) {
    if (gate.reason === "step_completed") return finishedElsewhere(gate.stepId, gate.output, gate.costUsd);
    if (gate.reason === "step_running") {
      return { stepId: "", status: "INTERRUPTED", lostOwnership: true, reasoning: gate.message, output: null, costUsd: 0, toolCallIds: [] };
    }
    if (gate.reason === "run_not_running") {
      return { stepId: "", status: "INTERRUPTED", reasoning: gate.message, output: null, costUsd: 0, toolCallIds: [] };
    }
    if (gate.reason === "awaiting_approval") {
      // Koşu WAITING_APPROVAL'da; runner INTERRUPTED'ı finalize etmeden çıkış olarak ele alır.
      return { stepId: "", status: "INTERRUPTED", reasoning: "Step is waiting for approval", output: null, costUsd: 0, toolCallIds: [] };
    }
    return { stepId: "", status: "FAILED", reasoning: gate.message, output: null, costUsd: 0, toolCallIds: [] };
  }

  // E3/T6 takeover (§2.5): is there a CLAIMED handoff for THIS run+stepIndex? If
  // so the agent loop resumes the leaving provider's transcript on the tenant-
  // chosen takeover provider (aiConfigOverride + resumeMessages) instead of
  // starting the step fresh. Resolved before the step runs so the branch below
  // is a single decision. null on every normal step. B6.5: this executeStep call
  // creates a NEW RunStep row (below) — the same stepIndex now has the old
  // (FAILED/PENDING) row AND this new one; planResume only skips COMPLETED, so
  // this is correct.
  // A step with named reviewers runs only as signed (EKP-08 d): never on a handoff's provider, model or transcript.
  const takeover = hasOrderedReview(stepDef) ? null : await resolveStepTakeover(runId, stepIndex);

  // BRA-227 PR-1: EXACT_ACTION_APPROVAL ON -> the loop stops on an opened approval and the step is parked PENDING; a
  // re-enqueued run resumes it on its own row. OFF (live): none of this exists, the step is created and completed as before.
  const exactOn = isExactActionApprovalEnabled();
  let resumed: Extract<PausedStepClaim, { kind: "resume" }> | null = null;
  const toolGuard = process.env.RUN_TOOL_LOOP === "true" ? {agentId:agent.id,paused:false} : undefined;
  // GUV-03: the owner of a run also goes on with a step whose worker stopped. With every switch off a step that saved turns goes on too.
  const runOwner = currentRunOwner(runId);
  const lostStep = (err: unknown): { kind: "lost" } => { if (err instanceof ResumeClaimError && err.lost) return { kind: "lost" }; throw err; };
  const claims = exactOn || !!toolGuard || !!runOwner;
  // A signed step goes on only as its gate says, a rerun starts over because a person asked for it.
  const last: LastAttempt = hasOrderedReview(stepDef) || delivery.rerunOf ? { kind: "none" }
    : await lastAttempt({ tenantId: run.pipeline.company.tenantId, runId, stepIndex, handoff: takeover, claims, workerId: delivery.workerId,
      redelivered: delivery.redelivered }).catch(lostStep);
  if (last.kind === "completed" && delivery.workerId) return { ...finishedElsewhere(last.rowId, last.output, last.costUsd), lateCompleted: !last.alone };
  // A job of the queue does not repeat what ended; a call without one is a person's re-run.
  if (last.kind === "failed" && delivery.workerId) {
    // Its cost is on its row, which the run's total starts from.
    return { stepId: last.rowId, status: "FAILED", reasoning: last.reason, output: null, costUsd: 0, toolCallIds: [] };
  }
  const only = (takeover || !claims) && last.kind === "parked" ? last.rowId : null;
  if (last.kind === "lost" || only || (claims && !takeover)) {
    const claim: PausedStepClaim = last.kind === "lost" ? last : await claimPausedStepRow(runId, stepIndex,
      run.pipeline.company.tenantId, { ...delivery, currentGeneration: run.retryCount ?? 0 }, only).catch(lostStep);
    if (claim.kind === "lost" || claim.kind === "waiting") {
      return {
        stepId: "", status: "INTERRUPTED", output: null, costUsd: 0, toolCallIds: [],
        ...(claim.kind === "lost" ? { lostOwnership: true } : {}),
        reasoning: claim.kind === "lost" ? "Step was already resumed by another worker" : "Step is waiting for approval",
      };
    }
    if (claim.kind === "completed") {
      logger.info({ runId, stepIndex, runStepId: claim.rowId }, "Step completed while this worker waited for its park — not run again; the runner decides who carries the run");
      return finishedElsewhere(claim.rowId, claim.output, claim.costUsd);
    }
    if (claim.kind === "resume") resumed = claim;
  }
  // EKP-08 w: these signatures were spent on a parked attempt. Without its checkpoint the step would start over unsigned.
  if (gate.resumeOnly && !resumed) {
    // OTO-02: the parked step was there when the gate looked, so another worker has it now.
    if (!gate.signed) return { stepId: "", status: "INTERRUPTED", lostOwnership: true, reasoning: "Another worker has the step", output: null, costUsd: 0, toolCallIds: [] };
    return { stepId: "", status: "FAILED", reasoning: "The signed step could not go on from where it stopped; start a new run", output: null, costUsd: 0, toolCallIds: [] };
  }
  if (!resumed && last.kind === "none" && last.left) {
    await hearAgain(run.pipeline.company.tenantId, runId, last.left, takeover?.resumeMessages);
  }
  const priorCostUsd = resumed?.priorCostUsd ?? 0;
  // a taken-over row is RUNNING: the runner's cost seed skipped it, so this call carries its earlier legs (teyit #391 Dizi-2)
  const carriedCostUsd = resumed?.takenOver ? priorCostUsd : 0;
  // BRA-227 PR-4a (A5): the paid amount the replay of an approved call spent in THIS leg (micro-dollars; 0 whenever nothing was replayed,
  // so with the flag off every figure below is exactly what it was). It is part of this leg's cost: the step row, the reported leg
  // cost and the loop's remaining budget. The loop's own spend share also sees it through the record (counted twice there: the safe side).
  const replayPaid = { micros: 0 };
  /** What became of the approved calls this resume began with. */
  let replayed: ReplayOutcome[] = [];
  const replayUsd = () => replayPaid.micros / 1_000_000;
  // BRA-335 PR-1: what THIS call's loop(s) already PAID (every paid LLM turn and paid tool charge, across the CASCADE / COMPARE attempts),
  // reported by the loop through govContext.onPaid. Used ONLY by the failure and cut exits; the success and park paths keep the
  // loop's own totals (no double counting). A figure that is not a finite number > 0 is ignored: a total never goes down.
  let liveUsd = 0;
  const onPaid = (deltaUsd: number, model?: string) => {
    if (typeof deltaUsd === "number" && Number.isFinite(deltaUsd) && deltaUsd > 0) {
      liveUsd += deltaUsd;
      modelCosts?.add(deltaUsd, model);
      // BRA-335 PR-2: record what this step has paid so far on its row now (raise-only; never awaited here: the turn does not wait)
      costTail?.schedule();
    }
  };
  let costTail: ReturnType<typeof createStepCostTail> | undefined;
  let modelCosts: ModelCosts | undefined;
  // BRA-335 PR-2 r2 (V1): the row figure an approval park, a re-park or a superseded close writes: the exit's own figure (earlier legs + the
  // replayed paid call + the cost the INTERRUPT carries, which is the last loop's only) but never BELOW the live base. A CASCADE step whose
  // cheap attempt paid before the strong attempt parked would otherwise pull the row down and lose the cheap attempt. What the exit RETURNS
  // to the runner is unchanged. Without a cheap attempt the live base equals the exit's figure (L4), so nothing moves.
  const exitRowCost = (carriedByInterrupt: number) => Math.max(priorCostUsd + replayUsd() + carriedByInterrupt, priorCostUsd + replayUsd() + liveUsd);

  const newAttemptAt = new Date();
  const rerunClaim = claimsHold(delivery) ? newAttemptAt : null;
  // Create run step record (or continue the paused one: same row, same checkpoint)
  const runStep = resumed
    ? await prisma.runStep.findUniqueOrThrow({
        where: { id: resumed.rowId, run: { pipeline: { company: { tenantId: run.pipeline.company.tenantId } } } },
      })
    : await ownedWrite(runId, (db) => db.runStep.create({
        data: {
          runId,
          agentId: agent.id,
          stepIndex,
          name: stepDef.name,
          status: "RUNNING",
          reasoning: "", // Will be updated after execution
          input: input as any,
          startedAt: newAttemptAt,
          ...(rerunClaim ? { rerunClaim } : {}),
        },
      })).catch((err) => { if (err instanceof ResumeClaimError && err.lost) return null; throw err; });
  if (!runStep) {
    return { stepId: "", status: "INTERRUPTED", lostOwnership: true, reasoning: "Another worker has the run", output: null, costUsd: 0, toolCallIds: [] };
  }
  // On a run that is over nobody goes on with an attempt that waited there: whoever starts it again goes on with this newer one.
  if (delivery.rerunStand) {
    const tenantId = run.pipeline.company.tenantId;
    await runWithTenant(tenantId, () => tenantTx((tx) => endReplacedRepeats(tx, tenantId, runId)))
      .catch((err) => logger.warn({ runId, runStepId: runStep.id, err }, "an older waiting attempt could not be ended (non-fatal)"));
  }

  // BRA-335 PR-2: the live floor of THIS step row: earlier legs + the replayed paid call + what this call's loop(s) paid so far
  // r3 W1: the ownership key is what THIS worker's claim wrote (`resumed.claimedAt`), never a re-read of the row: a hand-over between the
  // claim and the re-read would otherwise make this worker adopt the NEW owner's key. A newly created row: the startedAt it was created with.
  const claimStartedAt = (resumed ? resumed.claimedAt : runStep.startedAt) ?? null;
  // BRA-360: a failed comparison is a lost claim, never a reason to fail a newer worker's step.
  const lostClaim = async (cost = liveUsd): Promise<StepExecutionResult> => {
    // The winner may already include part of this leg. Preserve the observation for reconciliation
    // without adding an ambiguous overlap to the new owner's total or changing the step.
    const legUsd = Math.max(liveUsd, cost) + replayUsd();
    if (legUsd > 0) {
      try {
        await prisma.activityLog.create({
          data: {
            tenantId: run.pipeline.company.tenantId, actor: "system", action: "run_step.lost_claim",
            resource: "run_step", resourceId: runStep.id,
            details: { runId, claimStartedAt: claimStartedAt?.toISOString() ?? null, observedLegUsd: legUsd },
          },
        });
      } catch {
        logger.warn({ runId, runStepId: runStep.id, legUsd }, "Could not record lost claim spend");
      }
    }
    return {
      stepId: runStep.id, status: "INTERRUPTED", lostOwnership: true, output: null, toolCallIds: [],
      reasoning: "Step ownership changed during execution",
      costUsd: legUsd + carriedCostUsd, priorPortionUsd: carriedCostUsd,
    };
  };
  // Recovery can replace a claim before the executor even re-reads its row.
  // Do not replay an approval or call a model when loss is already visible.
  if (!claimStartedAt || (resumed && (runStep.status !== "RUNNING" || runStep.startedAt?.getTime() !== claimStartedAt.getTime()))) {
    return lostClaim();
  }
  const owned = {
    id: runStep.id, status: "RUNNING" as const, startedAt: claimStartedAt,
    run: { pipeline: { company: { tenantId: run.pipeline.company.tenantId } } },
  };
  // Role matching runs again after approval. A replacement must not inherit
  // the checkpoint or any unused grant, even through a later fresh attempt.
  if (resumed && (!runStep.agentId || runStep.agentId !== agent.id)) {
    const error = "Cannot resume step without its original agent: another agent was assigned after the step had begun. " +
      "Nothing was repeated. Start the run again to let the new agent do the step from the beginning.";
    const approvalIds = resumed.approvalIds;
    const closed = await tenantTx(async tx => {
      const now = new Date();
      const result = await tx.runStep.updateMany({
        where: { ...owned, runId, agentId: runStep.agentId },
        data: { status: "FAILED", reasoning: error, error, completedAt: now },
      });
      if (result.count !== 1) return false;
      await tx.approval.updateMany({
        where: { tenantId: run.pipeline.company.tenantId, runId, id: { in: approvalIds }, status: "APPROVED", consumedAt: null },
        data: { consumedAt: now },
      });
      return true;
    });
    if (!closed) return lostClaim();
    await publishRunEvent(runId, { type: "STEP_FAILED", stepId: runStep.id, error });
    return {
      stepId: runStep.id, status: "FAILED", reasoning: error, output: null,
      costUsd: carriedCostUsd, priorPortionUsd: carriedCostUsd, toolCallIds: [],
    };
  }
  // BRA-316: the original delivery may still be alive after losing its queue lock.
  // Only approval resumes reuse a running row. Check the original CAS key before
  // new work. This cannot revoke a request already sent or lock across network I/O.
  // GUV-03: with an owner every step is checked, and the check first makes sure of the run itself.
  const claimGuard = resumed || runOwner ? createResumeGuard(async () => await stillOwnsRun(runId) &&
    !!(await prisma.runStep.findFirst({ where: { ...owned, runId, agentId: agent.id }, select: { id: true } })),
  ) : undefined;
  // ONY-05 (GOVERNANCE_SCOPE_STOP, or a closed account): the global Stop and the agent locks at the same places, so work in
  // flight ends at its next model turn or tool call, a rerun too. Both switches off: exactly the guard above.
  const scopeStop = stopGateEnabled() ? createScopeStopGuard(runId, run.pipeline.company.tenantId, {
    details: { stepId: delivery?.rerunOf ?? runStep.id, ...(delivery?.rerunOf ? { source: "step_rerun", attemptId: runStep.id } : {}) },
    paidUsd: () => liveUsd,
    rerun: delivery?.rerunOf !== undefined,
  }) : undefined;
  const assertResumeClaim = scopeStop ? async () => {
    await claimGuard?.();
    await scopeStop.check();
  } : claimGuard;
  /** Parked by the stop while the run waits for another step's approval. */
  let stopParked = false;
  /** Turns its checkpoint covers. Without one there is nothing to continue: the step starts fresh and repeats nothing. */
  let parkedTurns = 0;
  const finishOwned = async (data: Prisma.RunStepUpdateInput): Promise<boolean> => {
    try {
      await prisma.runStep.update({ where: owned, data: rerunClaim ? { ...data, rerunClaim: null } : data });
      return true;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") return false;
      throw err;
    }
  };
  /** After the step was parked: a repeated attempt that nobody goes on with ends (waiting-repeat.ts). A rerun's answer says so; a worker's job is over either way. */
  const endedAfterPark = async (): Promise<Partial<StepExecutionResult>> => {
    const tenantId = run.pipeline.company.tenantId;
    try {
      const error = await runWithTenant(tenantId, () => tenantTx((tx) => endRepeatNobodyTakes(tx, { tenantId, runId, stepId: runStep.id })));
      if (!error) return {};
      await publishRunEvent(runId, { type: "STEP_FAILED", stepId: runStep.id, error });
      return delivery.rerunOf ? { status: "FAILED", reasoning: `Step failed: ${error}` } : {};
    } catch (endErr) {
      logger.warn({ runId, runStepId: runStep.id, err: endErr }, "the run could not be read after the park (non-fatal)");
      return {};
    }
  };
  // Failure and cut costs are raise-only. Do this while we still hold the claim,
  // since after changing status even a matching timestamp no longer proves ownership.
  const flushExitCost = () => writeStepCostFloor(
    runStep.id, run.pipeline.company.tenantId, priorCostUsd + replayUsd() + liveUsd, { startedAt: claimStartedAt },
  );
  // GOZ-04: the same paid turns per model; written and drained with the step's own live cost.
  modelCosts = createModelCosts({ tenantId: run.pipeline.company.tenantId, runId, stepId: runStep.id,
    claim: { id: runStep.id, startedAt: claimStartedAt }, priorUsd: priorCostUsd });
  costTail = createStepCostTail({ runStepId: runStep.id, tenantId: run.pipeline.company.tenantId, floorUsd: () => priorCostUsd + replayUsd() + liveUsd, claimStartedAt, modelCosts });

  /** The connector tools of the agent this step goes without (MCP_RUN_AUTHORITY), in words. */
  let withheld: import("../marketplace/withheld-tools").WithheldNote | null = null;
  /** What the person reads about them, with the calls of every leg that were refused because the permission was over. */
  let underPermission = false;
  const wentWithout = async () => !underPermission ? "" : [withheld?.person, await (await import("../marketplace/withheld-tools"))
    .permissionOverInStep(runStep.id, run.pipeline.company.tenantId)].filter(Boolean).join(" ");
  await publishRunEvent(runId, {
    type: "STEP_STARTED",
    stepId: runStep.id,
    stepIndex,
    name: stepDef.name,
    agentId: agent.id,
    agentRole: agent.role,
  });

  try {
    // BRA-428 G21: a step configured for a computer never runs here. The
    // owner's enrolled computer claims this exact attempt, the server
    // dispatches its one effect and waits for the signed settlement. Fails
    // closed: OFF, unclaimed, failed or unknown is a FAILED step, and an
    // unknown effect blocks any re-dispatch until it settles or the owner
    // abandons it.
    // Same test as isComputerStep in run/executor-worker.ts, which is only
    // loaded for such a step. The stored pipeline definition decides too, so
    // a caller that drops `config` (a rerun) can never run it on the server.
    if (stepDef.config?.executionHost === "computer" || storedOnComputer(run.pipeline.steps, stepIndex, stepDef.name)) {
      if (Array.isArray(run.pipeline.steps) &&
          (run.pipeline.steps as { name?: string }[]).filter(d => d?.name === stepDef.name).length > 1) {
        throw new Error("Computer steps need a unique name in their pipeline; nothing was dispatched.");
      }
      const { runStepOnComputer } = await import("../run/executor-worker");
      const outcome = run.ownerUserId
        ? await runStepOnComputer({ tenantId: run.pipeline.company.tenantId, userId: run.ownerUserId, runId,
          stepId: runStep.id, attempt: claimStartedAt }, undefined, undefined, scopeStop && assertResumeClaim)
        : { status: "disabled" as const };
      await costTail?.finish();
      if (outcome.status === "lost") return lostClaim();
      if (outcome.status === "interrupted") {
        // Paused or cancelled while waiting: the step goes back to PENDING like
        // the model loop's interrupt. A dispatched effect keeps blocking its
        // step position until it settles or the owner abandons it.
        const note = "Run left RUNNING while the step waited for its computer.";
        if (!await finishOwned({ status: "PENDING", reasoning: note, error: null, startedAt: null, completedAt: null,
          costUsd: priorCostUsd + replayUsd() })) return lostClaim();
        await prisma.activityLog.create({ data: { tenantId: run.pipeline.company.tenantId, actor: "system",
          action: "executor.step_interrupted", resource: "run_step", resourceId: runStep.id,
          details: { runId, effectId: outcome.effectId ?? null } } }).catch(() => undefined);
        return { stepId: runStep.id, status: "INTERRUPTED", reasoning: note, output: null,
          costUsd: replayUsd() + carriedCostUsd, priorPortionUsd: carriedCostUsd, toolCallIds: [] };
      }
      if (outcome.status !== "succeeded") throw new Error(computerFailure(outcome));
      const executed = { effectId: outcome.effectId, effectHash: outcome.effectHash, resultHash: outcome.resultHash,
        computer: outcome.computerId.slice(-12), ...(outcome.onlySent ? (await import("../run/executor-contract")).notChecked : {}) };
      const reasoning = outcome.onlySent
        ? `Sent once by enrolled computer ${executed.computer}; whether the app did anything with it was not checked.${
          outcome.adopted ? " An earlier attempt sent it; not run again." : ""}`
        : outcome.adopted
        ? `An earlier attempt already ran on enrolled computer ${executed.computer} and its signed settlement reports success; not run again.`
        : `Ran on enrolled computer ${executed.computer}; its signed settlement reports success.`;
      if (!await finishOwned({
        status: "COMPLETED", reasoning, output: { executor: executed } as Prisma.InputJsonValue,
        costUsd: priorCostUsd + replayUsd(), completedAt: new Date(), transcript: Prisma.DbNull,
      })) return lostClaim();
      await publishRunEvent(runId, { type: "STEP_COMPLETED", stepId: runStep.id, reasoning, costUsd: replayUsd() });
      if (stepDef.writeMemoryKey) sharedMemory.set(stepDef.writeMemoryKey, executed);
      return {
        stepId: runStep.id, status: "COMPLETED", reasoning, output: executed,
        costUsd: replayUsd() + carriedCostUsd, priorPortionUsd: carriedCostUsd, toolCallIds: [],
        memoryKey: stepDef.writeMemoryKey,
      };
    }

    // KOD-02: a run started for one computer never does a step here, whatever its pipeline says by now.
    if (run.targetComputerId) throw new Error("This run was started for a computer; the step was not run on the server.");

    // Inject shared memory context from previous steps
    const memoryContext: Record<string, unknown> = {};
    if (stepDef.readMemoryKeys && stepDef.readMemoryKeys.length > 0) {
      for (const key of stepDef.readMemoryKeys) {
        if (sharedMemory.has(key)) {
          memoryContext[key] = sharedMemory.get(key);
        }
      }
    }

    // Build the step-specific prompt
    let stepPrompt = buildStepPrompt(stepDef, input, run.pipeline.company.name, memoryContext, isMemberInput(run, input));
    // SOH-06: never in a signed step (EKP-08), its reviewers did not read it. A step that goes on has its messages already.
    if (!gate.signed && !resumed?.resumeMessages.length && !takeover?.resumeMessages.length) {
      const saved = await (await import("../memory/prompt-memory")).savedMemoryNote({
        tenantId: run.pipeline.company.tenantId, companyId: run.pipeline.company.id, runId: run.id, runStepId: runStep.id });
      if (saved) stepPrompt = `${stepPrompt}\n\n${saved}`;
    }

    // D-005 (E5/T7): resolve THIS tenant's installed connector tools and splice
    // them REQUEST-SCOPED into the agent loop. They are never written to the
    // global tool registry, so tenant-A's connector tools can never appear in
    // tenant-B's loop (cross-tenant isolation, R2). Each carries a DERIVED risk
    // meta (deriveConnectorToolMeta) so the executor's approval / money gate
    // treats a remote delete/charge tool exactly like a static high-risk tool.
    // A resolution failure must not kill the step — the run continues with only
    // the static tools.
    const stepTenantId = run.pipeline.company.tenantId;
    // Reviewers of a signed step read the stored tools, so the step gets no other (EKP-08).
    const toolNames = storedToolNames(agent.tools)?.filter(name => !gate.signed || name !== TARGET_LIST_TOOL) ?? null;
    let extraTools: Map<string, ToolDefinition> | undefined;
    const plainPrompt = stepPrompt;
    let markUnread = false;
    try {
      // BRA-243: only the connector tools THIS agent lists by name are spliced. The same map feeds the loop and the
      // approved-call replay, so an unlisted connector tool is neither offered to the model nor callable.
      const closed: string[] = [];
      let connectorTools = toolNames?.length
        ? selectAgentConnectorTools(await listConnectorToolsForTenant(stepTenantId, closed), toolNames)
        : [];
      const unmarked = closed.filter(name => toolNames?.includes(name));
      // A mark that cannot be read ends in the catch below: no connector tools, never the unbound ones.
      markUnread = true;
      const mcpActor = connectorTools.length > 0 ? await (await import("../marketplace/withheld-tools")).starterMark(run.id, stepTenantId) : null;
      markUnread = false;
      const listed = connectorTools;
      if (connectorTools.length > 0 && (mcpActor || process.env.MCP_RUN_AUTHORITY === "true")) {
        underPermission = true;
        const { bindRunTools } = await import("../marketplace/tool-authority");
        connectorTools = await bindRunTools({
          tenantId: stepTenantId, companyId: run.pipeline.company.id, runId: run.id, runStepId: runStep.id, claimMs: claimStartedAt.getTime(),
        }, agent.id, connectorTools);
      }
      if (underPermission || unmarked.length > 0) {
        underPermission = true;
        // What the step goes without is said to the agent, in the step and in the activity of the run.
        withheld = await (await import("../marketplace/withheld-tools")).tellWithheld({ tenantId: stepTenantId, companyId: run.pipeline.company.id,
          pipelineId: run.pipelineId, run: { ...run, mcpActor }, stepId: runStep.id, stepIndex, resumed: resumed !== null }, listed, connectorTools, unmarked);
        if (withheld) stepPrompt = `${stepPrompt}\n\n${withheld.agent}`;
      }
      if (gate.signed) connectorTools = await keepSignedConnectors(connectorTools, stepTenantId, gate.signed.connectors);
      if (connectorTools.length > 0) {
        extraTools = new Map(connectorTools.map((t) => [t.name, t]));
      }
    } catch (err) {
      logger.warn(
        { tenantId: stepTenantId, err },
        "connector tool resolution failed (non-fatal — running with static tools only)",
      );
      // Under permissions the step does not go without them in silence either.
      if (markUnread || process.env.MCP_RUN_AUTHORITY === "true") {
        withheld = (await import("../marketplace/withheld-tools")).unreadNote(toolNames ?? [], resumed !== null);
        underPermission = true;
        stepPrompt = withheld ? `${plainPrompt}\n\n${withheld.agent}` : plainPrompt;
      }
    }

    // BIL-02: a step whose owner allowed it apps on a computer gets the one tool that asks for an action there. Request-scoped like
    // the connector tools, and read from the stored pipeline: neither the agent nor a caller's step definition can add it.
    // Never in a signed step (EKP-08): the permission is no part of what its reviewers read, and the owner can widen it after them.
    const mayAsk = process.env.COMPUTER_ACTIONS === "true" && Boolean(run.ownerUserId) && !gate.signed;
    const line = { tenantId: stepTenantId, actor: "system", resource: "run", resourceId: run.id };
    const details = { stepId: runStep.id, stepName: stepDef.name, pipelineId: run.pipelineId };
    // What a resumed step began with, and every leg that had to go on without the tool. Read with the switch off or
    // without an owner too: such a leg counts. A log that cannot be read (null) may hold an offer.
    const told = resumed ? await (async () => prisma.activityLog.findMany({ where: { ...line, details: { path: ["stepId"], equals: runStep.id },
      action: { in: ["computer_action.offered", "computer_action.step_changed", "computer_action.not_offered"] } }, select: { action: true, details: true } }))()
      .catch((err) => { logger.warn({ runId, stepIndex, err }, "computer action: activity log unreadable (this step has no tool from now on)"); return null; }) : [];
    const offers = told?.filter((l) => l.action === "computer_action.offered") ?? [];
    const offered = !told || offers.length > 0;
    const goesWithout = async () => prisma.activityLog.create({ data: { ...line, action: "computer_action.not_offered", details: { ...details,
      message: "When this step went on, the owner's permission was gone, the switch was off, the run had no owner, or the log could not be read. It cannot ask for anything on their computer; start the run again for that." } } });
    // This leg runs without the tool, perhaps as another definition, and leaves its messages to the next one.
    if (offered && !mayAsk) await goesWithout().catch((err) => {
      // With the switch off and no known offer, a log that is down must not stop a step that never had the tool.
      if (offers.length > 0 || process.env.COMPUTER_ACTIONS === "true") throw err;
      logger.warn({ runId, stepIndex, err }, "computer action: activity log failed (non-fatal)");
    });
    let sight: import("../agent/sight").Sight | undefined;
    if (mayAsk && run.ownerUserId) {
      const { computerActionFor, computerActionsEnabled, computerActionTool } = await import("../run/computer-proposal");
      const { permittedScope, stepDefinition } = await import("../run/computer-scope");
      const found = computerActionsEnabled()
        ? permittedScope(run.pipeline, run.pipeline.company, run.ownerUserId, stepIndex, stepDef.name) : null;
      if (!found && offered) await goesWithout();
      if (found) {
        // What runs here (this agent, this definition) must be what the owner read, not only what is stored by now.
        const definition = stepDefinition(stepDef, agent, run.pipeline.company.name);
        // A resumed step goes on with the messages it began with: only when it began with this very definition.
        const { withoutSeat } = await import("../run/executor-dispatch");
        const seatless = !found.changed && await withoutSeat({ tenantId: stepTenantId, userId: run.ownerUserId }, run.id);
        const refused = seatless
          ? "The person whose computer this step may use has no seat in this team any more. It cannot ask for anything there; start the run again when they have one."
          : found.changed
          ? "This step, its agent or the agent's settings changed after the owner allowed it apps on their computer. It cannot ask for anything there until the owner allows it again."
          : takeover ? "This step goes on with another model after a handoff. It cannot ask for anything on the owner's computer; start the run again for that."
          : found.definition !== definition ? "This attempt does not run the step as it is stored (a single step that is run again, or a change meanwhile). It cannot ask for anything on the owner's computer; start the run again for that."
          : resumed && !(told && offers.length > 0 && offers.length === told.length && offers.every((l) => (l.details as { definition?: unknown } | null)?.definition === definition))
            ? "This step began, or went on for a while, as something else than what the owner allows now. It cannot ask for anything on their computer; start the run again for that." : null;
        if (!refused) {
          // Without this record a resume could not tell what the step began with.
          if (!resumed) await prisma.activityLog.create({ data: { ...line, action: "computer_action.offered", details: { ...details, definition } } })
            .catch((err) => logger.warn({ runId, stepIndex, err }, "computer action: activity log failed (a resume of this step will have no tool)"));
          const asker = { tenantId: stepTenantId, companyId: run.pipeline.company.id,
            pipelineId: run.pipelineId, userId: run.ownerUserId, runId: run.id, stepId: runStep.id, stepIndex, stepName: stepDef.name,
            attempt: claimStartedAt, agentId: agent.id, definition };
          // docs/computer-look.md: the owner also lets it see the app. Without COMPUTER_LOOK no scope says so.
          const looks = found.scope.look ? await import("../run/computer-picture") : null;
          sight = looks?.sightFor(asker);
          const { Turns } = await import("../run/computer-turns");
          const turns = new Turns(sight);
          turns.mayWait = approvalsWait() && (exactOn || !!toolGuard);
          extraTools = new Map(extraTools).set(computerActionTool, computerActionFor(asker, found.scope, undefined, turns));
          for (const tool of looks?.computerSightTools(asker, found.scope, turns) ?? []) extraTools.set(tool.name, tool);
        } else {
          await prisma.activityLog.create({ data: { ...line, action: found.changed ? "computer_action.step_changed" : "computer_action.not_offered",
            details: { ...details, message: refused } } }).catch((err) => {
            // Unwritten, a later leg would get the tool back: then this one does not run.
            if (offered) throw err;
            logger.warn({ runId, stepIndex, err }, "computer action: activity log failed (non-fatal)");
          });
        }
      }
    }

    // BRA-227 PR-2b-1 (R): a resumed step first lets the EXECUTOR run the calls a human APPROVED (once, through the governed
    // executeTool), writes each result into the checkpoint in place of the pause text, and only then asks the model, which is
    // told what happened. Never throws: on any failure the step falls back to milestone M (the guidance built at the claim).
    // BRA-227 PR-3 (flag ON only): the paid-call budget share of this loop, every cost counted once (r2 N1); any read failure = no limit
    const share = stepAllowanceMicros(run, delivery.budget, runStep.id, priorCostUsd);
    if (!share) throw new Error("Run budget exhausted before step execution");
    const spendBudget = exactOn
      ? await loadSpendBudget(prisma, {
          currentStep: { id: runStep.id, startedAt: claimStartedAt },
          tenantId: stepTenantId,
          runId: run.id,
          run: { budgetUsd: run.budgetUsd, jobBudget: (run as { jobBudget?: unknown }).jobBudget, costUsd: (run as { costUsd?: unknown }).costUsd },
          priorCostUsd,
          priorCostUnreadable: resumed?.priorCostUnreadable ?? false,
        })
      : undefined;
    // Keep the live paid-call checks (including refusal) and never let replay borrow a sibling's share.
    let available = share;
    if (spendBudget && spendBudget.limitMicros !== null) {
      available = Math.min(share, spendBudget.limitMicros - spendBudget.seedMicros);
      if (available <= 0) throw new Error("Run budget exhausted before paid replay");
    }
    // PR-4a (A5): the budget share was loaded ABOVE, before the replay: a replayed paid call spends from a share seeded exactly like the
    // loop's, and what it spends is counted into this leg (replayPaid) through onCharge.
    const replaySpend = spendBudget
      ? createPaidSpend({ loopLimitMicros: available, limitMicros: spendBudget.limitMicros, seedMicros: spendBudget.seedMicros, loopLlmMicros: () => 0, onCharge: (micros) => { replayPaid.micros += micros; } })
      : undefined;
    // ids of the tool_calls rows the replay itself wrote: they belong to this step's usage accounting exactly once, even when the
    // resumed model then calls nothing (Codex #383 P2)
    const replayToolCallIds: string[] = [];
    if (resumed) {
      try {
        const replay = await runApprovedPausedCalls({
          runId: run.id,
          runStepId: runStep.id,
          claimStartedAt, ...(toolGuard ? {toolGuard} : {}),
          assertResumeClaim,
          tenantId: stepTenantId,
          companyId: run.pipeline.company.id,
          autonomy: agent.autonomy,
          // A malformed list must still let replay record NOT_RUN before we fail the step.
          allowedToolNames: toolNames,
          ...(replaySpend ? { spend: replaySpend } : {}),
          messages: resumed.checkpointMessages,
          approvalIds: resumed.approvalIds,
          ...(extraTools ? { extraTools } : {}),
        });
        replayed = replay.outcomes;
        for (const o of replay.outcomes) if (o.toolCallId) replayToolCallIds.push(o.toolCallId);
        // The run waits for a person again, so the step does too, on this row. The other approvals stay named: what was decided on them is told then.
        if (replay.askedAgain.length > 0) {
          const now = new Map(replay.askedAgain.map((a) => [a.from, a.to]));
          throw new ApprovalPauseInterrupt(run.id, resumed.approvalIds.map((id) => now.get(id) ?? id), 0);
        }
        if (replay.outcomes.length > 0) {
          const exec = new Map(replay.outcomes.map((o) => [o.approvalId, { state: o.state, ...(o.error ? { error: o.error } : {}), ...(o.mayHaveRun ? { mayHaveRun: true } : {}), ...(o.notSent ? { notSent: true } : {}), ...(o.askAgain ? { askAgain: true } : {}), ...(o.resultKept === false ? { resultKept: false } : {}) }]));
          const views = resumed.approvalViews.map((v) => (exec.has(v.id) ? { ...v, execution: exec.get(v.id) } : v));
          resumed.resumeMessages = [...replay.messages, { role: "user" as const, content: buildApprovalResumeGuidance(views, resumed.approvalIds.length === 0) }];
        }
      } catch (err) {
        if (err instanceof ResumeClaimError || err instanceof HandoffInterrupt) throw err;
        logger.warn({ runId: run.id, runStepId: runStep.id, err }, "approved call replay failed — falling back to the model repeating the call");
      }
    }

    if (toolGuard?.paused) throw new HandoffInterrupt(run.id,"PAUSED",null,0);
    // Execute agent loop — govContext threads through to every tool call so that
    // approvals, tenant isolation, rate limits, and audit logs are enforced.
    //
    // E3/T6 takeover branch (§2.5): when a CLAIMED handoff targets this step, we
    // force the tenant-chosen takeover provider (aiConfigOverride — which skips
    // tenant chain / trial resolution, E2/T5) and SEED the loop from the frozen
    // checkpoint (resumeMessages). The loop then ignores `userMessage` and picks
    // up "from where the leaving provider stopped". Everything else — govContext,
    // tools, budget — is identical, so tool governance still applies to the
    // takeover leg.
    const remaining = available - replayPaid.micros;
    if (remaining <= 0) throw new Error("Run budget exhausted after paid replay");
    const { withNote } = await import("../marketplace/withheld-tools");
    // An empty list means that the step starts from its prompt, which has the note already.
    const goesOnWith = (messages: ChatMessage[]) => messages.length > 0 ? withNote(messages, withheld?.agent ?? null) : messages;
    /** KOD-10: the same authority, claim and cost record for the reading of the result. */
    let loopGov: AgentGovContext | undefined;
    const modeRun = await runStepWithModelMode({
      // Whoever handed the run over picked provider and model together: the agent's own model must not win over that one.
      agent: takeover ? { ...agent, model: takeover.aiConfig.model } : agent,
      companyConfig: run.pipeline.company.config,
      runLoop: (p) => { loopGov = p.govContext; return runAgentLoop(p); },
      // Keep the original run limit for the minimum escalation threshold.
      // MAL-01: the customer's task budget; +Infinity when none is set (no platform-imposed allowance).
      runBudgetUsd: modelAllowanceMicros(run.budgetUsd, (run as { jobBudget?: unknown }).jobBudget) / 1_000_000,
      // a resumed step's paused leg(s) already spent part of it: the CASCADE strong attempt gets only what is left (0 otherwise)
      priorSpentUsd: priorCostUsd + replayUsd(),
      ...(takeover ? { forceDirectReason: "takeover" } : {}),
      loopParams: {
        systemPrompt: agent.systemPrompt,
        userMessage: stepPrompt,
        toolNames: requireToolNames(toolNames),
        maxTokens: agent.maxTokens,
        ...agentEffort(agent.reasoningEffort),
        maxTurns: sight ? 30 : 10,
        budgetUsd: remaining / 1_000_000,
        tenantId: run.pipeline.company.tenantId,
        ...(extraTools ? { extraTools } : {}),
        ...(takeover
          ? { aiConfigOverride: takeover.aiConfig, resumeMessages: goesOnWith(takeover.resumeMessages),
              // MAL-01: resolveTakeoverConfig only returns the tenant's own BYOK link or the tenant's keyless
              // local endpoint (never a system or trial key), so the takeover leg is metered as the customer's key.
              overrideSource: "byok-default" as const }
          : {}),
        ...(resumed ? { resumeMessages: goesOnWith(resumed.resumeMessages) } : {}),
        ...(gate.signed ? { signedModels: gate.signed.models } : {}),
        govContext: {
          tenantId: run.pipeline.company.tenantId,
          companyId: run.pipeline.company.id,
          runId: run.id,
          runStepId: runStep.id,
          ...(delivery.rerunStand ? { rerun: delivery.rerunStand } : {}),
          claimStartedAt, ...(toolGuard ? {toolGuard} : {}),
          // MAL-01: production authority for tenant-key routes (flag ON only). Platform keys stay OFF.
          ...(process.env.PROVIDER_SPEND_CAP === "true" ? { providerAuthority: tenantKeyProviderAuthority(), runLimit: runLimitOf(run, delivery.budget, remaining / 1_000_000) } : {}),
          ...(assertResumeClaim ? { assertResumeClaim } : {}),
          ...(sight ? { sight } : {}),
          // Only where the next pass can continue the parked step: started over, it could repeat what it already did.
          ...(scopeStop && exactOn && !takeover ? { scopeStopped: async (turns: number) => {
            parkedTurns = turns;
            return stopParked = await scopeStop.covers();
          } } : {}),
          // The same answer as before each tool, for a repeated step too.
          hardStopped: async () => await (await import("../run/stopped-run")).runStop({ tenantId: run.pipeline.company.tenantId, runId,
            ...(delivery.rerunStand ? { rerun: delivery.rerunStand } : {}) }) === "FAILED",
          onPaid,
          // A step that paused, or was handed over, goes on with turns that another model may have written.
          ...(secondReadEnabled() ? { wroteBefore: [...(takeover?.wroteBefore ?? []), ...(resumed ? authorsIn(runStep.transcript) : [])] } : {}),
          // Graduated autonomy (D6): the agent's own setting decides whether
          // non-money tool calls pause for approval. Money tools stay gated.
          autonomy: agent.autonomy,
          // BRA-227 PR-1: flag ON only (absent otherwise = the historical loop)
          ...(exactOn || toolGuard ? { stopOnApproval: true } : {}),
          // BRA-227 PR-3: flag ON only. The paid-call budget share: min(run, job) budget and the seed (earlier steps + this step's paused leg).
          ...(spendBudget ? { spendBudget } : {}),
          // BRA-227 PR-4a (A5): only this sequential executor says so; a paid tool will not run without it (flag ON only)
          ...(exactOn ? { sequential: true as const } : {}),
        },
      },
    });
    const result = modeRun.result;
    const unknownModel = takeover ? takeover.unknownModel : result.unknownModel;
    // KOD-10 (SECOND_MODEL_READ, default OFF): the second model named for this step, if any. Its call is paid like the step's own.
    const reader = secondReadEnabled() ? readerOf(stepDef, agent) : null;
    // BRA-335 PR-2: every exit first drains the live cost writes (bounded), so none starts after the step ended
    if (!reader) await costTail?.finish();

    // Extract reasoning from agent response (MANDATORY)
    let reasoning = extractReasoning(result);
    if (!reasoning) {
      logger.warn({ runStepId: runStep.id }, "Agent did not provide reasoning — adding default");
    }
    // Log all tool calls
    const toolCallIds = [...new Set([...replayToolCallIds, ...(await logToolCalls(runStep.id, result, resumed !== null))])];
    toolCallCounter.add(toolCallIds.length, { step: stepDef.name });
    stepDurationHistogram.record(Date.now() - claimStartedAt.getTime(), { step: stepDef.name });

    // A yes that was given and never used: the model went on without the action, so the person hears it from the step.
    const notDone = await approvedNotDone(replayed, runId, run.pipeline.company.tenantId);
    if (notDone.length > 0) {
      const text = notDoneText(notDone);
      if (process.env.RUN_TASK_EFFECTS === "true" && notDone.some((o) => o.mayRunLater)) throw new ActionRefusedError(text);
      reasoning = `${reasoning} ${text}`.trim();
    }
    const without = await wentWithout();
    if (without) reasoning = `${reasoning} ${without}`.trim();
    const atLimit = await localFallbackNote({ tenantId: run.pipeline.company.tenantId, runId, runStepId: runStep.id });
    if (atLimit) reasoning = `${reasoning} ${atLimit}`.trim();

    const read = reader && loopGov ? await readResult({
      choice: reader, tenantId: run.pipeline.company.tenantId, step: { id: runStep.id, claimStartedAt }, task: plainPrompt, result,
      ...(takeover ? { alsoWrote: [agent.model] } : {}),
      leftUsd: Math.min(remaining / 1_000_000, stepCapUsd(agent) - priorCostUsd - replayUsd()) - result.totalCostUsd,
      signed: !!gate.signed, gov: loopGov, runLoop: runAgentLoop,
    }) : null;
    if (reader) await costTail?.finish();
    /** What this leg paid for: the step's own calls and the reading of their result. */
    const legUsd = result.totalCostUsd + (read?.costUsd ?? 0);

    // Update run step. B6.5: on a takeover leg the new row records the ledger id
    // in its output meta so the K1 evidence query and the UI timeline can tie
    // this (second) stepIndex row back to the handoff it resumed.
    if (!await finishOwned({
      status: "COMPLETED",
      reasoning: reasoning || "Agent completed step without explicit reasoning.",
      output: {
        content: result.finalContent,
        turns: result.turns.length,
        ...(takeover ? { handoffLedgerId: takeover.ledgerId } : {}),
        // BRA-P0-06c: adımı fiilen sunan sağlayıcı/model (makbuz `step` kanıtı okur).
        ...(result.provider ? { provider: result.provider } : {}),
        ...(result.model ? { model: result.model } : {}),
        // After a handoff the person's pick counts, not the agent's model.
        ...(unknownModel ? { unknownModel } : {}),
      } as any,
      // BRA-227 PR-1: a resumed step's row is the whole step (paused leg(s) + this leg); the RESULT below carries only
      // this leg because the runner seeds the paused part itself.
      costUsd: priorCostUsd + replayUsd() + legUsd,
      // BRA-P0-06a-2: fiilen uygulanan model kipi + gerekçe (JSON-güvenli, sır yok).
      modelMode: modeRun.modelMode,
      modeDetail: (read ? { ...modeRun.modeDetail, secondRead: { ...read.stored, ...(reader?.wait && read.stored.state === "risky" ? { hold: true } : {}) } } : modeRun.modeDetail) as any,
      // Forge P1: real per-call token counts alongside the cost they
      // produced — same call site, so cost_usd and the token split can
      // never drift apart. AgentLoopResult always reports these (0 for a
      // zero-turn loop), so this is never a fabricated value.
      promptTokens: result.totalInputTokens + (read?.inputTokens ?? 0),
      completionTokens: result.totalOutputTokens + (read?.outputTokens ?? 0),
      completedAt: new Date(),
      // E3/T2 hygiene (§2.2-3): the live checkpoint served its purpose —
      // a COMPLETED step's durable truth lives in output/tool_calls (and,
      // for handoffs, in the frozen ledger checkpoint). Nulling keeps
      // run_steps lean.
      transcript: Prisma.DbNull,
    })) return lostClaim(legUsd);

    // E3/T6 (§2.5): the takeover step COMPLETED → close its ledger COMPLETED.
    // Error-swallowed — the step is authoritative; a ledger bookkeeping miss must
    // never turn a completed step into a failure.
    if (takeover) {
      await prisma.handoffLedger
        .update({
          where: { id: takeover.ledgerId },
          data: { status: "COMPLETED", completedAt: new Date() },
        })
        .catch((err) =>
          logger.warn(
            { runId, handoffId: takeover.ledgerId, err },
            "handoff ledger COMPLETED update failed (non-fatal — step is COMPLETED)",
          ),
        );
    }

    // E3/T2 race guard (§2.2-3): a handoff requested exactly while this step
    // was FINISHING (OPEN ledger, checkpoint still null — the loop's
    // turn-start check never saw it). Freeze it as a STEP-BOUNDARY handoff:
    // empty messages signal "no mid-step context", the takeover runs the
    // NEXT step from scratch. The run was already set PAUSED by whoever
    // opened the ledger. Error-swallowed — never blocks the completed step.
    try {
      const openLedger = await prisma.handoffLedger.findFirst({
        where: { runId, status: "OPEN" },
        select: { id: true, checkpoint: true },
      });
      if (openLedger && openLedger.checkpoint === null) {
        await prisma.handoffLedger.update({
          where: { id: openLedger.id },
          data: { checkpoint: { messages: [], stepBoundary: true } as any },
        });
      }
    } catch (guardErr) {
      logger.warn(
        { runId, runStepId: runStep.id, err: guardErr },
        "step-boundary handoff freeze failed (non-fatal — claim's stale path recovers)",
      );
    }

    await publishRunEvent(runId, {
      type: "STEP_COMPLETED",
      stepId: runStep.id,
      reasoning: reasoning || undefined,
      costUsd: legUsd + replayUsd(),
    });

    // Write output to shared memory if a key is specified
    if (stepDef.writeMemoryKey) {
      sharedMemory.set(stepDef.writeMemoryKey, result.finalContent);
    }

    return {
      stepId: runStep.id,
      status: "COMPLETED",
      reasoning: reasoning || "No explicit reasoning provided.",
      output: result.finalContent,
      costUsd: legUsd + replayUsd() + carriedCostUsd,
      priorPortionUsd: carriedCostUsd,
      toolCallIds,
      memoryKey: stepDef.writeMemoryKey,
    };
  } catch (err) {
    await costTail?.finish(); // BRA-335 PR-2: drain first on every exit below (park, re-park, cut, failure); never throws
    if (err instanceof ResumeClaimError && err.lost) return lostClaim();
    // E3/T2 (§2.3a-2): turn-boundary interrupt is NOT a failure. The step
    // goes back to PENDING — no error, `transcript` deliberately untouched
    // (it carries the checkpoint the takeover resumes from; planResume only
    // skips COMPLETED steps, so the step stays claimable). The run stays
    // PAUSED/CANCELLED; the runner exits without finalizing.
    // BRA-227 PR-1: the loop stopped because a tool call opened an approval. The step is NOT done: PENDING (checkpoint kept by
    // the loop), marker + the cost spent so far on the row; the run is already WAITING_APPROVAL (the gate parked it).
    if (err instanceof ApprovalPauseInterrupt) {
      const note = "Paused for approval — resumes on this row after the decision.";
      // The loop left by exception, so its tool calls (the ones that ran and the paused one) never reached logToolCalls below:
      // record them on this row now. The step's usage counts them once, when the step completes (the row is the whole step).
      try {
        await logToolCalls(runStep.id, { turns: [...err.turns] } as unknown as AgentLoopResult);
      } catch (logErr) {
        logger.warn({ runId, runStepId: runStep.id, err: logErr }, "approval-pause tool_calls write failed (non-fatal)");
      }
      // An approval decided before this worker reached its park can already have started a resumption (its own, newer row
      // for this step). Parking this row now would strand a pause marker next to the live execution: close it instead.
      const newer = await prisma.runStep
        .findFirst({
          where: { runId, stepIndex, id: { not: runStep.id }, createdAt: { gt: runStep.createdAt }, run: { pipeline: { company: { tenantId: run.pipeline.company.tenantId } } } },
          select: { id: true },
        })
        .catch(() => null);
      if (newer) {
        try {
          if (!await finishOwned({
            status: "FAILED",
            reasoning: "Superseded: the approval was decided before this worker parked the step; a newer row of this step took over.",
            error: "superseded by a resumed row of the same step",
            completedAt: new Date(),
            costUsd: exitRowCost(safeCost(err.costSoFarUsd)),
          })) return lostClaim(safeCost(err.costSoFarUsd));
        } catch (updateErr) {
          logger.warn({ runId, runStepId: runStep.id, err: updateErr }, "approval-pause superseded write failed (non-fatal)");
        }
        return { stepId: runStep.id, status: "INTERRUPTED", reasoning: note, output: null, costUsd: safeCost(err.costSoFarUsd) + replayUsd() + carriedCostUsd, priorPortionUsd: carriedCostUsd, toolCallIds: [] };
      }
      // A yes that could not be used yet (rate limit) stays with the step: the next resume runs that action too.
      const kept = (await approvedNotDone(replayed, runId, run.pipeline.company.tenantId)).filter((o) => o.mayRunLater).map((o) => o.approvalId);
      try {
        if (!await finishOwned({
          status: "PENDING",
          reasoning: note,
          error: null,
          startedAt: null,
          completedAt: null,
          output: buildApprovalPauseMarker([...new Set([...err.approvalIds, ...kept])]) as unknown as Prisma.InputJsonValue,
          costUsd: exitRowCost(safeCost(err.costSoFarUsd)),
        })) return lostClaim(safeCost(err.costSoFarUsd));
      } catch (updateErr) {
        logger.warn({ runId, runStepId: runStep.id, err: updateErr }, "approval-pause PENDING write failed (non-fatal)");
      }
      // md.18 (5), the decision-before-park race, stays OPEN: the decision's own job waits (PARK_WAIT) for this park and resumes it.
      // An earlier attempt let THIS worker resume in-process when every approval was already APPROVED; the decision still queued
      // its job, so two live executors could carry the same run (teyit #391 Y-1/Y-2): one run = one live job is kept instead.
      return {
        stepId: runStep.id,
        status: "INTERRUPTED",
        reasoning: note,
        output: null,
        // this leg only: the runner adds it to the run cost now and seeds the row's total on the next pass
        costUsd: safeCost(err.costSoFarUsd) + replayUsd() + carriedCostUsd,
        priorPortionUsd: carriedCostUsd,
        toolCallIds: [],
        ...await endedAfterPark(),
      };
    }

    // The run a person repeated this step on was started again or ended anew: that run does the step itself, nobody goes on with this one.
    const cutByChange = !!delivery.rerunStand && err instanceof HandoffInterrupt && !err.handoffLedgerId &&
      ["RUNNING", "FAILED", "COMPLETED"].includes(err.runStatus);
    // A repeated step of a run that was cancelled or ended meanwhile: nobody goes on with it, so its attempt does not wait.
    // The run is read anew: the tool journal reports its own stop as a pause.
    const endedAs = delivery.rerunOf && err instanceof HandoffInterrupt && !err.handoffLedgerId ?
      (await prisma.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId: run.pipeline.company.tenantId } } }, select: { status: true } })
        .catch(() => null))?.status : undefined;
    const cutByCancel = endedAs === "CANCELLED";
    // Cut because its run was stopped hard: nobody goes on with it, so it ends as a failed step (a person can repeat it).
    const cutByStop = endedAs === "FAILED" || (err instanceof HandoffInterrupt && err.runStatus === "FAILED" && !err.handoffLedgerId && !toolGuard);
    // Cut before the model answered once: a run that goes on does the step on a new row, so this one is put aside and does not wait.
    const notBegun = !!delivery.rerunOf && err instanceof HandoffInterrupt && !err.handoffLedgerId && !cutByStop && !cutByChange &&
      !cutByCancel && await prisma.runStep.findFirst({ where: owned, select: { transcript: true } }).then((row) => !!row && !hasAnswer(row.transcript), () => false);
    if (err instanceof HandoffInterrupt && !cutByStop && !cutByChange && !cutByCancel && !notBegun) {
      const interruptNote = stopParked
        ? "Interrupted at a turn boundary by the global Stop or an agent lock while the run waits for an approval — resumable from the persisted checkpoint."
        : "Interrupted at a turn boundary (pause/handoff) — resumable from the persisted checkpoint.";
      // BRA-227 md.18 (11): a step that was RESUMED after an approval (the row carries the resume claim, not the pause marker) and is
      // cut at a turn boundary by /pause goes back to its approval-pause shape: marker restored, the spend of every leg so far on
      // the row. Without it the next pass finds no paused row, starts the step FRESH on a new row (a second approval request for an
      // action that may already have run) and the run total forgets the first leg. Not with an open handoff ledger: a takeover
      // continues from the ledger's checkpoint on its own row, today's behaviour stays. Only reachable with the flag on.
      const repark = resumed !== null && !err.handoffLedgerId;
      try {
        if (repark) {
          // teyit r4 B-5: parked again only while the row is still THIS worker's claim (RUNNING + the startedAt this claim wrote). A
          // stuck old worker whose row was taken over meanwhile must not overwrite the new claimant's row (that would make two executors).
          const parked = await prisma.runStep.updateMany({
            where: { id: runStep.id, status: "RUNNING", startedAt: resumed!.claimedAt, run: { pipeline: { company: { tenantId: run.pipeline.company.tenantId } } } },
            data: {
              status: "PENDING",
              reasoning: interruptNote,
              error: null,
              startedAt: null,
              completedAt: null,
              output: { ...buildApprovalPauseMarker(resumed!.approvalIds), ...stoppedAnswerField(err) } as unknown as Prisma.InputJsonValue,
              costUsd: exitRowCost(safeCost(err.costSoFarUsd)),
            },
          });
          if (parked.count !== 1) {
            logger.warn({ runId, runStepId: runStep.id }, "re-park skipped: the row is no longer this worker's claim (taken over) — not overwritten");
            return lostClaim(safeCost(err.costSoFarUsd));
          }
        } else {
          await flushExitCost();
          if (!await finishOwned({
            status: "PENDING",
            reasoning: interruptNote,
            error: null,
            startedAt: null,
            completedAt: null,
            ...(((toolGuard && err.runStatus === "PAUSED") || (stopParked && parkedTurns > 0)) && !err.handoffLedgerId ? {output:buildApprovalPauseMarker([]) as unknown as Prisma.InputJsonValue}
              : keptAnswer(err) ? { output: stoppedAnswerField(err) as unknown as Prisma.InputJsonValue } : {}),
          })) return lostClaim();
        }
      } catch (updateErr) {
        // Swallow: propagating would fail the BullMQ job, and its retry
        // re-enters processRun which force-sets the run back to RUNNING —
        // un-pausing a paused run. The claim stale path recovers the step.
        logger.warn(
          { runId, runStepId: runStep.id, err: updateErr },
          "interrupt PENDING reset failed (non-fatal)",
        );
      }
      return {
        stepId: runStep.id,
        status: "INTERRUPTED",
        reasoning: interruptNote,
        output: null,
        // Cost burned before the interrupt travels in the checkpoint (costSoFarUsd), but the takeover leg starts counting from ZERO
        // (it does not inherit it; BRA-335 PR-3 owns the run-total seed), so a cut that is not re-parked reports what it paid itself
        // (`liveUsd`, BRA-335 PR-1). A re-parked (resumed) step reports this leg like an approval pause does: the runner adds it now and
        // seeds the row's total on the next pass.
        // PR-4b (B8): the amount a replayed paid call spent in THIS leg is committed (the spend row is written) and is carried on EVERY exit: when
        // the step is not re-parked (an open handoff ledger, or the row is no longer this worker's claim) it travels in this returned leg cost.
        // The row of a lost claim is never written here. Counting it twice later is accepted (safe side); losing it is not.
        costUsd: repark ? safeCost(err.costSoFarUsd) + replayUsd() + carriedCostUsd : replayUsd() + liveUsd + carriedCostUsd,
        priorPortionUsd: carriedCostUsd,
        toolCallIds: [],
        ...await endedAfterPark(),
      };
    }

    const errorMsg = notBegun ? NOT_BEGUN : cutByCancel ? RUN_CANCELLED : cutByChange ? RUN_CHANGED
      : cutByStop ? RUN_STOPPED : err instanceof Error ? err.message : String(err);

    // With the switches that let a rerun work on: a person started the run again meanwhile, and that run does the step itself. A
    // FAILED row newer than their retry would end it at once (goes-on.ts), so this attempt is put aside like one that was rolled back.
    const startedAgain = notBegun || !!delivery.rerunStand && !hasOrderedReview(stepDef) && (!!toolGuard || !!rerunClaim || process.env.RUN_TASK_EFFECTS === "true") &&
      ["RUNNING", "PAUSED", "WAITING_APPROVAL"].includes((await prisma.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId: run.pipeline.company.tenantId } } }, select: { status: true } })
        .catch(() => null))?.status ?? "");
    await flushExitCost();
    const without = [await wentWithout(), await localFallbackNote({ tenantId: run.pipeline.company.tenantId, runId, runStepId: runStep.id })].filter(Boolean).join(" ");
    if (!await finishOwned({
      status: startedAgain ? "ROLLED_BACK" : "FAILED",
      reasoning: `Step failed: ${errorMsg}${without ? ` ${without}` : ""}`,
      error: errorMsg,
      // Under a name of its own: nobody reads it as the result of the step.
      ...(keptAnswer(err) ? { output: stoppedAnswerField(err) as unknown as Prisma.InputJsonValue } : {}),
      completedAt: new Date(),
    })) return lostClaim();

    // E3/T6 (§2.5): a takeover leg that FAILED closes its ledger FAILED. The
    // auto-trigger below may then open a FRESH handoff if the failure was a
    // marked provider chain-exhaustion ("adım FAILED → ledger FAILED + yeni
    // handoff açılabilir"). Error-swallowed — never blocks the FAILED marking.
    if (takeover) {
      await prisma.handoffLedger
        .update({
          where: { id: takeover.ledgerId },
          data: { status: "FAILED", completedAt: new Date() },
        })
        .catch((ledgerErr) =>
          logger.warn(
            { runId, handoffId: takeover.ledgerId, err: ledgerErr },
            "handoff ledger FAILED update failed (non-fatal — step is FAILED)",
          ),
        );
    }

    const said = cutByChange || cutByStop || cutByCancel || notBegun ? null
      : await markThrown({ tenantId: run.pipeline.company.tenantId, resource: "run", resourceId: runId, stepId: runStep.id }, err);
    await publishRunEvent(runId, { type: "STEP_FAILED", stepId: runStep.id, error: errorMsg, ...(said ? { errorReason: said } : {}), ...spendStopEventFields(errorMsg) });

    // E3/T3 automatic handoff trigger (§2.3b — B3): ONLY a marked provider
    // chain-exhaustion with a trustworthy classification (FAILOVER, or a
    // TRANSIENT carrying a real HTTP status) opens a ledger. Generic failures
    // — "No AI provider configured", Prisma errors, plain code bugs, and
    // default-TRANSIENT guesses — never trigger. The whole call is
    // error-swallowing (B6.2): opening a ledger must NEVER re-throw and un-do
    // the FAILED marking above (a throw would let BullMQ attempts:2 re-run the
    // step). The step stays FAILED regardless of the handoff outcome.
    // A signed step never moves to a model its reviewers did not see (EKP-08 w). An attempt that was put aside offers nothing: the
    // run a person started again does the step itself, and an offer would stop it.
    if (isHandoffTriggerEligible(err) && !hasOrderedReview(stepDef) && !startedAgain) {
      try {
        await maybeOpenAutoHandoff(runId, err);
      } catch (handoffErr) {
        logger.warn(
          { runId, runStepId: runStep.id, err: handoffErr },
          "auto handoff trigger failed (non-fatal — step stays FAILED)",
        );
      }
    }

    return {
      stepId: runStep.id,
      status: "FAILED",
      reasoning: `Step failed: ${errorMsg}`,
      ...(said ? { errorReason: said } : {}),
      output: null,
      // BRA-335 PR-1: what was paid before the failure is part of the run total in the same pass; a taken-over row's earlier legs are
      // carried too (the runner's seed skipped that RUNNING row)
      costUsd: replayUsd() + liveUsd + carriedCostUsd,
      priorPortionUsd: carriedCostUsd,
      toolCallIds: [],
    };
  }
}

/**
 * Build a context-rich prompt for a pipeline step.
 * Includes shared memory context from previous agents.
 */
export function buildStepPrompt(
  stepDef: StepDef,
  input: unknown,
  companyName: string,
  memoryContext: Record<string, unknown> = {},
  /** AJS-12: the input is what the member who started the run wrote. */
  memberInput = false,
): string {
  const parts = [
    `You are executing step "${stepDef.name}" for company "${companyName}".`,
    "",
    "IMPORTANT: You MUST explain your reasoning for every decision you make.",
    'Start your response with "## Reasoning" followed by why you chose this approach.',
    "",
    `Step: ${stepDef.name}`,
    `Your role: ${stepDef.agentRole}`,
  ];

  if (input && typeof input === "object" && Object.keys(input as object).length > 0) {
    if (memberInput) parts.push("", "Input from previous step:", JSON.stringify(input, null, 2));
    else parts.push("", fenceForeignData("Input from previous step", input));
  }

  // Inject shared memory from other agents in this run
  if (Object.keys(memoryContext).length > 0) {
    parts.push("", "=== Shared context from other agents in this pipeline run ===");
    for (const [key, value] of Object.entries(memoryContext)) {
      parts.push(`\n[${key}]:`, fenceForeignData("Shared value", value));
    }
    parts.push("=== End of shared context ===");
  }

  const config = withoutReader(stepDef.config);
  if (config) {
    // EKP-08: reviewer account ids are approval data, not model input.
    // A stored config can be any JSON value (natural-language pipelines), so only a plain object is touched.
    let shown: unknown = config;
    if (typeof shown === "object" && shown !== null && !Array.isArray(shown) && "orderedApprovers" in shown) {
      const { orderedApprovers: _reviewers, ...rest } = shown;
      shown = rest;
    }
    parts.push("", "Step configuration:", JSON.stringify(shown, null, 2));
  }

  parts.push(
    "",
    "Use the tools available to you to complete this step.",
    "Provide your final output as structured text.",
  );

  return parts.join("\n");
}

/**
 * Extract reasoning from agent response.
 * Looks for "## Reasoning" section or first paragraph.
 */
function extractReasoning(result: AgentLoopResult): string {
  const content = result.finalContent;
  if (!content) return "";

  // Look for explicit reasoning section
  const reasoningMatch = content.match(/## Reasoning\s*\n([\s\S]*?)(?=\n## |\n---|\Z)/i);
  if (reasoningMatch) return reasoningMatch[1].trim();

  // Fallback: use first paragraph
  const firstPara = content.split("\n\n")[0];
  return firstPara?.trim() ?? "";
}

/**
 * Log all tool calls from an agent loop to the database in a single
 * `createMany` round-trip.
 *
 * Earlier this looped `await prisma.toolCall.create()` per tool call —
 * a 10-turn run with 5 tools/turn meant 50 sequential network round-
 * trips before the run could complete. Under the 20-connection Prisma
 * pool that's enough to wedge the whole API behind a single big run.
 *
 * `createMany` issues one INSERT regardless of size and `skipDuplicates`
 * is unnecessary because runStepId+toolName aren't unique.
 *
 * The returned id list is best-effort — `createMany` doesn't return
 * generated ids on Postgres without `createManyAndReturn`. Since the
 * existing callers only count tool calls and forward the ids to
 * telemetry tags, we re-fetch by runStepId to recover the ids without
 * extra round-trips per row.
 */
async function logToolCalls(
  runStepId: string,
  result: AgentLoopResult,
  // a RESUMED step's row already holds its paused leg(s)' calls: they are part of the step even when this leg calls nothing
  includeExisting = false,
): Promise<string[]> {
  const rows: Array<{
    runStepId: string;
    toolName: string;
    input: unknown;
    output: unknown;
    status: "FAILED" | "COMPLETED";
    durationMs: number | null;
    error: string | null;
  }> = [];

  // BRA-291: a governed call that executeTool already recorded (it carries that row's id) is NOT written a second time
  const alreadyRecorded: string[] = [];
  for (const turn of result.turns) {
    for (const tc of turn.toolCalls) {
      if (tc.toolCallId) {
        alreadyRecorded.push(tc.toolCallId);
        continue;
      }
      rows.push({
        runStepId,
        toolName: tc.name,
        input: auditToolInput(tc.name, tc.input),
        output: tc.output,
        status: tc.error ? "FAILED" : "COMPLETED",
        durationMs: tc.durationMs ?? null,
        error: tc.error ?? null,
      });
    }
  }

  // Nothing to insert: a fresh step's ids are exactly the ones the executor already wrote. A RESUMED step (includeExisting) must
  // fall through to the re-fetch below: its row also holds the paused leg(s)' calls, which are part of the step (BRA-291 x PR-1).
  if (rows.length === 0 && !includeExisting) return alreadyRecorded;

  if (rows.length > 0) await prisma.toolCall.createMany({ data: rows as any });

  // Recover the ids in one round-trip so telemetry tags and any
  // downstream consumer that needs the row identifiers can still
  // function. Ordering by createdAt keeps the result aligned with the
  // input array under normal conditions.
  const created = await prisma.toolCall.findMany({
    where: { runStepId },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });
  return created.map((c) => c.id);
}

/**
 * Check governance rules during execution.
 * Delegates to the centralized governance engine.
 */
export async function checkGovernance(
  runId: string,
  tenantId: string,
  currentCost: number,
  opts: { finalJobBudget?: boolean } = {},
): Promise<{ allowed: boolean; reason?: string }> {
  // BRA-155: the pre-group check cannot see the LAST group's spend. `finalJobBudget` is the strict
  // end-of-run job-budget check (only an OVERSHOOT of the budget stops), same as the hierarchical runner's.
  if (opts.finalJobBudget) {
    const { runJobBudgetCheck } = await import("../governance/engine");
    const verdict = await runJobBudgetCheck(runId, tenantId, currentCost, undefined, { finalCheck: true });
    return { allowed: verdict.allowed, reason: verdict.reason };
  }
  const { runGovernanceChecks } = await import("../governance/engine");
  const result = await runGovernanceChecks(runId, tenantId, currentCost);
  return {
    allowed: result.allowed,
    reason: result.reason,
  };
}
