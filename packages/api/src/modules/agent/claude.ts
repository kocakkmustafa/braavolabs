import type { Sight } from "./sight";
import { teamDispatch, TeamModelDenied } from "../../services/team-model-policy";
import { refuseStoppedWork } from "../governance/stopped-work";
import { ScopeStopError } from "../pipeline/scope-stop-guard";
import { standsFor } from "../pipeline/stopped-answer";
import { memberKeyLink, memberKeysOn, memberSendConfig, refuseIfMemberBound } from "../../services/member-key-route";
import { withMemberPayer } from "../../lib/member-key-scope";
import { requireSignedModels, type SignedModels } from "../pipeline/ordered-review-content";
import { observeTurn } from "../run/cost-attribution";
import { OWN_ENDPOINT_ACTION } from "../run/receipt-coverage";
import { costConsentRefusal } from "../spend-cap/run-cost-consent";
import { triedBefore } from "../spend-cap/refusal-reason";
import { runCostConsentEnabled } from "../spend-cap/run-cost-quote";
import { noteLocalTurn, resumedTurnBase, reservedProviderCall, SpendBlocked, SpendWaits, type ProviderAuthority, type SpendLimit } from "../../lib/provider-reservation";
import { LIMIT_CAUSE, LOCAL_FAILED, localFallbackOn, PROVIDER_CHANGED, tellDelegatedStep } from "../spend-cap/local-fallback";
import { failSessionCall, holdSessionCall, settleSessionCall, type CallSession } from "../../lib/session-call-hold";
import { customerBudgetSet, noChargeFailure, tenantBudgetSet, type DialingAuthority } from "../../lib/provider-authority";
import { tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { mintSingleSend, type SingleSend } from "../../lib/single-send";
import { cacheTokens, isMeteredRoute, listPriceAt, measureCall, routeOf, settledMicros, worstCaseMicros, type CacheTokens } from "../spend-cap/route-policy";
import { observeServerLoop } from "../run/execution-host";
import { ResumeClaimError, drainDispatches } from "./resume-claim";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import type { MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { env } from "../../config/env";
import { logger } from "../../lib/logger";
import { getTool, type ToolDefinition } from "./registry";
import { controlInput } from "../external/webhook";
import { executeTool, guardUngovernedTenantScope, ungovernedPaidRefusal, withActingScope, type ToolExecResult } from "./tool-executor";
import { runLocalAgentLoop } from "./claude-local";
import { approvalIdFromPauseError, approvalPauseText } from "./approval-pause";
import { assertReasoningEffortSupported, supportedReasoningEfforts, UnsupportedReasoningEffortError, type ReasoningEffort } from "../../services/reasoning-effort";
import {
  chatCompletion,
  LOCAL_PROVIDERS,
  isModelCompatibleWithProvider,
  resolveModelForProvider,
  ToolsUnsupportedError,
  type AIClientConfig,
  type AIProviderType,
  type ChatCompletionOptions,
  type ChatCompletionResult,
  type ChatMessage,
  type ChatToolCall,
  type ChatToolDef,
} from "../../services/ai-client";
import { isRetiredRefusal } from "../../lib/retired-models";
import {
  buildTenantProviderChain,
  classifyProviderError,
  extractProviderErrorStatus,
  isFailoverEligible,
  isProviderTripped,
  ProviderExhaustedError,
  recordProviderFailure,
  recordProviderSuccess,
  runsOnOwnMachine,
  type ProviderChainLink,
  type ProviderChainSource,
} from "../../services/provider-chain";
import { priceForModel, FREE_PROVIDERS } from "../../lib/modelPricing";
import { commitTrialRun, refundTrialReservation } from "../../services/trial-llm";
import { prisma } from "../../lib/db";
import { tenantTxDb } from "../../lib/tenant-tx-db";
import { publishRunEvent } from "../../lib/runEvents";
import { recordAssistantReply, type DrainedSteer } from "../run/chat-reply";
import { buildContextSummary, NO_PRIOR_CONTEXT } from "../run/handoff-summary";
import { inTurns, steerText } from "./steer-text";
import { ownRunStep } from "../run/own-run-step";
import { mayWork, type RerunStand } from "../run/rerun-stand";
import { isFinalStop, runStop } from "../run/stopped-run";
import { ActionRefusedError, actionNotDone, type Refusal } from "./action-refused";
import { currentRunOwner } from "../run/owner-context";
import { outsideActionSaved, unsavedTurn } from "../run/run-owner";
import { createPaidSpend, type PaidSpend } from "../approval/paid-spend";

/**
 * Governance context threaded from pipeline executor → agent loop → tool execution.
 * When present, every tool call runs through executeTool() with approval gate,
 * tenant isolation, rate limiting, and audit logging.
 *
 * When absent (bare invocations, e.g. onboarding clarification), tools run
 * directly against the registry — safer subset of tools should be used there.
 */
export interface AgentGovContext {
  toolGuard?: import("./tool-executor").ToolGuard;
  providerAuthority?: ProviderAuthority;
  tenantId: string;
  companyId: string;
  runId: string;
  runStepId: string;
  /** Present for pipeline steps. A stale turn cannot replace a newer transcript. */
  claimStartedAt?: Date;
  /** A step a person asked to repeat, on a run that is over: it works while the run stands as it was found (run/rerun-stand.ts). */
  rerun?: RerunStand;
  /** The run's own USD limit and the part of it this step got (loop-budget.ts, runLimitOf). Only names the limit in a refusal. */
  runLimit?: { micros: number; sharing: number; stepUsd: number };
  /**
   * KOD-10: this loop only reads the finished result of the step (pipeline/second-read.ts). It is no turn of the step: it takes in no
   * message to the run, saves nothing over the step's own turns and hands nothing over when the run stops. Limits and stops hold as always.
   */
  secondRead?: boolean;
  /** KOD-10: who wrote the turns this loop goes on from. Given (also empty): the loop keeps every author with the saved turns. */
  wroteBefore?: readonly Author[];
  /** Only approval resumes can be taken over on the same running row. */
  assertResumeClaim?: () => Promise<void>;
  /** ONY-05: does a global Stop or an agent lock cover this run? Asked at a turn boundary of a flat step whose run waits
   * for another step's approval: such a step takes no further turn. Given only with stopOnApproval (a step's own approval
   * then already ended the loop) and exact approvals (the parked step continues from its checkpoint). */
  scopeStopped?: (completedTurns: number) => Promise<boolean>;
  /** Was the run ended by a hard stop? Asked only when it is FAILED. */
  hardStopped?: () => Promise<boolean>;
  /**
   * Graduated autonomy (Feature D6) of the agent executing this step. Threaded
   * to executeTool() so the approval gate can relax NON-money pauses for more
   * autonomous agents. Money-touching tools stay gated regardless. Defaults to
   * BALANCED in the executor when absent (preserves historical behaviour).
   */
  autonomy?: "SUPERVISED" | "BALANCED" | "AUTONOMOUS";
  /**
   * BRA-111: set ONLY by the hierarchical runner. Such a loop
   *   - stops at the next turn boundary once the run is WAITING_APPROVAL (a sequential step
   *     has the runner for that; a delegated loop has nobody else, so without this it keeps
   *     calling tools after a gate opened),
   *   - refuses to START a tool call once the run is waiting (executeTool),
   *   - never opens an approval while EXACT_ACTION_APPROVAL is off: a gated call is refused
   *     (the live behaviour), because without the grant a resumed loop would ask forever.
   * A "worker" additionally runs its calls one at a time, so calls queued behind a gated one
   * never start; the "manager" keeps its parallel `delegate` calls (that is the point of it).
   * Absent (sequential runner, bare calls) = unchanged behaviour.
   */
  hierarchical?: "manager" | "worker";
  /** BIL-02: the picture of the owner's app for the next request (sight.ts). Only for a step whose owner allowed looking. */
  sight?: Sight;
  /** Shared only by the manager and its workers. A fast approval decision may
   * restore RUNNING before the opening turn finishes persisting its results. */
  approvalStop?: { status: string | null };
  /** Keep the last full manager turn for the PENDING write even if the live write fails. */
  onCheckpoint?: (checkpoint: TranscriptCheckpoint, finalContent?: string) => TranscriptCheckpoint;
  /**
   * BRA-227 PR-1: set by the sequential executor ONLY while EXACT_ACTION_APPROVAL is ON. A turn in which a tool call
   * opened an approval ends the loop at the turn boundary (checkpoint persisted, tool results included) by throwing
   * ApprovalPauseInterrupt, so the executor can keep the step PENDING and resume it after the decision instead of
   * writing it COMPLETED (BRA-226: the approved call never ran). Absent/false = the historical loop, unchanged.
   * Ignored for hierarchical loops (they have their own gate handling).
   */
  stopOnApproval?: boolean;
  /**
   * BRA-227 PR-3: set by the sequential executor ONLY while EXACT_ACTION_APPROVAL is ON. The money the loop may spend on PAID
   * tool calls: `limitMicros` = min(run budget, job budget) in micro-dollars (null = undefined/unreadable: every paid call is
   * refused), `seedMicros` = earlier steps' cost + this step's paused leg. The loop turns it into `spend`. Absent = flag off:
   * the loop does not build anything and the tool path is exactly the historical one.
   */
  spendBudget?: { limitMicros: number | null; seedMicros: number };
  /** Built by the loop from `spendBudget`; carried into executeTool. Never set by callers. */
  spend?: PaidSpend;
  /**
   * BRA-227 PR-4a: set to `true` ONLY by the sequential executor while EXACT_ACTION_APPROVAL is ON (with `spendBudget`). A paid tool
   * runs only when this is `true` AND `spend` exists AND the loop is not hierarchical (`executeTool` checks all three).
   */
  sequential?: true;
  /**
   * BRA-335 PR-1: notification only. The loop calls this with the amount (USD) of every PAID LLM turn (right after the provider
   * answered, before that turn's tools run) and of every paid tool charge. The sequential executor adds them up so a step that
   * FAILS or is CUT still reports what it already paid. A callback that throws never breaks the loop (see `notifyPaidDelta`).
   */
  /** GOZ-04: `model` names a model turn exactly as its spend hold does; absent for tool charges and the local CLI. */
  onPaid?: (deltaUsd: number, model?: string) => void;
  /** BRA-209: one token pair per model response, before tool execution. Tool charges have no token usage. */
  onUsage?: (inputTokens: number | null, outputTokens: number | null) => void;
}

/**
 * BRA-335 PR-1 (M1): report one paid amount to `govContext.onPaid`. A delta that is not a finite number >= 0 counts as 0 (and a
 * warning is logged): a bad figure must never REDUCE a total. A callback that throws is swallowed and logged: the loop goes on.
 */
export function notifyPaidDelta(cb: ((deltaUsd: number, model?: string) => void) | undefined, delta: unknown, ctx: { runStepId?: string } = {}, model?: string): void {
  if (typeof cb !== "function") return;
  let d = 0;
  if (typeof delta === "number" && Number.isFinite(delta) && delta >= 0) d = delta;
  else logger.warn({ runStepId: ctx.runStepId }, "onPaid: the paid amount is not a finite number >= 0; counted as 0");
  try {
    if (model === undefined) cb(d);
    else cb(d, model);
  } catch (err) {
    logger.warn({ runStepId: ctx.runStepId, err }, "onPaid callback threw (ignored; the loop goes on)");
  }
}

function notifyUsage(ctx: AgentGovContext | undefined, input: number | null, output: number | null): void {
  try {
    ctx?.onUsage?.(input, output);
  } catch (err) {
    logger.warn({ runStepId: ctx?.runStepId, err }, "onUsage callback threw (ignored; the loop goes on)");
  }
}

// HIGH-7 fix: per-model pricing. The previous flat $3/$15 (Sonnet) was
// applied to every response, including Opus runs at $15/$75 — making
// the reported `costUsd` 5× lower than reality and letting
// cost_anomaly_stop (CLAUDE.md rule #8: budget * 0.2 trigger) miss the
// actual overrun until 5× the budget had already burned. We fail
// EXPENSIVE on unknown models — better to over-report cost and stop
// early than the opposite.
const MODEL_PRICES: Record<string, { input: number; output: number }> = {
  // Base rates from platform.claude.com/docs/en/about-claude/pricing (2026-11-01).
  // Most specific ids first: the prefix heuristic below takes the first match.
  // Claude 5 family
  "claude-opus-5-5": { input: 4.0, output: 20.0 },
  "claude-opus-5": { input: 5.0, output: 25.0 },
  "claude-sonnet-5-5": { input: 2.0, output: 10.0 },
  "claude-sonnet-5": { input: 2.0, output: 10.0 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 }, // prompts ≤100K tokens; see HAIKU_5_5_LONG
  // Claude 4 family
  "claude-opus-4-8": { input: 5.0, output: 25.0 },
  "claude-opus-4-7": { input: 5.0, output: 25.0 },
  "claude-opus-4-6": { input: 5.0, output: 25.0 },
  "claude-opus-4-5": { input: 5.0, output: 25.0 },
  "claude-opus-4-1": { input: 15.0, output: 75.0 },
  "claude-opus-4-20250514": { input: 15.0, output: 75.0 },
  "claude-sonnet-4-5-20250929": { input: 3.0, output: 15.0 },
  "claude-sonnet-4": { input: 3.0, output: 15.0 },
  "claude-haiku-4-5-20251001": { input: 1.0, output: 5.0 },
  // Claude 3 family (legacy)
  "claude-3-5-sonnet-20241022": { input: 3.0, output: 15.0 },
  "claude-3-5-haiku-20241022": { input: 0.8, output: 4.0 },
  "claude-3-opus-20240229": { input: 15.0, output: 75.0 },
};

// Fallback when the model returned by the API isn't in our table —
// price as if it's Opus so cost_anomaly_stop can still gate cleanly.
const FALLBACK_PRICE = { input: 15.0, output: 75.0 };
// Haiku 5.5 bills prompts over 100K tokens at a higher tier.
const HAIKU_5_5_LONG = { input: 0.5, output: 2.5 };

function priceFor(model: string): { input: number; output: number } {
  if (MODEL_PRICES[model]) return MODEL_PRICES[model]!;
  // Heuristic for date-suffixed variants we forgot to enumerate.
  for (const key of Object.keys(MODEL_PRICES)) {
    if (model.startsWith(key.replace(/-\d{8}$/, ""))) {
      return MODEL_PRICES[key]!;
    }
  }
  logger.warn({ model }, "Unknown Claude model — pricing as Opus (fail-expensive)");
  return FALLBACK_PRICE;
}

// E2/T4 (plan §2.6): the flat $2/$8 guess for non-Anthropic providers is
// gone. Real prices come from lib/modelPricing.ts; unknown models are
// priced at the gpt-4-turbo class so cost_anomaly_stop (rule #8) trips
// EARLY, never late. Local/self-hosted providers cost $0 (own hardware).
const NON_ANTHROPIC_FALLBACK_PRICE = { inputPerM: 10.0, outputPerM: 30.0 };

function costForUsage(
  provider: AIProviderType,
  model: string,
  inputTokens: number,
  outputTokens: number,
  cache: CacheTokens,
): number {
  if (provider === "ANTHROPIC") {
    const p = model.startsWith("claude-haiku-5-5") && inputTokens > 100_000 ? HAIKU_5_5_LONG : priceFor(model);
    return (inputTokens / 1_000_000) * p.input + (outputTokens / 1_000_000) * p.output;
  }
  if (FREE_PROVIDERS.has(provider)) return 0;
  // A reported cache part has its own price: the amount a hold would settle at.
  const settled = cache.cacheWriteTokens || cache.cacheReadTokens ? settledMicros(model, inputTokens, outputTokens, cache) : null;
  if (settled !== null) return Number(settled) / 1_000_000;
  const price = listPriceAt(model, inputTokens) ?? priceForModel(model);
  if (!price) {
    logger.warn(
      { provider, model },
      "Unknown non-Anthropic model — pricing at gpt-4-turbo class (fail-expensive)",
    );
  }
  const p = price ?? NON_ANTHROPIC_FALLBACK_PRICE;
  return (inputTokens / 1_000_000) * p.inputPerM + (outputTokens / 1_000_000) * p.outputPerM;
}

export interface AgentTurnResult extends CacheTokens {
  content: string;
  toolCalls: Array<{
    id: string;
    name: string;
    input: unknown;
    output: unknown;
    durationMs: number;
    error?: string;
    /** The platform did not start this action (action-refused.ts). */
    refused?: Refusal;
    /** A stop kept this call from starting, and the platform did not mark it: the model is told to call it again. */
    askAgain?: true;
    /** The tool_calls row executeTool already wrote for this call (governed path): the pipeline executor must not write it again. */
    toolCallId?: string;
  }>;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  stopReason: string;
  /** Only when the provider named another model than the requested one. */
  answeredModel?: string;
  /** The provider reported no usable token counts; the counts above are not real zeros. */
  usageIncomplete?: true;
}

export interface AgentLoopResult {
  effectiveReasoningEffort?: ReasoningEffort;
  finalContent: string;
  turns: AgentTurnResult[];
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  totalToolCalls: number;
  /** How tools reached the model on this run (E2/T4): "native" =
   * provider function-calling; "prompt-fallback" = the model rejected the
   * tools payload and the loop downgraded to prompt-embedded descriptions. */
  toolUseMode?: "native" | "prompt-fallback";
  /** Provider that ACTUALLY served this loop (E2/T5 — D-010). Consumers
   * that persist run metadata (bench) record these instead of the values
   * they merely requested. */
  provider?: AIProviderType;
  /** Model that actually ran — after the §2.4 hierarchy resolution
   * (Agent.model > tenant model > provider default). */
  model?: string;
  /** The model set for the agent, when it answered no turn because it is not listed for the provider: `model` did the work instead. */
  unknownModel?: string;
  /** Which chain link produced the FINAL answer (E2/T7). Only set when the
   * loop ran with a provider chain; runAgentLoop commits the trial counter
   * when this is "trial" (a trial link that failed over mid-run did NOT
   * serve the run and must not burn the slot). */
  servedBy?: ProviderChainSource;
  /** With `wroteBefore`: those authors and the ones of this loop. */
  wroteBy?: readonly Author[];
}

/**
 * Convert registered tool names to the normalized ChatToolDef contract
 * (E2/T3). Same source of truth as the old buildAnthropicTools — the
 * registry's JSON Schema — projected per provider at call time.
 */
export function buildChatToolDefs(
  toolNames: string[],
  extraTools?: Map<string, ToolDefinition>,
): ChatToolDef[] {
  return toolNames
    .map((name) => {
      // D-005 (E5/T7): a connector tool lives ONLY in the request-scoped
      // extraTools map (never the global registry), so resolve there first.
      const tool = extraTools?.get(name) ?? getTool(name);
      if (!tool) return null;
      return {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema as Record<string, unknown>,
      };
    })
    .filter((t): t is ChatToolDef => t !== null);
}

/**
 * Retry a function with exponential backoff.
 */
async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries = 3,
  baseDelayMs = 1000,
): Promise<T> {
  let lastError: Error | undefined;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      // ToolsUnsupportedError is a capability verdict, not a transient
      // fault — retrying would send the same doomed payload again.
      if (lastError instanceof ToolsUnsupportedError || lastError instanceof ResumeClaimError || lastError instanceof HandoffInterrupt) throw lastError;
      const isRetryable =
        lastError.message.includes("overloaded") ||
        lastError.message.includes("529") ||
        lastError.message.includes("rate_limit") ||
        lastError.message.includes("429") ||
        lastError.message.includes("500") ||
        lastError.message.includes("503");
      if (!isRetryable || attempt === maxRetries) throw lastError;
      const delay = baseDelayMs * Math.pow(2, attempt) + Math.random() * 500;
      logger.warn({ attempt: attempt + 1, maxRetries, delayMs: delay }, "Retrying AI provider call");
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastError;
}

// Concurrency cap on parallel tool execution. A model can emit 20+
// tool calls in a single turn, each of which may hit an integration
// (HubSpot, Stripe, SendGrid, …) with its own per-second rate limit.
// Running them all in parallel with Promise.all triggers those limits,
// gets us throttled, and then the whole run fails. 5 parallel tool
// calls keeps each integration comfortably under its bucket while
// still leaving room for fast-completing tools.
const TOOL_PARALLELISM = 5;

async function mapWithConcurrency<TItem, TResult>(
  items: TItem[],
  limit: number,
  fn: (item: TItem, index: number) => Promise<TResult>,
  drain = false,
): Promise<TResult[]> {
  const out: TResult[] = new Array(items.length);
  let cursor = 0;
  const workers: Promise<void>[] = [];
  const workerCount = Math.min(limit, items.length);
  for (let w = 0; w < workerCount; w++) {
    workers.push((async () => {
      while (true) {
        const i = cursor++;
        if (i >= items.length) return;
        out[i] = await fn(items[i], i);
      }
    })());
  }
  await drainDispatches(workers, drain);
  return out;
}

/** Parse the normalized tool-call arguments (raw JSON string) into the
 * object shape the registry's Zod validation expects. Malformed JSON
 * degrades to {} — the tool's own schema validation reports the miss. */
function parseToolArgs(argumentsJson: string): unknown {
  try {
    const parsed = JSON.parse(argumentsJson);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

const REPEATED_TOOL = "The same tool was called too many times in a row, so the step was stopped.";

/** What a turn has done so far, readable when it is cut in the middle: `begun` calls reached the executor, `done` ones have a result. */
interface TurnProgress {
  begun: Set<number>;
  done: Map<number, AgentTurnResult["toolCalls"][number]>;
  /** A call was not started because the run was stopped (run/stopped-run.ts): the loop ends with this turn. */
  stopped?: true;
}

const CALL_AGAIN = ". Call it again with exactly the same input if it is still needed";

/** What the model reads. The stored error stays the plain reason, so that a client can say it in the person's language. */
const toToolMessages = (calls: AgentTurnResult["toolCalls"]): ChatMessage[] => calls.map((tc) => ({
  role: "tool" as const,
  toolCallId: tc.id,
  content: tc.error ? JSON.stringify({ error: tc.refused === "later" ? `${tc.error}. The run was waiting${CALL_AGAIN}` : tc.askAgain ? tc.error + CALL_AGAIN : tc.error }) : JSON.stringify(tc.output ?? {}),
  ...(tc.refused ? { refused: tc.refused } : {}),
}));

/** Every call of a cut turn with a result, so that the turn can be saved and the next leg does not repeat what ran. */
function cutTurnResults(calls: ChatToolCall[], progress: TurnProgress): AgentTurnResult["toolCalls"] {
  return calls.map((call, i) => progress.done.get(i) ?? {
    id: call.id, name: call.name, input: parseToolArgs(call.argumentsJson), output: null, durationMs: 0,
    error: !progress.begun.has(i) ? "The run was stopped in the middle of this turn; this call was not started"
      : call.name === "delegate" ? "The run was stopped before this delegation ended; its result is not known. If it was only waiting, asking for the same task again continues it"
        : "The run was stopped before this call ended; its result is not known",
  });
}

/**
 * True while a begun call has no known result. A delegation whose own step waits to go on is no such call: that step carries what is
 * unknown in it, and goes on when the same task is asked for again.
 */
async function unknownResult(gov: AgentGovContext, calls: ChatToolCall[], progress: TurnProgress): Promise<boolean> {
  const open = [...progress.begun].filter((i) => !progress.done.has(i)).map((i) => calls[i]);
  if (open.length === 0) return false;
  if (open.some((c) => c.name !== "delegate")) return true;
  try {
    const waiting = await prisma.runStep.findMany({
      where: { runId: gov.runId, status: "PENDING", name: { startsWith: "delegate:" }, ...ownRunStep(gov.tenantId) }, select: { agentId: true, input: true },
    });
    return !open.every((c) => {
      const asked = parseToolArgs(c.argumentsJson) as { agentId?: unknown; task?: unknown } | null;
      return waiting.some((w) => w.agentId === asked?.agentId && (w.input as { task?: unknown } | null)?.task === asked?.task);
    });
  } catch { return true; }
}

/**
 * Execute the tool calls of one turn — provider-agnostic (E2/T4).
 *
 * Governed path (govContext present): every call goes through executeTool()
 * with approval gate, tenant isolation, rate limits, and audit logging.
 * Ungoverned path: registry direct, with the fail-closed guards for
 * approval-required and tenant-scoped (companyId-carrying) tools.
 */
async function executeToolCalls(
  toolCalls: ChatToolCall[],
  turnOrdinal: number,
  govContext?: AgentGovContext,
  extraTools?: Map<string, ToolDefinition>,
  // SEC-BRA-06c: the model may call ONLY the tools it was offered (both paths since BRA-111);
  // on the ungoverned path secondary *Id fields are also validated against tenantId.
  ungoverned?: { allowedNames: ReadonlySet<string>; tenantId?: string; companyId?: string },
  progress?: TurnProgress,
): Promise<AgentTurnResult["toolCalls"]> {
  // BRA-111 P1: a hierarchical WORKER executes its calls one at a time, so a call queued behind
  // a gated one observes the shared approval stop even after a fast decision.
  const parallelism = govContext?.toolGuard || govContext?.hierarchical === "worker" ? 1 : TOOL_PARALLELISM;
  const execute = async (call: ChatToolCall, index: number): Promise<AgentTurnResult["toolCalls"][number]> => {
    const input = parseToolArgs(call.argumentsJson);

    // SEC-BRA-06c / BRA-111: the model may call ONLY the tools it was offered — on the governed
    // path too (a hierarchical worker used to be protected by this on the ungoverned path and lost it
    // when it became governed). Checked BEFORE any executor work.
    if (ungoverned && !ungoverned.allowedNames.has(call.name)) {
      // Calling a tool that was never offered is a prompt-injection / hallucination signal; this refusal
      // writes no tool_calls row (the executor is not reached), so leave a trace in the logs.
      logger.warn(
        { tool: call.name, runId: govContext?.runId, tenantId: govContext?.tenantId ?? ungoverned.tenantId },
        "Tool call refused: not in this agent's allowed tool list",
      );
      return {
        id: call.id,
        name: call.name,
        input,
        output: null,
        durationMs: 0,
        error: `Tool "${call.name}" is not in this agent's allowed tool list`,
      };
    }

    // Governed path: approvals, tenant isolation, rate limits, audit log.
    if (govContext) {
      // D-005 (E5/T7): thread the request-scoped connector tools so the
      // executor resolves + gates them with their DERIVED meta.
      if (govContext.toolGuard?.paused || govContext.toolGuard?.waiting) {
        return {id:call.id,name:call.name,input,output:null,durationMs:0,error:"Deferred by tool loop pause",...(process.env.RUN_TASK_EFFECTS === "true" ? {refused:"later" as const} : {})};
      }
      if (govContext.assertResumeClaim) await govContext.assertResumeClaim();
      // BRA-209: the decision can restore RUNNING before this queued call starts.
      // Leave a matching tool result and let the next delivery use the grant.
      if (govContext.hierarchical && govContext.approvalStop?.status === "WAITING_APPROVAL") {
        return {
          id: call.id, name: call.name, input, output: null, durationMs: 0,
          error: `Deferred: an approval paused this turn; "${call.name}" was not started`,
        };
      }
      progress?.begun.add(index);
      const result: ToolExecResult = await executeTool(call.name, input, {
        ...govContext,
        ...(govContext.toolGuard ? {toolOrdinal:JSON.stringify(["turn",turnOrdinal,index])} : {}),
        ...(extraTools ? { extraTools } : {}),
      });
      if (progress && result.runStop) progress.stopped = true;
      if (result.status === "PENDING_APPROVAL" && govContext.toolGuard) govContext.toolGuard.waiting = true;
      if (result.status === "PENDING_APPROVAL" && govContext.hierarchical && govContext.approvalStop) {
        govContext.approvalStop.status ??= "WAITING_APPROVAL";
      }
      const errorMsg =
        result.status === "PENDING_APPROVAL"
          ? approvalPauseText(result.approvalId)
          : result.error;
      return {
        id: call.id,
        name: call.name,
        input,
        output: result.output,
        durationMs: result.durationMs,
        ...(errorMsg ? { error: errorMsg } : {}),
        ...(result.refused ? { refused: result.refused } : {}),
        // Whoever goes on with the run is told to ask again. A refusal with a mark says it by itself (toToolMessages).
        ...(result.runStop && !result.refused ? { askAgain: true as const } : {}),
        ...(result.toolCallId ? { toolCallId: result.toolCallId } : {}),
      };
    }

    // Ungoverned path — only used when no run context (e.g. onboarding,
    // natural-language builder). Approval-required tools block here for safety.
    // Connector tools (extraTools) are per-tenant + credential-bearing and are
    // only ever spliced on the GOVERNED path; resolving them here for
    // completeness means an approval-required connector tool is blocked below
    // rather than silently missing.
    const start = Date.now();
    const registeredTool = extraTools?.get(call.name) ?? getTool(call.name);

    if (!registeredTool) {
      return {
        id: call.id,
        name: call.name,
        input,
        output: null,
        durationMs: Date.now() - start,
        error: `Tool "${call.name}" not found in registry`,
      };
    }

    if (registeredTool.meta?.requiresApproval) {
      return {
        id: call.id,
        name: call.name,
        input,
        output: null,
        durationMs: Date.now() - start,
        error: `Tool "${call.name}" requires spend approval and cannot run outside a governed pipeline run`,
      };
    }

    // Defense in depth: tools that take a companyId touch tenant-scoped
    // DB rows. The ungoverned path skips enforceTenantScopedCompany()
    // (it has no tenantId to compare against), so any tool with a
    // companyId field MUST run via a governed pipeline. Refusing here
    // means a future caller that omits govContext can never silently
    // escalate cross-tenant — they get an obvious error instead.
    const scopeError = await guardUngovernedTenantScope(registeredTool, input, call.name, ungoverned?.tenantId);
    if (scopeError) {
      return {
        id: call.id,
        name: call.name,
        input,
        output: null,
        durationMs: Date.now() - start,
        error: scopeError,
      };
    }

    // BRA-227 PR-4a (A9): after the scope refusal, an explicit one: a paid tool does not run on the ungoverned path
    const paidError = ungovernedPaidRefusal(registeredTool.meta, call.name);
    if (paidError) {
      return { id: call.id, name: call.name, input, output: null, durationMs: Date.now() - start, error: paidError };
    }

    try {
      const output = await registeredTool.handler(
        registeredTool.meta?.injectTenantId && ungoverned?.tenantId
          ? withActingScope(call.name, input, ungoverned.tenantId, ungoverned.companyId)
          : input,
      );
      return {
        id: call.id,
        name: call.name,
        input,
        output,
        durationMs: Date.now() - start,
      };
    } catch (err) {
      // The returned `error` string is the tool result the model sees (unchanged);
      // the log gets the error object so errorForLog can redact it (BRA-205).
      const error = err instanceof Error ? err.message : String(err);
      logger.error({ tool: call.name, err }, "Tool execution failed");
      return {
        id: call.id,
        name: call.name,
        input,
        output: null,
        durationMs: Date.now() - start,
        error,
      };
    }
  };
  return mapWithConcurrency(toolCalls, parallelism, async (call, index) => {
    const result = await execute(call, index);
    progress?.done.set(index, result);
    return result;
  }, !!govContext?.assertResumeClaim);
}

// ─── E3/T2 — live turn-boundary checkpoint + handoff interrupt (§2.2/§2.3a) ───

/** Size cap for the persisted checkpoint JSON (plan §2.2-1): beyond 1MB the
 * oldest turns are dropped so run_steps.transcript can't balloon the DB. */
export const CHECKPOINT_MAX_BYTES = 1024 * 1024;

/** When truncating, keep the first user message (the step prompt) plus the
 * last N turns. Halved further (6 → 3 → 1) if a single giant tool output
 * still blows the cap. */
const CHECKPOINT_KEEP_TURNS = [6, 3, 1] as const;

/**
 * The canonical transcript checkpoint (§2.1 checkpoint contract). Written to
 * `run_steps.transcript` at the END of every governed turn (crash carrier)
 * and frozen — copied — into `handoff_ledger.checkpoint` at handoff time.
 */
export interface TranscriptCheckpoint {
  messages: ChatMessage[];
  /** Number of COMPLETED turns the messages cover. */
  turn: number;
  toolUseMode: "native" | "prompt-fallback";
  costSoFarUsd: number;
  /** sha256 (first 16 hex chars) of the BASE system prompt — lets a takeover
   * detect prompt drift between the leaving and the taking provider. */
  systemPromptHash: string;
  truncated: boolean;
  /** KOD-10: every model that answered a turn of the step so far, also in an earlier leg or one that was cut away above. */
  wroteBy?: Author[];
}

/** A model that wrote a part of a step, and who served it. */
export interface Author { provider: AIProviderType; model: string }

/** Cut the transcript down to the first user message + the last `keepTurns`
 * turns. Turns are anchored on assistant messages, so assistant→tool-result
 * groups are never split apart. */
function truncateToLastTurns(messages: ChatMessage[], keepTurns: number): ChatMessage[] {
  const anchors: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "assistant") anchors.push(i);
  }
  if (anchors.length <= keepTurns) return messages;
  const cut = anchors[anchors.length - keepTurns];
  const firstUser = messages.find((m) => m.role === "user");
  const tail = messages.slice(cut);
  return firstUser ? [firstUser, ...tail] : tail;
}

/**
 * Build the checkpoint payload, enforcing the 1MB cap (§2.2-1): oversize
 * transcripts keep the first user message + the last 6 turns (then 3, then 1),
 * flagged `truncated:true`. A single turn that alone exceeds the cap is kept
 * whole — better an oversized checkpoint than a useless one.
 */
export function serializeCheckpoint(
  messages: ChatMessage[],
  turn: number,
  toolUseMode: "native" | "prompt-fallback",
  costSoFarUsd: number,
  systemPromptHash: string,
  wroteBy?: readonly Author[],
): TranscriptCheckpoint {
  const full: TranscriptCheckpoint = {
    messages,
    turn,
    toolUseMode,
    costSoFarUsd,
    systemPromptHash,
    truncated: false,
    ...(wroteBy ? { wroteBy: [...wroteBy] } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(full), "utf8") <= CHECKPOINT_MAX_BYTES) return full;
  let candidate: TranscriptCheckpoint = full;
  for (const keep of CHECKPOINT_KEEP_TURNS) {
    candidate = { ...full, messages: truncateToLastTurns(messages, keep), truncated: true };
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") <= CHECKPOINT_MAX_BYTES) break;
  }
  return candidate;
}

/**
 * E3/T2 marker error (§2.3a-2). NOT a failure: thrown by the loop when the
 * turn-boundary check sees a PAUSED/CANCELLED run or an OPEN handoff ledger.
 * The pipeline executor catches it, resets the step to PENDING (error null,
 * transcript preserved), and the runner exits WITHOUT finalizing the run —
 * the run stays PAUSED/CANCELLED, claimable by a takeover.
 */
export class HandoffInterrupt extends Error {
  constructor(
    public readonly runId: string,
    public readonly runStatus: string,
    public readonly handoffLedgerId: string | null,
    /**
     * Cost (USD) of the turns this loop already completed (and paid for) before the
     * interrupt. The interrupt abandons the loop's own result, so callers that keep a
     * cost ledger (the hierarchical runner's delegation rows) read it from here.
     */
    public readonly costSoFarUsd: number = 0,
    /** Only a local manager stopped before the first CLI dispatch may start from scratch. */
    public readonly beforeLocalStart = false,
  ) {
    super(
      `Run ${runId} interrupted at a turn boundary (status=${runStatus}` +
        `${handoffLedgerId ? `, open handoff ${handoffLedgerId}` : ""})`,
    );
    this.name = "HandoffInterrupt";
  }
}

/**
 * BRA-227 PR-1: a sequential loop that stops because a tool call opened an approval (govContext.stopOnApproval).
 * It IS a HandoffInterrupt (same graceful-exit contract: checkpoint already persisted, no failure, runner exits without
 * finalizing), so every existing `instanceof HandoffInterrupt` branch parks the step PENDING; the executor additionally
 * records the approval ids so the step resumes on its own row after the decision.
 */
export class ApprovalPauseInterrupt extends HandoffInterrupt {
  constructor(
    runId: string,
    /** Ids of every approval the stopping turn opened (a turn can open several). */
    public readonly approvalIds: readonly string[],
    costSoFarUsd: number = 0,
    /** Every turn of this leg (tool calls incl. the paused one): the executor writes them to tool_calls, an exception carries no result. */
    public readonly turns: readonly AgentTurnResult[] = [],
  ) {
    super(runId, "WAITING_APPROVAL", null, costSoFarUsd);
    this.name = "ApprovalPauseInterrupt";
  }
}

/** Keep status and OPEN handoff scoped to the same run and tenant. A failed
 * lookup is an admission error, never a provider error or proof of takeover. */
async function readHierarchicalRun(ctx: AgentGovContext) {
  try {
    const run = await prisma.run.findFirst({
      where: { id: ctx.runId, pipeline: { company: { tenantId: ctx.tenantId } } },
      select: {
        status: true,
        completedAt: true,
        handoffs: {
          where: { tenantId: ctx.tenantId, status: "OPEN" }, take: 1,
          select: { id: true, runStepId: true, checkpoint: true },
        },
      },
    });
    if (!run?.status) throw new Error("Hierarchical run unavailable");
    return {
      status: run.status === "RUNNING" ? ctx.approvalStop?.status ?? run.status : run.status,
      completedAt: run.completedAt,
      handoff: run.handoffs?.[0] ?? null,
    };
  } catch {
    throw new ResumeClaimError(false);
  }
}

/** Persist the live checkpoint to run_steps.transcript. Errors are swallowed
 * (§2.2-1): a checkpoint miss must never kill the run — the next turn simply
 * retries the write. */
async function persistTurnCheckpoint(
  govContext: AgentGovContext,
  checkpoint: TranscriptCheckpoint,
  finalContent?: string,
  /** The messages these turns used for the first time: used from the same moment on in which the turns are on record. */
  messages?: TakenMessages,
  /** A call of the last turn has no known result: the note about an outside action stays on the step. */
  unknown = false,
): Promise<boolean> {
  if (govContext.secondRead) return true;
  const live = govContext.onCheckpoint?.(checkpoint, finalContent) ?? checkpoint;
  try {
    // Tenant-bound write (rule #10): a step of another tenant is never touched.
    const write = {
      where: {
        id: govContext.runStepId, ...ownRunStep(govContext.tenantId),
        ...(govContext.claimStartedAt ? { status: "RUNNING" as const, startedAt: govContext.claimStartedAt } : {}),
      },
      data: { transcript: live as any, ...(unknown ? {} : outsideActionSaved(govContext.runId)) },
    };
    const ids = messages?.answered() ?? [];
    const { count } = ids.length === 0 ? await prisma.runStep.updateMany(write)
      : await runWithTenant(govContext.tenantId, () => tenantTx(async (tx) => {
        const step = await tx.runStep.updateMany(write);
        if (step.count === 1) await tx.steeringMessage.updateMany(useMessages(govContext, ids));
        return step;
      }));
    if (count === 1) messages?.used(ids);
    if (count === 0) {
      logger.warn(
        { runId: govContext.runId, runStepId: govContext.runStepId },
        "turn checkpoint not persisted: no run step of this tenant matched (non-fatal — next turn retries)",
      );
    }
    return count === 1;
  } catch (err) {
    logger.warn(
      { runId: govContext.runId, runStepId: govContext.runStepId, err },
      "turn checkpoint persist failed (non-fatal — next turn retries)",
    );
    return false;
  }
}

/**
 * Turn-boundary interrupt check (§2.3a-2 — B2 fix). Runs at the START of
 * every governed turn, at the same point as the steering drain. Two cheap
 * SELECTs (≪ LLM latency): run.status and any OPEN handoff ledger. When the
 * run is PAUSED/CANCELLED or a handoff was requested:
 *
 *   1. persist the live checkpoint (crash carrier),
 *   2. FREEZE the OPEN ledger's checkpoint — the live loop is the SINGLE
 *      writer for RUNNING runs (§2.3a-3): claim only accepts a FULL
 *      checkpoint, so this freeze is what makes the handoff claimable.
 *      An already-frozen copy is never overwritten (immutable audit fact),
 *   3. throw HandoffInterrupt for a graceful exit.
 *
 * The sequential path retains best-effort reads. Hierarchical admission
 * requires a positive tenant-scoped RUNNING read, including during retries.
 */
async function checkTurnBoundaryInterrupt(
  govContext: AgentGovContext | undefined,
  buildCheckpoint: () => TranscriptCheckpoint,
  taken?: TakenMessages,
  /**
   * Work of this turn was not let start. A run that waits for an approval is then a reason to stop here too. `status`: the run
   * was seen waiting, so the step stops even if the run goes on again by now; the next pass continues it.
   */
  refused?: { status?: string },
): Promise<void> {
  if (!govContext) return;
  let runStatus: string | undefined;
  let works = false;
  let openLedger: { id: string; runStepId?: string | null; checkpoint: unknown } | null = null;
  if (govContext.hierarchical || govContext.toolGuard) {
    const run = await readHierarchicalRun(govContext);
    runStatus = run.status;
    works = mayWork(govContext.rerun, run);
    openLedger = run.handoff;
  } else {
    try {
      const [run, ledger] = await Promise.all([
        prisma.run.findUnique({
          where: { id: govContext.runId },
          select: { status: true },
        }),
        prisma.handoffLedger.findFirst({
          where: { runId: govContext.runId, status: "OPEN" },
          select: { id: true, checkpoint: true },
        }),
      ]);
      runStatus = run?.status;
      openLedger = ledger;
    } catch (err) {
      logger.warn(
        { runId: govContext.runId, err },
        "turn-boundary interrupt check failed (non-fatal — continuing the turn)",
      );
      if (!refused?.status) return;
    }
  }

  if (refused?.status && (!runStatus || runStatus === "RUNNING")) runStatus = refused.status;
  const interrupted = openLedger !== null || !!refused?.status || (govContext.hierarchical || govContext.toolGuard
    ? !works
    : runStatus === "PAUSED" || runStatus === "CANCELLED" ||
      (runStatus === "FAILED" && await govContext.hardStopped?.() === true) ||
      (runStatus === "WAITING_APPROVAL" && !!refused) ||
      (runStatus === "WAITING_APPROVAL" && await govContext.scopeStopped?.(buildCheckpoint().turn) === true));
  if (!interrupted) return;
  // A reading that does not happen leaves the step and a handoff as they are: the finished step meets the handoff at its end.
  if (govContext.secondRead) throw new HandoffInterrupt(govContext.runId, runStatus ?? "RUNNING", openLedger?.id ?? null, 0);

  const checkpoint = buildCheckpoint();
  const persisted = await persistTurnCheckpoint(govContext, checkpoint, undefined, taken);
  // GUV-03: with a run owner as well, or a worker that lost the run could freeze its old transcript into the handoff below.
  if (!persisted && currentRunOwner(govContext.runId)) {
    const unsaved = await unsavedTurn(govContext.runId);
    if (unsaved.lost) throw unsaved;
  }
  if (!persisted && govContext.toolGuard) throw new ResumeClaimError(false);

  // A handoff stops every sibling. Only the targeted step can freeze its
  // transcript, and a replaced claim must not publish an old checkpoint.
  if (openLedger && openLedger.checkpoint === null && (!govContext.hierarchical ||
      (persisted && govContext.claimStartedAt && openLedger.runStepId === govContext.runStepId))) {
    // D-015: RE-derive contextSummary from the REAL frozen checkpoint here.
    // On the MANUAL early-handoff path createHandoff wrote its summary while
    // run_steps.transcript was still null (loop interrupted before its first
    // turn produced anything) → the placeholder NO_PRIOR_CONTEXT. This freeze
    // is the first moment the genuine mid-step transcript exists, so we replace
    // that placeholder with the real note built from the same messages we're
    // freezing. Same mechanical summariser as createHandoff → identical text
    // for the same transcript. Completed-step names are a cheap best-effort
    // read; its failure must never block the checkpoint freeze.
    let completedStepNames: string[] = [];
    try {
      const completed = await prisma.runStep.findMany({
        where: { runId: govContext.runId, status: "COMPLETED", ...ownRunStep(govContext.tenantId) },
        orderBy: { stepIndex: "asc" },
        select: { name: true },
      });
      completedStepNames = completed
        .map((s) => s.name)
        .filter(Boolean) as string[];
    } catch (err) {
      logger.warn(
        { runId: govContext.runId, err },
        "completed-step read for handoff summary failed (non-fatal — summary built from checkpoint only)",
      );
    }
    const contextSummary = buildContextSummary(completedStepNames, checkpoint);

    try {
      const data = {
        checkpoint: checkpoint as any,
        ...(contextSummary !== NO_PRIOR_CONTEXT ? { contextSummary } : {}),
      };
      if (govContext.hierarchical) {
        await prisma.handoffLedger.updateMany({
          where: {
            id: openLedger.id, tenantId: govContext.tenantId, runId: govContext.runId,
            runStepId: govContext.runStepId, status: "OPEN", checkpoint: { equals: Prisma.DbNull },
            step: { status: "RUNNING", startedAt: govContext.claimStartedAt, ...ownRunStep(govContext.tenantId) },
          },
          data,
        });
      } else {
        await prisma.handoffLedger.update({ where: { id: openLedger.id }, data });
      }
    } catch (err) {
      logger.warn(
        { runId: govContext.runId, handoffId: openLedger.id, err },
        "handoff checkpoint freeze failed (non-fatal — claim's 120s stale path recovers from run_steps.transcript)",
      );
    }
  }

  throw new HandoffInterrupt(govContext.runId, runStatus ?? "RUNNING", openLedger?.id ?? null, checkpoint.costSoFarUsd);
}

const useMessages = (gov: AgentGovContext, ids: string[]) => ({
  where: { id: { in: ids }, runId: gov.runId, run: { pipeline: { company: { tenantId: gov.tenantId } } }, consumedAt: null },
  data: { consumedAt: new Date() },
});

/** Messages a loop of this process has taken in and not yet saved, by run (and owner): its parallel loops do not take them a second time. */
const takenByRun = new Map<string, Set<string>>();

/**
 * The steering messages and answers one loop took in. A message counts as used (`consumedAt`) only together with the saved turn that used
 * it; a loop that ends without that save gives it back, so whoever goes on hears it. `answer` marks what the model has answered to: only
 * that is in the turns of the next save.
 */
class TakenMessages {
  private readonly ids = new Map<string, boolean>();
  private readonly key: string;
  constructor(private readonly gov: AgentGovContext) {
    this.key = `${gov.runId}:${currentRunOwner(gov.runId)?.fence ?? ""}`;
  }
  /** Without a wait between reading and taking, so two loops never take the same one. */
  take<T extends { id: string }>(found: T[]): T[] {
    const taken = takenByRun.get(this.key) ?? new Set<string>();
    const mine = found.filter((m) => !taken.has(m.id));
    if (mine.length > 0) takenByRun.set(this.key, taken);
    for (const m of mine) { taken.add(m.id); this.ids.set(m.id, false); }
    return mine;
  }
  answer(): void { for (const id of this.ids.keys()) this.ids.set(id, true); }
  answered(): string[] { return [...this.ids].filter(([, yes]) => yes).map(([id]) => id); }
  used(ids: string[]): void { for (const id of ids) this.giveBack(id); }
  release(): void { for (const id of [...this.ids.keys()]) this.giveBack(id); }
  /** The loop ended well but its last turns could not be saved: the step's result stands on these messages, so they are used all the same, as long as the step is this worker's. */
  async settle(): Promise<void> {
    const ids = this.answered();
    if (ids.length === 0) return;
    const { tenantId, runId, runStepId, claimStartedAt } = this.gov;
    await runWithTenant(tenantId, () => tenantTx(async (tx) => {
      // Writes nothing new: it locks the step, so nobody takes it over in between.
      const mine = await tx.runStep.updateMany({
        where: { id: runStepId, runId, ...ownRunStep(tenantId), status: "RUNNING", ...(claimStartedAt ? { startedAt: claimStartedAt } : {}) }, data: { status: "RUNNING" },
      });
      if (mine.count === 1) await tx.steeringMessage.updateMany(useMessages(this.gov, ids));
    }))
      .catch((err) => logger.warn({ runId: this.gov.runId, err: (err as Error)?.name }, "Steering messages could not be marked as used"));
  }
  private giveBack(id: string): void {
    this.ids.delete(id);
    const taken = takenByRun.get(this.key);
    taken?.delete(id);
    if (taken?.size === 0) takenByRun.delete(this.key);
  }
}

/**
 * Mid-run steering (Phase 1 HITL — the v2 moat), extracted loop-independent
 * (E2/T4): takes in any operator STEER/INPUT messages queued against this run
 * and returns them as a guidance string for the caller to inject into its
 * canonical transcript. Publishes STEERING_APPLIED run events. No-op
 * (returns null) outside a governed run. They stay open until the turn that
 * uses them is saved (TakenMessages).
 */
async function drainSteeringText(govContext?: AgentGovContext, drained?: DrainedSteer[], taken?: TakenMessages): Promise<string | null> {
  if (!govContext || !taken) return null;
  try {
    const found = await prisma.steeringMessage.findMany({
      where: { runId: govContext.runId, run: { pipeline: { company: { tenantId: govContext.tenantId } } }, kind: { in: ["STEER", "INPUT"] }, consumedAt: null },
      orderBy: { createdAt: "asc" },
    });
    const pending = taken.take(found);
    if (pending.length === 0) return null;
    if (drained) for (const m of pending) drained.push({ kind: m.kind, content: m.content });
    const text = pending
      .map(steerText)
      .join("\n\n");
    for (const m of pending) {
      await publishRunEvent(govContext.runId, {
        type: "STEERING_APPLIED",
        targetAgentId: m.targetAgentId ?? undefined,
        instruction: m.content.slice(0, 200),
      });
    }
    return text;
  } catch (err) {
    logger.warn(
      { runId: govContext.runId, err },
      "steering drain failed (non-fatal)",
    );
    return null;
  }
}

/** Chat messages an earlier leg took in and saved, for the answer this one gives. One that was answered is not answered again (chat-reply.ts). */
async function steersInTurns(govContext: AgentGovContext, messages: ChatMessage[]): Promise<DrainedSteer[]> {
  if (!messages.some((m) => m.role === "user" && String(m.content).includes("[Operator steering"))) return [];
  const used = await prisma.steeringMessage.findMany({
    where: { runId: govContext.runId, run: { pipeline: { company: { tenantId: govContext.tenantId } } }, kind: "STEER", consumedAt: { not: null } },
    orderBy: { createdAt: "asc" }, select: { kind: true, content: true, targetAgentId: true },
  }).catch(() => []);
  return used.filter((m) => inTurns(messages, m)).map(({ kind, content }) => ({ kind, content }));
}

/** A turn that could not be saved: is the step still this worker's? If not, the one that has it answers. */
async function stillOurStep({ runStepId, tenantId, claimStartedAt }: AgentGovContext): Promise<boolean> {
  return prisma.runStep.count({
    where: { id: runStepId, ...ownRunStep(tenantId), status: "RUNNING", ...(claimStartedAt ? { startedAt: claimStartedAt } : {}) },
  }).then((n) => n > 0, () => false);
}

/** Inject steering guidance into the canonical transcript. Merges into a
 * trailing user message when present; otherwise appends a fresh user turn
 * (the per-provider projections keep role alternation valid — tool-result
 * runs followed by a user turn are folded at projection time). */
function injectSteering(messages: ChatMessage[], text: string): void {
  const last = messages[messages.length - 1];
  if (last && last.role === "user") {
    last.content = `${last.content}\n\n${text}`;
  } else {
    messages.push({ role: "user", content: text });
  }
}

/** Legacy prompt-embedding fallback (pre-E2 behaviour for non-Anthropic
 * providers): serialize tool names/descriptions into the system prompt so
 * models without native function-calling can still reason about them. */
function embedToolsInPrompt(
  systemPrompt: string,
  toolNames: string[],
  extraTools?: Map<string, ToolDefinition>,
): string {
  const toolDescriptions = toolNames
    .map((name) => {
      const tool = extraTools?.get(name) ?? getTool(name);
      return tool ? `- ${tool.name}: ${tool.description}` : null;
    })
    .filter(Boolean)
    .join("\n");
  return toolDescriptions
    ? `${systemPrompt}\n\nAvailable tools:\n${toolDescriptions}`
    : systemPrompt;
}

/** Project the (Anthropic-typed, legacy) context messages into the
 * canonical ChatMessage transcript. Text blocks are flattened; tool
 * blocks are dropped (no production caller passes them). */
function projectContextMessages(context?: MessageParam[]): ChatMessage[] {
  if (!context?.length) return [];
  const out: ChatMessage[] = [];
  for (const m of context) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const content =
      typeof m.content === "string"
        ? m.content
        : m.content
            .filter((b): b is { type: "text"; text: string } => (b as { type?: string }).type === "text")
            .map((b) => b.text)
            .join("\n");
    if (content) out.push({ role: m.role, content });
  }
  return out;
}

