/**
 * Hierarchical pipeline runner.
 *
 * Called by the standard pipeline runner when `pipeline.pipelineType
 * === "HIERARCHICAL"`. Drives the manager agent through one LLM loop
 * with a `delegate` tool exposed; each delegation triggers a nested
 * worker-agent loop. The whole thing is wrapped in the same
 * tenant-isolation + cost-budget + activity-log guards as a regular
 * sequential run.
 *
 * Output of the run is whatever the manager agent finally answers
 * (its non-tool-use response). That output goes onto the `Run.output`
 * column verbatim.
 */

import { agentEffort } from "../../services/reasoning-effort";
import { Prisma, type Pipeline } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { fenceForeignData, fenceManagerTask, isEmptyInput, startedByMember, type RunOrigin } from "./foreign-data";
import { logger } from "../../lib/logger";
import { writeLifecycle } from "../run/write-lifecycle";
import { currentRunOwner } from "../run/owner-context";
import { ownedWrite, stillOwnsRun } from "../run/run-owner";
import { beatRun } from "../run/heartbeat";
import { tenantKeyProviderAuthority } from "../../lib/provider-authority";
import { runAgentLoop, type AgentGovContext, type TranscriptCheckpoint } from "../agent/claude";
import { hierarchicalReviewRefusal } from "./ordered-review-gate";
import { isStepApprovalGateEnabled, pipelineHasGatedSteps } from "./step-approval";
import { hierarchicalMilestoneRefusal, isMilestoneEvidenceGateEnabled } from "./milestone-evidence";
import { requireToolNames, storedToolNames } from "./stored-tools";
import { registerTool, getTool } from "../agent/registry";
import {
  buildManagerContext,
  loadWorkers,
  recordManagerDispatch,
  type ManagerOwner,
  resolveWorker,
  trackDelegation,
  clearDelegationCounter,
} from "./hierarchical";
import { createModelCosts } from "./model-cost";
import { createStepCostTail, writeManagerRunCostFloor } from "./step-cost";
import { delegationKey, loadDelegationResumePlan, startingCost, takeInterrupted, takeReusable, type DelegationResumePlan, type InterruptedDelegation } from "./hierarchical-resume";

// Register the `delegate` tool exactly once on module load. The
// underlying implementation is keyed on a per-run AsyncLocalStorage
// context (see DELEGATION_CTX below) — the run's hierarchical
// dispatcher seeds the context before invoking the manager loop.
import { AsyncLocalStorage } from "node:async_hooks";
import { ownRunStep } from "../run/own-run-step";
import { createResumeGuard, ResumeClaimError } from "../agent/resume-claim";
import { createScopeStopGuard, ScopeStopError, type ScopeStopGuard } from "./scope-stop-guard";
import { stopGateEnabled } from "../governance/scope-stop";
import { endStepsOfStoppedRun } from "../run/waiting-repeat";
import { closeManagerDispatch, type ManagerOutcome } from "./manager-close";
import { PARK_WAIT } from "./approval-resume";
import { env } from "../../config/env";
import { APPROVAL_PAUSE_ERROR } from "../agent/approval-pause";
import { CLOSED_RIGHT_LOST } from "../approval/decider-right";
import { afterWork, refusalReason, type RefusalReason } from "../spend-cap/refusal-reason";
import { markThrown } from "../spend-cap/refusal-mark";
import { savedMemoryNote } from "../memory/prompt-memory";
import { withLocalFallbackNote } from "../spend-cap/local-fallback";

interface DelegationContext {
  runId: string;
  tenantId: string;
  pipelineCompanyId: string;
  managerAgentId: string;
  maxDepth: number;
  stepCounter: { value: number };
  totalCost: { value: number };
  /** What loops at work have paid that `totalCost` does not hold yet; written to the run as it grows. */
  live: { loops: Set<{ paidUsd: () => number }>; schedule: () => void };
  /** Per-run identity tracking works even when a worker throws a frozen object. */
  countedWorkerErrors: WeakSet<object>;
  /**
   * Set when a delegation was refused by governance: the job budget (BRA-P0-08) or,
   * since BRA-111, any of the five risk stops (cost anomaly, loop, spam, brand, hard stop).
   */
  budgetStop: { reason: string | null; cause?: "scope_stop" | "milestone_evidence" };
  /**
   * BRA-111 ("Durdur"): set when the run was paused / cancelled / put to WAITING_APPROVAL
   * from outside while delegating. No new step starts after it; the run is left in the
   * status the operator (or the approval gate) put it in — never finalized by this runner.
   */
  runStop: { status: string | null };
  /** BRA-111: acting company + governance identity for the loops' tool calls. */
  companyId: string;
  /** BRA-111: the `manager:dispatch` run-step; the manager loop's tool calls are recorded on it. */
  managerStepId: string | undefined;
  managerStartedAt: Date;
  /** Tail of the serialized budget-check chain (02c-5: parallel delegate calls must not race). */
  budgetGate: { tail: Promise<unknown> };
  /** BRA-P0-04j: önceki denemenin COMPLETED delegasyonları (retry'da atlanır); ilk koşuda boş. */
  resume: DelegationResumePlan;
  continuedManager: boolean;
  /** AJS-12: the run input came from outside, so what the manager writes may carry it. */
  foreignText: boolean;
  /** Runs before every model turn and tool call of the manager and its workers. */
  assertManager?: () => Promise<void>;
  scopeStop?: ScopeStopGuard;
}

const DELEGATION_CTX = new AsyncLocalStorage<DelegationContext>();

/** AJS-09 b: the milestone gate again before a delegation (plan edited, or the flag turned on, while the manager runs). */
async function milestoneRefusalNow(runId: string, tenantId: string): Promise<string | null> {
  if (!isMilestoneEvidenceGateEnabled()) return null;
  try {
    const run = await prisma.run.findFirst({
      where: { id: runId, pipeline: { company: { tenantId } } },
      select: { pipeline: { select: { steps: true } } },
    });
    if (run) return await hierarchicalMilestoneRefusal({ runId, tenantId, steps: run.pipeline.steps });
  } catch (err) {
    logger.error({ runId, err }, "milestone check failed; refusing the delegation");
  }
  return "Milestone check could not read this run's plan; run refused.";
}

