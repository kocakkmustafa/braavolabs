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

import { Prisma, type Pipeline } from "@prisma/client";
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { writeLifecycle } from "../run/write-lifecycle";
import { beatRun } from "../run/heartbeat";
import { runAgentLoop, type AgentGovContext, type TranscriptCheckpoint } from "../agent/claude";
import { isStepApprovalGateEnabled, pipelineHasGatedSteps } from "./step-approval";
import { registerTool, getTool } from "../agent/registry";
import {
  buildManagerContext,
  loadWorkers,
  recordManagerDispatch,
  resolveWorker,
  trackDelegation,
  clearDelegationCounter,
} from "./hierarchical";
import { delegationKey, loadDelegationResumePlan, startingCost, takeInterrupted, takeReusable, type DelegationResumePlan, type InterruptedDelegation } from "./hierarchical-resume";

// Register the `delegate` tool exactly once on module load. The
// underlying implementation is keyed on a per-run AsyncLocalStorage
// context (see DELEGATION_CTX below) — the run's hierarchical
// dispatcher seeds the context before invoking the manager loop.
import { AsyncLocalStorage } from "node:async_hooks";
import { ownRunStep } from "../run/own-run-step";
import { createResumeGuard, ResumeClaimError } from "../agent/resume-claim";
import { PARK_WAIT } from "./approval-resume";
import { env } from "../../config/env";
import { APPROVAL_PAUSE_ERROR } from "../agent/approval-pause";

interface DelegationContext {
  runId: string;
  tenantId: string;
  pipelineCompanyId: string;
  managerAgentId: string;
  maxDepth: number;
  stepCounter: { value: number };
  totalCost: { value: number };
  /** Per-run identity tracking works even when a worker throws a frozen object. */
  countedWorkerErrors: WeakSet<object>;
  /**
   * Set when a delegation was refused by governance: the job budget (BRA-P0-08) or,
   * since BRA-111, any of the five risk stops (cost anomaly, loop, spam, brand, hard stop).
   */
  budgetStop: { reason: string | null };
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
  /** Tail of the serialized budget-check chain (02c-5: parallel delegate calls must not race). */
  budgetGate: { tail: Promise<unknown> };
  /** BRA-P0-04j: önceki denemenin COMPLETED delegasyonları (retry'da atlanır); ilk koşuda boş. */
  resume: DelegationResumePlan;
  continuedManager: boolean;
  assertManager?: () => Promise<void>;
}

const DELEGATION_CTX = new AsyncLocalStorage<DelegationContext>();

/** Run statuses that mean "stop now, someone else owns the run" (same set as the sequential runner). */
const EXTERNAL_STOP_STATUSES: ReadonlySet<string> = new Set(["PAUSED", "CANCELLED", "WAITING_APPROVAL"]);

/**
 * Fresh read: the status an operator / the approval gate put the run in, or null while it is still ours.
 * `strict` (before a delegation starts): a failed read REJECTS, so the call is refused/fails exactly like a failed
 * governance read (fail-closed). Lenient (default, terminal paths): a failed read answers null because the caller
 * is already finalizing and a DB hiccup must not mask the real outcome. Known narrow window: with
 * JOB_STATE_DUAL_WRITE off the lifecycle writer skips the transition graph (status-only compare-and-set), so a
 * stop that lands exactly between a failed read here and the terminal write can still be overwritten.
 */