/** Map the normalized stop reason back onto the legacy Anthropic-flavored
 * strings that AgentTurnResult consumers (and claude-local) already use. */
function toLegacyStopReason(result: ChatCompletionResult): string {
  if (result.toolCalls?.length) return "tool_use";
  switch (result.stopReason) {
    case "length":
      return "max_tokens";
    case "tool_calls":
      return "tool_use";
    default:
      return "end_turn";
  }
}

/** One wire call. OpenAI-compatible transports already retry 429/5xx
 * internally (ai-client.ts); the Anthropic SDK path and the Gemini REST
 * path don't — wrap those in the legacy exponential backoff. */
async function callProvider(
  config: AIClientConfig,
  systemPrompt: string,
  messages: ChatMessage[],
  maxTokens: number,
  tools?: ChatToolDef[],
  reasoningEffort?: ReasoningEffort,
  assertResumeClaim?: () => Promise<void>,
  singleSend?: SingleSend,
  tenantId?: string,
  stopScope?: ChatCompletionOptions["stopScope"],
): Promise<ChatCompletionResult> {
  let tried = false;
  const invoke = async () => {
    if (assertResumeClaim) await assertResumeClaim();
    return chatCompletion(config, systemPrompt, messages, maxTokens, {
      ...(tools?.length ? {tools} : {}),
      ...(reasoningEffort !== undefined ? {reasoningEffort} : {}),
      ...(assertResumeClaim ? { assertResumeClaim } : {}),
      ...(singleSend ? { singleSend } : {}),
      ...(tenantId !== undefined ? { tenantId } : {}),
      ...(stopScope !== undefined ? { stopScope } : {}),
    }).catch((err) => {
      if (err instanceof ScopeStopError && tried) err.afterSend = true;
      tried = true;
      throw err;
    });
  };
  // MAL-01: a governed send is exactly one wire request, never retried here.
  if (singleSend) return invoke();
  if (config.provider === "ANTHROPIC" || config.provider === "GOOGLE") {
    return withRetry(invoke);
  }
  return invoke();
}