/**
 * Only RUNNING belongs to this runner. A manual governance stop writes FAILED.
 * A failed pre-delegation read blocks dispatch. Terminal paths still try the
 * guarded lifecycle write so a read error does not hide the original failure.
 */
async function stoppedFromOutside(runId: string, tenantId: string, opts: { strict?: boolean } = {}): Promise<string | null> {
  try {
    const current = await prisma.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { status: true } });
    return current?.status === "RUNNING" ? null : current?.status ?? "UNKNOWN";
  } catch (err) {
    if (opts.strict) throw err;
    logger.warn({ runId, err: (err as Error).message }, "external-stop status read failed (non-fatal)");
    return null;
  }
}

/** executeTool's PENDING_APPROVAL surfaces to the loop as this error text (claude.ts executeToolCalls). */
// (the matcher lives with the text it matches: agent/approval-pause.ts)

type DelegationAutonomy = NonNullable<AgentGovContext["autonomy"]>;

/** HandoffInterrupt is thrown by the governed loop at a turn boundary on pause/cancel/handoff. */
function isTurnBoundaryInterrupt(err: unknown): boolean {
  return err instanceof Error && err.name === "HandoffInterrupt";
}

/**
 * BRA-210: keep each attempt's paid turns locally. A throw can be a primitive or
 * a frozen error. Success still uses the result total, never both sources.
 */
function loopSpend(prior?: Pick<InterruptedDelegation, "promptTokens" | "completionTokens"> | null) {
  let observed = 0;
  // BRA-209: the model response is measurable even if a tool or a later turn throws.
  // Both columns are Int. An invalid or missing pair means the cumulative total is unknown.
  const valid = (n: number | null): n is number => n !== null && Number.isInteger(n) && n >= 0 && n <= 2_147_483_647;
  let known = !prior || (valid(prior.promptTokens) && valid(prior.completionTokens));
  let promptTokens = prior?.promptTokens ?? 0;
  let completionTokens = prior?.completionTokens ?? 0;
  let sawUsage = false;
  function onUsage(input: number | null, output: number | null) {
    sawUsage = true;
    if (!known) return;
    if (!valid(input) || !valid(output) || !valid(promptTokens + input) || !valid(completionTokens + output)) {
      known = false;
      return;
    }
    promptTokens += input;
    completionTokens += output;
  }
  return {
    onUsage,
    onResult(result: { totalInputTokens: number; totalOutputTokens: number }) {
      // Result-only loops still supply totals. Never count both sources.
      if (!sawUsage) onUsage(result.totalInputTokens, result.totalOutputTokens);
    },
    tokens() {
      return known ? { promptTokens, completionTokens } : { promptTokens: null, completionTokens: null };
    },
    onPaid(delta: number) {
      if (Number.isFinite(delta) && delta > 0) observed += delta;
    },
    paidUsd: () => observed,
    onFailure(err: unknown, counted?: WeakSet<object>): number {
      if (observed > 0) {
        if (!sawUsage) known = false;
        return observed;
      }
      // Legacy callers and interrupts can carry cost only on the error. A worker
      // rethrown through the manager has already been charged to this run.
      if (!err || typeof err !== "object" || counted?.has(err)) return 0;
      try {
        const cost = Number((err as { costSoFarUsd?: unknown }).costSoFarUsd);
        if (!Number.isFinite(cost) || cost <= 0) return 0;
        if (!sawUsage) known = false;
        return cost;
      } catch {
        return 0;
      }
    },
  };
}

/**
 * BRA-111 P2: the decisions taken on this delegation's approvals while it was paused, written for the
 * model as one message appended to its checkpoint. Approvals carry the delegation's run-step id in their
 * metadata (tool-executor, hierarchical callers only). With EXACT_ACTION_APPROVAL on, an APPROVED call is a
 * single-use grant: calling the tool again with the same input runs it exactly once; a changed input needs a
 * new approval. Nothing is run on the model's behalf here.
 */
export async function buildResumeGuidance(runId: string, tenantId: string, stepRowId: string, truncated = false): Promise<string> {
  // A persisted INPUT answer may be the only continuation for this step,
  // even after a flag rollback. Never continue past an unreadable decision.
  const rows = await prisma.approval.findMany({
    where: { runId, tenantId, type: { in: ["SPEND", "INPUT"] }, metadata: { path: ["runStepId"], equals: stepRowId } },
    select: { type: true, status: true, metadata: true, consumedAt: true },
    orderBy: { createdAt: "asc" },
  });
  const lines = rows.map((a) => {
    if (a.type === "INPUT") {
      const meta = a.metadata as { questionAgentId?: unknown; note?: unknown } | null;
      if (typeof meta?.questionAgentId !== "string" || a.status !== "APPROVED" || typeof meta.note !== "string") return "";
      return `- [Human-in-the-loop answer]: ${JSON.stringify(meta.note.slice(0, 4000))}`;
    }
    // This yes fell with the right of its giver; the card that asked again stands in this list by itself.
    if ((a.metadata as { closedBy?: unknown } | null)?.closedBy === CLOSED_RIGHT_LOST) return "";
    const tool = String((a.metadata as { toolName?: unknown } | null)?.toolName ?? "a tool").slice(0, 80);
    if (a.consumedAt) return `- ${tool}: approval already used. Do not repeat this call.`;
    if (a.status === "APPROVED") return `- ${tool}: APPROVED. Call it again with exactly the same input to run it once.`;
    if (a.status === "PENDING") return `- ${tool}: still waiting for a decision. Do not call it again.`;
    return `- ${tool}: ${a.status === "REJECTED" ? "REJECTED" : "EXPIRED"}. It was not run; do not retry it, continue without it or report that it was refused.`;
  }).filter(Boolean);
  return [
    "Your task was paused and is now resumed from where you stopped. Everything above already happened; do not repeat the tool calls that already succeeded.",
    ...(truncated ? ["The earliest part of this conversation was trimmed to fit its size limit; rely on the recent turns and do not assume what was trimmed."] : []),
    ...(lines.length > 0 ? ["Decisions on your approval requests:", ...lines] : []),
  ].join("\n");
}

let delegateToolRegistered = false;

