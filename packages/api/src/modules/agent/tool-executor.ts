import { questionReply } from "../approval/spoken-reply";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { isDeniedBeforeSend } from "../../lib/egress-rules";
import { effectiveAutonomy } from "../company/team-defaults";
/**
 * Tool Executor — executes tool calls with approval gates,
 * rate limiting, tenant isolation, and audit logging.
 */

import { pinN8n, REVIEW_WINDOW_MS } from "../external/n8n-approval";
import { executionControlEnabled, needsPinnedApproval, retryStopEnabled } from "../external/adapters/types";
import { allowedTarget, companyScope, controlBinding, controlInput, usesWebhook } from "../external/webhook";
import { prisma, tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { mcpRestriction, type McpRestrictions } from "./tool-policy-config";
import { openBoundedQuestion } from "./question-limit";
import { logger } from "../../lib/logger";
import { auditToolInput } from "../memory/capture-log";
import { isOwnTool, NobodyThere } from "./own-tool";
import { errorForLog } from "../../lib/error-log";
import {
  getTool,
  getToolMeta,
  isMoneyTouching,
  requiresApprovalForAutonomy,
  type ToolDefinition,
  type ToolMeta,
  type AgentAutonomyLevel,
} from "./registry";
import { notifyTenantUsers } from "../../services/push";
import { publishRunEvent } from "../../lib/runEvents";
import { runWithToolCallContext, type ToolCallContext } from "../../lib/tool-call-context";
import { NOT_APPROVAL_PENDING_CALL } from "./approval-pause";
import { checkPaidRuntimeGates } from "./paid-runtime-gates";
import { disabledFeatureForTool, isDeployMergeCall, outboundFeatureDisabledError, type ToolCallGateOpts } from "../../lib/outbound-gates";
import {
  checkPaidCallGates,
  recordSpendAdjust,
  recordSpendResult,
  reportedCostUsd,
  reserveAndConsume,
  estimateUsdToMicros,
  PAID_CALLS_PER_MINUTE,
  paidMinutePreGate,
  resolvePaidBy,
  resolvePaidMinuteLimit,
  usdToMicros,
  type PaidBy,
  type PaidSpend,
  type ReserveConsumeArgs,
  type SpendDeps,
  type SpendOutcome,
} from "../approval/paid-spend";
import { roundPaidEstimateMicros } from "./paid-tools";
import { cappedConnectorCallsEnabled, paidCallClosedByCap } from "../marketplace/connector-spend";
import {
  GrantClockUnavailable,
  computeActionHash,
  consumeGrant,
  hasGrantCandidate,
  isExactActionApprovalEnabled,
  paidStepWhere,
  waitingStamp,
  type ExactAction,
} from "../approval/exact-action";
import { approvalsWait, waitingColumns } from "../approval/wait-switch";
import { askedAgainMark, closeFallen } from "../approval/decider-right";
import { grantClock, grantClockIn } from "../approval/grant-clock";
import { currentRunOwner } from "../run/owner-context";
import { openCard, waitIn } from "../run/open-card";
import { lostRunRefusal, noteOutsideAction, ownedWrite } from "../run/run-owner";
import { runStop, type RunStop } from "../run/stopped-run";

export interface ToolExecResult {
  output: unknown;
  status: "COMPLETED" | "FAILED" | "PENDING_APPROVAL";
  durationMs: number;
  error?: string;
  approvalId?: string;
  /** BRA-227 PR-2b-1: a replay (context.replayApproved) could not spend a grant, so the action was NOT run. */
  replayRefused?: true;
  /** The grant clock failed before the claim. Keep the unspent approval available for retry. */
  grantClockUnavailable?: true;
  /** The yes of a replayed call fell and the run could not wait for a new one at that moment: nothing ran, the next replay asks. */
  notAsked?: true;
  /** Permanently unavailable on replay. The grant was never touched. */
  replayUnavailable?: true;
  /**
   * md.18 (13): the call was refused by the per-minute limit (or the limit could not be read) BEFORE any approval was spent, so
   * nothing ran and the grant is intact. The replay reports it DEFERRED ("call it again"), never "ran and failed".
   */
  rateLimited?: true;
  /**
   * BRA-227 PR-3 r2 N3: a PAID call refused BEFORE its grant was spent (run state, budget, cap, no budget share, unusable estimate):
   * it did not run and the approval is intact. The replay reports it NOT_RUN (transient), never "ran and failed".
   */
  paidRefused?: true;
  /** r3 M3: the refusal cannot change by waiting (no budget share in this context): the replay records it as final, not retryable. */
  paidRefusedPermanent?: true;
  /**
   * PR-4b (D-5): a PAID call that was sent but whose outcome is not known (timeout, dropped connection, unreadable answer). The provider may
   * have charged; the replay reports it "result unknown, do not repeat" (never "ran and failed", never "not run"); the estimate stays counted.
   */
  outcomeUnknown?: true;
  /** SW-5: the egress rules refused the call before it was sent. A spent approval stays spent; the same action may be asked for again. */
  notSent?: true;
  /** The run was not at work in the moment before the call: nothing was sent, whatever the switches say. */
  notStarted?: true;
  /** With `notStarted`: the run was stopped or waits, or could not be read (run/stopped-run.ts). The loop ends its turn with it. */
  runStop?: RunStop;
  /** RUN_TASK_EFFECTS only: the platform did not start the action. The step it belongs to must not end as COMPLETED. */
  refused?: Refusal;
  /**
   * Id of the tool_calls row THIS execution wrote (an executed call, completed or failed, and the deploy/merge refusal). The loop
   * carries it on the call so the pipeline executor does not write the same call a second time (BRA-291); the approved-call replay
   * (BRA-227 PR-2b-1) reports it for the step's usage accounting.
   */
  toolCallId?: string;
}

/**
 * SEC-BRA-06 shared guards (governed executor AND the ungoverned loops in
 * claude.ts / claude-local.ts — one definition, no copies).
 * `toolTakesCompanyId`: the tool's input schema declares a companyId.
 * `inputHasCompanyId`: the call carries a companyId key (any type); safe for
 * non-object input (string/null/array never throws).
 */
export function toolTakesCompanyId(tool: Pick<ToolDefinition, "inputSchema"> | undefined): boolean {
  const props = (tool?.inputSchema as { properties?: unknown } | undefined)?.properties;
  return !!props && typeof props === "object" && Object.prototype.hasOwnProperty.call(props, "companyId");
}

export function inputHasCompanyId(input: unknown): boolean {
  return (
    !!input &&
    typeof input === "object" &&
    !Array.isArray(input) &&
    (input as Record<string, unknown>).companyId !== undefined
  );
}

/**
 * Ungoverned callers have NO acting company to inject or compare against, so a
 * tool that takes a companyId (by schema or by input) must not run there.
 */
export function requiresGovernedTenantScope(
  tool: Pick<ToolDefinition, "inputSchema"> | undefined,
  input: unknown,
): boolean {
  return toolTakesCompanyId(tool) || inputHasCompanyId(input);
}

/**
 * If the tool input references a companyId (by ID, name or slug), validate
 * it belongs to the tenant. Returns the canonical company row or null if
 * no companyId was supplied. Throws if a companyId was supplied but does
 * NOT belong to this tenant (cross-tenant leak attempt).
 */
async function enforceTenantScopedCompany(
  input: unknown,
  tenantId: string,
): Promise<{ id: string; tenantId: string } | null> {
  if (!input || typeof input !== "object") return null;
  const raw = (input as any).companyId;
  if (!raw || typeof raw !== "string") return null;

  // Accept ID, name, or slug — but ALL must scope to this tenant.
  const candidate = await prisma.company.findFirst({
    where: {
      tenantId,
      OR: [{ id: raw }, { name: raw }, { slug: raw }],
    },
    select: { id: true, tenantId: true },
  });

  if (!candidate) {
    throw new Error(
      `Tenant isolation violation: companyId "${raw}" does not belong to tenant "${tenantId}"`,
    );
  }
  return candidate;
}

/**
 * CRIT-3 / FINDINGS H2 defense: tool inputs that reference tenant-isolated
 * rows by ID bypassed enforceTenantScopedCompany — the latter only validates
 * `companyId`. An attacker controlling agent input via prompt-injection
 * (memory poisoning, malicious blueprint clone) could call e.g.
 * crm_update_deal_stage with another tenant's dealId and the Prisma update
 * would go through.
 *
 * Each entry maps a tool-input field to a predicate that returns true iff
 * that ID traces back to the acting tenant. To keep this exhaustive (the
 * previous version silently ignored any field outside a hard-coded list, so
 * a NEW tool taking e.g. `voiceAgentId` would be unprotected), the executor
 * also FAILS CLOSED on any unrecognised `*Id` input field — see
 * `enforceTenantScopedSecondaryIds`.
 */
const SECONDARY_ID_VALIDATORS: Record<
  string,
  (id: string, tenantId: string, companyId?: string) => Promise<boolean>
> = {
  contactId: async (id, tenantId) =>
    !!(await prisma.contact.findFirst({ where: { id, company: { tenantId } }, select: { id: true } })),
  dealId: async (id, tenantId) =>
    !!(await prisma.deal.findFirst({ where: { id, company: { tenantId } }, select: { id: true } })),
  sequenceId: async (id, tenantId) =>
    !!(await prisma.outreachSequence.findFirst({ where: { id, company: { tenantId } }, select: { id: true } })),
  draftId: async (id, tenantId) =>
    !!(await prisma.draft.findFirst({ where: { id, company: { tenantId } }, select: { id: true } })),
  // VoiceAgent → companyId → company.tenantId. make_outbound_call takes a
  // voiceAgentId; it is money-touching (approval-gated) and placeOutboundCall
  // re-scopes, but validating here makes the executor the single chokepoint.
  // A run calls only with the voice agent, number and key of its own company.
  voiceAgentId: async (id, tenantId, companyId) =>
    !!(await prisma.voiceAgent.findFirst({ where: { id, company: { ...(companyId !== undefined ? { id: companyId } : {}), tenantId } }, select: { id: true } })),
  // A picture, sound or video an agent made: only of the very company that works here, never of a sister company.
  mediaId: async (id, tenantId, companyId) =>
    !!companyId && !!(await prisma.mediaAsset.findFirst({ where: { id, tenantId, companyId }, select: { id: true } })),
  // external_control acts on a tenant's connected automation — the connection
  // must belong to the acting tenant (ExternalConnection is tenant-scoped
  // directly, not via company).
  // delegate (hierarchical manager) names a worker Agent; Agent → company → tenant.
  agentId: async (id, tenantId) =>
    !!(await prisma.agent.findFirst({ where: { id, company: { tenantId } }, select: { id: true } })),
  connectionId: async (id, tenantId) =>
    !!(await prisma.externalConnection.findFirst({ where: { id, tenantId }, select: { id: true } })),
};

// `*Id`-shaped input fields that are NOT references to tenant-isolated rows
// and so must NOT trip the fail-closed guard:
//   - companyId  → validated by enforceTenantScopedCompany (runs first)
//   - voiceId    → external ElevenLabs voice identifier, not a DB row
//   - tenantId   → if present in input it is ignored; context.tenantId wins
//   - targetId   → external_control: a platform workflow/scenario id or a
//                  webhook id, NOT a Braavolabs row (the connectionId it acts
//                  through is what's tenant-validated above)
const SAFE_INPUT_ID_FIELDS = new Set(["companyId", "voiceId", "tenantId", "targetId"]);

export async function enforceTenantScopedSecondaryIds(
  input: unknown,
  tenantId: string,
  toolName: string,
  /** The company the run works for, when there is one. */
  companyId?: string,
): Promise<void> {
  if (!input || typeof input !== "object") return;
  const obj = input as Record<string, unknown>;

  for (const [key, value] of Object.entries(obj)) {
    // Only consider camelCase `…Id` fields (companyId, voiceAgentId) — not
    // "id", "uuid", "valid", etc.
    if (!/[a-z]Id$/.test(key)) continue;
    if (SAFE_INPUT_ID_FIELDS.has(key)) continue;

    const validator = SECONDARY_ID_VALIDATORS[key];
    if (!validator) {
      // FAIL CLOSED: an unrecognised id-shaped field reached a tool input.
      // Rather than silently letting it flow into a handler's `where` clause
      // (the old behaviour), refuse it. Adding a new tool with a new id field
      // now forces a deliberate choice — add a validator or mark it safe.
      throw new Error(
        `Unrecognised tenant-scoped id field "${key}" on tool "${toolName}" — refusing for tenant safety`,
      );
    }
    if (value === undefined || value === null) continue;
    // Non-string (object/array/number — e.g. a Prisma operator object) must
    // never reach a handler's `where`.
    if (typeof value !== "string") {
      throw new Error(`Tenant isolation violation: ${key} must be a string`);
    }
    if (value.length === 0) continue;
    if (!(await validator(value, tenantId, companyId))) {
      throw new Error(
        `Tenant isolation violation: ${key} "${value}" does not belong to tenant "${tenantId}"`,
      );
    }
  }
}

/** Overwrite any model-supplied tenantId with the acting tenant (meta.injectTenantId tools). */
export function withActingTenant(input: unknown, tenantId: string): Record<string, unknown> {
  const obj = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  return { ...obj, tenantId };
}

const COMPANY_SCOPED_TOOLS = new Set(["list_webhook_targets", "schedule_content"]);

/**
 * The acting tenant and, for a tool that works only on what its own company has, the acting company (AJS-12: the webhook
 * target list names only what that company may use; the time of a draft is set only on a draft of that company). The
 * model's own values are never read; without a company only tenant-wide targets are listed and no draft is changed.
 */
export function withActingScope(toolName: string, input: unknown, tenantId: string, companyId?: string | null): Record<string, unknown> {
  const scoped = withActingTenant(input, tenantId);
  return COMPANY_SCOPED_TOOLS.has(toolName) ? { ...scoped, companyId: companyId ?? null } : scoped;
}

function isTenantRowIdKey(key: string): boolean {
  return /[a-z]Id$/.test(key) && !SAFE_INPUT_ID_FIELDS.has(key);
}

/**
 * SEC-BRA-06c: shared fail-closed guard for the UNGOVERNED paths (claude.ts
 * ungoverned branch, claude-local.ts). Returns an error string, or null when
 * the call may run.
 *  - companyId tools never run ungoverned (no acting company to compare).
 *  - tools that name tenant rows by a secondary `*Id` (dealId, contactId, ...)
 *    run ONLY when the caller knows the acting tenant; every id in the input
 *    is then validated with the same logic as the governed path
 *    (enforceTenantScopedSecondaryIds, fails closed on unknown `*Id`).
 *    Without a tenantId (local CLI mode) they are refused.
 *  - tools without any tenant-scoped field (ask_user, delegate, generate_post)
 *    are untouched.
 */
export async function guardUngovernedTenantScope(
  tool: Pick<ToolDefinition, "inputSchema"> | undefined,
  input: unknown,
  toolName: string,
  tenantId?: string,
): Promise<string | null> {
  if (toolName === "list_webhook_targets" && !tenantId) return "Tenant scope required";
  if (requiresGovernedTenantScope(tool, input)) {
    return `Tool "${toolName}" requires a tenant-scoped pipeline run (companyId in input)`;
  }
  const props = (tool?.inputSchema as { properties?: unknown } | undefined)?.properties;
  const schemaKeys = props && typeof props === "object" ? Object.keys(props) : [];
  const inputKeys =
    input && typeof input === "object" && !Array.isArray(input) ? Object.keys(input as object) : [];
  const touchesTenantRows = [...schemaKeys, ...inputKeys].some(isTenantRowIdKey);
  if (!touchesTenantRows) return null;
  if (!tenantId) {
    return `Tool "${toolName}" requires a tenant-scoped pipeline run (tenant-scoped id in input)`;
  }
  try {
    await enforceTenantScopedSecondaryIds(input, tenantId, toolName);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  return null;
}

/** RUN_TASK_EFFECTS: a call was not started because its run was not at work. A run that waits, or goes on already, may ask again. */
async function runNotAtWork({ tenantId, runId }: { tenantId: string; runId?: string }): Promise<{ refused?: Refusal }> {
  if (process.env.RUN_TASK_EFFECTS !== "true") return {};
  const run = runId ? await prisma.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { status: true } }).catch(() => null) : null;
  return { refused: run && ["RUNNING", "PAUSED", "WAITING_APPROVAL"].includes(run.status) ? "later" : "refused" };
}