/** Trial economics guard (plan T4/A8): the unified loop gives trial
 * tenants REAL tool-use turns — clamp the turn count so a single free run
 * can't burn ~10 tool-use turns of holding-funded Groq tokens. The trial
 * counter itself stays run-based (T7 owns any chain-order changes). */
const TRIAL_MAX_TURNS = 4;

export interface ProviderAgentLoopConfig {
  /** Forbid returned tool calls even when tool capabilities are present.
   * An empty effective tool set always forbids dispatch. */
  rejectToolCalls?: boolean;
  reasoningEffort?: ReasoningEffort;
  /** The agent's own setting (MAL-08): sent only to a model that has the level, never a reason to fail. */
  preferredEffort?: ReasoningEffort;
  systemPrompt: string;
  userMessage: string;
  toolNames: string[];
  model?: string;
  maxTokens?: number;
  maxTurns?: number;
  budgetUsd?: number;
  context?: MessageParam[];
  govContext?: AgentGovContext;
  /** Acting tenant for ungoverned tool-id scoping (SEC-BRA-06c). */
  tenantId?: string;
  /** AJS-12: acting company of an ungoverned call; a governed one has it in govContext. */
  companyId?: string;
  /** MAL-01: what a call without a run belongs to, so it can be held against the budgets under the cap. */
  callSession?: CallSession;
  /**
   * MAL-01: credential source of an aiConfigOverride (the tenant link it came
   * from). Classifies the override's spend route exactly like a chain link;
   * absent = platform (refused under PROVIDER_SPEND_CAP).
   */
  overrideSource?: ProviderChainSource;
  /**
   * E3/T6 handoff resume (§2.5): the frozen canonical transcript the LEAVING
   * provider left off at (handoff_ledger.checkpoint.messages). When present the
   * loop SEEDS its canonical transcript with these messages followed by a short
   * handoff-note user message — and does NOT append `userMessage` (the original
   * step prompt already lives in the resumed transcript). The takeover provider
   * picks up "from where the last one stopped" (K1). Absent on every normal
   * (non-handoff) invocation, so those keep today's [context, userMessage] seed.
   */
  resumeMessages?: ChatMessage[];
  /**
   * D-005 (E5/T7): request-scoped dynamic connector tools for the acting
   * tenant. Spliced into the model's tool set (buildChatToolDefs) and the
   * governed executor (executeToolCalls → executeTool.extraTools) alongside
   * the static registry — but NEVER written to the global registry, so
   * tenant-A's connector tools are invisible to tenant-B's loop. Absent on
   * every run that installs no connectors.
   */
  extraTools?: Map<string, ToolDefinition>;
}