function ensureDelegateToolRegistered(): void {
  if (delegateToolRegistered) return;
  registerTool({
    name: "delegate",
    description:
      "Delegate a task to a worker agent on your team. Use this from a HIERARCHICAL pipeline only.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string" },
        task: { type: "string" },
      },
      required: ["agentId", "task"],
    },
    handler: async (input) => {
      const ctx = DELEGATION_CTX.getStore();
      if (!ctx) {
        return {
          error:
            "The `delegate` tool can only be called from within a HIERARCHICAL pipeline run.",
        };
      }
      const args = input as { agentId: string; task: string };
      trackDelegation(ctx.runId, ctx.maxDepth);

      const worker = await resolveWorker(args.agentId, ctx.pipelineCompanyId);
      // Refuse re-delegating to the manager — protects against an
      // LLM that decides to talk to itself recursively.
      if (worker.id === ctx.managerAgentId) {
        return { error: "Cannot delegate back to the manager agent." };
      }
      // BRA-P0-04j: aynı koşunun önceki denemesinde bu (worker, task) zaten COMPLETED ise
      // yeniden çalıştırma: kayıtlı çıktıyı yönetici'ye ver. Yeni satır yok, maliyet yok
      // (maliyeti tohumda; çift sayma yok), bütçe kontrolü gereksiz (harcama yok).
      // A continued manager has already seen the earlier successful result.
      // The identical unfinished delegation must not be shadowed by that result.
      const pending = ctx.continuedManager && ctx.resume.interrupted.get(delegationKey(worker.id, args.task))?.length;
      const reused = pending ? null : takeReusable(ctx.resume, worker.id, args.task);
      if (reused) {
        logger.info(
          { runId: ctx.runId, reusedStepId: reused.id, reusedStepIndex: reused.stepIndex, agentId: worker.id },
          "Retry: delegation already COMPLETED in a previous attempt — skipped, output reused",
        );
        const prev = (reused.output ?? {}) as { text?: unknown; toolCalls?: unknown };
        return {
          agent: worker.name,
          output: typeof prev.text === "string" ? prev.text : (reused.output ?? null),
          toolCalls: typeof prev.toolCalls === "number" ? prev.toolCalls : 0,
          costUsd: 0,
          reused: true,
        };
      }
      // BRA-P0-08: a delegation is the unit of spend here, so the job budget
      // (and its tenant/workspace gate) is checked before each one. Refused
      // delegations return an error to the manager; the final check below
      // marks the run FAILED. Inert for a run with no job budget.
      // 02c-5: budget decisions are serialized per run (runAgentLoop executes up to 5
      // `delegate` calls in parallel). The first refusal is recorded; every later call
      // (waiting on the chain) is refused from memory, so one run yields ONE
      // governance.job_budget row + ONE push. An allowed check lets the next one run its
      // own check; if a check throws, only that call rejects (as before) and the
      // waiting calls run their own check, same as the pre-02c-5 behaviour.
      const decide = async (): Promise<string | null> => {
        if (ctx.runStop.status !== null) return `Run is ${ctx.runStop.status}`;
        if (ctx.budgetStop.reason !== null) return ctx.budgetStop.reason;
        // BRA-111: "Durdur" — the same external-stop check the sequential runner makes before
        // every order group. A paused / cancelled / approval-waiting run starts no new step.
        const stopped = await stoppedFromOutside(ctx.runId, ctx.tenantId, { strict: true });
        if (stopped !== null) {
          ctx.runStop.status = stopped;
          return `Run is ${stopped}`;
        }
        // BRA-111: the full governance engine (job budget + the five risk stops), same call
        // and same audit/push as the sequential runner's per-group check.
        const { runGovernanceChecks } = await import("../governance/engine");
        const verdict = await runGovernanceChecks(ctx.runId, ctx.tenantId, ctx.totalCost.value);
        if (!verdict.allowed) {
          const reason = verdict.reason ?? "Governance stop";
          if (verdict.details && "scopeStop" in verdict.details) ctx.scopeStop?.adopt(reason);
          ctx.budgetStop.reason ??= reason;
          return ctx.budgetStop.reason;
        }
        const milestone = await milestoneRefusalNow(ctx.runId, ctx.tenantId);
        if (milestone === null) return null;
        if (ctx.budgetStop.reason === null) Object.assign(ctx.budgetStop, { reason: milestone, cause: "milestone_evidence" });
        return ctx.budgetStop.reason;
      };
      const mine = ctx.budgetGate.tail.then(decide, decide);
      ctx.budgetGate.tail = mine.catch(() => undefined);
      const refusal = await mine;
      if (refusal !== null) return { error: `Delegation refused: ${refusal}` };
      await beatRun(ctx.runId, ctx.tenantId); // BRA-P0-04d: delegasyon başı
      // BRA-111 P2: an interrupted delegation (approval wait, pause, cancel, handoff) of the SAME (worker, task)
      // continues from its checkpoint on its own row; tools that already ran do not run again.
      await ctx.assertManager?.();
      // A stale delivery must neither reopen a finished worker nor publish its
      // late result over the worker of a replacement manager.
      const owned = {
        runId: ctx.runId,
        run: {
          ...ownRunStep(ctx.tenantId).run,
          steps: { some: { id: ctx.managerStepId, status: "RUNNING" as const, startedAt: ctx.managerStartedAt } },
        },
      };
      const resumedRow = takeInterrupted(ctx.resume, worker.id, args.task);
      const stepIndex = resumedRow ? resumedRow.stepIndex : ++ctx.stepCounter.value;
      const startedAt = new Date();
      const noteOf = (runStepId: string, note: string) => withLocalFallbackNote({ tenantId: ctx.tenantId, runId: ctx.runId, runStepId }, note);
      const resumedNote = resumedRow ? await noteOf(resumedRow.id, "Resumed from its checkpoint after an interruption (no tool that already ran is repeated).") : undefined;
      const created = resumedRow
        ? await ownedWrite(ctx.runId, (db) => db.runStep.update({
            where: { id: resumedRow.id, status: "PENDING", ...owned },
            data: {
              status: "RUNNING",
              reasoning: resumedNote,
              error: null,
              startedAt,
              completedAt: null,
            },
          }))
        : await ownedWrite(ctx.runId, (db) => db.runStep.create({
            data: {
              runId: ctx.runId,
              agentId: worker.id,
              stepIndex,
              name: `delegate:${worker.name}`,
              status: "RUNNING",
              reasoning: `Manager delegated task: ${args.task.slice(0, 200)}`,
              input: args as any,
              startedAt,
            },
          }));
      // What this row already paid (it is inside the resume floor): the row keeps the running sum, the run's
      // counter only gets the NEW cost, so nothing is counted twice and nothing is lost.
      const priorRowCostUsd = resumedRow?.costUsd ?? 0;

      // Spawn the worker loop. AsyncLocalStorage.exit() drops the
      // context for this nested invocation so a worker can't itself
      // call `delegate` and silently inherit the manager's
      // counter — but it CAN if its toolNames include "delegate"
      // explicitly. The default worker has no delegate tool so this
      // is the safe path.
      // D-011 fix (E2/T4): worker loops used to run with tenantId:undefined,
      // which silently routed a BYOK tenant's data to the SYSTEM Anthropic
      // key on every delegated step — a live violation of the BYOK privacy
      // contract (plan §2.2). Workers now resolve the SAME tenant AI config
      // as the manager.
      // 04j: önceki denemelerin satırlarıyla aynı stepIndex çakışmasın diye kimlik satır id'si.
      const stepRowId =
        resumedRow?.id ??
        created?.id ??
        (await prisma.runStep.findFirst({
          where: { runId: ctx.runId, stepIndex, ...ownRunStep(ctx.tenantId) },
          select: { id: true },
          orderBy: { createdAt: "desc" },
        }))!.id;
      // BRA-111: the worker loop is GOVERNED, exactly like a sequential step: every tool
      // call goes through executeTool (approval gate, tenant scope, rate limit, tool_calls
      // row on this delegation's run-step) and the loop honours pause/cancel at turn boundaries.
      const workerKey = { id: stepRowId, status: "RUNNING" as const, startedAt, ...owned };
      const workerSpend = loopSpend(resumedRow);
      const workerModels = createModelCosts({ tenantId: ctx.tenantId, runId: ctx.runId, stepId: stepRowId,
        claim: { id: stepRowId, startedAt }, priorUsd: priorRowCostUsd });
      const workerCost = createStepCostTail({ runStepId: stepRowId, tenantId: ctx.tenantId, claimStartedAt: startedAt,
        floorUsd: () => priorRowCostUsd + workerSpend.paidUsd(), modelCosts: workerModels });
      ctx.live.loops.add(workerSpend);
      // From here on the loop's money is in `totalCost`.
      const charge = (usd: number) => { ctx.live.loops.delete(workerSpend); ctx.totalCost.value += usd; };
      let workerResult: Awaited<ReturnType<typeof runAgentLoop>>;
      try {
        const resumeMessages = resumedRow
          ? [...resumedRow.messages, { role: "user", content: await buildResumeGuidance(ctx.runId, ctx.tenantId, stepRowId, resumedRow.truncated) }]
          : undefined;
        const saved = resumeMessages ? "" : await savedMemoryNote({ tenantId: ctx.tenantId, companyId: ctx.companyId, runId: ctx.runId, runStepId: stepRowId });
        workerResult = await runAgentLoop({
          systemPrompt: worker.systemPrompt,
          // AJS-12: only the message is fenced; the row and the reuse key keep args.task.
          userMessage: withSaved(ctx.foreignText ? fenceManagerTask(args.task) : args.task, saved),
          ...(resumeMessages ? { resumeMessages: resumeMessages as never } : {}),
          toolNames: requireToolNames(storedToolNames(worker.tools)),
          model: worker.model ?? undefined,
          ...agentEffort(worker.reasoningEffort),
          tenantId: ctx.tenantId,
          govContext: {
            tenantId: ctx.tenantId,
            companyId: ctx.companyId,
            runId: ctx.runId,
            runStepId: stepRowId,
            autonomy: worker.autonomy,
            hierarchical: "worker",
            claimStartedAt: startedAt,
            ...(process.env.PROVIDER_SPEND_CAP === "true" ? { providerAuthority: tenantKeyProviderAuthority() } : {}),
            ...(process.env.RUN_TOOL_LOOP === "true" ? {toolGuard:{agentId:worker.id,paused:false}} : {}),
            ...(ctx.assertManager ? { assertResumeClaim: ctx.assertManager } : {}),
            approvalStop: ctx.runStop,
            onPaid: (delta, model) => { workerSpend.onPaid(delta); workerModels.add(delta, model); workerCost.schedule(); ctx.live.schedule(); },
            onUsage: workerSpend.onUsage,
          },
        });
      } catch (err) {
        if (err instanceof ResumeClaimError && err.lost) {
          await workerCost.finish();
          throw err;
        }
        if (!isTurnBoundaryInterrupt(err)) {
          // BRA-210: the crashed loop's completed turns were PAID. Count them on
          // the run counter (the next delegation's budget gate and the final write see them) and on the row (a resume's
          // floor sums the rows). The error is then marked consumed so that, rethrown into the manager loop, it cannot be
          // counted a second time.
          const paidUsd = workerSpend.onFailure(err);
          charge(paidUsd);
          if (err && typeof err === "object") ctx.countedWorkerErrors.add(err);
          await workerCost.finish(); // GOZ-04: after the budget counter, while the row is still this worker's claim
          // A crashed worker must not leave its step RUNNING: it would hide from the loop stop's FAILED chain.
          // A worker the global stop refused did not fail: PENDING keeps its checkpoint, and five refused workers do not
          // read as a failure loop once the stop is released. Its note is the refusal alone: the clients read the reason of the stop
          // from the whole text (spend-cap/refusal-reason.ts). What it says of a local model comes back when it goes on.
          const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
          try {
            await prisma.runStep.update({
              where: workerKey,
              data: {
                ...(err instanceof ScopeStopError
                  ? { status: "PENDING" as const, reasoning: `Stopped before its next call: ${message}`, error: null, startedAt: null, completedAt: null }
                  : { status: "FAILED" as const, error: message, completedAt: new Date() }),
                costUsd: priorRowCostUsd + paidUsd,
                ...workerSpend.tokens(),
              },
            });
          } catch (markErr) {
            logger.warn({ runId: ctx.runId, err: (markErr as Error).message }, "failed-worker step mark failed (non-fatal)");
          }
          await markThrown({ tenantId: ctx.tenantId, resource: "run", resourceId: ctx.runId, stepId: workerKey.id }, err);
          throw err;
        }
        // Pause/cancel/handoff caught the worker at a turn boundary: not a failure. The step
        // is marked PENDING (not FAILED, not COMPLETED) and no further delegation starts. A resumed run
        // (loadDelegationResumePlan) CONTINUES this same row from its checkpoint (P2, takeInterrupted) when the manager
        // delegates the same (worker, task) again; COMPLETED rows are reused as before. Known limit: if the manager
        // words the task differently, or the row has no readable checkpoint, the delegation starts in a NEW row and
        // free tools that already ran can run again (the PENDING row stays as the record of the interrupted attempt; a good end of the run says so on it, manager-close.ts).
        // The interrupted loop already PAID for its completed turns (pause, cancel and handoff all arrive here).
        // Record that on the row (the resume floor, startingCost, sums costUsd over every delegation row) and on
        // the run's counter, exactly like the approval pause below; otherwise a resumed run forgets the spend
        // and the job budget can be spent twice.
        const paidUsd = workerSpend.onFailure(err);
        charge(paidUsd);
        await workerCost.finish();
        ctx.runStop.status ??= (await stoppedFromOutside(ctx.runId, ctx.tenantId)) ?? "PAUSED";
        await prisma.runStep.update({
          where: workerKey,
          data: {
            status: "PENDING",
            reasoning: await noteOf(stepRowId, ctx.runStop.status === "WAITING_APPROVAL"
              ? "Paused: a tool call is waiting for approval — delegation not completed; it resumes from its checkpoint."
              : "Interrupted at a turn boundary (pause/handoff) — delegation not completed."),
            error: null,
            costUsd: priorRowCostUsd + paidUsd,
            ...workerSpend.tokens(),
            startedAt: null,
            completedAt: null,
          },
        });
        return { error: `Delegation interrupted: run is ${ctx.runStop.status}` };
      }
      workerSpend.onResult(workerResult);
      charge(workerResult.totalCostUsd ?? 0);
      await workerCost.finish(); // GOZ-04: a parallel delegation's budget check already sees this cost

      // BRA-111: a gated tool call opened an approval and the run is WAITING_APPROVAL. That is a pause,
      // not a failure: the step is marked PENDING so it neither poisons the loop stop's FAILED chain nor looks
      // "successful" to the manager; no further delegation starts. After the decision the run is re-enqueued and the
      // delegation CONTINUES on this same row from its checkpoint (P2); the approved tool then runs once via the
      // single-use grant (P3). Known limit: a row without a readable checkpoint, or a task the manager words
      // differently, starts a NEW row and free tools that already ran can run again (pinned by a test). With the
      // approval flags off (the live setting) a gated tool is refused up front and no approval is ever opened here.
      const approvalPause = workerResult.turns.some((t) => t.toolCalls.some((tc) => tc.error && APPROVAL_PAUSE_ERROR.test(tc.error)));
      if (approvalPause) {
        ctx.runStop.status ??= (await stoppedFromOutside(ctx.runId, ctx.tenantId)) ?? "WAITING_APPROVAL";
        await prisma.runStep.update({
          where: workerKey,
          data: {
            status: "PENDING",
            reasoning: await noteOf(stepRowId, "Paused: a tool call is waiting for approval — delegation not completed."),
            error: null,
            costUsd: priorRowCostUsd + (workerResult.totalCostUsd ?? 0),
            ...workerSpend.tokens(),
            startedAt: null,
            completedAt: null,
          },
        });
        return { error: `Delegation paused: run is ${ctx.runStop.status} (waiting for approval)` };
      }

      const lastTurn = workerResult.turns[workerResult.turns.length - 1];
      const workerError =
        workerResult.turns.find((t) => t.toolCalls.some((tc) => tc.error))
          ?.toolCalls.find((tc) => tc.error)?.error;
      await prisma.runStep.update({
        where: workerKey,
        data: {
          status: workerError ? "FAILED" : "COMPLETED",
          output: {
            text: workerResult.finalContent,
            turns: workerResult.turns.length,
            toolCalls: workerResult.totalToolCalls,
            // BRA-P0-06c: adımı fiilen sunan sağlayıcı/model (makbuz `step` kanıtı okur).
            ...(workerResult.provider ? { provider: workerResult.provider } : {}),
            ...(workerResult.model ? { model: workerResult.model } : {}),
            ...(workerResult.unknownModel ? { unknownModel: workerResult.unknownModel } : {}),
          } as any,
          costUsd: priorRowCostUsd + (workerResult.totalCostUsd ?? 0),
          ...workerSpend.tokens(),
          error: workerError ?? null,
          completedAt: new Date(),
          // Same as a sequential COMPLETED step: the per-turn checkpoint is only a crash carrier.
          ...(workerError ? {} : { transcript: Prisma.DbNull }),
        },
      });

      await beatRun(ctx.runId, ctx.tenantId); // BRA-P0-04d: delegasyon sonu
      return {
        agent: worker.name,
        output: workerResult.finalContent,
        toolCalls: workerResult.totalToolCalls,
        costUsd: workerResult.totalCostUsd ?? 0,
      };
    },
  });
  delegateToolRegistered = true;
}

