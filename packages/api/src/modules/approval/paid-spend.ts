/**
 * BRA-227 PR-3 — budget share, spend record and run-time gates for PAID tool calls.
 *
 * Active ONLY while EXACT_ACTION_APPROVAL is on: the executor reaches this module only inside the flag-on branch of its
 * approval gate, and only for a tool that declares `meta.estimateCostUsd` (PR-4 gives the four paid tools one). This module
 * reads no flag and has no side effects on import.
 *
 * Money rule (P7): integer MICRO-dollars. `runs.budget_usd` is Decimal(10,6), so one micro-dollar is the finest unit the
 * ledger itself can hold; every comparison below is on those integers, never on float sums. `Math.round(usd * 1e6)` is the one
 * and only rounding rule (a float sum such as 0.1 + 0.2 lands on the same integer as 0.3).
 *
 * The record is `activity_logs` rows, append-only (no update, no delete anywhere in this file):
 *   tool.spend          one per call, written BEFORE the handler runs (estimate; payer "platform"; no input content)
 *   tool.spend.result   one per call after it ran: completed | failed | cancelled_in_flight | unknown
 *   tool.spend.adjust   only when the handler reported a real cost: min(actual, estimate); no report → the estimate stays
 * Rows are always read and written with the call's own tenant id.
 */
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import type { prisma } from "../../lib/db";
import { parseJobBudget } from "../run/job-budget";
import type { RightReader } from "./decider-right";
import { consumeGrant, type ExpectedGrant, type GrantClient, type GrantRejection } from "./exact-action";

/** Longest the reservation transaction waits for a lock (run lock, tenant+tool lock): 5 s, then a temporary refusal ("not run"), nothing written. */
export const PAID_LOCK_TIMEOUT_MS = 5000;

/** Per-run ceiling of paid calls (the 10th passes, the 11th is refused). */
export const MAX_PAID_CALLS_PER_RUN = 10;

/** The order the gates run in. `rate_limit` is an interface in PR-3 (the executor's existing per-tool limit follows the gates); PR-4 binds it per tool. */
export const PAID_GATE_ORDER = ["run_state", "budget", "call_cap", "rate_limit"] as const;
export type PaidGate = (typeof PAID_GATE_ORDER)[number];

/**
 * Per-minute call limits of paid tools by tool name (per tenant, window 60 s: `reserveAndConsume`). PR-4b: the four real tools
 * (image 5 · video 2 · speech 10 · research 3; the mapping is an assumption, see the PR). A paid tool with no entry here has an
 * UNKNOWN limit, which refuses (never "unlimited").
 */
export const PAID_CALLS_PER_MINUTE: Readonly<Record<string, number>> = Object.freeze({
  generate_image: 5,
  generate_video: 2,
  text_to_speech: 10,
  web_research_deep: 3,
});

/** ENT-06: paid calls per minute per tenant for one priced MCP connector tool (MCP_SPEND_PARITY only). */
export const MCP_CONNECTOR_PAID_CALLS_PER_MINUTE = 5;

/** Who pays a paid call (written on its spend row). */
export type PaidBy = "tenant" | "platform";

/** The payer of a paid tool from its meta: absent = "platform" (the PR-4a label); a value that is neither refuses (null). */
export function resolvePaidBy(meta: { paidBy?: unknown } | undefined): PaidBy | null {
  const v = meta?.paidBy;
  if (v === undefined) return "platform";
  return v === "tenant" || v === "platform" ? v : null;
}

/** The limit of `toolName` in `map`: a positive whole number, or null (no entry / unusable value = unknown = the caller refuses). */
export function resolvePaidMinuteLimit(map: Readonly<Record<string, number>>, toolName: string): number | null {
  if (!Object.prototype.hasOwnProperty.call(map, toolName)) {
    // ENT-06: a priced MCP connector tool (only offered as paid under MCP_SPEND_PARITY) has one fixed limit per tool name
    return process.env.MCP_SPEND_PARITY === "true" && toolName.startsWith("mcp_") ? MCP_CONNECTOR_PAID_CALLS_PER_MINUTE : null;
  }
  const v = map[toolName];
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? v : null;
}

/**
 * The most spend rows a record read returns. A read that comes back this full is treated as UNREADABLE (it may be cut off, so a
 * sum over it could be too low): every paid call refuses. A run makes at most MAX_PAID_CALLS_PER_RUN paid calls, so a real record
 * stays far below it.
 */
export const SPEND_READ_CAP = 200;

export const SPEND_ACTION = {
  reserve: "tool.spend",
  result: "tool.spend.result",
  adjust: "tool.spend.adjust",
} as const;

export type SpendOutcome = "completed" | "failed" | "cancelled_in_flight" | "unknown";

const MICROS = 1_000_000;

/** Whole micro-dollars, or null for anything that is not a finite non-negative number. */
export function usdToMicros(usd: unknown): number | null {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return null;
  const m = Math.round(usd * MICROS);
  return Number.isSafeInteger(m) ? m : null;
}

/**
 * An ESTIMATE is an upper bound, so it rounds UP to whole micro-dollars (actuals keep `usdToMicros`, nearest). The product is
 * cleaned to 12 significant digits first so float noise (0.1 + 0.2 → 300000.00000000006) cannot push an exact value up by one.
 */
export function estimateUsdToMicros(usd: unknown): number | null {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return null;
  const m = Math.ceil(Number((usd * MICROS).toPrecision(12)));
  return Number.isSafeInteger(m) ? m : null;
}