async function stoppedFromOutside(runId: string, tenantId: string, opts: { strict?: boolean } = {}): Promise<string | null> {
  try {
    const current = await prisma.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { status: true } });
    return current && EXTERNAL_STOP_STATUSES.has(current.status) ? current.status : null;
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
  let rows: Array<{ status: string; metadata: unknown; consumedAt: Date | null }> = [];
  try {
    rows = await prisma.approval.findMany({
      // SPEND only: an ask_user answer and an external-control decision reach the loop through the steering
      // channel / the decide handler, not through "call it again".
      where: { runId, tenantId, type: "SPEND", metadata: { path: ["runStepId"], equals: stepRowId } },
      select: { status: true, metadata: true, consumedAt: true },
      orderBy: { createdAt: "asc" },
    });
  } catch (err) {
    logger.warn({ runId, err: (err as Error).message }, "resume guidance: approval read failed (non-fatal) — resuming without decisions");
  }
  const lines = rows.map((a) => {
    const tool = String((a.metadata as { toolName?: unknown } | null)?.toolName ?? "a tool").slice(0, 80);
    if (a.consumedAt) return `- ${tool}: approval already used. Do not repeat this call.`;
    if (a.status === "APPROVED") return `- ${tool}: APPROVED. Call it again with exactly the same input to run it once.`;
    if (a.status === "PENDING") return `- ${tool}: still waiting for a decision. Do not call it again.`;
    return `- ${tool}: ${a.status === "REJECTED" ? "REJECTED" : "EXPIRED"}. It was not run; do not retry it, continue without it or report that it was refused.`;
  });
  return [
    "Your task was paused and is now resumed from where you stopped. Everything above already happened; do not repeat the tool calls that already succeeded.",
    ...(truncated ? ["The earliest part of this conversation was trimmed to fit its size limit; rely on the recent turns and do not assume what was trimmed."] : []),
    ...(lines.length > 0 ? ["Decisions on your approval requests:", ...lines] : []),
  ].join("\n");
}

/**
 * BRA-111 P4b: a run that STOPS without a terminal write (approval wait, pause, cancel, handoff) still owes the
 * ledger what it spent, including the manager's own loop; otherwise a resumed run starts from a floor that
 * forgot the manager's money and the job budget can be spent twice. Monotonic (never lowers the stored cost) and
 * tenant-scoped (rule #10); a failed write is logged, never thrown (the stop itself must still complete).
 */
