import type { Prisma } from "@prisma/client";

// EK1-04 (BRA-393): a work session total, matched call by call against the
// #731 ledger. Reported only when nothing sits outside it at this snapshot:
// membership closed, every member run finished and covered (MAL-03), no open
// hold, every recorded run cost equal to its settled receipts. Each provider
// call (callId, one per run/step/turn attempt) is counted once, however many
// times its turn was redelivered or settled late. A retry that answered again
// is a new attempt and a new, real call.
type Tx = Prisma.TransactionClient;

export const SESSION_LEDGER_READ_CAP = 5000;
const SPEND = "model.spend";
const TOKENS = "model.receipt.tokens";
// hold-settlement.ts: an open hold with no receipt within the grace period is
// closed at its maximum. That is a budget-safe estimate, not a receipt.
const WORST_CASE = "model.hold.settled-worst-case";
// A FAILED run can be retried and a FAILED or ROLLED_BACK step rerun, adding calls later. Not a step of a cancelled run, nor an attempt
// with a newer one that is done: the rerun route refuses both (run/router.ts).
const FINAL_RUN = new Set(["COMPLETED", "CANCELLED"]);
const RERUNNABLE_STEP = ["FAILED", "ROLLED_BACK"] as const;

export type Hold = { runId: string; callId: string; stepId: string; state: string; actual: bigint | null };
export type LedgerRow = { resourceId: string; action: string; details: unknown };
export type RunState = { id: string; status: string; costUsd: unknown; stepCostUsd: unknown; rerunnableSteps: number };
export type CoverageGate = { listedRuns: number; pending: number; listedSettledMicroUsd: string; listedRunsCovered: boolean } | null;
type Reason = "open" | "not-covered" | "estimated" | "unreadable";

export type SessionTotals =
  | { version: "work-session-totals.v1"; status: "unknown"; reason: Reason; final: false; totalMicroUsd: null; calls: null; tokens: null }
  | { version: "work-session-totals.v1"; status: "mismatch"; final: false; totalMicroUsd: null; calls: null; tokens: null }
  | {
      version: "work-session-totals.v1";
      status: "matched";
      // false: a member run or step can still be retried, which would add calls
      final: boolean;
      totalMicroUsd: string;
      calls: number;
      tokens: { inputTokens: number; outputTokens: number } | null;
    };

const VERSION = "work-session-totals.v1" as const;
const unknown = (reason: Reason): SessionTotals =>
  ({ version: VERSION, status: "unknown", reason, final: false, totalMicroUsd: null, calls: null, tokens: null });
const MISMATCH: SessionTotals = { version: VERSION, status: "mismatch", final: false, totalMicroUsd: null, calls: null, tokens: null };
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const micros = (value: unknown): bigint | null => {
  if (value === null || value === undefined) return 0n;
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(value));
  return match ? BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0")) : null;
};

/**
 * Pure matcher. `holds`, `runs` and `ledger` must come from the same
 * repeatable-read snapshot as the membership and coverage, scoped to the
 * session's runs.
 */