export function microsToUsd(micros: number): number {
  return micros / MICROS;
}

/** limit − (committed + recorded paid rows), micro-dollars; may be negative. The one budget formula (gate, lock re-check). */
export function remainingBudgetMicros(limitMicros: number, committedMicros: number, recordedMicros: number): number {
  return limitMicros - (committedMicros + recordedMicros);
}

/**
 * min(run budget, job budget maxUsd). The run budget must be defined (an undefined or unreadable budget is NOT unlimited:
 * `limitMicros: null` makes every paid call refuse); an absent job budget / absent `maxUsd` leaves the run budget alone;
 * a malformed job budget refuses (same fail-closed rule as the governance check).
 */
export function resolveSpendLimit(runBudgetUsd: unknown, jobBudget: unknown): { limitMicros: number | null } {
  const raw = typeof runBudgetUsd === "string" && runBudgetUsd.trim() !== "" ? Number(runBudgetUsd) : runBudgetUsd;
  // Prisma Decimal (object with toString) or number; anything else is unreadable
  const run = usdToMicros(decimalToNumber(raw));
  if (run === null) return { limitMicros: null };
  const parsed = parseJobBudget(jobBudget);
  if (!parsed.ok) return { limitMicros: null };
  const maxUsd = parsed.budget?.maxUsd;
  if (maxUsd === undefined) return { limitMicros: run };
  const job = usdToMicros(maxUsd);
  return { limitMicros: job === null ? null : Math.min(run, job) };
}

function decimalToNumber(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") return v.trim() === "" ? NaN : Number(v);
  if (v && typeof v === "object" && !Array.isArray(v) && typeof (v as { toString?: unknown }).toString === "function") return Number(v.toString());
  return NaN;
}

/**
 * What the sequential executor hands the loop (AgentGovContext.spendBudget): the limit and the seed. Seed = the larger of what
 * the runner stored on the run (`run.costUsd`, which already holds the paused leg) and what the rows say (all other attempts +
 * the current row or its carried cost, whichever is higher). Recorded paid spend is counted ON TOP (`remainingBudgetMicros`),
 * never subtracted from the seed: nothing proves a recorded paid amount sits inside the seed (a failed attempt, a crashed leg
 * or a parallel sibling is in the record only), so a paid amount that IS in the seed counts twice. That is the deliberate safe
 * side (a call may be refused needlessly, never over-spent). The exact fix needs a per-step paid amount column (migration):
 * PR-4 / BRA-334. Anything unreadable makes the limit unknown (every paid call refuses).
 */
export function buildSpendBudget(
  run: { budgetUsd: unknown; jobBudget: unknown; costUsd: unknown },
  priorCostUsd: number,
  otherStepsUsd: number,
): { limitMicros: number | null; seedMicros: number } {
  const stored = usdToMicros(run.costUsd === null || run.costUsd === undefined ? 0 : decimalToNumber(run.costUsd));
  const prior = usdToMicros(priorCostUsd);
  const others = usdToMicros(otherStepsUsd);
  const { limitMicros } = resolveSpendLimit(run.budgetUsd, run.jobBudget);
  if (stored === null || prior === null || others === null || !Number.isSafeInteger(others + prior)) return { limitMicros: null, seedMicros: 0 };
  return { limitMicros, seedMicros: Math.max(stored, others + prior) };
}

/**
 * BRA-335. A failed, rolled-back or still running attempt can already have
 * paid costs. Sum in PostgreSQL by status so the result stays bounded even
 * after many retries. Only the exact current row is replaced by its carried
 * cost, and a later higher write on that row remains a floor.
 */
export async function loadSpendBudget(
  db: Pick<typeof prisma, "runStep">,
  a: {
    tenantId: string;
    runId: string;
    currentStep?: { id: string; startedAt: Date | null };
    run: { budgetUsd: unknown; jobBudget: unknown; costUsd: unknown };
    priorCostUsd: number;
    priorCostUnreadable?: boolean;
  },
): Promise<{ limitMicros: number | null; seedMicros: number }> {
  const refused = { limitMicros: null, seedMicros: 0 };
  if (a.priorCostUnreadable || usdToMicros(a.priorCostUsd) === null) return refused;
  const scope = { runId: a.runId, run: { pipeline: { company: { tenantId: a.tenantId } } } };
  try {
    const groups = await db.runStep.groupBy({
      by: ["status"],
      where: { ...scope, ...(a.currentStep ? { id: { not: a.currentStep.id } } : {}) },
      _sum: { costUsd: true },
      _min: { costUsd: true },
      _count: { _all: true, costUsd: true },
    });
    let others = 0;
    for (const group of groups) {
      // NULL is normal before a paid turn. Completion always writes a cost.
      if (group.status === "COMPLETED" && group._count.costUsd !== group._count._all) return refused;
      if (group._count.costUsd === 0) continue;
      const amount = decimalToNumber(group._sum.costUsd);
      if (usdToMicros(decimalToNumber(group._min.costUsd)) === null || usdToMicros(amount) === null) return refused;
      others += amount;
    }
    let prior = a.priorCostUsd;
    if (a.currentStep) {
      // A replacement worker can own the same RUNNING row under a newer timestamp.
      if (!a.currentStep.startedAt) return refused;
      const current = await db.runStep.findFirst({
        where: { ...scope, id: a.currentStep.id, startedAt: a.currentStep.startedAt, status: "RUNNING" },
        select: { costUsd: true },
      });
      if (!current || priorCostUnreadable(current.costUsd)) return refused;
      if (current.costUsd !== null) prior = Math.max(prior, decimalToNumber(current.costUsd));
    }
    return buildSpendBudget(a.run, prior, others);
  } catch {
    return refused;
  }
}