async function gateTransitionFailed(start: number, context: { tenantId: string; runId?: string }): Promise<ToolExecResult> {
  return {
    output: null,
    status: "FAILED",
    durationMs: Date.now() - start,
    error: "Run is no longer active; approval was not requested",
    ...await runNotAtWork(context),
  };
}

/** A stopped run starts no action, whatever the switches say. Null: this one may start. */
async function refuseStopped(context: { tenantId: string; runId?: string; rerun?: RerunStand }): Promise<ToolExecResult | null> {
  const { tenantId, runId, rerun } = context;
  const stop = runId ? await runStop({ tenantId, runId, ...(rerun ? { rerun } : {}) }) : null;
  if (!stop) return null;
  const error = stop === "UNREADABLE" ? "The run could not be read; the action was not started" : "Run stopped before dispatch; the action was not started";
  return { status: "FAILED", output: null, error, durationMs: 0, notStarted: true, runStop: stop, ...await runNotAtWork(context) };
}

/**
 * BRA-111 P3 (flag-off behaviour of a hierarchical loop). An approval-needing call from a
 * manager/worker loop is refused WITHOUT opening an approval unless EXACT_ACTION_APPROVAL is
 * on: only the exact-action grant lets a resumed loop run the approved call once; without it
 * the same call would ask again after every decision. The live (pre-BRA-111) behaviour was the
 * same refusal, so nothing is lost; with the flag on the loop pauses (P1) and resumes (P2).
 */
function refuseApprovalInHierarchical(
  context: { hierarchical?: "manager" | "worker" },
  toolName: string,
  start: number,
): ToolExecResult | null {
  if (!context.hierarchical || isExactActionApprovalEnabled()) return null;
  return {
    output: null,
    status: "FAILED",
    durationMs: Date.now() - start,
    error: `Tool "${toolName}" requires approval, which is not available in hierarchical runs`,
  };
}

/**
 * BRA-227 PR-4a (A9): the UNGOVERNED paths (claude.ts without a governance context, claude-local.ts) never run a paid tool: no
 * approval, no budget share, no per-minute counter exist there. Called AFTER the tenant-scope refusal (so that text is unchanged).
 * A tool counts as paid when it carries the paidExternalCall mark (always) or declares an estimate while EXACT_ACTION_APPROVAL is
 * on (flag off: a bare estimate changes nothing, exactly as before). Returns the refusal text, or null.
 */
export function ungovernedPaidRefusal(meta: { paidExternalCall?: boolean; estimateCostUsd?: unknown } | undefined, toolName: string): string | null {
  const paid = meta?.paidExternalCall === true || (typeof meta?.estimateCostUsd === "function" &&
    (process.env.PROVIDER_SPEND_CAP === "true" || isExactActionApprovalEnabled()));
  return paid ? `Tool "${toolName}" is a paid tool and does not run on this path (it needs a governed pipeline run with an approval and a budget share)` : null;
}

/**
 * BRA-227 PR-4a (A8): what a paid handler's RETURNED value says about the call. The handlers return `{ status: "FAILED" }` /
 * `{ status: "UNKNOWN" }` instead of throwing; anything else is a normal result. Applies only to a paid call (a reservation exists).
 */
export function paidHandlerOutcome(output: unknown): Exclude<SpendOutcome, "cancelled_in_flight"> {
  const status = output && typeof output === "object" && !Array.isArray(output) ? (output as { status?: unknown }).status : undefined;
  // r2 (R5): an integration that vanished between the gate and the handler: nothing ran, so it is a failure, never "completed"
  if (status === "FAILED" || status === "MISSING_INTEGRATION") return "failed";
  if (status === "UNKNOWN") return "unknown";
  return "completed";
}

/**
 * PR-4a (A6): the PENDING (and not yet expired) card of one action: tenant + run + the digest of tool, WHOLE input and amount.
 * ONY-07: and of one logical step, so a parallel step that asks for the same thing gets its own card and names its own agent.
 */
function pendingCardWhere(tenantId: string, runId: string, actionHash: string, steps?: readonly string[]) {
  const card = { tenantId, runId, type: "SPEND" as const, status: "PENDING" as const, actionHash };
  if (approvalsWait()) return { ...card, AND: [{ OR: [{ expiresAt: { gt: new Date() } }, { openEnded: true }] }, paidStepWhere(steps)] };
  return { ...card, expiresAt: { gt: new Date() }, ...paidStepWhere(steps) };
}

/** Rows of the same step of this run, its own row first: a retry or a takeover replaces the row, the step index stays. */
async function paidStepRows(tenantId: string, runId: string, runStepId: string): Promise<{ key: string; ids: string[] }> {
  const scope = { runId, run: { pipeline: { company: { tenantId } } } };
  const own = await prisma.runStep.findFirst({ where: { id: runStepId, ...scope }, select: { stepIndex: true } });
  if (!own) throw new Error("The step of a paid call was not found");
  const rows = await prisma.runStep.findMany({ where: { ...scope, stepIndex: own.stepIndex }, select: { id: true } });
  return { key: String(own.stepIndex), ids: [runStepId, ...rows.map((r) => r.id).filter((id) => id !== runStepId)] };
}

/**
 * BRA-227 PR-3: the database slices the paid-call code needs (the RLS-bound client and its multi-statement unit).
 * ENT-06 e: the unit is bound to the run's tenant. A queue worker runs without one, and the policies of the money tables
 * (`spend_fences`, `tenant_connector_spend`) show and take rows only of a bound tenant.
 */
function paidSpendDeps(tenantId: string): SpendDeps {
  const tx: typeof tenantTx = (fn, options) => runWithTenant(tenantId, () => tenantTx(fn, options));
  return { db: prisma as unknown as SpendDeps["db"], tx: tx as unknown as SpendDeps["tx"] };
}

type MonthOf = (tx: Prisma.TransactionClient, needMicros: number | null, reserve: boolean) => Promise<string | null>;

/** ENT-06 e: the monthly limits of this run (spend-cap/run-budget.ts), or null while RUN_BUDGET_SOURCE is off. */
async function monthCheck(tenantId: string, runId: string, spend: { committedMicros(): number }): Promise<MonthOf | null> {
  if (process.env.RUN_BUDGET_SOURCE !== "true") return null;
  const { checkMonth, monthCheckEnabled } = await import("../spend-cap/run-budget");
  if (!monthCheckEnabled()) return null;
  return async (tx, needMicros, reserve) => {
    const verdict = await checkMonth(tx, { tenantId, runId, needMicros: needMicros ?? Number.NaN, committedMicros: Math.ceil(spend.committedMicros()), reserve });
    return verdict.ok ? null : verdict.error;
  };
}

/** `chargeLater`: a connector call under the provider spend cap; the loop is charged when the call has ended (settlePaidSpend). */
type PaidReservation = { spendId: string; estimateMicros: number; done: boolean; chargeLater?: PaidSpend;
  /** Under the cap: warns when the bill above the estimate reached a limit. */
  billedOver?: (excessMicros: number) => Promise<void> };

/** More than this never goes into the cost of a run, whose column ends below 10,000 USD. The limits read the whole bill from its record. */
const LOOP_CHARGE_MAX_MICROS = 900_000_000;

/**
 * BRA-227 PR-3: close a paid call's record once the handler returned or threw. Append-only, best effort (the reserve row written
 * before the call already carries the money, and the charge is in the loop ledger): one result row, `cancelled_in_flight` when
 * the run was cancelled meanwhile (the spend is NOT handed back), and a min(actual, estimate) correction row only when the
 * handler reported a real cost. Never throws: a settle problem must not turn a finished call into a failed one.
 */