async function recordRunCost(runId: string, tenantId: string, costUsd: number): Promise<void> {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return;
  try {
    await prisma.run.updateMany({
      where: {
        id: runId,
        pipeline: { company: { tenantId } },
        OR: [{ costUsd: null }, { costUsd: { lt: costUsd } }],
      },
      data: { costUsd },
    });
  } catch (err) {
    logger.warn({ runId, err: (err as Error).message }, "run cost write at a stop failed (non-fatal)");
  }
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
        if (verdict.allowed) return null;
        ctx.budgetStop.reason ??= verdict.reason ?? "Governance stop";
        return ctx.budgetStop.reason;
      };
      const mine = ctx.budgetGate.tail.then(decide, decide);
      ctx.budgetGate.tail = mine.catch(() => undefined);
      const refusal = await mine;
      if (refusal !== null) return { error: `Delegation refused: ${refusal}` };
      await beatRun(ctx.runId, ctx.tenantId); // BRA-P0-04d: delegasyon başı
      // BRA-111 P2: an interrupted delegation (approval wait, pause, cancel, handoff) of the SAME (worker, task)
      // continues from its checkpoint on its own row; tools that already ran do not run again.
      const resumedRow = takeInterrupted(ctx.resume, worker.id, args.task);
      const stepIndex = resumedRow ? resumedRow.stepIndex : ++ctx.stepCounter.value;
      const startedAt = new Date();
      const created = resumedRow
        ? await prisma.runStep.update({
            where: { id: resumedRow.id, ...ownRunStep(ctx.tenantId) },
            data: {
              status: "RUNNING",
              reasoning: "Resumed from its checkpoint after an interruption (no tool that already ran is repeated).",
              error: null,
              startedAt,
              completedAt: null,
            },
          })
        : await prisma.runStep.create({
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
          });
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
      const workerSpend = loopSpend(resumedRow);
      let workerResult: Awaited<ReturnType<typeof runAgentLoop>>;
      try {
        const resumeMessages = resumedRow
          ? [...resumedRow.messages, { role: "user", content: await buildResumeGuidance(ctx.runId, ctx.tenantId, stepRowId, resumedRow.truncated) }]
          : undefined;
        workerResult = await runAgentLoop({
          systemPrompt: worker.systemPrompt,
          userMessage: args.task,
          ...(resumeMessages ? { resumeMessages: resumeMessages as never } : {}),
          toolNames: (worker.tools as string[] | null) ?? [],
          model: worker.model ?? undefined,
          tenantId: ctx.tenantId,
          govContext: {
            tenantId: ctx.tenantId,
            companyId: ctx.companyId,
            runId: ctx.runId,
            runStepId: stepRowId,
            autonomy: worker.autonomy,
            hierarchical: "worker",
            ...(ctx.assertManager ? { assertResumeClaim: ctx.assertManager } : {}),
            approvalStop: ctx.runStop,
            onPaid: workerSpend.onPaid,
            onUsage: workerSpend.onUsage,
          },
        });
      } catch (err) {
        if (!isTurnBoundaryInterrupt(err)) {
          // BRA-210: the crashed loop's completed turns were PAID. Count them on
          // the run counter (the next delegation's budget gate and the final write see them) and on the row (a resume's
          // floor sums the rows). The error is then marked consumed so that, rethrown into the manager loop, it cannot be
          // counted a second time.
          const paidUsd = workerSpend.onFailure(err);
          ctx.totalCost.value += paidUsd;
          if (err && typeof err === "object") ctx.countedWorkerErrors.add(err);
          // A crashed worker must not leave its step RUNNING: it would hide from the loop stop's FAILED chain.
          try {
            await prisma.runStep.update({
              where: { id: stepRowId, ...ownRunStep(ctx.tenantId) },
              data: {
                status: "FAILED",
                error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
                costUsd: priorRowCostUsd + paidUsd,
                ...workerSpend.tokens(),
                completedAt: new Date(),
              },
            });
          } catch (markErr) {
            logger.warn({ runId: ctx.runId, err: (markErr as Error).message }, "failed-worker step mark failed (non-fatal)");
          }
          throw err;
        }
        // Pause/cancel/handoff caught the worker at a turn boundary: not a failure. The step
        // is marked PENDING (not FAILED, not COMPLETED) and no further delegation starts. A resumed run
        // (loadDelegationResumePlan) CONTINUES this same row from its checkpoint (P2, takeInterrupted) when the manager
        // delegates the same (worker, task) again; COMPLETED rows are reused as before. Known limit: if the manager
        // words the task differently, or the row has no readable checkpoint, the delegation starts in a NEW row and
        // free tools that already ran can run again (the PENDING row stays as the record of the interrupted attempt).
        // The interrupted loop already PAID for its completed turns (pause, cancel and handoff all arrive here).
        // Record that on the row (the resume floor, startingCost, sums costUsd over every delegation row) and on
        // the run's counter, exactly like the approval pause below; otherwise a resumed run forgets the spend
        // and the job budget can be spent twice.
        const paidUsd = workerSpend.onFailure(err);
        ctx.totalCost.value += paidUsd;
        ctx.runStop.status ??= (await stoppedFromOutside(ctx.runId, ctx.tenantId)) ?? "PAUSED";
        await prisma.runStep.update({
          where: { id: stepRowId, ...ownRunStep(ctx.tenantId) },
          data: {
            status: "PENDING",
            reasoning:
              ctx.runStop.status === "WAITING_APPROVAL"
                ? "Paused: a tool call is waiting for approval — delegation not completed; it resumes from its checkpoint."
                : "Interrupted at a turn boundary (pause/handoff) — delegation not completed.",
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
      ctx.totalCost.value += workerResult.totalCostUsd ?? 0;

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
          where: { id: stepRowId, ...ownRunStep(ctx.tenantId) },
          data: {
            status: "PENDING",
            reasoning: "Paused: a tool call is waiting for approval — delegation not completed.",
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
        where: { id: stepRowId, ...ownRunStep(ctx.tenantId) },
        data: {
          status: workerError ? "FAILED" : "COMPLETED",
          output: {
            text: workerResult.finalContent,
            turns: workerResult.turns.length,
            toolCalls: workerResult.totalToolCalls,
            // BRA-P0-06c: adımı fiilen sunan sağlayıcı/model (makbuz `step` kanıtı okur).
            ...(workerResult.provider ? { provider: workerResult.provider } : {}),
            ...(workerResult.model ? { model: workerResult.model } : {}),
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

export async function processHierarchicalRun(opts: {
  runId: string;
  tenantId: string;
  pipeline: Pipeline;
  input: unknown;
  jobId?: string;
  attempt?: number;
  deferBusy?: () => Promise<never>;
}): Promise<void> {
  ensureDelegateToolRegistered();
  const { runId, tenantId, pipeline, input } = opts;

  if (!pipeline.managerAgentId) {
    logger.error({ runId, pipelineId: pipeline.id }, "Hierarchical pipeline missing managerAgentId");
    await writeLifecycle(runId, tenantId, "FAILED", {
      error: "Hierarchical pipeline is missing its manager agent.",
      completedAt: new Date(),
    });
    return;
  }

  // BRA-P0-03d: hiyerarşik yürütücü adım yapılandırmasını (config.needsApproval) zorlayamaz
  // (yönetici serbest delegasyon yapar). Kapı açıkken gated adımlı pipeline sessizce
  // atlanmasın diye fail-closed: koşu çalışmadan FAILED.
  if (isStepApprovalGateEnabled() && pipelineHasGatedSteps(pipeline.steps)) {
    await writeLifecycle(runId, tenantId, "FAILED", {
      error: "Step approval gate cannot be enforced in hierarchical pipelines; run refused.",
      completedAt: new Date(),
    });
    return;
  }

  const manager = await prisma.agent.findUnique({ where: { id: pipeline.managerAgentId } });
  if (!manager || manager.companyId !== pipeline.companyId) {
    await writeLifecycle(runId, tenantId, "FAILED", {
      error: "Manager agent not found or moved to a different company.",
      completedAt: new Date(),
    });
    return;
  }

  const workers = await loadWorkers(pipeline);
  const dispatchReasoning = `Hierarchical pipeline dispatched: ${workers.length} worker(s) available, max delegation depth ${pipeline.maxDelegationDepth}.`;
  const acquire = () => recordManagerDispatch({
    runId, tenantId, jobId: opts.jobId, attempt: opts.attempt,
    managerId: manager.id, workerIds: workers.map((w) => w.id), reasoning: dispatchReasoning,
  });
  const deadline = Date.now() + PARK_WAIT.maxMs;
  let dispatch = await acquire();
  // An approval can be decided before the opening worker parks. Wait outside
  // the transaction, then let BullMQ retry if the row is still in flight.
  while (dispatch?.kind === "busy") {
    if (Date.now() >= deadline) {
      if (opts.deferBusy) return opts.deferBusy();
      throw new Error("Manager dispatch is still running");
    }
    await new Promise((resolve) => setTimeout(resolve, PARK_WAIT.pollMs));
    dispatch = await acquire();
  }
  if (dispatch?.kind === "lost") return;
  if (!dispatch || dispatch.kind === "invalid") {
    await writeLifecycle(runId, tenantId, "FAILED", {
      error: "Manager checkpoint is missing, unreadable or belongs to a different manager.",
      completedAt: new Date(),
    }, { onlyIfStatus: ["RUNNING"] });
    return;
  }
  const managerStepId = dispatch.id;
  const claimedAt = dispatch.startedAt;
  const continued = dispatch.kind === "resume" ? dispatch : undefined;
  const managerKey = { id: managerStepId, runId, status: "RUNNING" as const, startedAt: claimedAt, ...ownRunStep(tenantId) };
  const assertManager = opts.jobId ? createResumeGuard(async () =>
    !!(await prisma.runStep.findFirst({ where: managerKey, select: { id: true } })),
  ) : undefined;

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
    countedWorkerErrors: new WeakSet(),
    budgetStop: { reason: null },
    runStop: { status: null },
    companyId: pipeline.companyId,
    managerStepId,
    continuedManager: !!continued,
    assertManager,
    budgetGate: { tail: Promise.resolve() },
    resume,
  };

  const managerSpend = loopSpend(continued);
  let managerCheckpoint: TranscriptCheckpoint | undefined;
  let finalOutput: string;
  let lostManager = false;
  // BRA-111: the governed manager loop checkpoints its transcript on the `manager:dispatch` row every turn; the row
  // is closed in `finally` (like a sequential step) so it neither stays RUNNING nor keeps the whole conversation.
  let managerOutcome: { status: "COMPLETED" | "FAILED" | "PENDING"; error?: string } = { status: "COMPLETED" };
  try {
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
    finalOutput = await DELEGATION_CTX.run(ctx, async () => {
      const result = await runAgentLoop({
        systemPrompt: [
          manager.systemPrompt,
          "",
          "─── TEAM CONTEXT ───",
          buildManagerContext(workers, pipeline.maxDelegationDepth),
        ].join("\n"),
        userMessage: typeof input === "string" ? input : JSON.stringify(input ?? ""),
        ...(resumeMessages ? { resumeMessages } : {}),
        toolNames: [...((manager.tools as string[] | null) ?? []), "delegate"],
        model: manager.model ?? undefined,
        tenantId,
        // BRA-111: the manager loop is governed too (approval gate, tenant scope, rate limit,
        // tool_calls rows on the `manager:dispatch` step, pause/cancel at turn boundaries).
        // No dispatch row → no safe place to record calls: fail closed rather than run ungoverned.
        govContext: {
          ...requireManagerGovContext(ctx, manager.autonomy),
          onPaid: managerSpend.onPaid,
          onUsage: managerSpend.onUsage,
          claimStartedAt: claimedAt,
          onCheckpoint: (checkpoint) => { managerCheckpoint = checkpoint; },
        },
      });
      if (assertManager) await assertManager();
      managerSpend.onResult(result);
      ctx.totalCost.value += result.totalCostUsd ?? 0;
      return result.finalContent;
    });
  } catch (err) {
    if (err instanceof ResumeClaimError && err.lost) {
      lostManager = true;
      return;
    }
    // BRA-111: a turn-boundary interrupt (pause / cancel / handoff) is NOT a failure: leave the run
    // in the status the operator set, exactly like the sequential runner does.
    if (isTurnBoundaryInterrupt(err)) {
      managerOutcome = { status: "PENDING" };
      // The manager's completed turns were paid for (HandoffInterrupt carries them); delegations already added theirs.
      ctx.totalCost.value += managerSpend.onFailure(err, ctx.countedWorkerErrors);
      await recordRunCost(runId, tenantId, ctx.totalCost.value);
      logger.info({ runId, status: await stoppedFromOutside(runId, tenantId) }, "Hierarchical run interrupted at a turn boundary — exiting without finalize");
      return;
    }
    managerOutcome = { status: "FAILED", error: (err instanceof Error ? err.message : String(err)).slice(0, 500) };
    // BRA-210: the crashed manager loop's own completed turns were paid too (delegations already added theirs).
    ctx.totalCost.value += managerSpend.onFailure(err, ctx.countedWorkerErrors);
    // BRA-111: never overwrite a run the operator paused / cancelled (or the approval gate parked).
    const outside = await stoppedFromOutside(runId, tenantId);
    if (outside !== null) {
      await recordRunCost(runId, tenantId, ctx.totalCost.value);
      logger.info({ runId, status: outside }, "Hierarchical run failed after an external stop — leaving the run as it is");
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    // 02c-5: CAS lost (run changed from outside) → do not overwrite, no activity row.
    const landed = await writeLifecycle(runId, tenantId, "FAILED", {
      error: message,
      costUsd: ctx.totalCost.value,
      completedAt: new Date(),
    });
    if (!landed) return;
    await prisma.activityLog.create({
      data: {
        tenantId,
        actor: "system",
        action: "run.hierarchical_failed",
        resource: "run",
        resourceId: runId,
        details: { error: message.slice(0, 500) },
      },
    });
    return;
  } finally {
    clearDelegationCounter(runId);
    if (managerStepId && !lostManager) {
      // A manager that "finished" while the run was parked (approval wait / pause seen by a delegation) did not
      // complete its plan: PENDING, like the interrupted case.
      const parked = managerOutcome.status === "COMPLETED" && ctx.runStop.status !== null;
      const closeStatus = parked ? "PENDING" : managerOutcome.status;
      // Publish the cost floor before another delivery can claim this row.
      if (parked) await recordRunCost(runId, tenantId, ctx.totalCost.value);
      try {
        await prisma.runStep.update({
          where: managerKey,
          data: {
            status: closeStatus,
            ...managerSpend.tokens(),
            error: managerOutcome.error ?? null,
            // Same as a sequential step: a COMPLETED / FAILED row drops its per-turn checkpoint (a crash carrier
            // only). A PENDING row keeps it, as the sequential interrupt path does ("a takeover resumes from here").
            ...(closeStatus === "PENDING"
              ? managerCheckpoint ? { transcript: managerCheckpoint as unknown as Prisma.InputJsonValue } : {}
              : { transcript: Prisma.DbNull, completedAt: new Date() }),
          },
        });
      } catch (err) {
        logger.warn({ runId, err: (err as Error).message }, "manager dispatch row close failed (non-fatal)");
      }
    }
  }

  // BRA-111 ("Durdur"): the run was paused / cancelled / put to WAITING_APPROVAL while the manager was
  // still working. Leave it as the operator (or the approval gate) set it: no FAILED, no COMPLETED.
  if (ctx.runStop.status !== null) {
    logger.info({ runId, status: ctx.runStop.status }, "Hierarchical run stopped externally — exiting without finalize");
    return;
  }

  // BRA-111: ...and also when the stop happened while no delegation was asking (e.g. a manager-level gated tool,
  // or a pause between the last delegation and the end): fresh read before any terminal write.
  const outsideAtEnd = await stoppedFromOutside(runId, tenantId);
  if (outsideAtEnd !== null) {
    await recordRunCost(runId, tenantId, ctx.totalCost.value);
    logger.info({ runId, status: outsideAtEnd }, "Hierarchical run stopped externally at the end — exiting without finalize");
    return;
  }

  // BRA-P0-08: if a delegation was refused by the job budget (or scope gate) the
  // manager could not finish its plan — never report that as COMPLETED. A run
  // that merely reached its limit while finishing its last step is a success.
  // The manager's own cost is only known now (runAgentLoop returns it at the
  // end), so re-check the FINAL total strictly: a real overshoot also fails the run.
  if (ctx.budgetStop.reason === null) {
    const { runJobBudgetCheck } = await import("../governance/engine");
    const finalBudget = await runJobBudgetCheck(runId, tenantId, ctx.totalCost.value, undefined, { finalCheck: true });
    if (!finalBudget.allowed) ctx.budgetStop.reason = finalBudget.reason ?? "Job budget exceeded";
  }
  if (ctx.budgetStop.reason !== null) {
    const landed = await writeLifecycle(runId, tenantId, "FAILED", {
      error: ctx.budgetStop.reason,
      costUsd: ctx.totalCost.value,
      completedAt: new Date(),
    });
    if (!landed) return;
    // 02c-5: same audit row as the exception path (was missing here; ADR-0002).
    await prisma.activityLog.create({
      data: {
        tenantId,
        actor: "system",
        action: "run.hierarchical_failed",
        resource: "run",
        resourceId: runId,
        details: { error: ctx.budgetStop.reason.slice(0, 500), cause: "job_budget" },
      },
    });
    return;
  }

  const completed = await writeLifecycle(runId, tenantId, "COMPLETED", {
    output: { text: finalOutput } as any,
    costUsd: ctx.totalCost.value,
    completedAt: new Date(),
  });
  if (!completed) return;
  await prisma.activityLog.create({
    data: {
      tenantId,
      actor: "system",
      action: "run.hierarchical_completed",
      resource: "run",
      resourceId: runId,
      details: { stepCount: ctx.stepCounter.value, costUsd: ctx.totalCost.value },
    },
  });
}

// Re-export `getTool` so the agent loop can resolve `delegate` from
// the registry without the runner needing to import the registry
// directly (avoids a dependency cycle).
export { getTool };