/**
 * r4 P2: a paused leg's stored cost may legitimately be NULL (a pause/park ALWAYS writes a cost, `priorCostUsd + costSoFar`, 0 included;
 * the "only when > 0" rule belongs to the FAILED-step write of a resumed step alone, and a row may predate any cost write); a negative,
 * non-finite or non-numeric value is unreadable. `safeCost` (shared with the other users) turns both into 0; the paid-call budget
 * must not, so the executor asks this BEFORE `safeCost` and hands the answer to `loadSpendBudget`.
 */
export function priorCostUnreadable(raw: unknown): boolean {
  if (raw === null || raw === undefined) return false;
  const n = decimalToNumber(raw);
  return !Number.isFinite(n) || n < 0;
}

export type ChargeResult = { ok: true } | { ok: false; reason: "over_budget" | "invalid_amount" };

/** The loop's view of the money (AgentGovContext.spend). */
export interface PaidSpend {
  /**
   * limit − (earlier steps' seed + this loop's LLM cost + this loop's own paid charges), in USD; 0 when no limit is known.
   * r4 P3: before the first record read (`noteRecorded`) this is OPTIMISTIC: paid spend of other loops / earlier attempts is not in
   * it yet. NO decision uses it (the gate and the lock re-check rest on the record read under the run lock; production has no
   * caller). Do not give it to a model or use it for a decision without a record read first.
   */
  remainingUsd(): number;
  /** Check AND add in one synchronous block: five parallel calls of one turn can never add up past the remainder. */
  charge(usd: number): ChargeResult;
  /**
   * Add a charge WITHOUT the check: only for a call the run lock in `reserveSpend` already authorised against the recorded rows
   * (a correction row can make the recorded total lower than this loop's own charges, so the in-memory check may be stricter).
   */
  commit(usd: number): void;
  /** Own spend rows written so far (take it BEFORE a record read and hand it to `noteRecorded`). */
  ownWrittenMicros(): number;
  noteWritten(micros: number): void;
  /**
   * The record was read: `recordedMicros` is every paid row of the run (own rows included). remainingUsd() and charge() then also
   * subtract what other loops spent, so neither can show or allow more than the safe remainder as of this read.
   */
  noteRecorded(recordedMicros: number, ownWrittenBeforeRead?: number): void;
  /**
   * A call that was reserved but not charged yet (a connector under the provider spend cap) has ended: from now on what it really
   * cost counts for this loop, not the estimate. Until then the written reservation holds the loop's share.
   */
  settleReserved(estimateMicros: number, finalMicros: number): void;
  /** seed + loop LLM cost (what is committed WITHOUT this loop's paid charges), micro-dollars. */
  committedMicros(): number;
  /** The limit in micro-dollars, null = unknown. */
  limitMicros(): number | null;
  /** This attempt only. Other loops spend against the run limit, never this share. */
  loopRemainingMicros(): number;
  /** Hold until commit or rollback, including the gap between database commit and noteWritten. */
  holdLoopShare(micros: number): () => void;
}

export interface PaidSpendOptions {
  loopLimitMicros?: number;
  limitMicros: number | null;
  /** Cost of earlier steps and of the paused leg of this step, micro-dollars. */
  seedMicros: number;
  /** This loop's LLM cost so far WITHOUT paid charges, micro-dollars (read live). */
  loopLlmMicros: () => number;
  /** BRA-210 ledger hook: called with the charged micro-dollars (the loop adds them to its ledger and total). */
  onCharge: (micros: number) => void;
}

export function createPaidSpend(o: PaidSpendOptions): PaidSpend {
  let charged = 0;
  let others = 0; // paid spend of OTHER loops of the run as of the last record read (own rows taken out, over-estimated on purpose)
  let ownWritten = 0; // this loop's own spend rows written so far
  const committed = () => o.seedMicros + o.loopLlmMicros();
  let held = 0;
  const loopRemainingMicros = () => o.loopLimitMicros === undefined ? Infinity :
    o.loopLimitMicros - o.loopLlmMicros() - Math.max(ownWritten, charged) - held;
  // charge() follows noteWritten, so the current reservation is already in ownWritten at that point.
  const remainingMicros = () => o.limitMicros === null ? 0 : Math.min(
    o.limitMicros - committed() - charged - others,
    (o.loopLimitMicros ?? Infinity) - o.loopLlmMicros() - charged,
  );
  return {
    loopRemainingMicros,
    holdLoopShare(micros) {
      held += micros;
      return () => { held -= micros; };
    },
    ownWrittenMicros: () => ownWritten,
    noteWritten(micros) {
      ownWritten += micros;
    },
    noteRecorded(recordedMicros, ownWrittenBeforeRead = 0) {
      // the record includes at least the own rows that existed before the read started; whatever else is in it counts as others'
      others = Math.max(0, recordedMicros - ownWrittenBeforeRead);
    },
    remainingUsd: () => microsToUsd(Math.max(0, remainingMicros())),
    charge(usd) {
      const m = usdToMicros(usd);
      if (m === null) return { ok: false, reason: "invalid_amount" };
      if (m > remainingMicros()) return { ok: false, reason: "over_budget" };
      charged += m;
      o.onCharge(m);
      return { ok: true };
    },
    commit(usd) {
      const m = usdToMicros(usd);
      if (m === null) return;
      charged += m;
      o.onCharge(m);
    },
    settleReserved(estimateMicros, finalMicros) {
      ownWritten += finalMicros - estimateMicros;
      charged += finalMicros;
      o.onCharge(finalMicros);
    },
    committedMicros: committed,
    limitMicros: () => o.limitMicros,
  };
}