/**
 * Build the handoff-note user message the resume leg appends after the resumed
 * transcript (§2.5). Verbatim format from plan §2.5: leaving provider + turn +
 * context summary + "resume from where you left off". Role alternation is folded
 * by the projection layer (injectSteering precedent), so a plain user turn after
 * the (possibly tool-ending) transcript is safe.
 */
export function buildHandoffResumeNote(
  fromProvider: string,
  turn: number,
  contextSummary: string,
): string {
  return (
    `[Handoff] The previous provider ${fromProvider} left this task at turn ${turn}. ` +
    `Summary: ${contextSummary} ` +
    `Continue from where it left off and complete the task.`
  );
}

/** Failover context for the unified loop (E2/T7). */
export interface ProviderFailoverOptions {
  /** Chain links AFTER the entry config — consumed left to right when a
   * turn dies with a failover-eligible error. */
  chain?: ProviderChainLink[];
  /** Source label of the entry aiConfig (chain head). */
  source?: ProviderChainSource;
  /** Tenant for circuit-breaker keying + the durable activity_log failover
   * record. Falls back to govContext.tenantId; hierarchical worker loops
   * run tenantful but ungoverned, hence the separate field. */
  tenantId?: string;
}

/**
 * THE unified agent loop (E2/T4 — plan §2.2 Karar A). One skeleton for
 * every provider:
 *
 *   canonical transcript (normalized ChatMessage[]) → per-provider
 *   projection at call time (Anthropic included) → native tool-calls →
 *   governed executeTool (TOOL_PARALLELISM=5) → tool results appended →
 *   next turn. Steering drain before each turn; budget check after each.
 *
 * Replaces both runAnthropicLoop and the single-shot
 * runNonAnthropicAgentLoop. Providers/models that reject native tools
 * (ToolsUnsupportedError, pre-flight or runtime 400) downgrade to the
 * legacy prompt-embedded single shot and mark toolUseMode:"prompt-fallback".
 */