async function settlePaidSpend(
  context: { runId?: string; tenantId: string },
  reservation: PaidReservation,
  base: Exclude<SpendOutcome, "cancelled_in_flight">,
  output?: unknown,
  /** Refused before anything was sent (the egress rules, a check of the connector): nothing can be charged for it. */
  notSent = false,
): Promise<void> {
  if (reservation.done || !context.runId) return;
  reservation.done = true;
  // Under the spend cap the loop is charged here, once, with what counts: the real cost when it is on record, else the estimate.
  let counts = reservation.estimateMicros;
  try {
    const deps = paidSpendDeps(context.tenantId);
    let status: string | null = null;
    try {
      status = (await deps.db.run.findFirst({ where: { id: context.runId, pipeline: { company: { tenantId: context.tenantId } } }, select: { status: true } }))?.status ?? null;
    } catch {
      status = null;
    }
    const outcome: SpendOutcome = status === "CANCELLED" ? "cancelled_in_flight" : base;
    const reported = reservation.chargeLater ? reportedCostUsd(output) : null;
    const billedMicros = reported === null ? 0 : Math.ceil(Number((reported * 1_000_000).toPrecision(15)));
    const over = billedMicros > reservation.estimateMicros;
    if (over) counts = Math.max(reservation.estimateMicros, Math.min(billedMicros, LOOP_CHARGE_MAX_MICROS));
    await recordSpendResult(deps.db, { tenantId: context.tenantId, runId: context.runId, spendId: reservation.spendId, outcome, ...(over ? { billedMicros } : {}) });
    if (over) await reservation.billedOver?.(billedMicros - reservation.estimateMicros).catch((err: unknown) =>
      logger.error({ errInfo: errorForLog(err), runId: context.runId }, "The budget warning for a bill above its estimate could not be written"));
    // A missing status cannot rule out a cancellation. Keep the reservation in that case.
    // Under the cap a call that never left is given back whatever became of the run; without it, also when the run was cancelled before it left.
    const actual = notSent && reservation.chargeLater ? 0 : status !== null && outcome === "completed" ? reportedCostUsd(output)
      : status !== null && outcome !== "completed" && notSent ? 0 : null;
    if (actual !== null) {
      const lowered = await recordSpendAdjust(deps.db, { tenantId: context.tenantId, runId: context.runId, spendId: reservation.spendId, estimateMicros: reservation.estimateMicros, actualUsd: actual });
      if (lowered && !over) counts = Math.min(counts, usdToMicros(actual) ?? counts);
    }
  } catch (err) {
    // the shared safe reducer (no rejected values in the log); only the run id, no tenant, input or amount
    logger.error({ errInfo: errorForLog(err), runId: context.runId }, "Could not settle the paid call's spend record");
  }
  reservation.chargeLater?.settleReserved(reservation.estimateMicros, counts);
}

/**
 * Execute a tool call with governance checks.
 */
/**
 * The per-minute call limit of a tool as an error text, or null while there is room (or no limit). One definition for the
 * executor's own check and for R's pre-check (the replay checks BEFORE it spends a grant, so a full limit defers the call
 * instead of consuming the human's approval; BRA-227 PR-2b-1).
 */
export async function toolRateLimitError(toolName: string, rateLimit: number | undefined, companyId: string): Promise<string | null> {
  if (!rateLimit) return null;
  const oneMinuteAgo = new Date(Date.now() - 60_000);
  const recentCalls = await prisma.toolCall.count({
    where: {
      toolName,
      runStep: { run: { pipeline: { companyId } } },
      createdAt: { gte: oneMinuteAgo },
      // approval-pending requests are logged but never executed: they are not "calls" for the limit (see approval-pause.ts);
      // the one shared counter covers executeTool AND the replay's pre-check (#374 Codex executor.ts:584, #383 Ş3)
      // Only with EXACT_ACTION_APPROVAL on: with it off (live) the count stays exactly as it was (md.21)
      ...(isExactActionApprovalEnabled() ? NOT_APPROVAL_PENDING_CALL : {}),
    },
  });
  return recentCalls >= rateLimit ? `Rate limit exceeded: ${recentCalls}/${rateLimit} calls/min for "${toolName}"` : null;
}

// The pin describes authority, never permission to invoke. Only the grant
// consumption path below creates a one-shot, process-local dispatch permit.
type Pin = import("../marketplace/tool-authority").RunToolPin;
const dispatch = new WeakMap<object, { pin: Pin; args: unknown }>();
export function takeMcpDispatch(permit: object, args: unknown): Pin {
  const entry = dispatch.get(permit);
  dispatch.delete(permit);
  if (!entry || entry.args !== args) throw new Error("MCP dispatch unavailable");
  return entry.pin;
}

import { createHash } from "node:crypto";
import { ResumeClaimError } from "./resume-claim";
import { ToolSlot } from "./tool-slots";
import { ScopeStopError } from "../pipeline/scope-stop-guard";
import { CONNECTOR_CAP_GONE } from "../spend-cap/refusal-reason";
import { markRefusal } from "../spend-cap/refusal-mark";
import { mayHaveCalled } from "../voice/call-outcome";

import type { Refusal } from "./action-refused";
import type { RerunStand } from "../run/rerun-stand";

/** `limit`: a rerun met the limit of one tool in a row; its run is over and cannot be paused, so the step ends. */
export type ToolGuard = { agentId:string; paused:boolean; waiting?:boolean; limit?:boolean };
export async function executeTool(toolName: string, input: unknown, context: Parameters<typeof runTool>[2]): Promise<ToolExecResult> {
  const slot = new ToolSlot();
  try {
    return await runTool(toolName, input, context, slot);
  } finally {
    slot.end();
  }
}