export type GateVerdict = { ok: true } | { ok: false; gate: PaidGate; error: string };

const refuse = (gate: PaidGate, error: string): GateVerdict => ({ ok: false, gate, error });

export interface BudgetCapInput {
  loopRemainingMicros?: number;
  estimateMicros: number | null;
  limitMicros: number | null;
  committedMicros: number;
  recordedMicros: number;
  recordedCount: number;
}

/** Gates (ii) budget and (iii) call cap. Pure. */
export function evaluateBudgetAndCap(i: BudgetCapInput): GateVerdict {
  if (i.estimateMicros === null) return refuse("budget", "the cost of this paid call could not be estimated; the action was not run");
  if (i.limitMicros === null) return refuse("budget", "no budget is defined for this run; a paid call is not run without one");
  const remaining = Math.min(
    remainingBudgetMicros(i.limitMicros, i.committedMicros, i.recordedMicros),
    i.loopRemainingMicros ?? Infinity,
  );
  if (i.estimateMicros > remaining) return refuse("budget", "the estimated cost is above the remaining budget; the action was not run");
  if (i.recordedCount >= MAX_PAID_CALLS_PER_RUN) return refuse("call_cap", `this run already made ${MAX_PAID_CALLS_PER_RUN} paid calls; the action was not run`);
  return { ok: true };
}

export interface PaidGateInput extends BudgetCapInput {
  runStatus: string | null;
  /** Interface for the per-minute gate: a text refuses, absent/null = not asked. Asked last. */
  rateLimited?: string | null;
}

/** All run-time gates in `PAID_GATE_ORDER`. Pure; fail-closed (anything but exactly RUNNING refuses). */
export function evaluatePaidGates(i: PaidGateInput): GateVerdict {
  if (i.runStatus !== "RUNNING") return refuse("run_state", "the run is not running; the paid call was not started");
  const bc = evaluateBudgetAndCap(i);
  if (!bc.ok) return bc;
  if (i.rateLimited) return refuse("rate_limit", i.rateLimited);
  return { ok: true };
}

interface LogRow {
  id?: string;
  action: string;
  details: unknown;
}

const asObj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

type SpendScope = { tenantId: string; runId: string };

// BRA-356: a log INSERT alone is not authority to release budget. Derive a
// purpose-specific key using the same server root as unsubscribe-token.ts.
// No fallback key. Unsigned history and corrections from an old key retain
// the reservation amount, as if the handler reported no actual cost.
function adjustmentProof(scope: SpendScope, spendId: string, estimate: number, actual: number): string | null {
  const root = process.env.JWT_SECRET;
  if (!root || root.length < 32) return null;
  const key = Buffer.from(hkdfSync("sha256", root, "braavolabs-paid-spend", "tool.spend.adjust/v1", 32));
  const payload = JSON.stringify([scope.tenantId, scope.runId, spendId, estimate, actual]);
  return createHmac("sha256", key).update(payload).digest("hex");
}

/** Only a correction authenticated against its original reservation can lower the budget charge. */
export function sumRecordedSpend(rows: readonly LogRow[], scope?: SpendScope): { micros: number; count: number } {
  const { charges, count } = recordedCharges(rows, scope);
  let micros = charges === null ? Number.MAX_SAFE_INTEGER : 0;
  for (const amount of charges?.values() ?? []) micros = Math.min(Number.MAX_SAFE_INTEGER, micros + amount);
  return { micros, count };
}

/** What counts for each reservation, by the id of its row; `charges` null = the record cannot be added up. */
export function recordedCharges(rows: readonly LogRow[], scope?: SpendScope): { charges: Map<string, number> | null; count: number } {
  const charges = new Map<string, { estimate: number; amount: number }>();
  let count = 0;
  for (const r of rows) {
    if (r.action !== SPEND_ACTION.reserve) continue;
    count++;
    const e = asObj(r.details).estimatedMicros;
    if (!r.id || charges.has(r.id) || typeof e !== "number" || !Number.isSafeInteger(e) || e < 0) {
      return { charges: null, count };
    }
    charges.set(r.id, { estimate: e, amount: e });
  }
  for (const r of rows) {
    if (!scope || r.action !== SPEND_ACTION.adjust) continue;
    const { spendId, runId, actualMicros: actual, proofV1 } = asObj(r.details);
    if (runId !== scope.runId || typeof spendId !== "string" || typeof proofV1 !== "string" || !/^[0-9a-f]{64}$/.test(proofV1)) continue;
    const charge = charges.get(spendId);
    if (!charge || typeof actual !== "number" || !Number.isSafeInteger(actual) || actual < 0 || actual > charge.estimate) continue;
    const expected = adjustmentProof(scope, spendId, charge.estimate, actual);
    if (expected && timingSafeEqual(Buffer.from(proofV1, "hex"), Buffer.from(expected, "hex"))) {
      charge.amount = Math.min(charge.amount, actual);
    }
  }
  return { charges: new Map([...charges].map(([id, { amount }]) => [id, amount])), count };
}