export async function runProviderAgentLoop(
  config: ProviderAgentLoopConfig,
  aiConfig: AIClientConfig,
  failover?: ProviderFailoverOptions,
): Promise<AgentLoopResult> {
  // BRA-210: a loop that dies mid-run (provider 5xx / exhausted chain, a throwing checkpoint or steering read, ...)
  // abandons its own result, but the turns it already finished were PAID. Carry that spend on the error so callers
  // with a cost ledger (the hierarchical runner) can record it. HandoffInterrupt already carries its own.
  const ledger = { usd: 0, acted: false };
  const observation = observeServerLoop(config.govContext);
  const taken = config.govContext && !config.govContext.secondRead ? new TakenMessages(config.govContext) : undefined;
  try {
    const done = await runProviderAgentLoopInner(config, aiConfig, failover, ledger, observation, taken);
    await taken?.settle();
    return done;
  } catch (err) {
    if (ledger.acted && err instanceof ScopeStopError && !err.message.includes(MAY_REPEAT)) err.message += `. ${MAY_REPEAT}`;
    throw withCostSoFar(err, ledger.usd);
  } finally {
    taken?.release();
    observation?.close();
  }
}

/** A stopped run is over. Only a person starts it again, and then its steps begin anew. */
const MAY_REPEAT = "What was already done stays done; starting the run again may do parts of it a second time.";

/**
 * BRA-210: stamp the spend of a failed loop onto its error (`costSoFarUsd`, non-enumerable). Always overwrites, even
 * with 0, so an error that already crossed an inner loop (a worker's) cannot leak that loop's figure into an outer
 * one (the manager's). HandoffInterrupt (own constructor field) and non-Error throws are returned unchanged.
 */