function requireManagerGovContext(ctx: DelegationContext, autonomy: DelegationAutonomy): AgentGovContext {
  if (!ctx.managerStepId) throw new Error("Hierarchical dispatch row missing; manager loop refused (fail-closed).");
  return {
    tenantId: ctx.tenantId,
    companyId: ctx.companyId,
    runId: ctx.runId,
    runStepId: ctx.managerStepId,
    autonomy,
    hierarchical: "manager",
    ...(ctx.assertManager ? { assertResumeClaim: ctx.assertManager } : {}),
    approvalStop: ctx.runStop,
  };
}

/** The run already ended: a failed audit row must not turn the end into a thrown job, or nobody would hear of it. */
async function recordEnd(data: Prisma.ActivityLogUncheckedCreateInput): Promise<void> {
  try {
    await prisma.activityLog.create({ data });
  } catch (err) {
    logger.error({ runId: data.resourceId, err }, "manager run ended; its activity row could not be written");
  }
}

/** How this delivery ended the run; undefined when it did not (parked, stopped from outside, another owner). */
export type ManagerRunEnd = { type: "RUN_COMPLETED"; costUsd: number } | { type: "RUN_FAILED"; error: string; costUsd: number; errorReason?: RefusalReason };

export async function processHierarchicalRun(opts: {
  runId: string;
  tenantId: string;
  pipeline: Pipeline;
  input: unknown;
  /** AJS-12: the stored origin of the run; without it the input counts as foreign. */
  origin?: RunOrigin;
  jobId?: string;
  attempt?: number;
  deferBusy?: () => Promise<never>;
  ownerFinished?: (jobId: string) => Promise<boolean>;
  /** What the run had cost before this delivery. */
  spentUsd?: number;
  /** No further delivery follows: a check that cannot be read ends the run instead of leaving it RUNNING. */
  lastAttempt?: boolean;
}): Promise<ManagerRunEnd | undefined> {
  ensureDelegateToolRegistered();
  const { runId, tenantId, pipeline, input } = opts;

  const failedEnd = (error: string, costUsd: number, said?: RefusalReason | null): ManagerRunEnd =>
    ({ type: "RUN_FAILED", error: error.slice(0, 500), costUsd, ...(said ? { errorReason: said } : {}) });
  const refuse = async (error: string) => await writeLifecycle(runId, tenantId, "FAILED", {
    error, completedAt: new Date(),
  }, { onlyIfStatus: ["RUNNING"] }) ? failedEnd(error, opts.spentUsd ?? 0) : undefined;

  if (!pipeline.managerAgentId) {
    logger.error({ runId, pipelineId: pipeline.id }, "Hierarchical pipeline missing managerAgentId");
    return refuse("Hierarchical pipeline is missing its manager agent.");
  }

  // BRA-P0-03d: hiyerarşik yürütücü adım yapılandırmasını (config.needsApproval) zorlayamaz
  // (yönetici serbest delegasyon yapar). Kapı açıkken gated adımlı pipeline sessizce
  // atlanmasın diye fail-closed: koşu çalışmadan FAILED.
  if (isStepApprovalGateEnabled() && pipelineHasGatedSteps(pipeline.steps)) {
    return refuse("Step approval gate cannot be enforced in hierarchical pipelines; run refused.");
  }

  // EKP-08 d: the same for ordered signatures, but with every flag: such a step never runs unsigned.
  const reviewRefusal = await hierarchicalReviewRefusal(tenantId, runId, pipeline.steps);
  if (reviewRefusal !== null) {
    return refuse(reviewRefusal);
  }

  // AJS-09 b: the same reasoning for milestones (MILESTONE_EVIDENCE_GATE, default OFF).
  // A pin that cannot be read throws and the queue tries again; the last attempt ends the run, as in the sequential runner.
  const milestoneRefusal = await hierarchicalMilestoneRefusal({ runId, tenantId, steps: pipeline.steps }).catch((err) => {
    if (!opts.lastAttempt) throw err;
    logger.error({ runId, err }, "milestone plan pin unreadable on the last attempt; run refused");
    return "Milestone check could not read this run's plan; nothing was run.";
  });
  if (milestoneRefusal !== null) {
    const end = await refuse(milestoneRefusal);
    if (!end) return;
    await recordEnd({
      tenantId, actor: "system", action: "run.milestone_plan_refused", resource: "run", resourceId: runId,
      details: { reason: milestoneRefusal },
    });
    return end;
  }

  const manager = await prisma.agent.findUnique({ where: { id: pipeline.managerAgentId } });
  if (!manager || manager.companyId !== pipeline.companyId) {
    return refuse("Manager agent not found or moved to a different company.");
  }

  const workers = await loadWorkers(pipeline);
  const dispatchReasoning = `Hierarchical pipeline dispatched: ${workers.length} worker(s) available, max delegation depth ${pipeline.maxDelegationDepth}.`;
  const acquire = (inactive?: ManagerOwner) => recordManagerDispatch({
    inactive,
    runId, tenantId, jobId: opts.jobId, attempt: opts.attempt,
    managerId: manager.id, workerIds: workers.map((w) => w.id), reasoning: dispatchReasoning,
  });
  const deadline = Date.now() + PARK_WAIT.maxMs;
  let dispatch = await acquire();
  // An approval can be decided before the opening worker parks. Wait outside
  // the transaction, then let BullMQ retry if the row is still in flight.
  while (dispatch?.kind === "busy") {
    // GUV-03: this worker owns the run, so whoever holds that row is gone.
    const mine = !!currentRunOwner(runId);
    if (mine || Date.now() >= deadline) {
      if (dispatch.owner && (mine || await opts.ownerFinished?.(dispatch.owner.jobId))) {
        dispatch = await acquire(dispatch.owner);
        if (dispatch.kind !== "busy") break;
      }
      if (opts.deferBusy) return opts.deferBusy();
      throw new Error("Manager dispatch is still running");
    }
    await new Promise((resolve) => setTimeout(resolve, PARK_WAIT.pollMs));
    dispatch = await acquire();
  }
  if (dispatch?.kind === "lost") return;
  if (!dispatch || dispatch.kind === "invalid") {
    return refuse("Manager checkpoint is missing, unreadable or belongs to a different manager.");
  }
  const managerStepId = dispatch.id;
  const claimedAt = dispatch.startedAt;
  const continued = dispatch.kind === "resume" ? dispatch : undefined;
  const managerKey = { id: managerStepId, runId, status: "RUNNING" as const, startedAt: claimedAt, ...ownRunStep(tenantId) };
  const assertManager = opts.jobId ? createResumeGuard(async () => await stillOwnsRun(runId) &&
    !!(await prisma.runStep.findFirst({ where: managerKey, select: { id: true } })),
  ) : undefined;
  const budgetStop: DelegationContext["budgetStop"] = { reason: null };
  const runStop: DelegationContext["runStop"] = { status: null };
  // The loop turns a refusal inside a delegation into an ordinary tool error. The run-level stop reason keeps a manager
  // that answers anyway (or was on its last turn) from closing the run, or saving its answer, as a success.
  const scopeStop = stopGateEnabled() ? createScopeStopGuard(runId, tenantId, {
    onRefuse: (reason) => { if (budgetStop.reason === null) Object.assign(budgetStop, { reason, cause: "scope_stop" }); },
    onCancelled: () => { runStop.status ??= "CANCELLED"; },
  }) : undefined;
  const guardTurn = scopeStop ? async () => {
    await assertManager?.();
    await scopeStop.check();
  } : assertManager;

  // BRA-P0-04j: önceki denemeden COMPLETED delegasyonlar + maliyet tohumu. İlk koşuda satır
  // yoktur → sayaç 0, eski davranış. Bayraktan bağımsız (yalnız mevcut satırları okur).
  const resume = await loadDelegationResumePlan(runId, tenantId);
  if (resume.completedCount > 0) {
    logger.info(
      { runId, restoredDelegations: resume.completedCount, seededCost: resume.seededCost, delegationCost: resume.delegationCost, priorRunCost: resume.priorRunCost, startingCost: startingCost(resume), startStepIndex: resume.maxStepIndex },
      "Retry: seeding hierarchical run from previous COMPLETED delegations (no re-execution, cost carried)",
    );
  }

  const ctx: DelegationContext = {
    runId,
    tenantId,
    pipelineCompanyId: pipeline.companyId,
    managerAgentId: manager.id,
    maxDepth: pipeline.maxDelegationDepth,
    stepCounter: { value: resume.maxStepIndex },
    // Taban max(run.costUsd, tohum): sayaç yalnız artar, run.costUsd hiçbir yazımda düşmez.
    totalCost: { value: startingCost(resume) },
    live: { loops: new Set(), schedule: () => undefined },
    countedWorkerErrors: new WeakSet(),
    budgetStop,
    runStop,
    companyId: pipeline.companyId,
    managerStepId,
    managerStartedAt: claimedAt,
    continuedManager: !!continued,
    foreignText: !startedByMember(opts.origin) && !isEmptyInput(input),
    assertManager: guardTurn,
    scopeStop,
    budgetGate: { tail: Promise.resolve() },
    resume,
  };

  const managerSpend = loopSpend(dispatch.kind === "start" ? undefined : dispatch);
  let managerCheckpoint: TranscriptCheckpoint | undefined;
  const runCost = createStepCostTail({ runStepId: managerStepId, tenantId, claimStartedAt: claimedAt,
    floorUsd: () => ctx.totalCost.value + [...ctx.live.loops].reduce((sum, loop) => sum + loop.paidUsd(), 0),
    write: (usd) => writeManagerRunCostFloor({ runId, tenantId, managerStepId, managerStartedAt: claimedAt }, usd) });
  ctx.live.loops.add(managerSpend);
  ctx.live.schedule = runCost.schedule;
  const chargeManager = (usd: number) => { ctx.live.loops.delete(managerSpend); ctx.totalCost.value += usd; };
  // GOZ-04: the manager's own calls per model, a figure of its own beside the run-level total.
  const managerModels = createModelCosts({ tenantId, runId, stepId: null, claim: { id: managerStepId, startedAt: claimedAt },
    priorUsd: Math.max(0, startingCost(resume) - resume.delegationCost) });
  const settle = async (outcome: ManagerOutcome, observedStop = false) => {
    await Promise.all([managerModels.finish(), runCost.finish()]);
    const landed = await closeManagerDispatch({
      runId, tenantId, managerId: manager.id, id: managerStepId, startedAt: claimedAt,
      costUsd: ctx.totalCost.value, ...managerSpend.tokens(), outcome, observedStop,
    });
    // Parked beside a stop that had already ended what waited: nobody goes on with this row, nor with a delegation that was cut by it.
    if (!landed) {
      await tenantTx((tx) => endStepsOfStoppedRun(tx, tenantId, runId))
        .catch((err) => logger.warn({ runId, err: (err as Error).message }, "the run could not be read after the park (non-fatal)"));
    }
    return landed;
  };
  const park = (beforeLocalStart = false) => settle({
    kind: "park",
    ...(beforeLocalStart ? { checkpoint: { beforeLocalStart: true } } : {}),
    ...(managerCheckpoint ? { checkpoint: managerCheckpoint as unknown as Prisma.InputJsonValue } : {}),
  });
  // The stop refused this delivery while the run was paused or cancelled: park, never save a failure to replay. A row
  // without a checkpoint is a fresh start only if no started tool is on record; otherwise a resume is refused, not repeated.
  // A call the local CLI refused has no duration: it never started (EKP-05).
  // GUV-03: neither is a manager whose delegate could not save what it did.
  const parkRefused = async (err?: unknown) => {
    const unsaved = err instanceof ResumeClaimError && !(err instanceof ScopeStopError) && !!currentRunOwner(runId);
    const fresh = !unsaved && dispatch.kind === "start" && !managerCheckpoint && await prisma.toolCall
      .findFirst({ where: { runStepId: managerStepId, runStep: ownRunStep(tenantId), durationMs: { not: null } }, select: { id: true } })
      .then((row) => row === null, () => false);
    await park(fresh);
  };
  let finalOutput: string;
  try {
    if (dispatch.kind === "failed") throw new Error(dispatch.error);
    if (continued && env.LLM_PROVIDER === "local") {
      throw new Error("The local CLI cannot continue a manager checkpoint");
    }
    const resumeMessages = continued ? [...continued.messages, {
      role: "user" as const,
      content: [
        await buildResumeGuidance(runId, tenantId, managerStepId, continued.truncated),
        ...(resume.interrupted.size ? [
          "Continue each interrupted delegation with the same worker and exact task text. Do not repeat completed work.",
        ] : []),
      ].join("\n"),
    }] : undefined;
    // Before any work of this delivery; the loops repeat it at every turn. A saved final answer costs nothing more.
    if (dispatch.kind !== "final") await scopeStop?.check();
    finalOutput = dispatch.kind === "final" ? dispatch.answer : await DELEGATION_CTX.run(ctx, async () => {
      const saved = resumeMessages ? "" : await savedMemoryNote({ tenantId, companyId: ctx.companyId, runId, runStepId: managerStepId });
      const result = await runAgentLoop({
        systemPrompt: [
          manager.systemPrompt,
          "",
          "─── TEAM CONTEXT ───",
          buildManagerContext(workers, pipeline.maxDelegationDepth),
        ].join("\n"),
        userMessage: withSaved(managerMessage(input, opts.origin), saved),
        ...(resumeMessages ? { resumeMessages } : {}),
        toolNames: [...new Set([...requireToolNames(storedToolNames(manager.tools)), "delegate"])],
        model: manager.model ?? undefined,
        ...agentEffort(manager.reasoningEffort),
        tenantId,
        // BRA-111: the manager loop is governed too (approval gate, tenant scope, rate limit,
        // tool_calls rows on the `manager:dispatch` step, pause/cancel at turn boundaries).
        // No dispatch row → no safe place to record calls: fail closed rather than run ungoverned.
        govContext: {
          ...requireManagerGovContext(ctx, manager.autonomy),
          onPaid: (delta, model) => { managerSpend.onPaid(delta); managerModels.add(delta, model); runCost.schedule(); },
          onUsage: managerSpend.onUsage,
          claimStartedAt: claimedAt,
          ...(process.env.PROVIDER_SPEND_CAP === "true" ? { providerAuthority: tenantKeyProviderAuthority() } : {}),
            ...(process.env.RUN_TOOL_LOOP === "true" ? {toolGuard:{agentId:manager.id,paused:false}} : {}),
          onCheckpoint: (checkpoint, finalContent) => {
            managerCheckpoint = checkpoint;
            // Preserve a terminal response across a crash before the close
            // transaction. Keep the handoff payload and normal park unchanged.
            const managerResult = ctx.runStop.status !== null ? undefined
              : ctx.budgetStop.reason !== null ? { kind: "failure", error: ctx.budgetStop.reason }
              : finalContent !== undefined ? { kind: "answer", text: finalContent }
              : undefined;
            return {
              ...checkpoint,
              managerUsage: { costUsd: ctx.totalCost.value + checkpoint.costSoFarUsd, ...managerSpend.tokens() },
              ...(managerResult ? { managerResult } : {}),
            };
          },
        },
      });
      if (assertManager) await assertManager();
      managerSpend.onResult(result);
      chargeManager(result.totalCostUsd ?? 0);
      return result.finalContent;
    });
  } catch (err) {
    if (err instanceof ResumeClaimError && err.lost) return;
    chargeManager(managerSpend.onFailure(err, ctx.countedWorkerErrors));
    if (isTurnBoundaryInterrupt(err) || ctx.runStop.status !== null) {
      await park(isTurnBoundaryInterrupt(err) && (err as { beforeLocalStart?: boolean }).beforeLocalStart === true);
      return;
    }
    const outside = await stoppedFromOutside(runId, tenantId);
    if (outside !== null && scopeStop?.refused()) {
      await parkRefused(err);
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (!await settle({ kind: "failure", error: message }, outside !== null)) return;
    await recordEnd({
      tenantId,
      actor: "system",
      action: "run.hierarchical_failed",
      resource: "run",
      resourceId: runId,
      details: { error: message.slice(0, 500) },
    });
    return failedEnd(message, ctx.totalCost.value, await markThrown({ tenantId, resource: "run", resourceId: runId, stepId: managerStepId }, err));
  } finally {
    clearDelegationCounter(runId);
  }

  if (ctx.runStop.status !== null) {
    await park();
    return;
  }

  if (await stoppedFromOutside(runId, tenantId) !== null) {
    if (scopeStop?.refused()) {
      await parkRefused();
      return;
    }
    await settle(ctx.budgetStop.reason !== null
      ? { kind: "failure", error: ctx.budgetStop.reason }
      : { kind: "answer", text: finalOutput }, true);
    return;
  }

  // BRA-P0-08: if a delegation was refused by the job budget (or scope gate) the
  // manager could not finish its plan — never report that as COMPLETED. A run
  // that merely reached its limit while finishing its last step is a success.
  // The manager's own cost is only known now (runAgentLoop returns it at the
  // end), so re-check the FINAL total strictly: a real overshoot also fails the run.
  let endSaid: RefusalReason | null = null;
  if (ctx.budgetStop.reason === null) {
    const { runJobBudgetCheck } = await import("../governance/engine");
    const finalBudget = await runJobBudgetCheck(runId, tenantId, ctx.totalCost.value, undefined, { finalCheck: true });
    if (!finalBudget.allowed) {
      ctx.budgetStop.reason = finalBudget.reason ?? "Job budget exceeded";
      endSaid = afterWork(refusalReason(ctx.budgetStop.reason)); // the work ran and was paid
    }
  }
  if (ctx.budgetStop.reason !== null) {
    const landed = await settle({ kind: "failure", error: ctx.budgetStop.reason });
    if (!landed) return;
    // 02c-5: same audit row as the exception path (was missing here; ADR-0002).
    await recordEnd({
      tenantId,
      actor: "system",
      action: "run.hierarchical_failed",
      resource: "run",
      resourceId: runId,
      details: { error: ctx.budgetStop.reason.slice(0, 500), cause: ctx.budgetStop.cause ?? "job_budget" },
    });
    return failedEnd(ctx.budgetStop.reason, ctx.totalCost.value, endSaid);
  }

  const completed = await settle({ kind: "answer", text: finalOutput });
  if (!completed) return;
  await recordEnd({
    tenantId,
    actor: "system",
    action: "run.hierarchical_completed",
    resource: "run",
    resourceId: runId,
    details: { stepCount: ctx.stepCounter.value, costUsd: ctx.totalCost.value },
  });
  return { type: "RUN_COMPLETED", costUsd: ctx.totalCost.value };
}

// Re-export `getTool` so the agent loop can resolve `delegate` from
// the registry without the runner needing to import the registry
// directly (avoids a dependency cycle).
export { getTool };

/** SOH-06: what the company remembers comes after the task, behind its own fence (memory/prompt-memory.ts). */
const withSaved = (message: string, saved: string) => saved ? `${message}\n\n${saved}` : message;

/**
 * AJS-12: the member's own order is the manager's task as it stands. Text from anywhere else (webhook, Telegram, an
 * unknown origin) is material behind a fence, with one line of ours that says what to do with it.
 */
export function managerMessage(input: unknown, origin?: RunOrigin): string {
  if (startedByMember(origin) || isEmptyInput(input)) return typeof input === "string" ? input : JSON.stringify(input ?? "");
  return `Do your role's work on the material below.\n\n${fenceForeignData("Run input", input)}`;
}