export interface SpendReader {
  activityLog: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    findMany(args: any): PromiseLike<LogRow[]>;
  };
}
export interface SpendWriter extends SpendReader {
  activityLog: SpendReader["activityLog"] & {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    create(args: any): PromiseLike<{ id: string }>;
  };
}
export interface SpendTx extends Omit<RightReader, "activityLog"> {
  activityLog: SpendWriter["activityLog"] & RightReader["activityLog"];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $executeRaw(strings: TemplateStringsArray, ...values: any[]): PromiseLike<unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $queryRaw(strings: TemplateStringsArray, ...values: any[]): PromiseLike<unknown>;
  /** PR-4a: the grant is spent in the same transaction (`consumeGrant` needs findMany + updateMany, and reads who decided). */
  approval: GrantClient["approval"];
}
export interface SpendDeps {
  db: SpendWriter & {
    run: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      findFirst(args: any): PromiseLike<{ status: string } | null>;
    };
  };
  /** RLS-bound multi-statement unit (`tenantTx`). */
  tx: <T>(fn: (tx: SpendTx) => Promise<T>, options?: { isolationLevel?: "ReadCommitted" }) => Promise<T>;
}

const spendRowsWhere = (tenantId: string, runId: string) => ({
  tenantId,
  resource: "run",
  resourceId: runId,
  action: { in: [SPEND_ACTION.reserve, SPEND_ACTION.adjust] },
});

async function readRecorded(db: SpendReader, tenantId: string, runId: string) {
  const rows = await db.activityLog.findMany({
    where: spendRowsWhere(tenantId, runId),
    select: { id: true, action: true, details: true },
    orderBy: { createdAt: "asc" },
    take: SPEND_READ_CAP,
  });
  // A7: a full page may be cut off → the sum could be too low → unreadable (the callers refuse; before PR-4a this was silent)
  if (rows.length >= SPEND_READ_CAP) throw new Error("spend record read reached its cap");
  return sumRecordedSpend(rows, { tenantId, runId });
}

export type GateOutcome = { ok: true } | { ok: false; gate: PaidGate; error: string };

/**
 * Run-time gates, read from the database NOW and evaluated in order. Everything unreadable refuses. Called immediately before
 * the approval grant is spent, so a refusal here leaves the human's approval untouched and (no grant yet) shows no card.
 */
export async function checkPaidCallGates(
  deps: SpendDeps,
  a: { tenantId: string; runId: string; estimateMicros: number | null; spend: PaidSpend; rateLimited?: string | null;
    /** ONY-07: only to open a card while the run waits for a parallel step. The reservation still needs exactly RUNNING. */
    waitingOk?: boolean },
): Promise<GateOutcome> {
  let runStatus: string | null;
  try {
    // tenant-scoped through the run's pipeline company, like the hierarchical gate
    const run = await deps.db.run.findFirst({
      where: { id: a.runId, pipeline: { company: { tenantId: a.tenantId } } },
      select: { status: true },
    });
    runStatus = run?.status ?? null;
  } catch {
    runStatus = null;
  }
  if (a.waitingOk && runStatus === "WAITING_APPROVAL") runStatus = "RUNNING";
  let recorded = { micros: 0, count: 0 };
  if (runStatus === "RUNNING") {
    try {
      const ownBefore = a.spend.ownWrittenMicros();
      recorded = await readRecorded(deps.db, a.tenantId, a.runId);
      a.spend.noteRecorded(recorded.micros, ownBefore);
    } catch {
      return { ok: false, gate: "budget", error: "the spend record of this run could not be read; the action was not run" };
    }
  }
  const verdict = evaluatePaidGates({
    runStatus,
    estimateMicros: a.estimateMicros,
    limitMicros: a.spend.limitMicros(),
    loopRemainingMicros: a.spend.loopRemainingMicros(),
    committedMicros: a.spend.committedMicros(),
    recordedMicros: recorded.micros,
    recordedCount: recorded.count,
    ...(a.rateLimited !== undefined ? { rateLimited: a.rateLimited } : {}),
  });
  return verdict;
}

export interface ReserveArgs {
  tenantId: string;
  runId: string;
  runStepId?: string;
  toolName: string;
  approvalId: string;
  estimateMicros: number;
  spend: PaidSpend;
  /** PR-4b: who pays; default "platform" (the PR-3 label). */
  paidBy?: PaidBy;
}

/**
 * Write the spend row BEFORE the handler runs, under a per-run advisory lock: the budget and the call cap are re-checked
 * against the rows of EVERY loop of the run inside the same transaction that inserts the row, so two parallel steps can never
 * both pass on a stale read. The row is the only thing written; a failure leaves nothing behind and the handler is not called.
 */