export function matchSessionTotals(input: {
  closed: boolean;
  runIds: readonly string[];
  coverage: CoverageGate;
  holds: readonly Hold[];
  runs: readonly RunState[];
  ledger: readonly LedgerRow[] | null;
}): SessionTotals {
  const { closed, runIds, coverage, holds, runs, ledger } = input;
  if (!closed) return unknown("open");
  if (!coverage || coverage.listedRuns !== runIds.length || runIds.length === 0) return unknown("unreadable");
  if (!coverage.listedRunsCovered || coverage.pending !== 0) return unknown("not-covered");
  if (!ledger || runs.length !== runIds.length) return unknown("unreadable");
  const members = new Set(runIds);
  // Settled holds are the calls. Cancelled holds are proven no-charge.
  const calls = new Map<string, Hold & { actual: bigint }>();
  const cancelled = new Set<string>();
  const perRun = new Map<string, bigint>(runIds.map(id => [id, 0n]));
  for (const hold of holds) {
    if (!members.has(hold.runId) || !hold.callId || calls.has(hold.callId) || cancelled.has(hold.callId)) return MISMATCH;
    if (hold.state === "cancelled" && hold.actual === null) {
      cancelled.add(hold.callId);
      continue;
    }
    if (hold.state !== "settled" || typeof hold.actual !== "bigint" || hold.actual < 0n) return unknown("not-covered");
    calls.set(hold.callId, { ...hold, actual: hold.actual });
    perRun.set(hold.runId, (perRun.get(hold.runId) ?? 0n) + hold.actual);
  }
  // The recorded cost (run total or step sum, whichever is higher: the same
  // rule as coverage) must equal the settled receipts. Coverage only proves it
  // is not higher; a lower one is a recording gap (the runner documents run
  // totals that lag after a takeover or step rerun), so no total, no conflict.
  let final = true;
  const listed = new Set<string>();
  for (const run of runs) {
    const settled = perRun.get(run.id);
    const total = micros(run.costUsd);
    const steps = micros(run.stepCostUsd);
    if (settled === undefined || total === null || steps === null || listed.has(run.id)) return unknown("unreadable");
    listed.add(run.id);
    if ((total > steps ? total : steps) !== settled) return unknown("not-covered");
    if (!FINAL_RUN.has(run.status) || run.rerunnableSteps !== 0) final = false;
  }
  const posted = new Set<string>();
  const tokens = new Map<string, { input: number; output: number }>();
  let tokensKnown = true;
  let estimated = false;
  for (const row of ledger) {
    if (row.action !== SPEND && row.action !== TOKENS && row.action !== WORST_CASE) continue;
    const d = row.details as Record<string, unknown> | null;
    const id = typeof d?.callId === "string" ? d.callId : undefined;
    const call = id === undefined ? undefined : calls.get(id);
    const placed = !!call && row.resourceId === call.runId && d?.runStepId === call.stepId;
    if (row.action === WORST_CASE) {
      // An estimate closed this call: never shown as a matched receipt total.
      if (!placed) return MISMATCH;
      estimated = true;
      continue;
    }
    if (row.action === SPEND) {
      // One posting per settlement (spend-store). A second one, or one we
      // cannot place on a settled call of this session, is a mismatch.
      const text = d?.actualMicros;
      if (!placed || !call || posted.has(call.callId) || typeof text !== "string" || !/^\d+$/.test(text) ||
          BigInt(text) !== call.actual) return MISMATCH;
      posted.add(call.callId);
      continue;
    }
    // Tokens on a proven no-charge call, or on a call this session does not have, contradict the receipts.
    if (id === undefined || !call) return MISMATCH;
    const i = d?.inputTokens;
    const o = d?.outputTokens;
    // Misplaced, malformed or repeated token rows: keep the total, drop the tokens.
    if (!placed || !count(i) || !count(o) || tokens.has(call.callId)) {
      tokensKnown = false;
      continue;
    }
    tokens.set(call.callId, { input: i, output: o });
  }
  if (posted.size !== calls.size) return MISMATCH;
  if (estimated) return unknown("estimated");
  let total = 0n;
  for (const call of calls.values()) total += call.actual;
  // Consistency check only: both sums come from the same snapshot of holds.
  if (total.toString() !== coverage.listedSettledMicroUsd) return MISMATCH;
  let inTok = 0;
  let outTok = 0;
  for (const pair of tokens.values()) {
    inTok += pair.input;
    outTok += pair.output;
  }
  const known = tokensKnown && tokens.size === calls.size && Number.isSafeInteger(inTok) && Number.isSafeInteger(outTok);
  return {
    version: VERSION,
    status: "matched",
    final,
    totalMicroUsd: total.toString(),
    calls: calls.size,
    tokens: known ? { inputTokens: inTok, outputTokens: outTok } : null,
  };
}

/** Holds, run states and ledger rows of the session's runs, in the caller's transaction. Null ledger when over the read cap. */
export async function readSessionLedger(tx: Tx, tenantId: string, runIds: readonly string[]) {
  const ids = [...runIds];
  const holds = await tx.spendHold.findMany({
    where: { tenantId, runId: { in: ids } },
    select: { runId: true, callId: true, stepId: true, state: true, actual: true },
    orderBy: { callId: "asc" },
  });
  const own = { pipeline: { company: { tenantId } } };
  const rows = await tx.run.findMany({ where: { id: { in: ids }, tenantId, ...own }, select: { id: true, status: true, costUsd: true } });
  const attempts = { stepIndex: true, name: true, createdAt: true, runId: true };
  const again = await tx.runStep.findMany({
    where: { runId: { in: ids }, status: { in: [...RERUNNABLE_STEP] }, run: { ...own, status: { not: "CANCELLED" } } }, select: attempts });
  const done = again.length === 0 ? [] : await tx.runStep.findMany({
    where: { runId: { in: [...new Set(again.map(s => s.runId))] }, status: "COMPLETED", run: own }, select: attempts });
  const sums = await tx.runStep.groupBy({ by: ["runId"], where: { runId: { in: ids }, run: own }, _sum: { costUsd: true } });
  const rerunnable = new Map<string, number>();
  for (const s of again) {
    if (done.some(d => d.runId === s.runId && d.stepIndex === s.stepIndex && d.name === s.name && d.createdAt > s.createdAt)) continue;
    rerunnable.set(s.runId, (rerunnable.get(s.runId) ?? 0) + 1);
  }
  const stepCost = new Map(sums.map(s => [s.runId, s._sum.costUsd]));
  const runs: RunState[] = rows.map(r => ({ id: r.id, status: r.status, costUsd: r.costUsd,
    stepCostUsd: stepCost.get(r.id) ?? null, rerunnableSteps: rerunnable.get(r.id) ?? 0 }));
  const entries = await tx.activityLog.findMany({
    where: { tenantId, actor: "system", resource: "run", resourceId: { in: ids }, action: { in: [SPEND, TOKENS, WORST_CASE] } },
    select: { resourceId: true, action: true, details: true },
    orderBy: { id: "asc" },
    take: SESSION_LEDGER_READ_CAP + 1,
  });
  const ledger = entries.length > SESSION_LEDGER_READ_CAP ? null
    : entries.map(row => ({ resourceId: row.resourceId ?? "", action: row.action, details: row.details }));
  return { holds, runs, ledger };
}