export function withCostSoFar<E>(err: E, costUsd: number): E {
  if (!(err instanceof Error) || err instanceof HandoffInterrupt) return err;
  try {
    Object.defineProperty(err, "costSoFarUsd", {
      value: Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  } catch {
    /* frozen error object: the spend is simply not carried (callers read 0) */
  }
  return err;
}

function recordUnknownCost(gov: { tenantId: string; runId: string; runStepId?: string },
    call: { provider: string; model: string; inputTokens: number | null; outputTokens: number | null; answered?: false; stepContinues?: true }) {
  return runWithTenant(gov.tenantId, () => tenantTx(tx => tx.activityLog.create({ data: {
    tenantId: gov.tenantId, actor: "system", resource: "run", resourceId: gov.runId, action: "model.cost.unknown",
    details: { runStepId: gov.runStepId, ...call },
  } })));
}

/** EK1-04: one row per turn attempt on the tenant's own CUSTOM endpoint, never an amount (see OWN_ENDPOINT_ACTION). */
function recordOwnEndpointCall(gov: { tenantId: string; runId: string; runStepId?: string }, call: { provider: string; model: string }) {
  return runWithTenant(gov.tenantId, () => tenantTx(tx => tx.activityLog.create({ data: {
    tenantId: gov.tenantId, actor: "system", resource: "run", resourceId: gov.runId, action: OWN_ENDPOINT_ACTION,
    details: { runStepId: gov.runStepId, ...call },
  } })));
}

async function runProviderAgentLoopInner(
  config: ProviderAgentLoopConfig,
  aiConfig: AIClientConfig,
  failover: ProviderFailoverOptions | undefined,
  ledger: { usd: number; acted: boolean },
  observation: ReturnType<typeof observeServerLoop>,
  taken: TakenMessages | undefined,
): Promise<AgentLoopResult> {
  const {
    systemPrompt,
    userMessage,
    toolNames,
    maxTurns = 10,
    budgetUsd = 1.0,
    govContext,
  } = config;
  // A8: agent-configured maxTokens travels to the wire for EVERY provider
  // (the old non-Anthropic path hardcoded 4096).
  const maxTokens = config.maxTokens ?? 4096;

  // Model hierarchy (plan §2.4 / F-020): Agent.model when catalogue-
  // compatible with the resolved provider > tenant model > provider default.
  const model = resolveModelForProvider(aiConfig.provider, config.model, aiConfig.model);
  let callConfig: AIClientConfig = { ...aiConfig, model };
  const chosen = config.model?.trim();
  let chosenRan = false; // becomes true with a turn it answered
  // SEC-BRA-04: chain began on a LOCAL provider (data must not leave).
  const startedLocal = LOCAL_PROVIDERS.has(callConfig.provider);
  assertReasoningEffortSupported(callConfig, config.reasoningEffort);
  if (config.reasoningEffort !== undefined && failover) {
    throw new UnsupportedReasoningEffortError("Explicit reasoning effort requires an exact provider without failover");
  }

  if (aiConfig.provider === "ANTHROPIC" && !aiConfig.apiKey) {
    throw new Error(
      "Anthropic API client not initialized. Configure an API key in Settings → AI Provider.",
    );
  }

  // ── Turn-boundary failover state (E2/T7, plan §2.2 Karar B) ──
  // The chain is consumed left to right; each switch re-projects the SAME
  // canonical transcript onto the next provider (one-way projection — no
  // bidirectional converters needed, plan A8).
  const pendingLinks: ProviderChainLink[] = [...(failover?.chain ?? [])];
  let activeSource: ProviderChainSource | undefined = failover?.source ?? config.overrideSource;
  let effectiveReasoningEffort: ReasoningEffort | undefined;
  const authorizeModel = teamDispatch(config.tenantId, govContext, failover?.tenantId);
  // ONY-05: a run is stopped by its own gate; a loop without one asks before every turn.
  const stopScope = govContext ? false : config.companyId ? { companyId: config.companyId } : undefined;
  const cbTenant = failover?.tenantId ?? govContext?.tenantId;
  // SEC-BRA-06c: acting tenant for ungoverned tool scoping (also on the aiConfigOverride path).
  const toolTenant = cbTenant ?? config.tenantId;
  let effectiveMaxTurns = maxTurns;

  // D-005 (E5/T7): request-scoped connector tools. Their names are also
  // added to toolNames so the prompt-fallback path and buildChatToolDefs
  // surface them; resolution always prefers extraTools over the global
  // registry so nothing is registered globally.
  const extraTools = config.extraTools;
  const effectiveToolNames =
    extraTools && extraTools.size > 0
      ? [...toolNames, ...[...extraTools.keys()].filter((n) => !toolNames.includes(n))]
      : toolNames;
  // Snapshot the declared capability boundary before awaiting a provider.
  // Dynamic connector tools are capabilities even when static names are empty.
  const toolsForbidden = config.rejectToolCalls === true || effectiveToolNames.length === 0;
  const toolDefs = buildChatToolDefs(effectiveToolNames, extraTools);
  let toolUseMode: "native" | "prompt-fallback" = "native";
  let effectiveSystemPrompt = systemPrompt;

  /** Advance to the next chain link. Prefers the first link whose circuit
   * breaker is closed; when EVERY remaining link is tripped, takes the
   * head anyway as a half-open probe (a run must not die purely because
   * the breaker is pessimistic). Publishes PROVIDER_FAILOVER on the run
   * stream and writes the durable activity_log record (run events are
   * Redis-only — plan A5). Returns false when the chain is exhausted.
   * `limit` (MAL-05): a spend limit is the cause. That switch is on record before the next model is asked, or it does not happen. */
  const switchToNextProvider = async (reason: string, turn: number, limit?: SpendLimit): Promise<boolean> => {
    let idx = pendingLinks.findIndex((l) => !isProviderTripped(cbTenant, l.provider));
    if (idx === -1) idx = pendingLinks.length > 0 ? 0 : -1;
    if (idx === -1) return false;
    const [next] = pendingLinks.splice(idx, 1);
    const from = callConfig.provider;

    callConfig = {
      ...next.config,
      // Re-run the §2.4 hierarchy against the NEW provider — the agent's
      // model may be compatible with one link and not the next.
      model: resolveModelForProvider(next.provider, config.model, next.config.model),
    };
    activeSource = next.source;
    // A fresh provider gets a fresh chance at NATIVE tool-calling even if
    // the previous one had degraded to prompt-embedding (the transcript
    // carries no tool_use blocks in that case, so this is always safe).
    toolUseMode = "native";
    effectiveSystemPrompt = systemPrompt;
    // Trial economics (plan T4/A8): a trial link taking over mid-run may
    // serve at most TRIAL_MAX_TURNS turns — the CURRENT (retried) turn
    // counts as its first.
    if (next.source === "trial") {
      effectiveMaxTurns = Math.min(effectiveMaxTurns, turn + TRIAL_MAX_TURNS);
    }

    const truncatedReason = reason.slice(0, 300);
    logger.warn(
      { from, to: next.provider, source: next.source, reason: truncatedReason, turn },
      "Provider failover — advancing to the next link in the tenant chain",
    );
    if (cbTenant) {
      // Durable audit copy (K2 evidence lives here, not in Redis).
      try {
        await prisma.activityLog.create({
          data: {
            tenantId: cbTenant,
            actor: "system",
            action: PROVIDER_CHANGED,
            resource: "run",
            resourceId: govContext?.runId ?? null,
            details: { from, to: next.provider, source: next.source, reason: truncatedReason, turn,
              ...(limit ? { cause: LIMIT_CAUSE, limit, model: callConfig.model, runStepId: govContext?.runStepId ?? null } : {}) },
          },
        });
        if (limit && govContext?.hierarchical && govContext.runStepId) await tellDelegatedStep({ ...govContext, runStepId: govContext.runStepId });
      } catch (err) {
        if (limit) throw err;
        logger.warn(
          { tenantId: cbTenant, err },
          "provider_failover activity log write failed (non-fatal)",
        );
      }
    }
    if (govContext) {
      await publishRunEvent(govContext.runId, {
        type: "PROVIDER_FAILOVER",
        stepId: govContext.runStepId,
        from,
        to: next.provider,
        reason: truncatedReason,
        ...(limit ? { cause: LIMIT_CAUSE } : {}),
      });
    }
    return true;
  };

  // MAL-05: the refusal of a spend limit that moved this loop to a model on the customer's own machine. From then on the loop
  // never asks another provider, and when no local model answers it ends with this refusal, as it would have without one.
  let atLimit: { refusal: SpendBlocked; limit: SpendLimit } | undefined;
  /** Rethrows the refusal when no local model is left to take over. `turn` counts from the start of the step: a resume reads it back. */
  const goOnLocally = async (reason: string, turn: number): Promise<void> => {
    const { refusal, limit } = atLimit!;
    const own = pendingLinks.filter((l) => runsOnOwnMachine({ provider: l.provider, baseUrl: l.config.baseUrl,
      model: resolveModelForProvider(l.provider, config.model, l.config.model) }));
    pendingLinks.splice(0, pendingLinks.length, ...own);
    const switched = await switchToNextProvider(reason, turn, limit).catch((err) => {
      logger.warn({ tenantId: cbTenant, err }, "the switch to a local model could not be recorded; not made");
      return false;
    });
    if (!switched) throw refusal;
  };
  const localFailed = async (err: unknown, turn: number): Promise<void> => {
    const { provider, model } = callConfig;
    const cls = err instanceof TeamModelDenied ? "DENIED" : classifyProviderError(err);
    // As everywhere: a request the model cannot take says nothing about its health, and neither does the team's own rule.
    if (cls !== "FATAL" && cls !== "DENIED") recordProviderFailure(cbTenant, provider);
    logger.warn({ tenantId: cbTenant, provider, cls, status: extractProviderErrorStatus(err) }, "Local model at a spend limit gave no answer");
    if (!govContext) return;
    await prisma.activityLog.create({ data: { tenantId: govContext.tenantId, actor: "system", action: LOCAL_FAILED, resource: "run",
      resourceId: govContext.runId, details: { cause: LIMIT_CAUSE, provider, model, class: cls, turn, runStepId: govContext.runStepId ?? null } } })
      .then(() => govContext.hierarchical && govContext.runStepId ? tellDelegatedStep({ ...govContext, runStepId: govContext.runStepId }) : undefined)
      .catch((e) => logger.warn({ tenantId: cbTenant, err: e }, "the failure of the local model could not be recorded"));
  };

  // Canonical transcript — normalized, provider-independent (plan §2.2/A8).
  // E3/T6 handoff resume (§2.5): when resumeMessages is present the takeover
  // SEEDS the transcript from the leaving provider's frozen checkpoint (which
  // already ends with the handoff-note user turn the executor appended) and does
  // NOT add `userMessage` — the original step prompt is already inside those
  // messages. Normal (non-handoff) runs keep the historical [context, user] seed.
  const messages: ChatMessage[] =
    config.resumeMessages && config.resumeMessages.length > 0
      ? [...config.resumeMessages]
      : [...projectContextMessages(config.context), { role: "user", content: userMessage }];

  const turns: AgentTurnResult[] = [];
  let totalCost = 0;

  // BRA-227 PR-3 (EXACT_ACTION_APPROVAL on only: the executor sets spendBudget only then): the loop's share of the budget for PAID
  // tool calls. A charge lands in the BRA-210 ledger and in the running total at once (before the handler runs), so a handler that
  // throws or a loop that dies later in the turn still carries it (withCostSoFar), and the step cost, run total, later steps' seed
  // and the budget stop all see it through the same path as LLM cost.
  let paidMicros = 0;
  const toolGov: AgentGovContext | undefined = govContext?.spendBudget
    ? {
        ...govContext,
        spend: createPaidSpend({
          limitMicros: govContext.spendBudget.limitMicros,
          // Separate from the shared run limit. Each attempt gets its own remaining allowance.
          loopLimitMicros: Math.floor(budgetUsd * 1_000_000),
          seedMicros: govContext.spendBudget.seedMicros,
          loopLlmMicros: () => Math.max(0, Math.round(ledger.usd * 1_000_000) - paidMicros),
          onCharge: (micros) => {
            paidMicros += micros;
            ledger.usd += micros / 1_000_000;
            totalCost += micros / 1_000_000;
            notifyPaidDelta(govContext.onPaid, micros / 1_000_000, { runStepId: govContext.runStepId });
          },
        }),
      }
    : govContext;

  // E3/T2: base-prompt fingerprint — travels in every checkpoint (§2.1).
  const systemPromptHash = createHash("sha256").update(systemPrompt).digest("hex").slice(0, 16);
  if (govContext && process.env.RUN_LOOP_BUDGET === "true" && process.env.PROVIDER_SPEND_CAP !== "true") {
    throw new SpendBlocked("loop requires spend authority");
  }
  const capped = process.env.PROVIDER_SPEND_CAP === "true";
  const offlineLocal = env.OFFLINE_MODE === true && startedLocal;
  if (govContext && capped && env.OFFLINE_MODE && (!offlineLocal || process.env.RUN_LOOP_BUDGET === "true")) {
    throw new SpendBlocked("offline route unavailable");
  }
  const turnBase = govContext && capped && !offlineLocal && config.resumeMessages?.length
    ? await resumedTurnBase(govContext).catch((err) => {
      // Paused again before its first request: the saved turns stay as they are.
      if (err instanceof SpendWaits) throw new HandoffInterrupt(govContext.runId, err.runStatus, null, 0);
      throw err;
    }) : 0;
  const authors = govContext?.wroteBefore ? [...govContext.wroteBefore] : undefined;
  // While a turn is under way: the messages before the steering it took in, which only its answer uses.
  let beforeSteering: ChatMessage[] | null = null;
  const buildCheckpoint = (): TranscriptCheckpoint =>
    serializeCheckpoint(beforeSteering ?? messages, turnBase + turns.length, toolUseMode, totalCost, systemPromptHash, authors);

  // A stop may land during steering, backoff, capability negotiation or
  // provider failover. Check at each dispatch as well as before the drain.
  const beforeModel = govContext?.hierarchical || govContext?.toolGuard ? async () => {
    await checkTurnBoundaryInterrupt(govContext, buildCheckpoint, taken);
    await govContext.assertResumeClaim?.();
  } : govContext?.assertResumeClaim;

  // Pre-flight breaker check: don't dial a head provider that just burned
  // 3 failures when a healthy alternative sits in the chain.
  if (
    pendingLinks.length > 0 &&
    isProviderTripped(cbTenant, callConfig.provider) &&
    pendingLinks.some((l) => !isProviderTripped(cbTenant, l.provider))
  ) {
    await switchToNextProvider("circuit breaker open (3 failures / 5min)", 0);
  }

  // The turn that was refused also asked for an approval or was paused, or an approved call was refused just now: nothing is asked any more.
  const leftOpen = govContext ? actionNotDone(messages) : null;
  if (leftOpen?.by === "refused") {
    await checkTurnBoundaryInterrupt(govContext, buildCheckpoint, undefined, {});
    throw new ActionRefusedError(leftOpen.error);
  }

  govContext?.sight?.begin();
  let sessionCallIdUsed = false;
  // BRA-UX-API-05b: chat steers consumed so far and not yet answered (carried across tool turns until the tool-free final turn).
  const pendingReplySteers: DrainedSteer[] = govContext && config.resumeMessages?.length ? await steersInTurns(govContext, config.resumeMessages) : [];
  for (let turn = 0; turn < effectiveMaxTurns && totalCost < budgetUsd; turn++) {
    // E3/T2 (§2.3a-2): turn-boundary interrupt check — same point as the
    // steering drain. PAUSED/CANCELLED run or an OPEN handoff ledger →
    // persist the transcript, freeze the ledger checkpoint, exit gracefully
    // via HandoffInterrupt. Deliberately BEFORE the steering drain: an
    // interrupt must not consume pending steering — the takeover loop
    // drains it instead.
    if (govContext?.assertResumeClaim) await govContext.assertResumeClaim();
    await checkTurnBoundaryInterrupt(govContext, buildCheckpoint, taken);

    // Mid-run steering (v2 moat) — now on EVERY provider path, not just
    // Anthropic (E2/T4 parity).
    const steering = await drainSteeringText(govContext, pendingReplySteers, taken);
    if (steering) {
      beforeSteering = [...messages.slice(0, -1), ...messages.slice(-1).map((m) => ({ ...m }))];
      injectSteering(messages, steering);
    }
    observation?.turn();

    /** One turn against the ACTIVE provider, with the ToolsUnsupported →
     * prompt-embedding downgrade handled inline so provider errors from
     * either dial funnel into the failover catch below. */
    let settled: { actual: bigint; overrun: boolean } | undefined;
    let unpriced = false;
    const attemptTurn = async (): Promise<ChatCompletionResult> => {
      unpriced = false;
      const requestedEffort = config.reasoningEffort ??
        supportedReasoningEfforts(callConfig).find(level => level === config.preferredEffort);
      // The active link can change between turns or after a provider failure.
      // Bind the effective effort to this attempt and recheck on transport retries.
      const effort = authorizeModel ? await authorizeModel(callConfig, requestedEffort) : requestedEffort;
      if (authorizeModel || config.preferredEffort) effectiveReasoningEffort = effort;
      // BIL-02: one picture for this one request, asked again right before every send.
      const sight = govContext?.sight;
      const sending = sight?.project(messages, callConfig) ?? messages;
      const mayCarry = sending === messages ? beforeModel : async () => { await beforeModel?.(); await sight?.recheck(); };
      const checkAttempt = authorizeModel ? async () => {
        await mayCarry?.();
        await authorizeModel(callConfig, requestedEffort);
      } : mayCarry;
      const wantNativeTools = toolUseMode === "native" && toolDefs.length > 0;
      // Founder spending policy 2026-12-20: a platform-key paid call is refused
      // before sending, whatever the flags (constant cap 0 = OFF).
      if (activeSource === "system" || activeSource === "trial") throw new SpendBlocked("platform-off");
      const route = govContext && capped && !offlineLocal ? routeOf(activeSource, callConfig.provider) : undefined;
      if (route === "platform" || route === "subscription") throw new SpendBlocked(route === "platform" ? "platform-off" : "unbounded");
      // A member's own key is spent only under a hold; there is no ungoverned member route.
      const memberKey = activeSource === "member-key";
      if (memberKey && route !== "member-key") throw new SpendBlocked("member-key-unavailable");
      if (govContext && !memberKey && memberKeysOn()) await refuseIfMemberBound(govContext);
      // route "local": the tenant's own endpoint, exempt from token and task limits (falls through, ungoverned).
      if (govContext && isMeteredRoute(route)) {
        const gov = govContext;
        const sendConfig = callConfig;
        // The member's key is released for this one send, after its approval.
        const dial = async (token: SingleSend) => callProvider(memberKey ? await memberSendConfig(gov, sendConfig) : sendConfig,
          effectiveSystemPrompt, sending, maxTokens, tools, effort, undefined, token, toolTenant, stopScope);
        const tools = wantNativeTools ? toolDefs : undefined;
        const bound = measureCall({ system: effectiveSystemPrompt, messages: sending, tools, maxOutputTokens: maxTokens });
        const priced = worstCaseMicros(callConfig.model, bound) !== null;
        // Unknown price: allowed only when the customer set no budget; the cost is recorded as unknown, never zero.
        if (!priced) {
          await checkAttempt?.();
          const budgeted = await runWithTenant(govContext.tenantId, () => tenantTx(tx => customerBudgetSet(tx, govContext)))
            .catch(() => { throw new SpendBlocked("unavailable"); });
          if (budgeted) {
            throw new SpendBlocked("price-unknown");
          }
          unpriced = true;
          // One wire request, no transport retries (the cap flag refuses any other cloud send).
          const token = mintSingleSend();
          return await dial(token).catch(async (err) => {
            if (err instanceof SpendBlocked) throw err;
            // The request may have reached the provider: the owner of the key may have paid for it.
            if (!noChargeFailure(err, token)) await recordUnknownCost(gov, { provider: sendConfig.provider, model: sendConfig.model,
              inputTokens: null, outputTokens: null, answered: false, ...(memberKey ? {} : { stepContinues: true }) })
              // The log is then the only trace of the possible charge. Ids only: neither error may carry provider data here.
              .catch(() => logger.error({ tenantId: gov.tenantId, runId: gov.runId, runStepId: gov.runStepId, provider: sendConfig.provider },
                "A failed send of unknown cost could not be recorded"));
            // The company's key: the next link or a handoff goes on, as for every failed turn. A failed member key ends the
            // step: no provider failover and no handoff to a company key. The sentence names only the model; the step ends
            // with it, as every refusal of a model does.
            if (!memberKey || isRetiredRefusal(err)) throw err;
            throw standsFor(new SpendBlocked("unavailable"), err);
          });
        } else {
          const pa = govContext.providerAuthority;
          const authority = pa && "withDialer" in pa
            // The exact request bound into the permit's binding (the serialized payload turns undefined into null).
            ? (pa as DialingAuthority).withDialer((_permit, _payload, token) => dial(token))
            : pa;
          try {
            await checkAttempt?.();
            const posted = await reservedProviderCall({ ...govContext, providerAuthority: authority }, {
              provider: callConfig.provider, model: callConfig.model, source: activeSource, remaining: budgetUsd - totalCost, turn: turnBase + turn,
              payload: [effectiveSystemPrompt, sending, maxTokens, tools, effort], bound,
              // A narrower allowance (an agent's own cap) is not the run's limit: raising that would not help.
              ...(govContext.runLimit?.stepUsd === budgetUsd ? { runLimit: govContext.runLimit } : {}),
              customerAllowance: config.budgetUsd !== undefined,
            }, checkAttempt);
            settled = posted;
            return posted.result;
          } catch (err) {
            if (err instanceof HandoffInterrupt || err instanceof ResumeClaimError || err instanceof SpendBlocked || isRetiredRefusal(err)) throw err;
            throw standsFor(new SpendBlocked("unavailable"), err);
          }
        }
      }
      // MAL-01: outside a governed run (research, compare, cascade) under the cap flag a cloud call needs
      // the customer's own key and goes out as one wire request. A named session is held against the
      // budgets (lib/session-call-hold.ts); any other call proceeds only while no customer budget applies.
      const ungoverned = !govContext && capped && !LOCAL_PROVIDERS.has(callConfig.provider);
      if (ungoverned) {
        // The Stop first: a budget that refuses as well would name a limit whose raise lets nothing through. The transport asks again.
        if (stopScope !== false) await refuseStoppedWork({ tenantId: toolTenant, companyId: stopScope?.companyId });
        const free = routeOf(activeSource, callConfig.provider);
        if (free !== "tenant-key") throw new SpendBlocked(free === "subscription" ? "unbounded" : "platform-off");
        const budgeted = config.callSession ? !toolTenant : toolTenant
          ? await runWithTenant(toolTenant, () => tenantTx(tx => tenantBudgetSet(tx, toolTenant))).catch(() => true)
          : true;
        if (budgeted) throw new SpendBlocked("budget requires a governed run");
      }
      // Without the record nothing is paid either, only the step could not be taken up again later: it goes on.
      if (govContext?.runStepId && route === "local" && !govContext.secondRead) {
        await noteLocalTurn({ ...govContext, runStepId: govContext.runStepId }, turnBase + turn).catch((err) =>
          logger.warn({ err, runId: govContext.runId, runStepId: govContext.runStepId }, "local turn after a returned hold could not be recorded"));
      }
      // EK1-04: no hold covers the tenant's own endpoint, so the run's receipt view is told about the send instead.
      // Written BEFORE the send: nothing is paid yet, so a send that cannot be recorded does not happen.
      if (govContext && callConfig.provider === "CUSTOM" && process.env.RUN_RECEIPT_USAGE === "true") {
        try {
          await recordOwnEndpointCall(govContext, { provider: callConfig.provider, model: callConfig.model });
        } catch (err) {
          logger.warn({ err, runId: govContext.runId }, "own endpoint call record failed; not sent");
          throw new SpendBlocked("unavailable");
        }
      }
      const send = async (tools: typeof toolDefs | undefined) => {
        const token = ungoverned ? mintSingleSend() : undefined;
        const dial = () => callProvider(callConfig, effectiveSystemPrompt, tools ? sending : messages, maxTokens, tools, effort, tools ? mayCarry : beforeModel, token, toolTenant, stopScope);
        const session = config.callSession;
        if (!token || !session || !toolTenant) return dial();
        // The ledger's own id names the first send only; another send is another paid call.
        const hold = await holdSessionCall(toolTenant, sessionCallIdUsed ? { ...session, callId: undefined } : session, {
          provider: callConfig.provider, model: callConfig.model,
          bound: measureCall({ system: effectiveSystemPrompt, messages, tools, maxOutputTokens: maxTokens }) });
        sessionCallIdUsed = true;
        let answer: ChatCompletionResult;
        try {
          answer = await dial();
        } catch (err) {
          await failSessionCall(hold, err, token);
          throw err;
        }
        await settleSessionCall(hold, answer);
        return answer;
      };
      try {
        return await send(wantNativeTools ? toolDefs : undefined);
      } catch (err) {
        if (err instanceof ToolsUnsupportedError && wantNativeTools) {
          // Graceful degradation (plan §2.1): prompt-embedded single shot.
          // The model can't request tools in this mode, so the loop ends
          // naturally after this turn — same behaviour every such tenant
          // had before E2. Never triggers cross-provider failover (the same
          // model would reject tools elsewhere too).
          toolUseMode = "prompt-fallback";
          sight?.drop();
          effectiveSystemPrompt = embedToolsInPrompt(systemPrompt, effectiveToolNames, extraTools);
          logger.warn(
            { provider: callConfig.provider, model: callConfig.model, detail: err.message },
            "Native tool-use unsupported — downgrading to prompt-embedded tools",
          );
          return await send(undefined);
        }
        throw err;
      }
    };

    let result: ChatCompletionResult;
    let linkTried = false; // an earlier model of the chain was asked in this turn and may have been paid
    // Failover at the TURN BOUNDARY (plan §2.2): a turn that dies with a
    // failover-eligible error retries the SAME turn — same canonical
    // transcript — on the next chain link. Bounded: every iteration either
    // succeeds or permanently consumes a link.
    // eslint-disable-next-line no-constant-condition
    while (true) {
      try {
        result = await attemptTurn();
        govContext?.sight?.answered();
        // A member's key says nothing about the company's own link.
        if (activeSource !== "member-key") recordProviderSuccess(cbTenant, callConfig.provider);
        break;
      } catch (err) {
        // A failed request hands its picture to nobody: no other link, no handoff.
        govContext?.sight?.drop();
        if (err instanceof SpendWaits) await checkTurnBoundaryInterrupt(govContext, buildCheckpoint, taken, { status: err.runStatus });
        if (!atLimit && err instanceof SpendBlocked && err.limit && localFallbackOn()) {
          atLimit = { refusal: linkTried ? triedBefore(err) : err, limit: err.limit };
          await goOnLocally(`the ${err.limit} spend limit does not cover this call`, turnBase + turn);
          continue;
        }
        if (atLimit && !(err instanceof SpendBlocked || err instanceof ResumeClaimError || err instanceof HandoffInterrupt)) {
          await localFailed(err, turnBase + turn);
          await goOnLocally("the local model could not go on", turnBase + turn);
          continue;
        }
        if (err instanceof TeamModelDenied || err instanceof UnsupportedReasoningEffortError || err instanceof SpendBlocked || err instanceof ResumeClaimError || err instanceof HandoffInterrupt) throw linkTried ? triedBefore(err) : err;
        const cls = classifyProviderError(err);
        // FATAL = request-shape error; says nothing about provider health
        // and would replay identically elsewhere — never breaker-counted,
        // never chained (plan risk table).
        if (cls !== "FATAL") recordProviderFailure(cbTenant, callConfig.provider);
        // FATAL never chains — throw it raw (NOT handoff-eligible: the same
        // doomed request would die on any provider — B3).
        if (!isFailoverEligible(cls)) throw err;
        // Failover-eligible but no link left in the chain: the tenant's chain
        // is EXHAUSTED. Wrap in the ProviderExhaustedError marker (§2.3b/B3)
        // so the executor's catch can open an AUTOMATIC handoff — but ONLY on
        // a trustworthy classification (FAILOVER, or TRANSIENT with a real
        // status). isHandoffTriggerEligible() does that filtering downstream;
        // here we just record what the classifier saw. The message mirrors the
        // cause so every `.toThrow(/…/)` consumer reads exactly as before.
        if (pendingLinks.length === 0 && startedLocal && LOCAL_PROVIDERS.has(callConfig.provider)) {
          const status = extractProviderErrorStatus(err);
          logger.warn(
            {
              tenantId: cbTenant,
              provider: callConfig.provider,
              cls,
              status,
              message: (err instanceof Error ? err.message : String(err)).slice(0, 200),
            },
            "Local provider failed (SEC-BRA-04) — no cloud failover",
          );
          // Plain Error (NOT ProviderExhaustedError): a local-started chain must
          // never be handoff-eligible, or a cloud target could be offered.
          if (cls === "TRANSIENT") {
            throw new Error(
              `Yerel sağlayıcı erişilemez (${callConfig.provider}). Sunucunun çalıştığını ve erişilebilir olduğunu kontrol edin; veriler bulut sağlayıcıya otomatik gönderilmez.`,
            );
          }
          throw new Error(
            `Yerel sağlayıcı hatası (${callConfig.provider}, ${cls}${status !== undefined ? `, durum ${status}` : ""}). Veriler bulut sağlayıcıya otomatik gönderilmez.`,
          );
        }
        if (pendingLinks.length === 0) {
          throw ProviderExhaustedError.wrap(cls, callConfig.provider, callConfig.model, err);
        }
        const reason = `${cls}: ${err instanceof Error ? err.message : String(err)}`;
        linkTried = true;
        const switched = await switchToNextProvider(reason, turn);
        // switchToNextProvider returned false ⇒ every remaining link is gone
        // (idx === -1, pendingLinks emptied) ⇒ chain exhausted, same marker.
        if (!switched) {
          throw ProviderExhaustedError.wrap(cls, callConfig.provider, callConfig.model, err);
        }
      }
    }

    // Cost: real per-model pricing on every path (plan §2.6). Use the
    // model the provider actually answered with when reported.
    const costUsd = settled ? Number(settled.actual) / 1_000_000 : costForUsage(
      callConfig.provider,
      result.model || callConfig.model,
      result.inputTokens,
      result.outputTokens,
      result,
    );
    // BRA-210: this turn is PAID the moment the provider answered. Record it before anything below can throw
    // (tool executor DB writes, forbidden-tools check): a loop that dies later in the turn still carries it.
    ledger.usd = totalCost + costUsd;
    // BRA-335 PR-1: tell the executor now (before the tools run), so a step that fails or is cut later still reports this turn
    // GOZ-04: an unpriced call has no hold; it is named as in its `model.cost.unknown` row.
    notifyPaidDelta(govContext?.onPaid, costUsd, { runStepId: govContext?.runStepId },
      unpriced ? result.model || callConfig.model : callConfig.model);
    // The name that was asked for and the one that answered can differ; both count.
    for (const model of new Set([callConfig.model, result.reportedModel ?? result.model ?? callConfig.model])) {
      if (authors && !authors.some((a) => a.provider === callConfig.provider && a.model === model)) authors.push({ provider: callConfig.provider, model });
    }
    if (result.usageIncomplete) notifyUsage(govContext, null, null);
    else notifyUsage(govContext, result.inputTokens, result.outputTokens);

    if (govContext && unpriced) {
      // Unknown price on the customer's own key: record usage with an unknown cost (never zero).
      await recordUnknownCost(govContext, { provider: callConfig.provider, model: result.model || callConfig.model,
        inputTokens: result.usageIncomplete ? null : result.inputTokens, outputTokens: result.usageIncomplete ? null : result.outputTokens });
    }
    if (govContext && process.env.RUN_COST_ATTRIBUTION === "true") await observeTurn(govContext, callConfig, result, activeSource);
    if (settled?.overrun) throw new SpendBlocked("overrun");
    const requestedCalls = (result.toolCalls ?? []).map((call) =>
      call.name === "external_control" || call.name === "list_webhook_targets" || call.name === "list_external_automations"
        ? { ...call, argumentsJson: JSON.stringify(controlInput(call.name, parseToolArgs(call.argumentsJson))) }
        : call,
    );
    if (toolsForbidden && requestedCalls.length > 0) {
      throw new Error("Tool calls are not allowed for this request");
    }
    beforeSteering = null; // answered: the turn has used them
    taken?.answer();
    const progress: TurnProgress = { begun: new Set(), done: new Map() };
    const toolCallResults = await executeToolCalls(
      requestedCalls, turnBase + turn,
      toolGov,
      extraTools,
      { allowedNames: new Set(effectiveToolNames), tenantId: toolTenant, companyId: config.companyId },
      progress,
    ).catch(async (err) => {
      // Stopped in the middle (global stop, cancelled run) while this worker still has the step: what ran is saved with its result, or
      // the next leg would ask for it again. A guarded tool loop keeps its own journal of what ran.
      if (govContext && !govContext.toolGuard && progress.begun.size > 0 &&
          (err instanceof HandoffInterrupt || (err instanceof ResumeClaimError && !err.lost))) {
        const cut = serializeCheckpoint([
          ...messages,
          { role: "assistant", content: result.content, toolCalls: requestedCalls },
          ...toToolMessages(cutTurnResults(requestedCalls, progress)),
        ], turnBase + turns.length + 1, toolUseMode, totalCost + costUsd, systemPromptHash, authors);
        const unknown = await unknownResult(govContext, requestedCalls, progress);
        const save = () => persistTurnCheckpoint(govContext, cut, undefined, taken, unknown);
        if (!await save()) await save();
      }
      throw err;
    }).finally(() => { ledger.acted ||= progress.begun.size > 0; });

    turns.push({
      // An empty answer would look like finished work without a result.
      content: result.content || (result.stopReason === "refused" ? "[The provider held the answer back and gave no text.]" : result.content),
      toolCalls: toolCallResults,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      ...cacheTokens(result),
      costUsd,
      stopReason: toLegacyStopReason(result),
      ...((result.reportedModel ?? result.model ?? callConfig.model) !== callConfig.model
        ? { answeredModel: result.reportedModel ?? result.model } : {}),
      ...(result.usageIncomplete ? { usageIncomplete: true as const } : {}),
    });
    totalCost += costUsd;
    chosenRan ||= callConfig.model === chosen;

    // Append the assistant turn + tool results to the canonical transcript —
    // exactly as in E2: ONLY when the loop continues (the live array is what
    // the next turn projects from; a final-turn append would change its
    // observable shape).
    const refusedNow = toolCallResults.some((tc) => tc.refused);
    const continuing = (totalCost < budgetUsd || refusedNow || !!progress.stopped) && requestedCalls.length > 0;
    const toolMessages = toToolMessages(toolCallResults);
    if (continuing) {
      messages.push({ role: "assistant", content: result.content, toolCalls: requestedCalls });
      messages.push(...toolMessages);
    }

    // RUN_TASK_EFFECTS: an action the platform did not let start is not done, whatever the model writes next.
    const notDone = actionNotDone(continuing || requestedCalls.length === 0 ? messages
      : [...messages, { role: "assistant", content: result.content, toolCalls: requestedCalls }, ...toolMessages]);

    // E3/T2 (§2.2-1): live checkpoint — the crash carrier. Written at the
    // END of every governed turn, tool results INCLUDED: if the process dies
    // right now, the last FULL turn is already in run_steps.transcript. On a
    // FINAL turn (budget stop / no tool calls) the closing assistant message
    // is folded into a checkpoint-only COPY, keeping the live transcript's
    // E2 shape untouched.
    let saved = true;
    if (govContext) {
      const checkpointMessages = continuing
        ? messages
        : [
            ...messages,
            {
              role: "assistant" as const,
              content: result.content,
              ...(requestedCalls.length > 0 ? { toolCalls: requestedCalls } : {}),
            },
            ...toolMessages,
          ];
      const save = () => persistTurnCheckpoint(
        govContext,
        serializeCheckpoint(checkpointMessages, turnBase + turns.length, toolUseMode, totalCost, systemPromptHash, authors),
        // Tool turns can also end the loop. An approval interrupt takes
        // precedence even on the very last turn (the runner checks its latch).
        !govContext.toolGuard?.paused && !progress.stopped && !notDone && (!continuing || turn + 1 >= effectiveMaxTurns) ? result.content ?? "" : undefined,
        taken,
      );
      saved = await save();
      // GUV-03: with a run owner a turn that acted must be on record before anything goes on; else a resume could repeat it.
      if (!saved && requestedCalls.length > 0 && currentRunOwner(govContext.runId)) saved = await save();
      if (!saved && requestedCalls.length > 0 && currentRunOwner(govContext.runId)) throw await unsavedTurn(govContext.runId);
      if (!saved && govContext.toolGuard) throw new ResumeClaimError(false);
    }

    // BRA-UX-API-05b: ONE ASSISTANT reply, only from the tool-free final turn's own text (no mid-run narration),
    // bound to every steer accumulated so far. Tool turns / errors / PENDING_APPROVAL / over budget → no write
    // (steers stay pending for a later tool-free turn). No new LLM call; failure is non-fatal. After the save: a worker that
    // lost the run leaves no answer behind, and one that goes away in between is followed by one that answers.
    if (
      govContext && !notDone && pendingReplySteers.length > 0 && requestedCalls.length === 0 && totalCost <= budgetUsd &&
      !toolCallResults.some((tc) => tc.error) && (saved || await stillOurStep(govContext))
    ) {
      try {
        // tenantTxDb (BRA-204 F3): advisory lock + JobMessage + idempotency ActivityLog are ONE unit on one bound connection.
        await recordAssistantReply(tenantTxDb, {
          tenantId: govContext.tenantId, runId: govContext.runId, steers: pendingReplySteers.splice(0), content: result.content ?? "",
        });
      } catch (err) {
        logger.warn({ runId: govContext.runId, err }, "assistant chat reply failed (non-fatal)");
      }
    }

    if (govContext?.toolGuard?.limit) throw new Error(REPEATED_TOOL);
    // The run of a rerun is over and was not paused: say what became of it, and never park a step that nobody would take up.
    if (govContext?.toolGuard?.paused && govContext.rerun) {
      await checkTurnBoundaryInterrupt(govContext, buildCheckpoint, taken);
      throw new ActionRefusedError(notDone?.error ?? "A tool call of this step was not started, so the step was stopped.");
    }
    // BRA-227 PR-1: a tool call opened an approval and the executor can resume this step (flag ON): stop HERE, at
    // the turn boundary, after the checkpoint above (the paused call's result is in it) — never ask the model again
    // while the human has not decided. Parallel calls of this turn have already finished. Not for hierarchical loops.
    // Before the pause below: a question that came up while the call ran (run/computer-wait.ts) makes the run wait, which the tool
    // guard takes for a pause. The step has to wait for that very question.
    if (govContext?.stopOnApproval && !govContext.hierarchical) {
      const pausedIds = toolCallResults
        .map((tc) => approvalIdFromPauseError(tc.error))
        .filter((id): id is string => id !== null);
      if (pausedIds.length > 0) {
        throw new ApprovalPauseInterrupt(govContext.runId, pausedIds, totalCost, [...turns]);
      }
    }
    if (govContext?.toolGuard?.paused) throw new HandoffInterrupt(govContext.runId,"PAUSED",null,totalCost);
    // BRA-209: a manager can open a gate itself or receive an interrupted delegation
    // on the final turn. There may be no next turn to observe WAITING_APPROVAL.
    // A sibling's approval cannot invalidate a worker's final text-only answer.
    // Keep that result reusable instead of parking an unresumable assistant message.
    if (govContext?.hierarchical && govContext.approvalStop?.status === "WAITING_APPROVAL" &&
        (govContext.hierarchical === "manager" || requestedCalls.length > 0)) {
      throw new HandoffInterrupt(govContext.runId, "WAITING_APPROVAL", null, totalCost);
    }

    // A run that waits takes the step up again. A call that only came at the wrong moment may be asked for again, while turns are left.
    if (govContext && (refusedNow || progress.stopped)) await checkTurnBoundaryInterrupt(govContext, buildCheckpoint, taken, {});
    if (govContext && notDone &&
        (notDone.by === "refused" || requestedCalls.length === 0 || totalCost >= budgetUsd || turn + 1 >= effectiveMaxTurns)) {
      throw new ActionRefusedError(notDone.error);
    }
    // The run is at work again, but this loop has no turn left to ask for the action once more: the step is not done.
    if (progress.stopped && (totalCost >= budgetUsd || turn + 1 >= effectiveMaxTurns)) {
      throw new ActionRefusedError("The run was stopped before an action of this step, and the action was not started");
    }

    // Budget check
    if (totalCost >= budgetUsd) {
      logger.warn({ totalCost, budgetUsd }, "Agent budget reached — stopping");
      break;
    }

    // If no tool calls, the agent is done
    if (requestedCalls.length === 0) {
      break;
    }
  }

  const totalInputTokens = turns.reduce((s, t) => s + t.inputTokens, 0);
  const totalOutputTokens = turns.reduce((s, t) => s + t.outputTokens, 0);
  const totalToolCalls = turns.reduce((s, t) => s + t.toolCalls.length, 0);
  const lastTurn = turns[turns.length - 1];

  return {
    ...(effectiveReasoningEffort ? { effectiveReasoningEffort } : {}),
    finalContent: lastTurn?.content ?? "",
    turns,
    totalInputTokens,
    totalOutputTokens,
    totalCostUsd: totalCost,
    totalToolCalls,
    toolUseMode,
    // Actually-used provider/model (E2/T5) — post-hierarchy resolution on
    // the FINAL active link, i.e. what really went on the wire last.
    provider: callConfig.provider,
    model: callConfig.model,
    ...(chosen && !chosenRan && chosen !== callConfig.model && !isModelCompatibleWithProvider(callConfig.provider, chosen) ? { unknownModel: chosen.slice(0, 200) } : {}),
    ...(activeSource ? { servedBy: activeSource } : {}),
    ...(authors ? { wroteBy: authors } : {}),
  };
}

/**
 * Run the full agent loop:
 * 1. Send message to the resolved provider
 * 2. If the model uses tools, execute them and feed results back
 * 3. Repeat until it produces a final text response or budget is exhausted
 */
export async function runAgentLoop(config: {
  /** Exact provider requests can forbid all returned tool calls. */
  rejectToolCalls?: boolean;
  reasoningEffort?: ReasoningEffort;
  /** The agent's own setting (MAL-08): sent only to a model that has the level, never a reason to fail. */
  preferredEffort?: ReasoningEffort;
  systemPrompt: string;
  userMessage: string;
  toolNames: string[];
  model?: string;
  maxTokens?: number;
  maxTurns?: number;
  budgetUsd?: number;
  context?: MessageParam[];
  /** Tenant ID — used to load the tenant's configured AI provider */
  tenantId?: string;
  /** AJS-12: acting company of an ungoverned call; a governed one has it in govContext. */
  companyId?: string;
  /** MAL-01: what a call without a run belongs to, so it can be held against the budgets under the cap. */
  callSession?: CallSession;
  /**
   * Full governance context. When provided, every tool call goes through
   * executeTool() — approval gate, tenant isolation, rate limiting, audit.
   * REQUIRED for any loop invoked from a pipeline run.
   */
  govContext?: AgentGovContext;
  /**
   * Force this exact provider config (E2/T5 — D-010): skips tenant
   * resolution, the trial path AND the local-CLI mode. Used by consumers
   * that must hit the REAL provider×model they claim to measure — bench
   * (env-keyed, tenant-less) and the T8 compare mode. Tenant pipeline
   * runs never set it. The E3 takeover leg (T6) sets it to the resolved
   * takeover config so the handoff dials the tenant-chosen provider directly.
   */
  aiConfigOverride?: AIClientConfig;
  /**
   * MAL-01: the tenant link source behind aiConfigOverride (takeover, cascade,
   * compare). Lets the override be metered on the customer's own key instead
   * of failing closed as a platform route under PROVIDER_SPEND_CAP. Ignored
   * without aiConfigOverride.
   */
  overrideSource?: ProviderChainSource;
  /**
   * E3/T6 handoff resume (§2.5): the frozen checkpoint transcript to seed the
   * takeover loop with (ending in the handoff-note user turn). Threaded straight
   * through to runProviderAgentLoop. Only ever set alongside aiConfigOverride on
   * the takeover leg.
   */
  resumeMessages?: ChatMessage[];
  /**
   * D-005 (E5/T7): the acting tenant's request-scoped dynamic connector
   * tools. Threaded straight through to runProviderAgentLoop, spliced into
   * the tool set alongside the static registry, and NEVER registered
   * globally (cross-tenant isolation). The pipeline executor resolves these
   * per run via listConnectorToolsForTenant(tenantId).
   */
  extraTools?: Map<string, ToolDefinition>;
  /** EKP-08 w: the models the reviewers of this step signed. The loop runs on exactly these or not at all. */
  signedModels?: SignedModels;
}): Promise<AgentLoopResult> {
  if (config.signedModels && (config.aiConfigOverride || env.LLM_PROVIDER === "local")) {
    requireSignedModels(config.signedModels, config.aiConfigOverride ? { forced: true } : { localEngine: true });
  }
  if (config.rejectToolCalls && !config.aiConfigOverride) {
    throw new Error("Forbidding tool calls requires aiConfigOverride");
  }
  if (config.reasoningEffort !== undefined && !config.aiConfigOverride) {
    throw new UnsupportedReasoningEffortError("Explicit reasoning effort requires aiConfigOverride");
  }
  // EKP-03 c: a run its owner pays for never continues on a forced company link or the server's CLI.
  const memberGov = memberKeysOn() ? config.govContext : undefined;
  if (memberGov && (config.aiConfigOverride || env.LLM_PROVIDER === "local")) await refuseIfMemberBound(memberGov);

  // Forced provider config wins over everything, local-CLI mode included —
  // an override is an explicit "go to this wire" order (bench previously
  // ran tenant-less and always landed on system Anthropic while the
  // BenchRun row claimed opts.provider — D-010).
  if (config.aiConfigOverride) {
    return await runProviderAgentLoop(config, config.aiConfigOverride);
  }
  const { overrideSource: _ignored, ...loopConfig } = config;
  config = loopConfig;

  // Route to local CLI if configured
  if (env.LLM_PROVIDER === "local") {
    const gov = config.govContext;
    if (teamDispatch(config.tenantId, gov)) throw new TeamModelDenied();
    if (gov && (process.env.PROVIDER_SPEND_CAP === "true" || process.env.RUN_LOOP_BUDGET === "true")) throw new SpendBlocked("unbounded");
    if (gov?.toolGuard) throw new Error("Local CLI cannot attest individual tool completions");
    let admitted = false;
    const checkLocal = gov?.hierarchical ? async () => {
      const run = await readHierarchicalRun(gov);
      await gov.assertResumeClaim?.();
      // Local CLI has no provider transcript to freeze or resume.
      if (run.status !== "RUNNING" || run.handoff) {
        throw new HandoffInterrupt(gov.runId, run.status, run.handoff?.id ?? null, 0,
          gov.hierarchical === "manager" && !admitted);
      }
    } : undefined;
    // A step that began to act has no saved turns here to go on from, so a pause takes effect after it; a stop takes effect at once.
    const beforeLocalTool = gov && !gov.hierarchical ? async (acted: boolean) => {
      const stop = await runStop({ tenantId: gov.tenantId, runId: gov.runId, ...(gov.rerun ? { rerun: gov.rerun } : {}) });
      if (stop === "UNREADABLE") throw new ResumeClaimError(false);
      if (stop && (isFinalStop(stop) || !acted)) throw new HandoffInterrupt(gov.runId, stop, null, 0);
    } : undefined;
    await checkLocal?.();
    if (!gov) await refuseStoppedWork(config);
    logger.info("Using local Claude CLI for agent loop");
    return runLocalAgentLoop({
      systemPrompt: config.systemPrompt,
      userMessage: config.userMessage,
      toolNames: config.toolNames,
      maxTurns: config.maxTurns,
      budgetUsd: config.budgetUsd,
      tenantId: config.tenantId,
      companyId: config.companyId,
      // EKP-05: a governed run keeps its approval level (team floor included) on the local path.
      ...(gov ? { approval: { tenantId: gov.tenantId, companyId: gov.companyId, autonomy: gov.autonomy ?? "BALANCED" },
        audit: { runId: gov.runId, runStepId: gov.runStepId, recordCalls: !!gov.hierarchical, ...(gov.hierarchical === "worker" ? { delegated: true } : {}) } } : {}),
      assertResumeClaim: checkLocal ? async () => {
        await checkLocal();
        admitted = true;
      } : gov?.assertResumeClaim,
      ...(beforeLocalTool ? { beforeTool: beforeLocalTool } : {}),
      onPaid: (usd) => notifyPaidDelta(config.govContext?.onPaid, usd, { runStepId: config.govContext?.runStepId }),
      onUsage: (input, output) => notifyUsage(config.govContext, input, output),
    });
  }

  // Tenant resolution — REBUILT in T7 (closes D-009). The pre-T7 order was
  // effectively "BYOK → system → (only if no system key) trial" because
  // getTenantAIConfig returned the SYSTEM config instead of throwing, so a
  // BYOK-less FREE tenant burned the uncounted system Anthropic key and the
  // trial path was dead code. The chain builder enforces the corrected,
  // privacy-honouring order:
  //
  //   BYOK default → tenant fallbackOrder links → trial Groq (FREE,
  //   counted) → system Anthropic (opt-in allowSystemFallback only;
  //   BYOK-less PAID tenants keep the system entry — see provider-chain.ts).
  //
  // The old un-awaited `return runProviderAgentLoop(...)` inside try{} let
  // every LOOP error bypass the catch (D-009 second leg) — resolution and
  // failover now both live where the `await`s are explicit.
  if (config.tenantId) {
    const chain = await buildTenantProviderChain(config.tenantId);
    // MAL-02: the worker checked the approved limit when the job began. The providers are read anew for every loop, so the
    // check follows that read: one added meanwhile never serves a run whose approved limit does not cover it.
    if (config.govContext && runCostConsentEnabled()) {
      const lost = await costConsentRefusal(config.govContext.tenantId, config.govContext.runId);
      if (lost) throw new SpendBlocked(lost);
    }
    if (config.signedModels) requireSignedModels(config.signedModels, { chain });
    if (memberGov) {
      if (memberGov.tenantId !== config.tenantId) throw new SpendBlocked("tenant mismatch");
      const member = await memberKeyLink(memberGov, chain[0]?.config, config.model);
      // One link, no failover chain: the owner's key or nothing.
      if (member) {
        if (config.signedModels) requireSignedModels(config.signedModels, { chain, member: member.config });
        return await withMemberPayer({ runId: memberGov.runId, userId: member.userId }, () =>
          runProviderAgentLoop(config, member.config, { chain: [], source: "member-key", tenantId: config.tenantId }));
      }
    }
    if (chain.length === 0) {
      // Nothing may serve: no usable BYOK links, trial ineligible/spent,
      // system not permitted. Explicit failure — never a silent fall-through
      // to the system wallet (the D-009 bleed).
      throw new Error(
        "No AI provider configured. Please add an API key in Settings → AI Provider.",
      );
    }
    const [head, ...rest] = chain;
    if (head.source === "trial") {
      logger.info(
        { tenantId: config.tenantId },
        "Routing pipeline run through trial Groq",
      );
    }
    // buildTenantProviderChain atomically reserves hosted-trial cost budget
    // as soon as it decides trial belongs ANYWHERE in the chain — as the
    // head (the BYOK-less FREE tenant's primary path) OR further down as
    // an opt-in fallback tail for a BYOK tenant with allowSystemFallback.
    // Either way, that reservation MUST end in exactly one of settle
    // (below, only when servedBy==="trial") or refund (on throw; on any
    // other outcome) — checking the WHOLE chain, not just head, so a
    // reservation for a trial link that sat unused in `rest` (e.g. BYOK
    // served the run directly, never failing over) isn't left stranded.
    const reservedTrial = chain.some((l) => l.source === "trial");
    let result: AgentLoopResult;
    try {
      result = await runProviderAgentLoop(
        // Trial economics guard at entry (plan T4/A8) — mid-run failover to a
        // trial link is clamped inside the loop instead.
        head.source === "trial"
          ? { ...config, maxTurns: Math.min(config.maxTurns ?? TRIAL_MAX_TURNS, TRIAL_MAX_TURNS) }
          : config,
        head.config,
        { chain: rest, source: head.source, tenantId: config.tenantId },
      );
    } catch (err) {
      // refundTrialReservation never throws (self-contained non-fatal
      // handling, same contract as commitTrialRun below) — a plain await
      // is enough, no extra try/catch needed at this call site.
      if (reservedTrial) {
        await refundTrialReservation(config.tenantId);
      }
      throw err;
    }
    // Run-based trial counter: commit ONLY when the trial link actually
    // served the run to completion (a trial link that failed over mid-run
    // didn't — the slot is refunded, same contract as before).
    if (result.servedBy === "trial") {
      try {
        // totalCostUsd covers the whole run, not just the trial-served
        // turns (a mid-run failover could mix sources) — conservative by
        // construction: the hosted-trial bucket is charged at least what
        // the trial link caused, never less. Matches this counter's own
        // existing all-or-nothing granularity (servedBy is a single flag,
        // not a per-turn attribution either).
        await commitTrialRun(config.tenantId, result.totalCostUsd);
      } catch (err) {
        // A counter miss is cheaper than failing a successful run — the
        // race-window comment in trial-llm.ts already accepts ±1 accuracy.
        logger.warn(
          { tenantId: config.tenantId, err },
          "commitTrialRun failed after a successful trial-served run (non-fatal)",
        );
      }
    } else if (reservedTrial) {
      // The run succeeded but never actually spent the reservation — either
      // mid-run failover moved it to a different link, or trial sat unused
      // in the tail while a BYOK head served the whole run directly. Either
      // way no trial cost was incurred, so refund rather than leave the
      // reservation stranded (settle only fires above, when
      // servedBy==="trial"). refundTrialReservation never throws.
      await refundTrialReservation(config.tenantId);
    }
    return result;
  }

  // Founder spending policy 2026-12-20 (MAL-01): a tenant-less loop has no
  // customer key to run on, and the platform (system) key is OFF for paid
  // calls whatever the flags. Callers name a provider explicitly
  // (aiConfigOverride) or a tenant whose chain serves the loop.
  throw new SpendBlocked("platform-off");
}