export async function reserveSpend(deps: SpendDeps, a: ReserveArgs): Promise<{ ok: true; spendId: string } | { ok: false; gate: PaidGate | "record"; error: string }> {
  let release: (() => void) | undefined;
  try {
    const result = await deps.tx(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${a.runId}))`;
      // r2 N2: the run is re-read HERE, under the lock and with a row lock (FOR SHARE: a cancel or pause that is writing waits for
      // this transaction or is seen by it), so a cancel that landed after the gate read still stops the call. Exactly RUNNING or
      // refuse; unreadable (or not this tenant's run) refuses. Nothing is written on refusal.
      const stateRows = (await tx.$queryRaw`SELECT r.status::text AS status FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id WHERE r.id = ${a.runId} AND c.tenant_id = ${a.tenantId} FOR SHARE OF r`) as Array<{ status: string }>;
      if (stateRows[0]?.status !== "RUNNING") {
        return { ok: false as const, gate: "run_state" as const, error: "the run is not running; the paid call was not started" };
      }
      const ownBefore = a.spend.ownWrittenMicros();
      const recorded = await readRecorded(tx, a.tenantId, a.runId);
      a.spend.noteRecorded(recorded.micros, ownBefore);
      const verdict = evaluateBudgetAndCap({
        estimateMicros: a.estimateMicros,
        limitMicros: a.spend.limitMicros(),
        loopRemainingMicros: a.spend.loopRemainingMicros(),
        // loop-own paid charges are inside `recorded` once written, and are NOT part of committedMicros: no double count
        committedMicros: a.spend.committedMicros(),
        recordedMicros: recorded.micros,
        recordedCount: recorded.count,
      });
      if (!verdict.ok) return verdict;
      release = a.spend.holdLoopShare(a.estimateMicros);
      const row = await tx.activityLog.create({
        data: {
          tenantId: a.tenantId,
          actor: "system",
          action: SPEND_ACTION.reserve,
          resource: "run",
          resourceId: a.runId,
          details: {
            runId: a.runId,
            runStepId: a.runStepId ?? null,
            toolName: a.toolName,
            approvalId: a.approvalId,
            estimatedUsd: microsToUsd(a.estimateMicros),
            estimatedMicros: a.estimateMicros,
            paidBy: a.paidBy ?? "platform",
          },
        },
      });
      return { ok: true as const, spendId: row.id };
      // the lock + re-read design needs READ COMMITTED: a snapshot taken before the lock would hide a row committed while waiting
    }, { isolationLevel: "ReadCommitted" });
    if (result.ok) a.spend.noteWritten(a.estimateMicros); // only once the row is committed
    return result;
  } catch {
    return { ok: false, gate: "record", error: "the spend could not be recorded; the action was not run" };
  } finally {
    release?.();
  }
}

export interface ReserveConsumeArgs {
  effectKey?: string;
  tenantId: string;
  runId: string;
  runStepId?: string;
  toolName: string;
  estimateMicros: number;
  spend: PaidSpend;
  /** The action the grant must be bound to (tenant, run, hash). */
  expected: ExpectedGrant;
  /** A replay names its OWN approval (A4); absent = the oldest eligible grant (model path). */
  grantApprovalId?: string;
  /** Per-minute limit of this tool from PAID_CALLS_PER_MINUTE (`resolvePaidMinuteLimit`); null = unknown = refuse (A2). */
  minuteLimit: number | null;
  /** PR-4b: who pays (from the tool's meta, `resolvePaidBy`); written on the spend row. */
  paidBy: PaidBy;
  /**
   * ENT-06 e: more limits, checked inside the reservation transaction; a text refuses (nothing written, the grant stays).
   * `month` runs before every other lock (it takes the tenant's spend fence, which the admission and the spend store take first).
   * `install` runs after the gates and holds the connector install's spend row until the commit.
   */
  month?: (tx: SpendTx) => Promise<string | null>;
  install?: (tx: SpendTx) => Promise<string | null>;
  /** The connector install that is paid, written on the spend row. */
  installationId?: string;
  /**
   * Under the provider spend cap: the row is marked, so that every limit the cap checks counts it (lib/connector-ceiling.ts).
   * `periodStart` is the month `month` looked at: when the row would fall into another one, all is decided once more.
   * `scope` goes on the row, so that it still counts for the right company, project and agent when its run is deleted.
   * `reserved` runs last, in the same transaction.
   */
  ceiling?: { periodStart: () => Date | undefined; scope: () => { companyId: string; projectId: string; agentId: string } | undefined; reserved: (tx: SpendTx, spendId: string) => Promise<void> };
}

/** The month turned between the look at the limits and the row. Rolled back, nothing written. */
class PeriodTurned extends Error {}

export type ReserveConsumeResult =
  | { ok: true; spendId: string; approvalId: string }
  /** Refused INSIDE the transaction: nothing was written, the grant is intact; the caller reports "not run" (temporary). */
  | { ok: false; kind: "refused"; gate: PaidGate | "record"; error: string }
  /** The grant could not be spent (none, used, expired, outside the 30-minute window, changed): nothing was written. */
  | { ok: false; kind: "grant"; reason: GrantRejection; lapsed?: string[] };

/**
 * BRA-227 PR-4a (A1/A2/A3): ONE transaction (READ COMMITTED), in this FIXED order:
 *   0. the monthly limits, when asked for (ENT-06 e: the spend fence first) · 1. run lock · 2. tenant+tool lock · 3. the run is exactly RUNNING (FOR SHARE) + the database clock + the last-minute count of this
 *   tenant's spend rows for this tool · 4. the record of the run (budget, call cap; a read that hits the cap is unreadable) ·
 *   5. the gates in `PAID_GATE_ORDER` (the per-minute limit last) · 6. the grant, spent by compare-and-set with the DATABASE clock
 *   (use window, own approval id) · 7. the `tool.spend` row (created_at = the database clock) · commit.
 * The handler runs only after the commit, so a refusal anywhere above writes nothing and leaves the grant intact (the caller says
 * "not run"); a crash after the commit leaves the grant burnt and the estimate counted ("may have run"). The lock order is the same
 * in every caller (run first, then tenant+tool), so two reservations can never wait for each other. Anything unreadable refuses.
 */
export async function reserveAndConsume(deps: SpendDeps, a: ReserveConsumeArgs, again = true): Promise<ReserveConsumeResult> {
  let release: (() => void) | undefined;
  try {
    const result = await deps.tx(async (tx) => {
      // FIRST statement: a lock wait is bounded (SET LOCAL semantics: set_config(..., is_local = true)). On expiry the statement fails, the
      // transaction rolls back (nothing written, the grant stays) and the catch below answers "not run" (temporary). Never "ran", never permanent.
      await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${PAID_LOCK_TIMEOUT_MS}ms`}, true)`;
      const overMonth = await a.month?.(tx);
      if (overMonth) return { ok: false as const, kind: "refused" as const, gate: "budget" as const, error: overMonth };
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${a.runId}))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('paid-tool'), hashtext(${`${a.tenantId}:${a.toolName}`}))`;
      // The run is re-read here under the locks with a row lock (FOR SHARE: a cancel or pause that is writing waits for this
      // transaction or is seen by it); the same statement reads the DATABASE clock (`clock_timestamp()`, not the application clock and
      // not `now()`: the transaction may have waited for the locks). Exactly RUNNING or refuse; unreadable / not this tenant's run refuses.
      const stateRows = (await tx.$queryRaw`SELECT r.status::text AS status, clock_timestamp() AS now FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id WHERE r.id = ${a.runId} AND c.tenant_id = ${a.tenantId} FOR SHARE OF r`) as Array<{ status: string; now: unknown }>;
      const state = stateRows[0];
      if (state?.status !== "RUNNING") {
        return { ok: false as const, kind: "refused" as const, gate: "run_state" as const, error: "the run is not running; the paid call was not started" };
      }
      const now = state.now;
      if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
        return { ok: false as const, kind: "refused" as const, gate: "record" as const, error: "the database clock could not be read; the action was not run" };
      }
      const period = a.ceiling?.periodStart();
      if (period && (now.getUTCFullYear() !== period.getUTCFullYear() || now.getUTCMonth() !== period.getUTCMonth())) throw new PeriodTurned();
      // The per-minute count: this tenant's `tool.spend` rows of THIS tool in the last 60 s (rows are written BEFORE the handler, so an
      // in-flight call counts). Under the tenant+tool lock above, so no concurrent caller can pass the same free slot. `created_at` is a
      // naive UTC timestamp (Prisma writes UTC), so the clock is turned into UTC before comparing, whatever the session time zone is.
      const countRows = (await tx.$queryRaw`SELECT count(*)::int AS recent FROM activity_log al WHERE al.tenant_id = ${a.tenantId} AND al.action = 'tool.spend' AND al.details->>'toolName' = ${a.toolName} AND al.created_at >= (clock_timestamp() AT TIME ZONE 'UTC') - interval '60 seconds'`) as Array<{ recent: unknown }>;
      const ownBefore = a.spend.ownWrittenMicros();
      const recorded = await readRecorded(tx, a.tenantId, a.runId);
      a.spend.noteRecorded(recorded.micros, ownBefore);
      const recent = countRows[0]?.recent;
      let rateLimited: string;
      if (a.minuteLimit === null) rateLimited = "the per-minute limit of this paid tool is not known; the action was not run";
      else if (typeof recent !== "number" || !Number.isSafeInteger(recent) || recent < 0) rateLimited = "the per-minute count of this paid tool could not be read; the action was not run";
      else rateLimited = recent >= a.minuteLimit ? `Rate limit exceeded: ${recent}/${a.minuteLimit} paid calls/min for "${a.toolName}"` : "";
      const verdict = evaluatePaidGates({
        runStatus: "RUNNING",
        estimateMicros: a.estimateMicros,
        limitMicros: a.spend.limitMicros(),
        loopRemainingMicros: a.spend.loopRemainingMicros(),
        // loop-own paid charges are inside `recorded` once written, and are NOT part of committedMicros: no double count
        committedMicros: a.spend.committedMicros(),
        recordedMicros: recorded.micros,
        recordedCount: recorded.count,
        rateLimited,
      });
      if (!verdict.ok) return { ok: false as const, kind: "refused" as const, gate: verdict.gate, error: verdict.error };
      const overInstall = await a.install?.(tx);
      if (overInstall) return { ok: false as const, kind: "refused" as const, gate: "budget" as const, error: overInstall };
      release = a.spend.holdLoopShare(a.estimateMicros);
      // the paid path ALWAYS applies the 30-minute window (not tied to any flag)
      const grant = await consumeGrant(tx, a.expected, now, { useWindow: true, ...(a.grantApprovalId !== undefined ? { approvalId: a.grantApprovalId } : {}) });
      if (!grant.ok) return { ok: false as const, kind: "grant" as const, reason: grant.reason, ...(grant.lapsed ? { lapsed: grant.lapsed } : {}) };
      // A uniqueness conflict rolls back the grant CAS and the spend together.
      if (a.effectKey) {
        await tx.$executeRaw`INSERT INTO task_effects (tenant_id, run_id, effect_key)
          VALUES (${a.tenantId}, ${a.runId}, ${a.effectKey})`;
      }
      // the audit row of the consumption is written in the SAME transaction as the compare-and-set (no spent grant without its row)
      await tx.activityLog.create({
        data: {
          tenantId: a.tenantId,
          actor: "system",
          action: "approval.consumed",
          resource: "approval",
          resourceId: grant.approvalId,
          details: { toolName: a.toolName, runId: a.runId, amountUsd: microsToUsd(a.estimateMicros) },
        },
      });
      const row = await tx.activityLog.create({
        data: {
          tenantId: a.tenantId,
          actor: "system",
          action: SPEND_ACTION.reserve,
          resource: "run",
          resourceId: a.runId,
          createdAt: now, // the database clock: the per-minute window compares this column with the same clock
          details: {
            runId: a.runId,
            runStepId: a.runStepId ?? null,
            toolName: a.toolName,
            approvalId: grant.approvalId,
            estimatedUsd: microsToUsd(a.estimateMicros),
            estimatedMicros: a.estimateMicros,
            paidBy: a.paidBy ?? "platform",
            ...(a.installationId ? { installationId: a.installationId } : {}),
            ...(a.ceiling ? { ceiling: true, ...a.ceiling.scope() } : {}),
          },
        },
      });
      await a.ceiling?.reserved(tx, row.id);
      return { ok: true as const, spendId: row.id, approvalId: grant.approvalId };
      // the locks + re-read design needs READ COMMITTED: a snapshot taken before the locks would hide a row committed while waiting
    }, { isolationLevel: "ReadCommitted" });
    if (result.ok) a.spend.noteWritten(a.estimateMicros); // only once the row is committed
    return result;
  } catch (err) {
    if (err instanceof PeriodTurned && again) return reserveAndConsume(deps, a, false);
    return { ok: false, kind: "refused", gate: "record", error: "the spend could not be recorded; the action was not run" };
  } finally {
    release?.();
  }
}