async function runTool(
  toolName: string,
  input: unknown,
  context: {
    toolGuard?: ToolGuard;
    toolOrdinal?: string;
    claimStartedAt?: Date;
    /** A step a person asked to repeat, on a run that is over (run/rerun-stand.ts). */
    rerun?: RerunStand;
    runId?: string;
    runStepId?: string;
    companyId: string;
    tenantId: string;
    /**
     * Graduated autonomy (Feature D6) of the acting agent. Decides whether
     * NON-money tool calls pause for approval. Defaults to BALANCED — the
     * historical behaviour — when the caller omits it (bare invocations).
     */
    autonomy?: AgentAutonomyLevel;
    /**
     * D-005 (E5/T7): request-scoped dynamic connector tools. These come from
     * the acting tenant's installed connectors and are NEVER written to the
     * global tool registry — that would leak tenant-A's tools into tenant-B's
     * agent loop. The executor resolves the definition + its DERIVED meta
     * (deriveConnectorToolMeta) from this map FIRST, then falls back to the
     * global registry, so a connector tool's approval/money gate is honoured
     * exactly like a static tool's.
     */
    extraTools?: Map<string, ToolDefinition>;
    /** Only omit on legacy paths without a configured MCP policy. */
    mcpRestrictions?: McpRestrictions;
    /**
     * BRA-111: the call comes from a hierarchical-runner loop (see AgentGovContext.hierarchical).
     * Such a call requires a RUNNING run and, with EXACT_ACTION_APPROVAL
     * off, an approval-needing tool is refused instead of opening an approval nobody can resume.
     */
    hierarchical?: "manager" | "worker";
    /**
     * BRA-227 PR-2b-1 (R, EXACT_ACTION_APPROVAL on only): the EXECUTOR replays a call a human already APPROVED (the
     * approval's own recorded input). The gate may only SPEND an existing grant here: when none can be spent (expired, used,
     * changed) the call fails with a clear text and NO new approval is opened (a replay must never ask the human again behind
     * their back). Absent everywhere else.
     */
    replayApproved?: boolean;
    /**
     * BRA-227 PR-3 (EXACT_ACTION_APPROVAL on only): the loop's budget share. A paid tool (meta.estimateCostUsd) runs only
     * with it: absent = refused before the approval is spent (fail-closed). Built by the agent loop from AgentGovContext.spendBudget.
     */
    spend?: PaidSpend;
    /**
     * BRA-227 PR-4a: set to `true` ONLY by the sequential executor (its loop and its replay of an approved call). A paid tool runs
     * only with `spend` AND `sequential === true` AND not hierarchical: `spend` alone is not trusted (a future caller could build one).
     */
    sequential?: true;
    /** PR-4a (A4): the replay spends the grant of THIS approval (by id), never "the oldest eligible one". Replay only. */
    replayApprovalId?: string;
  },
  slot: ToolSlot,
): Promise<ToolExecResult> {
  const start = Date.now();
  input = controlInput(toolName, input);
  const guard = context.toolGuard;
  const {tenantId, companyId, runId, runStepId, claimStartedAt} = context;
  const event = guard && runId && runStepId && claimStartedAt && context.toolOrdinal ? {
    tenantId,companyId,runId,runStepId,claimStartedAt,...(context.rerun ? {rerun:context.rerun} : {}),agentId:guard.agentId,eventId:createHash("sha256")
      .update(JSON.stringify([runStepId,claimStartedAt,context.toolOrdinal])).digest("hex"),tool:toolName,
  } : null;
  if (guard) {
    if (!event) throw new ResumeClaimError(false);
    const {checkDispatch,toolScope} = await import("../../lib/run-loop-store");
    if (!await toolScope(tenantId,()=>checkDispatch(event)).catch(() => { throw new ResumeClaimError(false); })) {
      guard.paused = true;
      return {status:"FAILED",output:null,error:"Run stopped before dispatch; the action was not started",durationMs:0,notStarted:true,...await runNotAtWork(context)};
    }
  }
  // Request-scoped connector tools take precedence over the global registry.
  // They are per-tenant and MUST NOT be resolvable by any other request.
  const dynamicTool = context.extraTools?.get(toolName);
  const tool = dynamicTool ?? getTool(toolName);
  // BIL-02: our own request-scoped tool has no remote server and asks its owner itself, once per action.
  const connectorTool = dynamicTool !== undefined && !isOwnTool(dynamicTool);
  let meta = dynamicTool ? dynamicTool.meta : getToolMeta(toolName);

  if (!tool) {
    return {
      output: null,
      status: "FAILED",
      durationMs: Date.now() - start,
      error: `Tool "${toolName}" not found in registry`,
    };
  }

  // Only restrictive decisions. A supplied but unreadable policy must never
  // fall back to the legacy path. Re-evaluate even on an approved replay.
  let askScope: string | undefined;
  let runPin: Pin | undefined;
  let mcpGrantSpent = false;
  if (process.env.MCP_RUN_AUTHORITY === "true" && (connectorTool || toolName.startsWith("mcp_"))) {
    try {
      const { boundRunTool, recheckRunTool } = await import("../marketplace/tool-authority");
      runPin = dynamicTool && boundRunTool(dynamicTool);
      if (!runPin || runPin.toolName !== toolName || runPin.tenantId !== context.tenantId ||
          runPin.companyId !== context.companyId || runPin.runId !== context.runId ||
          runPin.runStepId !== context.runStepId || "mcpRestrictions" in context) {
        throw new Error("Missing matching run authority");
      }
      await recheckRunTool(runPin);
      input = structuredClone(input);
      context = { ...context, mcpRestrictions: {
        agentId: runPin.agentId, installationId: runPin.installationId,
        authorizationRevision: runPin.authorizationRevision, baseline: "require-approval", runnable: [toolName],
        policy: { version: 1, tenantId: context.tenantId, agentId: runPin.agentId, rules: [] },
      } };
    } catch (err) {
      const { refusalText } = await import("../marketplace/withheld-tools");
      return {
        output: null, status: "FAILED", durationMs: Date.now() - start, error: await refusalText(err, context.runId, context.tenantId),
        ...(context.replayApproved ? { replayRefused: true as const } : {}),
      };
    }
  }
  if ("mcpRestrictions" in context && (connectorTool || toolName.startsWith("mcp_"))) {
    const decision = mcpRestriction(context.mcpRestrictions, context.tenantId, toolName, context.extraTools);
    const replay = context.replayApproved === true;
    const invalidReplay = (context.replayApproved !== undefined && typeof context.replayApproved !== "boolean") ||
      (replay && (typeof context.replayApprovalId !== "string" || !context.replayApprovalId.trim()));
    // ENT-06 b: a priced connector tool asks like any other one, on the governed paid path below (exact approval, budget
    // share, sequential step). Without that path, or with MCP_SPEND_PARITY off, an estimate still cannot ask.
    const pricedAsk = process.env.MCP_SPEND_PARITY === "true" && !paidCallClosedByCap(meta) &&
      !!dynamicTool && typeof meta?.estimateCostUsd === "function" && !!context.spend;
    const cannotAsk = decision === "require-approval" && (
      !isExactActionApprovalEnabled() || !context.runId || !context.runStepId || !context.companyId ||
      context.sequential !== true || context.hierarchical || meta?.interrupt || meta?.externalControl ||
      meta?.paidExternalCall || (meta?.estimateCostUsd && !pricedAsk)
    );
    if (decision === "deny" || invalidReplay || cannotAsk) {
      return {
        output: null, status: "FAILED", durationMs: Date.now() - start,
        error: "MCP policy denied this call or single-use approval is unavailable",
        ...(replay ? { replayRefused: true as const } : {}),
      };
    }
    if (decision === "require-approval") {
      // Separate hash domain from legacy grants, including other agents in
      // the same run. Keep the actual handler input and card type unchanged.
      const { agentId, installationId, authorizationRevision } = context.mcpRestrictions!;
      askScope = JSON.stringify([
        "mcp-ask.v1", agentId, context.companyId, context.runStepId, installationId,
        authorizationRevision, dynamicTool?.remote?.connectorSlug, dynamicTool?.remote?.name,
      ]);
    }
  }

  // BRA-111 / BRA-214(a): a paid outside call (meta.paidExternalCall) is refused in EVERY loop, whatever the flags:
  // hierarchical (live v0.2.7 refused these for workers) and, since BRA-214(a), SEQUENTIAL too. The governed path would
  // otherwise run them without approval, budget or rate limit, and an approval cannot carry them yet: a sequential step
  // that is waiting for approval is written COMPLETED and skipped on resume (BRA-226), so an approved paid call would
  // never run. One rule, one place; BRA-214(b) (approval grant + budget share + rate limit) lifts it per tool.
  // Read from the tool's own meta.
  // PR-4b (B3, condition 27): the refusal lifts ONLY when all five hold: the tool declares an estimate · the exact-action flag is on · not a
  // hierarchical loop · the sequential executor marked the context · a budget share exists. The `typeof` test comes first (the pattern of
  // `paidTool` below). Any other case keeps the refusal below, text for text.
  const paidRefusalLifted =
    typeof meta?.estimateCostUsd === "function" &&
    isExactActionApprovalEnabled() &&
    !context.hierarchical &&
    context.sequential === true &&
    !!context.spend;
  // An estimate and an approval cannot enforce a provider-side maximum. Priced connectors pass with CAPPED_CONNECTOR_CALLS: their
  // estimate is reserved against every limit of the cap, and the card says that the outside service may bill more.
  if (paidCallClosedByCap(meta) || (meta?.paidExternalCall && !paidRefusalLifted)) {
    return {
      output: null,
      status: "FAILED",
      durationMs: Date.now() - start,
      error: context.hierarchical
        ? `Tool "${toolName}" is not available in hierarchical runs`
        : `Tool "${toolName}" is not available yet: paid outside calls need an approval grant that is not enabled`,
      // r2 (R4): an approved call replayed after the flag closed was refused BEFORE its grant was spent: "not run (temporary)", never "ran and failed"
      ...(context.replayApproved ? { paidRefused: true as const } : {}),
    };
  }

  // BRA-111: a queued tool must not start after a pause, manual stop or approval wait.
  // A missing tenant-scoped row or an unreadable status cannot authorize a call.
  if (context.hierarchical) {
    const run = context.runId
      ? await prisma.run
          .findFirst({ where: { id: context.runId, pipeline: { company: { tenantId: context.tenantId } } }, select: { status: true } })
          .catch(() => null)
      : null;
    if (run?.status !== "RUNNING") {
      const reason = !run?.status
        ? "the run status could not be read"
        : run.status === "WAITING_APPROVAL" ? "the run is waiting for an approval" : "the run is not running";
      return {
        output: null,
        status: "FAILED",
        durationMs: Date.now() - start,
        error: `Deferred: ${reason}; "${toolName}" was not started`,
        notStarted: true,
        // The loop must not end as done with this turn, also when it was its last one.
        runStop: !run?.status ? "UNREADABLE" : run.status === "CANCELLED" || run.status === "FAILED" ? run.status : "PAUSED",
        ...(process.env.RUN_TASK_EFFECTS === "true" ? { refused: "later" as const } : {}),
      };
    }
  }

  // B-06: outbound-contact tools (outreach enrollment, voice dialing) are
  // refused while their feature flag is off — before any approval row is
  // created, so nothing approvable reaches the approvals queue.
  // BRA-P1-03c: this single choke point also refuses deploy / merge style
  // tools (static or connector) until the founder-approved flag is on.
  // Classification uses the tool's own name + untruncated description, never
  // the connector-name prefix.
  const remote = dynamicTool?.remote;
  const gateOpts: ToolCallGateOpts = dynamicTool
    ? remote
      ? {
          dynamic: true,
          remoteName: remote.name,
          remoteDescription: remote.description,
          connectorSlug: remote.connectorSlug,
          connectorName: remote.connectorName,
          declaredCapability: remote.declaredCapability,
        }
      : { dynamic: true, remoteDescription: dynamicTool.description }
    : {};
  // Classified ONCE; the gate and the forced-approval meta below share it.
  const isDeployMerge = isDeployMergeCall(toolName, gateOpts);
  const disabledFeature = disabledFeatureForTool(toolName, { ...gateOpts, deployMerge: isDeployMerge });
  // Founder-approval requirement: a deploy/merge tool needs a human approval
  // row even when the flag is ON and the agent is AUTONOMOUS. moneyTouching
  // defaults to false so the approval row does not look like a SPEND.
  if (isDeployMerge) {
    meta = {
      ...(meta ?? {}),
      riskLevel: "high",
      requiresApproval: true,
      alwaysRequiresApproval: true,
      moneyTouching: meta?.moneyTouching ?? false,
    };
  }
  const unavailable = dynamicTool ? undefined : tool.unavailableReason;
  if (disabledFeature || unavailable) {
    const disabled = disabledFeature
      ? outboundFeatureDisabledError(disabledFeature)
      : { code: "TOOL_UNAVAILABLE", message: unavailable };
    let refusalRowId: string | undefined;
    if ((disabledFeature === "deploy_merge" || unavailable) && context.runStepId) {
      // Refusal row for audit; no input/output (never log args or tokens).
      try {
        const row = await prisma.toolCall.create({
          data: {
            runStepId: context.runStepId,
            toolName,
            input: {} as any,
            output: {} as any,
            status: "FAILED",
            durationMs: Date.now() - start,
            error: disabled.code,
          },
        });
        refusalRowId = row?.id;
      } catch (logErr) {
        logger.warn({ toolName }, "Could not record refused tool call");
      }
    }
    return {
      output: null,
      status: "FAILED",
      durationMs: Date.now() - start,
      error: `${disabled.code}: ${disabled.message}`,
      ...(context.replayApproved && unavailable && !disabledFeature ? { replayUnavailable: true as const } : {}),
      ...(refusalRowId ? { toolCallId: refusalRowId } : {}),
    };
  }

  // --- Tenant isolation: if input carries a companyId, it MUST belong to
  //     this tenant. Rewrite input with canonical company id so downstream
  //     handlers can't be fooled by name/slug collisions across tenants.
  //     Also validate any second-class IDs (contactId, dealId, sequenceId,
  //     draftId) — see CRIT-3 in the security audit.
  let scopedInput = input;
  try {
    // SEC-BRA-06: a static tool that takes a companyId must run against the
    // ACTING company only. The model's value is never trusted: absent →
    // injected; non-string (object/array/null — Prisma operator objects) or a
    // different company → refused. Connector tools are excluded: their args
    // belong to the remote server, not to our Prisma queries.
    const takesCompanyId = !dynamicTool && toolTakesCompanyId(tool);
    const inputObj = input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
    const hasCompanyKey = inputHasCompanyId(input);
    if (!dynamicTool && (takesCompanyId || hasCompanyKey)) {
      if (hasCompanyKey) {
        const v = inputObj?.companyId;
        // non-string (object/array/null) or empty/blank: never reaches a Prisma where
        if (typeof v !== "string" || v.trim() === "") {
          throw new Error("Tenant isolation violation: companyId is invalid");
        }
      } else if (takesCompanyId) {
        scopedInput = { ...(inputObj ?? {}), companyId: context.companyId };
      }
    }
    const scoped = await enforceTenantScopedCompany(scopedInput, context.tenantId);
    if (scoped && !dynamicTool && scoped.id !== context.companyId) {
      throw new Error("Tenant isolation violation: companyId is not the acting company");
    }
    if (scoped && scopedInput && typeof scopedInput === "object") {
      scopedInput = { ...(scopedInput as Record<string, unknown>), companyId: scoped.id };
    }
    // Cross-ID tenant scoping. Any tool input field that names a row in a
    // tenant-isolated table must trace back to this tenant. Otherwise an
    // agent prompt-injection can mutate a victim tenant's CRM/draft/seq.
    // Fails closed on unrecognised `*Id` fields (FINDINGS H2).
    await enforceTenantScopedSecondaryIds(scopedInput, context.tenantId, toolName, context.companyId);
    if (!dynamicTool && tool.meta?.injectTenantId) scopedInput = withActingScope(toolName, scopedInput, context.tenantId, context.companyId);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    logger.warn({ toolName, tenantId: context.tenantId, error: tool.meta?.externalControl ? "Invalid control input" : error }, "Tool tenant isolation blocked");
    return {
      output: null,
      status: "FAILED",
      durationMs: Date.now() - start,
      error: "Access denied: referenced record is not in your workspace",
    };
  }

  // Before any card is opened and any approval or money is used. The tool journal has asked already; the loop of a manager or a
  // worker needed a RUNNING run above.
  if (!guard && !context.hierarchical) {
    const stopped = await refuseStopped(context);
    // A paid call says that its approval is intact, as at its own gates below.
    if (stopped) return { ...stopped, ...(typeof meta?.estimateCostUsd === "function" && isExactActionApprovalEnabled() ? { paidRefused: true as const } : {}) };
  }

  // --- Human-in-the-loop interrupt gate (ask_user) ---
  // The agent is asking the operator a question. Mirror the spend gate:
  // create an INPUT approval, drive the run to WAITING_APPROVAL, push, and
  // return PENDING_APPROVAL so the runner exits cleanly. The operator's
  // answer (POST /approvals/:id/decide with a note) becomes a
  // SteeringMessage(INPUT) the agent loop injects on resume.
  if (meta?.interrupt === "INPUT") {
    if (!context.runId) {
      return {
        output: null,
        status: "FAILED",
        durationMs: Date.now() - start,
        error: `Tool "${toolName}" requires a run context`,
      };
    }
    const refusedInput = refuseApprovalInHierarchical(context, toolName, start);
    if (refusedInput) return refusedInput;
    const question =
      typeof (scopedInput as any)?.question === "string"
        ? (scopedInput as any).question
        : "The agent requested input.";

    let approval: { id: string } | null;
    if (process.env.AGENT_QUESTION_LIMIT === "true") {
      const gate = await openBoundedQuestion(context, toolName, question);
      if (gate === "limit") {
        return { output: null, status: "FAILED", durationMs: Date.now() - start,
          error: "Agent question limit reached for this run. Do not ask again." };
      }
      if (!gate) return gateTransitionFailed(start, context);
      approval = gate;
    } else {
      const { runId } = context;
      approval = await openCard(runId, context.tenantId, (tx) => tx.approval.create({
        data: {
          runId,
          // SEC-BRA-05: owner written directly (not only via exact-action stamp).
          tenantId: context.tenantId,
          ...waitingColumns(),
          type: "INPUT",
          description: question.slice(0, 2000),
          metadata: { toolName, question } as any,
          status: "PENDING",
        },
      }));
      if (!approval) return gateTransitionFailed(start, context);

      await prisma.activityLog.create({
        data: {
          tenantId: context.tenantId,
          actor: "system",
          action: "input.requested",
          resource: "run",
          resourceId: context.runId,
          details: { approvalId: approval.id, question: question.slice(0, 500) } as any,
        },
      });
    }

    await publishRunEvent(context.runId, {
      type: "INPUT_REQUESTED",
      interruptId: approval.id,
      stepId: context.runStepId,
      question: question.slice(0, 500),
    });

    // Route the tap to the run detail (where the answer form lives), not the
    // approvals tab — but keep the "approval" category so it respects the
    // default-ON approvals notification preference.
    const reply = await questionReply(context.tenantId, context.runId, question, approval.id).catch(() => undefined);
    notifyTenantUsers(context.tenantId, "approval", {
      title: "Agent needs your input",
      body: question.slice(0, 120),
      localized: { title: "push.agentInputTitle" },
      data: { kind: "run", id: context.runId },
    }, ...(reply ? [reply] : [])).catch(() => {});

    logger.info({ toolName, approvalId: approval.id }, "Agent asked for human input — paused");
    return {
      output: null,
      status: "PENDING_APPROVAL",
      durationMs: Date.now() - start,
      approvalId: approval.id,
    };
  }

  // --- External-automation control gate (the #4 moat) ---
  // The agent wants to act on a CONNECTED automation. Never execute inline:
  // open an EXTERNAL_CONTROL approval carrying the intent, pause the run, and
  // let a human approve (dashboard or phone — the same queue the app renders).
  // The decide handler runs the real action and resumes the agent with the
  // result as a SteeringMessage. Intercepts BEFORE the spend gate.
  if (meta?.externalControl) {
    if (!context.runId) {
      return {
        output: null,
        status: "FAILED",
        durationMs: Date.now() - start,
        error: `Tool "${toolName}" requires a run context`,
      };
    }
    const refusedControl = refuseApprovalInHierarchical(context, toolName, start);
    if (refusedControl) return refusedControl;
    const ci = (scopedInput ?? {}) as Record<string, unknown>;
    const connectionId = typeof ci.connectionId === "string" ? ci.connectionId : "";
    const action = typeof ci.action === "string" ? ci.action.toUpperCase() : "";
    const targetId = typeof ci.targetId === "string" ? ci.targetId : "";
    // OTO-03: RETRY and STOP (one execution) exist only while EXTERNAL_RETRY_STOP is ON.
    const actions = retryStopEnabled() ? ["TRIGGER", "PAUSE", "RESUME", "RETRY", "STOP"] : ["TRIGGER", "PAUSE", "RESUME"];
    if (!connectionId || !actions.includes(action) || !targetId) {
      return {
        output: null,
        status: "FAILED",
        durationMs: Date.now() - start,
        error: `external_control needs connectionId, action (${actions.join("|")}) and targetId`,
      };
    }
    // connectionId was already tenant-validated by the secondary-id guard; load
    // platform + label for a human-readable approval card. AJS-12: the same
    // tenant-or-acting-company scope the decision enforces, so an agent never
    // opens an approval for another company's automation.
    const conn = await prisma.externalConnection.findFirst({
      // Without an acting company only tenant-wide connections qualify (Prisma drops an undefined filter).
      where: { id: connectionId, tenantId: context.tenantId, OR: companyScope(context.companyId) },
      select: { id: true, tenantId: true, platform: true, label: true, enabled: true, encryptedCredentials: true, companyId: true, updatedAt: true, baseUrl: true, configVersion: true },
    });
    if (!conn) {
      return {
        output: null,
        status: "FAILED",
        durationMs: Date.now() - start,
        error: "Connection not found in your workspace",
      };
    }
    if (!allowedTarget(conn, action, targetId)) {
      return { output: null, status: "FAILED", durationMs: Date.now() - start, error: "Invalid control target" };
    }
    const execution = action === "RETRY" || action === "STOP";
    if (execution && !executionControlEnabled(conn.platform)) {
      return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `${conn.platform} does not support ${action}` };
    }
    const approvalId = randomUUID();
    // ENT-10, OTO-03: n8n always; Make's pause, resume, retry and stop with MAKE_RUN_AUTHORITY ON.
    const pinned = needsPinnedApproval(conn.platform, action);
    const n8n = pinned ? await pinN8n(conn, {
      tenantId: context.tenantId, companyId: context.companyId ?? "", runId: context.runId,
      approvalId, runStepId: context.runStepId ?? "", connectionId, action, targetId,
    }) : null;
    if (pinned && !n8n) {
      return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `No current ${conn.platform === "MAKE" ? "Make" : "n8n"} run authority` };
    }
    const description = n8n ? `${action} ${conn.platform} · ${connectionId} · ${targetId} · ${context.runId}` : usesWebhook(conn.platform)
      ? `${action} ${conn.platform} webhook ${targetId}`
      : `${action} ${conn.platform} automation "${conn.label}"`;
    const { runId } = context;
    // OTO-02: the n8n window starts and ends on the database clock. A card without an end carries the time of asking from
    // the same clock: parallel approvals of one run are told apart by it.
    const asked = n8n ? await grantClock() : null;
    const pinnedTime = !asked ? {} : approvalsWait() ? { createdAt: asked } : { expiresAt: new Date(asked.getTime() + REVIEW_WINDOW_MS) };
    const approval = await openCard(runId, context.tenantId, (tx) => tx.approval.create({
      data: {
        runId,
        tenantId: context.tenantId, // SEC-BRA-05
        ...waitingColumns(),
        ...(asked ? { id: approvalId, ...pinnedTime } : {}),
        type: "EXTERNAL_CONTROL",
        description: description.slice(0, 2000),
        // BRA-UX-API-01c: riskLevel registry meta'sından; TRIGGER geri alınamaz, PAUSE/RESUME birbirinin tersi.
        // AJS-12: binding is a digest of the connection the target was verified on (never the credential).
        metadata: { toolName, ...(n8n ? { n8n } : {}), connectionId, action, targetId, binding: controlBinding(conn), riskLevel: meta.riskLevel, // Starting a Make scenario with a schedule also runs it once (Make API docs): that run cannot be taken back.
          reversible: action === "PAUSE" || (action === "RESUME" && !(n8n && conn.platform === "MAKE")),
          // OTO-03: STOP ends an in-flight execution; its decision needs a written reason.
          ...(action === "STOP" ? { destructive: true } : {}),
          // EKP-08: whose result this is, when a step signed by its reviewers is at work (run/steering.ts).
          ...(process.env.ORDERED_REVIEW_GATE === "true" && context.runStepId ? { runStepId: context.runStepId } : {}) } as any,
        status: "PENDING",
      },
    }));
    if (!approval) return gateTransitionFailed(start, context);

    await prisma.activityLog.create({
      data: {
        tenantId: context.tenantId,
        actor: "system",
        action: "external_control.requested",
        resource: "approval",
        resourceId: approval.id,
        details: { connectionId, action, targetId, platform: conn.platform } as any,
      },
    });

    await publishRunEvent(context.runId, {
      type: "INPUT_REQUESTED",
      interruptId: approval.id,
      stepId: context.runStepId,
      question: description.slice(0, 500),
    });

    notifyTenantUsers(context.tenantId, "approval", {
      title: "Automation control needs approval",
      body: description.slice(0, 120),
      localized: { title: "push.automationApprovalTitle" },
      data: { kind: "approval", id: approval.id, toolName },
    }).catch(() => {});

    logger.info(
      { toolName, approvalId: approval.id, action },
      "Agent requested external control — paused for approval",
    );
    return {
      output: null,
      status: "PENDING_APPROVAL",
      durationMs: Date.now() - start,
      approvalId: approval.id,
    };
  }

  // --- Approval gate (graduated autonomy, Feature D6) ---
  // CLAUDE.md rule #3: any money-touching action ALWAYS passes through the
  // approvals table — inviolable, regardless of autonomy. For non-money tools
  // the acting agent's autonomy level decides whether to pause:
  //   SUPERVISED → pause on every side-effecting tool
  //   BALANCED   → pause on spend + risky tools (historical default)
  //   AUTONOMOUS → never pause for routine tools (only money + risk-stops gate)
  // BALANCED is the safe default when no autonomy is threaded (bare calls).
  let autonomy: AgentAutonomyLevel;
  try {
    autonomy = context.autonomy ?? "BALANCED";
    if (!askScope && !context.replayApproved && !requiresApprovalForAutonomy(meta, autonomy) && requiresApprovalForAutonomy(meta, "SUPERVISED")) {
      autonomy = await effectiveAutonomy(tenantId, companyId, autonomy);
    }
  } catch {
    return { output: null, status: "FAILED", durationMs: Date.now() - start, error: "Team approval policy unavailable" };
  }
  // A replay of an APPROVED call always passes this gate: the agent's autonomy may have changed since the call paused
  // (SUPERVISED -> AUTONOMOUS), but the grant (tenant + run + hash, expiry, single use) is spent regardless (Codex #383 P2).
  // set once the limit was checked ahead of the grant spend (flag ON approval path): the check below is then not repeated
  let rateLimitChecked = false;
  // BRA-227 PR-3: a PAID tool (declares meta.estimateCostUsd) under EXACT_ACTION_APPROVAL always takes the grant path below, with
  // budget share, spend record and run-time gates. The `typeof` test comes first: a tool without an estimate (every tool today)
  // never reads the flag here, and with the flag off none of the paid code runs (P1).
  const paidTool = typeof meta?.estimateCostUsd === "function" && isExactActionApprovalEnabled();
  const protectEffects = process.env.RUN_TASK_EFFECTS === "true" && !!runId;
  let paidEffect: { tenantId: string; runId: string; effectKey: string } | undefined;
  let paidReservation: PaidReservation | null = null;
  const underCap = paidTool && !!meta?.connector && cappedConnectorCallsEnabled();
  // PR-4a: set when the reservation transaction committed (grant spent + spend row written); charged into the loop right after
  let paidReserved: { spendId: string; estimateMicros: number } | null = null;
  // PR-4b (B6): who pays, from the tool's meta (set inside the paid branch before the reservation)
  let paidByValue: PaidBy = "platform";
  if (askScope || requiresApprovalForAutonomy(meta, autonomy) || context.replayApproved || paidTool) {
    const refusedGate = refuseApprovalInHierarchical(context, toolName, start);
    if (refusedGate) return refusedGate;
    if (paidTool && context.hierarchical) {
      // with the flag on refuseApprovalInHierarchical lets gated calls through; paid calls in hierarchical runs stay refused
      // (BRA-111 workers/managers: a separate ticket)
      return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `Tool "${toolName}" is not available in hierarchical runs` };
    }
    // Nobody is asked about a call that its tool cannot carry out. An approved call goes to its handler, which settles what was reserved.
    if (!dynamicTool && !context.replayApproved && tool.refuseBeforeCard && context.companyId) {
      const reason = await tool.refuseBeforeCard(scopedInput, { tenantId: context.tenantId, companyId: context.companyId })
        .catch(() => "it could not be checked whether this can be done");
      if (reason) return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `Tool "${toolName}": ${reason}` };
    }
    if (!context.runId) {
      logger.error({ toolName }, "Approval required but no runId in context — blocking");
      return {
        output: null,
        status: "FAILED",
        durationMs: Date.now() - start,
        error: `Tool "${toolName}" requires approval but executor has no run context`,
      };
    }
    // Surface the cost field on Approval.amountUsd so the human approver
    // sees the figure they're greenlighting in the standard list view —
    // burying it in metadata.input.budgetUsd meant operators routinely
    // approved without seeing the dollar amount. Each approval-requiring
    // tool declares its cost field via meta.costField (defaults to
    // "budgetUsd" for the historical ad_spend contract).
    const costField = (meta as any)?.costField ?? "budgetUsd";
    const rawAmount = (scopedInput as any)?.[costField];
    let amountUsd =
      typeof rawAmount === "number" && Number.isFinite(rawAmount) && rawAmount >= 0
        ? rawAmount
        : null;
    // PR-3: for a paid tool the amount IS the tool's own estimate (shown on the card, bound into the action hash). An unusable
    // estimate leaves null here; the gates below refuse it.
    let paidEstimateMicros: number | null = null;
    // ENT-06 e: a connector's estimate is what is left of its spend cap NOW, on a replay too.
    if (paidTool && meta?.connector) {
      const refused = await meta.connector.refresh().catch(() => "what is left of this connector's spend cap could not be read; the action was not run");
      if (refused) return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `Tool "${toolName}": ${refused}`, paidRefused: true };
    }
    if (paidTool) {
      try {
        const rawEstimate = meta!.estimateCostUsd!(scopedInput);
        // an estimate is an upper bound: it always rounds UP to whole micro-dollars (a positive sub-micro estimate is never free)
        paidEstimateMicros = estimateUsdToMicros(rawEstimate);
        // PR-4b: an estimate of ZERO is unusable too (a paid call is never free of cost): refused like a throw / NaN / negative
        if (paidEstimateMicros !== null && paidEstimateMicros <= 0) paidEstimateMicros = null;
        // r2 (R2): ONE number for card, action digest and reserve: whole cents, rounded UP (never below the raw estimate)
        else if (paidEstimateMicros !== null) paidEstimateMicros = roundPaidEstimateMicros(paidEstimateMicros);
      } catch {
        paidEstimateMicros = null;
      }
      if (paidEstimateMicros !== null) amountUsd = paidEstimateMicros / 1_000_000;
    }

    // Honest description: money approvals say "spend"; autonomy-driven pauses on
    // non-money tools say "action" so the operator isn't misled into reading a
    // $0 spend. amountUsd stays null for non-money pauses (the UI hides it).
    const money = isMoneyTouching(meta);
    const description = money
      ? `Approval required for tool: ${toolName}`
      : `Action needs your approval: ${toolName}`;

    // Exact-action approval (BRA-P0-05, ADR-0002; EXACT_ACTION_APPROVAL, default
    // OFF). When on, an APPROVED approval is a single-use grant bound to this
    // tenant + run + the canonical action (tool, input, amount): the call runs
    // only if it can atomically spend such a grant, otherwise a new PENDING
    // approval is stamped with nonce + action hash + expiry. A changed input
    // hashes differently, so an old approval cannot authorise it.
    let exactStamp: ReturnType<typeof waitingStamp> | undefined;
    let grantConsumed = false;
    /** The yes of a person who may no longer give it: not used, closed with the card that asks again (approval/decider-right.ts). */
    let fallen: string[] = [];
    let monthOf: MonthOf | null = null;
    let ceiling: ReserveConsumeArgs["ceiling"];
    let billedOver: PaidReservation["billedOver"];
    // ONY-07: the logical step of a paid call the model makes (a replay names its own approval instead)
    let paidStep: { key: string; ids: string[] } | undefined;
    let twinDigest: string | undefined;
    if (isExactActionApprovalEnabled()) {
      // BRA-227 PR-3 run-time gates (paid tools only), immediately before the grant is spent and before any card: (i) the run is
      // exactly RUNNING, (ii) estimate <= remaining budget, (iii) fewer than MAX_PAID_CALLS_PER_RUN paid calls so far. All
      // fail-closed; a refusal spends no grant and opens no card (a call that cannot be afforded is never shown to the human).
      if (paidTool) {
        if (!context.spend) {
          return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `Tool "${toolName}" has no budget share in this context; the action was not run`, paidRefused: true, paidRefusedPermanent: true };
        }
        // PR-4a (A5): `spend` alone is not enough. Only the sequential executor (its loop and its replay) marks `sequential: true`.
        if (context.sequential !== true) {
          return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `Tool "${toolName}" is not available in this context (paid calls run only in a sequential pipeline step); the action was not run`, paidRefused: true, paidRefusedPermanent: true };
        }
        // PR-4a (A6): the same action (tenant, run, whole-input digest) already has a PENDING card → no second card, that one is
        // returned and the run pauses on it. An unusable estimate skips this (the gates below refuse it); a replay never asks.
        if (paidEstimateMicros !== null && !context.replayApproved) {
          let digest: string;
          try {
            digest = computeActionHash({ tenantId: context.tenantId, runId: context.runId, type: askScope ?? "SPEND", toolName, input: scopedInput, amountUsd });
          } catch (err) {
            // un-hashable input: never run it unbound; no card, no run
            logger.error({ toolName, err }, "Paid call: the input cannot be hashed — blocking");
            return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `Tool "${toolName}" input cannot be bound to an approval` };
          }
          let existing: { id: string } | null;
          try {
            if (context.runStepId) paidStep = await paidStepRows(context.tenantId, context.runId, context.runStepId);
            existing = await prisma.approval.findFirst({ where: pendingCardWhere(context.tenantId, context.runId, digest, paidStep?.ids), select: { id: true } });
          } catch (err) {
            // PR-4b (B7): a database error is not an input problem: temporary refusal ("not run"), the same call can be made again
            logger.error({ toolName, err: errorForLog(err) }, "Paid call: the pending-card lookup failed — not run");
            return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `Tool "${toolName}": the approval could not be checked right now; the action was not run`, paidRefused: true };
          }
          if (existing) return { output: null, status: "PENDING_APPROVAL", durationMs: Date.now() - start, approvalId: existing.id };
          if (paidStep) twinDigest = digest;
        }
        // PR-4b (B6): who pays comes from the tool's own meta; an unknown value refuses for good (it cannot change by waiting)
        const payer = resolvePaidBy(meta);
        if (payer === null) {
          return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `Tool "${toolName}" does not say who pays for it; the action was not run`, paidRefused: true, paidRefusedPermanent: true };
        }
        paidByValue = payer;
        // PR-4b (B5): plan tier, sandbox subscription, provider key. Before any card AND before an approved call is replayed (a plan that
        // dropped after the approval must not run it). Temporary refusal: no card, no grant spent. The four real tools (paidExternalCall) and priced connector tools.
        if (meta?.paidExternalCall || meta?.connector) {
          const rt = await checkPaidRuntimeGates(toolName, { tenantId: context.tenantId, companyId: context.companyId }, { ownCredential: !!meta.connector });
          if (!rt.ok) {
            logger.warn({ toolName, runId: context.runId, gate: rt.gate }, "Paid call refused by a run-time gate");
            return { output: null, status: "FAILED", durationMs: Date.now() - start, error: rt.error, paidRefused: true };
          }
        }
        const gateArgs = { tenantId: context.tenantId, runId: context.runId, estimateMicros: paidEstimateMicros, spend: context.spend };
        let gates = await checkPaidCallGates(paidSpendDeps(context.tenantId), gateArgs);
        // ONY-07: a parallel step asked for the same action a moment ago and the run waits for that card. This step still opens its
        // own card (it used to share that one); nothing runs on it before the run is RUNNING again.
        if (!gates.ok && gates.gate === "run_state" && twinDigest &&
            await prisma.approval.findFirst({ where: pendingCardWhere(context.tenantId, context.runId, twinDigest), select: { id: true } }).catch(() => null)) {
          gates = await checkPaidCallGates(paidSpendDeps(context.tenantId), { ...gateArgs, waitingOk: true });
        }
        if (!gates.ok) {
          logger.warn({ toolName, runId: context.runId, gate: gates.gate }, "Paid call refused by a run-time gate");
          return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `Tool "${toolName}": ${gates.error}`, paidRefused: true, ...(gates.gate === "run_state" ? await runNotAtWork(context) : {}) };
        }
        // ENT-06 e: the monthly limits as they are now, so that no card asks for a call they refuse; the binding check is in the reservation.
        // Under the spend cap the same two places ask every limit of the cap (lib/connector-ceiling.ts).
        const room = underCap ? await import("../../lib/connector-ceiling") : null;
        if (room) {
          if (!context.runStepId) return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `Tool "${toolName}" has no budget share in this context; the action was not run`, paidRefused: true, paidRefusedPermanent: true };
          const at = { tenantId: context.tenantId, companyId: context.companyId, runId: context.runId, runStepId: context.runStepId, ...(context.rerun ? { rerun: context.rerun } : {}) };
          let found: Extract<Awaited<ReturnType<typeof room.connectorRoom>>, { ok: true }> | undefined;
          monthOf = async (tx, needMicros, reserve) => {
            const verdict = await room.connectorRoom(tx, at, needMicros, { reserve, waiting: !reserve && !!twinDigest });
            found = verdict.ok ? verdict : undefined;
            return verdict.ok ? null : verdict.error;
          };
          billedOver = excess => runWithTenant(context.tenantId, () => tenantTx(tx => room.connectorBilledOver(tx, at, paidReservation!.spendId, excess)));
          ceiling = { periodStart: () => found?.start, scope: () => found?.ids, reserved: (tx, spendId) => room.connectorReserved(tx as never, at, found!, spendId, paidEstimateMicros!) };
        } else monthOf = await monthCheck(context.tenantId, context.runId, context.spend);
        if (monthOf) {
          const month = await runWithTenant(context.tenantId, () => tenantTx(tx => monthOf!(tx, paidEstimateMicros, false))).catch(() => "the monthly spend could not be read; the action was not run");
          if (month) {
            logger.warn({ toolName, runId: context.runId }, "Paid call refused by a monthly limit");
            return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `Tool "${toolName}": ${month}`, paidRefused: true };
          }
        }
        // PR-4b (D-2): a full or unknown per-minute limit opens no card (the exact check stays in the reservation transaction)
        // (the four real tools only: they carry paidExternalCall; the exact check for every paid tool stays inside the reservation)
        const minuteFull = meta?.paidExternalCall || meta?.connector ? await paidMinutePreGate(paidSpendDeps(context.tenantId), { tenantId: context.tenantId, toolName, minuteLimit: resolvePaidMinuteLimit(PAID_CALLS_PER_MINUTE, toolName) }) : null;
        if (minuteFull) {
          return { output: null, status: "FAILED", durationMs: Date.now() - start, error: `Tool "${toolName}": ${minuteFull}`, paidRefused: true };
        }
      }
      // md.18 (13): the per-minute limit is checked BEFORE the human's approval is spent. A full limit, a race for the last slot
      // and an unreadable check all end here with the grant intact: the call is not run and the same approval can still run it
      // once there is room (the model's "call it again" and the replay's DEFERRED both rely on this order). Flag OFF: unchanged.
      try {
        const limited = await toolRateLimitError(toolName, meta?.rateLimit, context.companyId);
        if (limited) {
          return { output: null, status: "FAILED", durationMs: Date.now() - start, error: limited, rateLimited: true };
        }
      } catch (err) {
        logger.error({ toolName, err }, "Rate limit check failed before spending an approval — not running");
        return {
          output: null,
          status: "FAILED",
          durationMs: Date.now() - start,
          error: `Rate limit for "${toolName}" could not be checked; the action was not run and its approval is unspent`,
          rateLimited: true,
        };
      }
      rateLimitChecked = true;
      let inputBound = false;
      let minuteFull: string | null = null;
      try {
        const action: ExactAction = {
          tenantId: context.tenantId,
          runId: context.runId,
          type: askScope ?? "SPEND",
          toolName,
          input: scopedInput,
          amountUsd,
        };
        const actionHash = computeActionHash(action);
        inputBound = true;
        if (protectEffects && paidTool) {
          const { runEffectKey } = await import("../../lib/task-effects");
          paidEffect = { tenantId, runId: context.runId, effectKey: runEffectKey(toolName, scopedInput) };
          const asked = await prisma.taskEffect.findFirst({ where: paidEffect });
          if (asked) {
            return { output: null, status: "FAILED", durationMs: Date.now() - start, paidRefused: true, ...(asked.completed ? {} : { refused: "refused" as const }),
              error: "Paid action already requested. Check the external result before retrying." };
          }
        }
        const expectedGrant = { tenantId: context.tenantId, runId: context.runId, actionHash, ...(paidStep ? { paidSteps: paidStep.ids } : {}) };
        if (askScope && !context.replayApproved) {
          // Never pick up a prior approval on a new request.
          exactStamp = waitingStamp(action);
        } else if (meta?.rateLimit && await hasGrantCandidate(prisma, expectedGrant, context.replayApprovalId) &&
            (minuteFull = await slot.take(toolName, meta.rateLimit, context.companyId))) {
          // Calls that begin together: the last free one is taken before the approval is spent, so this one keeps its own. A call
          // that will only ask a person takes none.
          return { output: null, status: "FAILED", durationMs: Date.now() - start, error: minuteFull, rateLimited: true };
        } else if (paidTool && context.spend && paidEstimateMicros !== null) {
          // PR-4a (A1-A4): a paid call spends its grant INSIDE the reservation transaction (locks, record, minute counter, grant
          // CAS on the database clock, spend row). Without a candidate grant there is nothing to open a transaction for.
          const candidate = await hasGrantCandidate(prisma, expectedGrant, context.replayApprovalId);
          if (candidate) {
            const estimateMicros = paidEstimateMicros;
            const month = monthOf;
            const installationId = meta?.connector?.installationId;
            const store = installationId ? await import("../marketplace/connector-spend-store") : null;
            let connectorGone = false;
            const reserved = await reserveAndConsume(paidSpendDeps(context.tenantId), {
              ...(month ? { month: tx => month(tx as never, estimateMicros, true) } : {}),
              ...(ceiling ? { ceiling } : {}),
              ...(store && installationId ? { installationId } : {}),
              ...(currentRunOwner(context.runId) || (store && installationId) ? {
                // GUV-03: the run row is share-locked here, so a worker that lost the run spends no grant.
                install: async tx => await lostRunRefusal(tx as never, context.runId!)
                  ?? (store && installationId ? store.installRefusal(tx as never, { tenantId: context.tenantId, installationId, estimateMicros, onGone: gone => { connectorGone = gone; } }) : null) } : {}),
              effectKey: paidEffect?.effectKey,
              tenantId: context.tenantId,
              runId: context.runId,
              ...(context.runStepId ? { runStepId: context.runStepId } : {}),
              toolName,
              estimateMicros: paidEstimateMicros,
              spend: context.spend,
              expected: expectedGrant,
              ...(context.replayApprovalId !== undefined ? { grantApprovalId: context.replayApprovalId } : {}),
              minuteLimit: resolvePaidMinuteLimit(PAID_CALLS_PER_MINUTE, toolName),
              paidBy: paidByValue,
            });
            if (reserved.ok) {
              grantConsumed = true;
              mcpGrantSpent = !!runPin && context.replayApproved === true;
              paidReserved = { spendId: reserved.spendId, estimateMicros: paidEstimateMicros };
              // the approval.consumed audit row was written inside the reservation transaction, next to the grant spend
              logger.info({ toolName, approvalId: reserved.approvalId }, "Exact-action grant consumed with the spend row — tool may run");
            } else if (reserved.kind === "refused") {
              // refused inside the transaction: nothing written, the grant is intact. Temporary ("not run"), never "ran and failed".
              logger.warn({ toolName, runId: context.runId, gate: reserved.gate }, "Paid call refused inside the reservation transaction");
              const refusal = `Tool "${toolName}": ${reserved.error}`;
              if (connectorGone && context.runId) await markRefusal({ tenantId: context.tenantId, resource: "run", resourceId: context.runId,
                ...(context.runStepId ? { stepId: context.runStepId } : {}) }, refusal, { code: CONNECTOR_CAP_GONE, params: {} });
              return { output: null, status: "FAILED", durationMs: Date.now() - start, error: refusal, paidRefused: true, ...(reserved.gate === "run_state" ? await runNotAtWork(context) : {}) };
            } else {
              // the grant cannot be spent (used, expired, outside the use window, changed): model path asks again, replay is refused below
              logger.warn({ toolName, runId: context.runId, reason: reserved.reason }, "Paid call: the grant could not be spent");
              fallen = reserved.lapsed ?? [];
              if (fallen.length && context.runStepId) paidStep ??= await paidStepRows(context.tenantId, context.runId, context.runStepId);
              exactStamp = waitingStamp(action);
            }
          } else {
            exactStamp = waitingStamp(action);
          }
        } else {
          const grant = await ownedWrite(context.runId!, (db) => consumeGrant(db, expectedGrant, currentRunOwner(context.runId) ? () => grantClockIn(db) : grantClock, { useWindow: true, ...(context.replayApprovalId !== undefined ? { approvalId: context.replayApprovalId } : {}) }));
          if (grant.ok) {
            grantConsumed = true;
            mcpGrantSpent = !!runPin && context.replayApproved === true;
            await prisma.activityLog.create({
              data: {
                tenantId: context.tenantId,
                actor: "system",
                action: "approval.consumed",
                resource: "approval",
                resourceId: grant.approvalId,
                details: { toolName, runId: context.runId, amountUsd } as any,
              },
            });
            logger.info({ toolName, approvalId: grant.approvalId }, "Exact-action grant consumed — tool may run");
          } else {
            fallen = grant.lapsed ?? [];
            exactStamp = waitingStamp(action);
          }
        }
      } catch (err) {
        if (err instanceof ResumeClaimError) throw err;
        if (err instanceof GrantClockUnavailable) {
          return {
            output: null, status: "FAILED", durationMs: Date.now() - start,
            error: "The approval time could not be checked. The action was not run.",
            grantClockUnavailable: true,
          };
        }
        if (inputBound && paidTool && context.spend && paidEstimateMicros !== null) {
          // R3: the input WAS bound; this is a database error (grant probe, reservation set-up). Nothing was run and nothing was spent:
          // a TEMPORARY refusal ("not run"), so the approval record never says "ran and failed" and the same approval can still run.
          logger.error({ toolName, err }, "Paid call: database error before the reservation — not run");
          return {
            output: null,
            status: "FAILED",
            durationMs: Date.now() - start,
            error: `Tool "${toolName}": the approval could not be checked right now; the action was not run`,
            paidRefused: true,
          };
        }
        // Un-hashable input (BigInt, non-finite number, …): never run it unbound.
        logger.error({ toolName, err }, "Exact-action binding failed — blocking");
        return {
          output: null,
          status: "FAILED",
          durationMs: Date.now() - start,
          error: `Tool "${toolName}" input cannot be bound to an approval`,
        };
      }
    }

    // BRA-227 PR-3: the spend row is written BEFORE the handler (no unrecorded spend: an unwritable record means the handler is not
    // called), under the run lock that re-checks budget and call cap against every loop of the run; only then is the share charged
    // (one synchronous check+add; it also lands in the BRA-210 ledger, so a handler that throws or a loop that dies keeps it).
    // The grant is already spent here: a refusal now burns the approval (same as a crash after consumption, design §10 item 6).
    if (paidReserved && context.spend) {
      // the reservation transaction just authorised this call against the recorded rows; the in-memory check can be stricter after a
      // correction row lowered an earlier call, so a refusal there must not strand a spent grant and a counted row: commit unchecked
      const usd = paidReserved.estimateMicros / 1_000_000;
      if (!underCap && !context.spend.charge(usd).ok) context.spend.commit(usd);
      paidReservation = { spendId: paidReserved.spendId, estimateMicros: paidReserved.estimateMicros, done: false, ...(underCap ? { chargeLater: context.spend, ...(billedOver ? { billedOver } : {}) } : {}) };
    }

    if (!grantConsumed && context.replayApproved && !fallen.length) {
      return {
        output: null,
        status: "FAILED",
        durationMs: Date.now() - start,
        error: `Approval is no longer valid for "${toolName}" (expired, already used or changed); the action was not run`,
        replayRefused: true,
      };
    }

    if (!grantConsumed) {
      const cardData = {
          runId: context.runId,
          tenantId: context.tenantId, // SEC-BRA-05 (exactStamp below writes the same value)
          type: "SPEND" as const,
          description,
          amountUsd: amountUsd as any,
          // BRA-UX-API-01c: riskLevel registry meta'sından; para harcayan çağrı geri alınamaz (geri alma yolu yok),
          // diğer araçlar için kaynak yok → alan yazılmaz (details.reversible null).
          metadata: {
            toolName,
            input: scopedInput,
            costField,
            moneyTouching: money,
            ...(askScope ? { mcpAskScope: askScope } : {}),
            autonomy,
            // BRA-111 P2: lets the hierarchical runner find the decisions of ITS delegation on resume.
            ...(context.hierarchical && context.runStepId ? { runStepId: context.runStepId } : {}),
            // ONY-07: the step whose persisted agent asked for this paid call (read only by approval/pending-advisory.ts).
            ...(paidTool && !context.hierarchical && context.runStepId ? { paidAgentStep: context.runStepId } : {}),
            riskLevel: meta?.riskLevel,
            ...(money ? { reversible: false } : {}),
            ...askedAgainMark(fallen),
          } as any,
          status: "PENDING" as const,
          ...waitingColumns(),
          ...(exactStamp ?? {}),
        };
      const runId = context.runId as string;
      const place = { tenantId: context.tenantId, runId };
      let approval: { id: string } | null;
      if (paidTool && exactStamp) {
        // PR-4a (A6): under a lock keyed by the action digest and the step, an existing PENDING card for the same action is returned instead of a
        // second one (five parallel identical calls of one turn open ONE card). The loser of the race returns at once: the creator
        // alone moves the run to WAITING_APPROVAL (in this same transaction, see openCard), logs and notifies.
        const made = await tenantTx(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('paid-card'), hashtext(${paidStep ? `${exactStamp.actionHash}:${paidStep.key}` : exactStamp.actionHash}))`;
          const again = await tx.approval.findFirst({ where: pendingCardWhere(context.tenantId, context.runId as string, exactStamp.actionHash, paidStep?.ids), select: { id: true, metadata: true } });
          if (again && !fallen.length) return { id: again.id, created: false as const };
          if (!await waitIn(tx, runId, context.tenantId)) return null;
          await closeFallen(tx, place, fallen);
          if (again) {
            const { insteadOf } = (again.metadata ?? {}) as { insteadOf?: string[] };
            // It was opened for a call of its own, not for a yes that fell: it goes on standing for every earlier yes of this action.
            const ownCall = insteadOf ? {} : { ownCall: true };
            await tx.approval.updateMany({ where: { id: again.id, tenantId: context.tenantId, status: "PENDING" },
              data: { metadata: { ...again.metadata as Prisma.JsonObject, ...ownCall, ...askedAgainMark([...new Set([...insteadOf ?? [], ...fallen])]) } } });
            return { id: again.id, created: false as const };
          }
          const row = await tx.approval.create({ data: { ...cardData, tenantId: context.tenantId } });
          return { id: row.id, created: true as const };
        });
        if (made && !made.created) return { output: null, status: "PENDING_APPROVAL", durationMs: Date.now() - start, approvalId: made.id };
        approval = made;
      } else {
        approval = await openCard(runId, context.tenantId, async (tx) => {
          await closeFallen(tx, place, fallen);
          return tx.approval.create({ data: { ...cardData, tenantId: context.tenantId } });
        });
      }

      // The run waits from the same moment on, so the next step-group iteration in the runner sees a non-RUNNING status and exits
      // cleanly. Without this the BullMQ job kept iterating and the run completed normally while the card sat orphaned (ISS-022).
      if (!approval) return { ...await gateTransitionFailed(start, context), ...(fallen.length ? { notAsked: true as const } : {}) };

      await prisma.activityLog.create({
        data: {
          tenantId: context.tenantId,
          actor: "system",
          action: "approval.requested",
          resource: "tool_call",
          details: { toolName, approvalId: approval.id, amountUsd } as any,
        },
      });

      // Fire push notifications to every device in the tenant whose user
      // has the `approvals` pref enabled (default ON). Fire-and-forget —
      // we never want a push hiccup to block the executor.
      notifyTenantUsers(context.tenantId, "approval", {
        title: "Approval needed",
        body: `Tool ${toolName} is waiting for your decision`,
        localized: { title: "push.toolApprovalTitle", body: "push.toolApprovalBody", parameters: { toolName } },
        data: { kind: "approval", id: approval.id, toolName },
      }).catch(() => {});

      logger.info({ toolName, approvalId: approval.id }, "Tool requires approval — paused");
      return {
        output: null,
        status: "PENDING_APPROVAL",
        durationMs: Date.now() - start,
        approvalId: approval.id,
      };
    }
  }

  // --- Rate limit check ---
  // (a spent grant was already checked against the limit before it was spent: re-checking now could burn it, md.18 (13))
  const rateLimited = rateLimitChecked ? null : await toolRateLimitError(toolName, meta?.rateLimit, context.companyId)
    ?? await slot.take(toolName, meta?.rateLimit, context.companyId);
  if (rateLimited) {
    return { output: null, status: "FAILED", durationMs: Date.now() - start, error: rateLimited };
  }

  // GUV-03, no-op without a run owner. Nothing was sent yet: what was reserved for the call is given back.
  // With it goes the "already requested" mark; if that fails it stays: the safe side.
  const giveBack = async () => {
    const where = paidEffect;
    if (where) await import("../../lib/task-effects").then((m) => m.releaseEffect(where))
      .catch(() => logger.warn({ runId }, "Task mark of an unsent call could not be given back"));
    if (paidReservation) await settlePaidSpend(context, paidReservation, "failed", undefined, true);
  };
  await noteOutsideAction(context.runId, context.runStepId, toolName, !!dynamicTool, context.hierarchical === "worker").catch(async (err) => {
    await giveBack();
    throw err;
  });
  if (guard && event) {
    const {beginTool,toolScope} = await import("../../lib/run-loop-store");
    if (!await toolScope(tenantId,()=>beginTool(event)).catch(async () => { await giveBack(); throw new ResumeClaimError(false); })) {
      await giveBack();
      guard.paused = true;
      return {status:"FAILED",output:null,error:"Run stopped before dispatch; the action was not started",durationMs:0,notStarted:true,...await runNotAtWork(context)};
    }
  } else {
    // Once more in the last moment: the checks above take time, and a stop may have come meanwhile.
    const stopped = await refuseStopped(context);
    if (stopped) {
      await giveBack();
      return stopped;
    }
  }
  // --- Execute with tenant-scoped input ---
  // Set once the handler has RETURNED: from then on the action has run, whatever later fails (settle / record write).
  let ran: { output: unknown; paidBase: "completed" | "failed" | "unknown"; paidError?: string } | null = null;
  let uncertain = false;
  let refused: Refusal | undefined;
  let release: (() => Promise<unknown>) | undefined;
  const callContext: ToolCallContext = { runId: context.runId, runStepId: context.runStepId, tenantId: context.tenantId, companyId: context.companyId,
    ...(paidReservation ? { reservedMicros: paidReservation.estimateMicros } : {}) };
  try {
    let acknowledge: (() => Promise<unknown>) | undefined;
    // Internal delegation owns its own resume protocol. A dynamic override
    // never inherits a built-in read exemption merely by choosing its name.
    const repeatable = isOwnTool(dynamicTool) || !dynamicTool && [
      "delegate", "get_github_pr_status", "get_github_branch_status", "list_webhook_targets", "list_external_automations",
      "fetch_metrics", "compare_performance", "recall_memory", "crm_search_contacts",
      "social_get_analytics", "knowledge_base_search",
    ].includes(toolName);
    if (paidEffect && paidReservation) {
      const where = paidEffect;
      acknowledge = () => prisma.taskEffect.updateMany({ where, data: { completed: true } });
      release = async () => (await import("../../lib/task-effects")).releaseEffect(where);
      uncertain = true;
    } else if (protectEffects && runId && !repeatable) {
      if (!runStepId) throw new Error("Missing task step");
      const { claimEffect, TaskUnavailable } = await import("../../lib/task-effects");
      const claim = await claimEffect({ tenantId, companyId, runId, runStepId, claimStartedAt, hierarchical: context.hierarchical, rerun: context.rerun }, toolName, scopedInput)
        .catch((err) => {
          refused = err instanceof TaskUnavailable && err.waiting ? "later" : "refused";
          throw new Error("Task dispatch unavailable; the action was not started");
        });
      if (claim === "completed") throw new Error("Action already completed. Do not repeat.");
      uncertain = true;
      if (claim === "unknown") refused = "refused";
      if (claim === "unknown") throw new Error("Action outcome unknown. Verify externally before retrying.");
      ({ acknowledge, release } = claim);
    }
    slot.began();
    const returned = await runWithToolCallContext(
      callContext,
      async () => {
        if (!runPin) return tool.handler(scopedInput);
        const { executeMcpTool, parseConnectorToolName } = await import("../marketplace/dynamic-tools");
        const parsed = parseConnectorToolName(toolName);
        if (!parsed) throw new Error("MCP authority unavailable");
        if (!mcpGrantSpent) throw new Error("MCP grant unavailable");
        const permit = {};
        dispatch.set(permit, { pin: runPin, args: scopedInput });
        // ENT-06 b: the connector dispatches a priced call only at the amount reserved here (null = nothing reserved).
        const listed = process.env.MCP_SPEND_PARITY === "true"
          ? { listedCeilingUsd: paidReservation ? paidReservation.estimateMicros / 1_000_000 : null } : undefined;
        return executeMcpTool(context.tenantId, parsed.slug, parsed.remoteName, scopedInput, permit, parsed.installationId, listed);
      },
    );
    const nobody = returned instanceof NobodyThere ? returned : null;
    const output = nobody ? nobody.answer : returned;
    // BRA-227 PR-3: the outcome row goes in before anything else can throw (the tool_calls write below)
    // PR-4a (A8): a paid handler reports failure / uncertainty by RETURNING {status:"FAILED"|"UNKNOWN"}: the record says so and the
    // call is NOT "completed" (an approval's execution record then says FAILED, never RAN). The estimate stays counted either way.
    const paidBase = paidReservation || acknowledge ? paidHandlerOutcome(output) : "completed";
    const paidError =
      paidBase === "completed"
        ? undefined
        : paidBase === "failed"
          ? String((output as { error?: unknown }).error || "the provider reported a failure")
          : `the outcome of the paid call is unknown (${String((output as { error?: unknown }).error || "no answer in time")}); it may have run. Do not repeat it without asking the user`;
    ran = { output, paidBase, ...(paidError ? { paidError } : {}) };
    if (acknowledge && paidBase === "completed") {
      await acknowledge().catch(() => logger.warn({ runId }, "Task acknowledgement unavailable"));
    }
    // The connector refused before it asked the outside service: what was reserved is given back, and so is the task mark.
    const unasked = underCap && paidBase === "failed" && !callContext.connectorAsked;
    if (unasked) await release?.().catch(() => logger.warn({ runId }, "Task mark of an unsent call could not be given back"));
    if (paidReservation) await settlePaidSpend(context, paidReservation, paidBase, output, unasked);
    const durationMs = Date.now() - start;

    // Log tool call
    let toolCallId: string | undefined;
    if (context.runStepId) {
      const row = await prisma.toolCall.create({
        data: {
          runStepId: context.runStepId,
          toolName,
          input: auditToolInput(toolName, scopedInput) as any,
          output: output as any,
          status: paidBase === "completed" ? "COMPLETED" : "FAILED",
          durationMs,
          ...(paidError ? { error: paidError } : {}),
        },
      });
      toolCallId = row?.id;
    }

    if (nobody) {
      const approvalId = await (await import("../run/computer-wait")).askOwner(context, toolName, nobody);
      if (approvalId) return { output: null, status: "PENDING_APPROVAL", durationMs, approvalId, ...(toolCallId ? { toolCallId } : {}) };
    }

    if (paidError) return { output, status: "FAILED", durationMs, error: paidError, ...(paidBase === "unknown" ? { outcomeUnknown: true as const } : {}), ...(unasked ? { notSent: true as const } : {}), ...(toolCallId ? { toolCallId } : {}) };
    return { output, status: "COMPLETED", durationMs, ...(toolCallId ? { toolCallId } : {}) };
  } catch (err) {
    // GUV-03: a delegate that could not save what it did, or lost the run, is no tool error the manager may try again. A global stop
    // is one: the manager's turn is saved with it, so a run paused at that moment does not begin again from nothing.
    if (err instanceof ResumeClaimError && !(err instanceof ScopeStopError) && currentRunOwner(context.runId)) throw err;
    const error = err instanceof Error ? err.message : String(err);
    const durationMs = Date.now() - start;
    if (ran) {
      // BRA-315: the handler already returned, so the action RAN. A failure of the spend settlement or of the record write must not
      // turn it into "failed / retry": report the real outcome, never settle twice, and log that the record is missing.
      logger.error(
        { runId: context.runId, runStepId: context.runStepId, toolName, error },
        "tool ran but its record could not be written",
      );
      if (ran.paidError) return { output: ran.output, status: "FAILED", durationMs, error: ran.paidError, ...(ran.paidBase === "unknown" ? { outcomeUnknown: true as const } : {}) };
      return { output: ran.output, status: "COMPLETED", durationMs };
    }
    // a timeout leaves the provider side undecided ("unknown"); any other throw is "failed". The estimate stays recorded either way,
    // unless the egress rules refused the request before it was sent (ONY-09) and no earlier request of this call had left.
    const notSent = (isDeniedBeforeSend(err) && !callContext.requestLeft) || (underCap && !!paidReservation && !callContext.connectorAsked);
    // SW-5: nothing was asked for, so the "already requested" mark goes too. If that fails it stays: the safe side.
    if (notSent) await release?.().catch(() => logger.warn({ runId }, "Task mark of an unsent call could not be given back"));
    if (paidReservation) {
      const timedOut = mayHaveCalled(err) || (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError"));
      await settlePaidSpend(context, paidReservation, timedOut ? "unknown" : "failed", undefined, notSent);
    }

    let failedCallId: string | undefined;
    if (context.runStepId) {
      try {
        const row = await prisma.toolCall.create({
          data: {
            runStepId: context.runStepId,
            toolName,
            input: auditToolInput(toolName, scopedInput) as any,
            output: {} as any,
            status: "FAILED",
            durationMs,
            error,
          },
        });
        failedCallId = row?.id;
      } catch (recordErr) {
        // the original error is what the caller needs; the missing record is only logged
        logger.error(
          { runId: context.runId, runStepId: context.runStepId, toolName, error: recordErr instanceof Error ? recordErr.message : String(recordErr) },
          "failed tool call record could not be written",
        );
      }
    }

    logger.error({ toolName, error }, "Tool execution failed");
    const timedOutPaid = paidReservation !== null && err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return { output: null, status: "FAILED", durationMs, error, ...((uncertain && !notSent) || timedOutPaid || mayHaveCalled(err) ? { outcomeUnknown: true as const } : {}), ...(notSent ? { notSent: true as const } : {}), ...(refused ? { refused } : {}), ...(failedCallId ? { toolCallId: failedCallId } : {}) };
  } finally {
    if (event && guard) {
      const {finishTool,toolScope} = await import("../../lib/run-loop-store");
      // Retry only the same completion, never the handler. A lost reply
      // after commit returns the original disposition under the run lock.
      const record = () => toolScope(tenantId, () => finishTool(event, ran?.paidBase === "completed" ? "success" : "failure"));
      const action = await record().catch(record).catch(() => { throw new ResumeClaimError(false); });
      if (action !== "continue" && action !== "duplicate") guard.paused = true;
      if (action === "limit") guard.limit = true;
      if (action === "pause") {
        const {deliverToolNotice} = await import("../governance/tool-notice");
        await deliverToolNotice(event.tenantId,event.runId).catch(() => logger.warn({runId},"Pending tool notice"));
      }
    }
  }
}