/** Result of a call that ran (append-only). Best effort: the reserve row already carries the money. */
export async function recordSpendResult(
  db: SpendWriter,
  a: { tenantId: string; runId: string; spendId: string; outcome: SpendOutcome;
    /** What the outside service says it charged, when that is more than the estimate. It only ever raises what counts. */
    billedMicros?: number },
): Promise<boolean> {
  try {
    await db.activityLog.create({
      data: {
        tenantId: a.tenantId,
        actor: "system",
        action: SPEND_ACTION.result,
        resource: "run",
        resourceId: a.runId,
        details: { spendId: a.spendId, runId: a.runId, outcome: a.outcome, ...(a.billedMicros !== undefined ? { billedMicros: a.billedMicros } : {}) },
      },
    });
    return true;
  } catch {
    return false;
  }
}

/** A real cost the handler reported, as `{ costUsd }` on its output; null when it reported none (the estimate then stays). */
export function reportedCostUsd(output: unknown): number | null {
  const c = asObj(output).costUsd;
  return usdToMicros(c) === null ? null : (c as number);
}

/** min(actual, estimate) correction row; never raises the record. */
export async function recordSpendAdjust(
  db: SpendWriter,
  a: { tenantId: string; runId: string; spendId: string; estimateMicros: number; actualUsd: number },
): Promise<boolean> {
  const actual = usdToMicros(a.actualUsd);
  if (actual === null || !Number.isSafeInteger(a.estimateMicros) || a.estimateMicros < 0) return false;
  try {
    const actualMicros = Math.min(actual, a.estimateMicros);
    const proofV1 = adjustmentProof(a, a.spendId, a.estimateMicros, actualMicros);
    if (!proofV1) return false;
    await db.activityLog.create({
      data: {
        tenantId: a.tenantId,
        actor: "system",
        action: SPEND_ACTION.adjust,
        resource: "run",
        resourceId: a.runId,
        details: { spendId: a.spendId, runId: a.runId, actualMicros, proofV1 },
      },
    });
    return true;
  } catch {
    return false;
  }
}


/**
 * PR-4b (D-2): the per-minute limit as a PRE-GATE, read BEFORE a card is opened or a grant is looked at: a full minute (or a limit / count that
 * cannot be read) ends the call with a temporary refusal and no card. NOT authoritative: the exact check stays in `reserveAndConsume`, under
 * the tenant+tool lock. Same count as there (this tenant's `tool.spend` rows of this tool in the last 60 s, database clock). Returns the
 * refusal text, or null while there is room.
 */
export async function paidMinutePreGate(deps: SpendDeps, a: { tenantId: string; toolName: string; minuteLimit: number | null }): Promise<string | null> {
  if (a.minuteLimit === null) return "the per-minute limit of this paid tool is not known; the action was not run";
  try {
    const rows = await deps.tx(async (tx) => (await tx.$queryRaw`SELECT count(*)::int AS recent FROM activity_log al WHERE al.tenant_id = ${a.tenantId} AND al.action = 'tool.spend' AND al.details->>'toolName' = ${a.toolName} AND al.created_at >= (clock_timestamp() AT TIME ZONE 'UTC') - interval '60 seconds'`) as Array<{ recent: unknown }>, { isolationLevel: "ReadCommitted" });
    const recent = rows[0]?.recent;
    if (typeof recent !== "number" || !Number.isSafeInteger(recent) || recent < 0) return "the per-minute count of this paid tool could not be read; the action was not run";
    return recent >= a.minuteLimit ? `Rate limit exceeded: ${recent}/${a.minuteLimit} paid calls/min for "${a.toolName}"` : null;
  } catch {
    return "the per-minute count of this paid tool could not be read; the action was not run";
  }
}
