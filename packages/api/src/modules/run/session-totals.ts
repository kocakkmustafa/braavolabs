import type { Prisma } from "@prisma/client";

// EK1-04 (BRA-393): a work session total, matched call by call against the
// #731 ledger. Reported only when nothing can still change or sit outside it:
// membership closed, every member run finished and covered (MAL-03), no open
// hold. Each provider call (callId, one per run/step/turn attempt) is counted
// once, however many times its turn was retried, redelivered or settled late.
type Tx = Prisma.TransactionClient;

export const SESSION_LEDGER_READ_CAP = 5000;
const SPEND = "model.spend";
const TOKENS = "model.receipt.tokens";

export type Hold = { runId: string; callId: string; stepId: string; state: string; actual: bigint | null };
export type LedgerRow = { resourceId: string; action: string; details: unknown };
export type CoverageGate = { listedRuns: number; pending: number; listedSettledMicroUsd: string; listedRunsCovered: boolean } | null;

export type SessionTotals =
  | { version: "work-session-totals.v1"; status: "unknown"; reason: "open" | "not-covered" | "unreadable"; totalMicroUsd: null; calls: null; tokens: null }
  | { version: "work-session-totals.v1"; status: "mismatch"; totalMicroUsd: null; calls: null; tokens: null }
  | {
      version: "work-session-totals.v1";
      status: "matched";
      totalMicroUsd: string;
      calls: number;
      tokens: { inputTokens: number; outputTokens: number } | null;
    };

const VERSION = "work-session-totals.v1" as const;
const unknown = (reason: "open" | "not-covered" | "unreadable"): SessionTotals =>
  ({ version: VERSION, status: "unknown", reason, totalMicroUsd: null, calls: null, tokens: null });
const MISMATCH: SessionTotals = { version: VERSION, status: "mismatch", totalMicroUsd: null, calls: null, tokens: null };
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/**
 * Pure matcher. `holds` and `ledger` must come from the same repeatable-read
 * snapshot as the membership and coverage, scoped to the session's runs.
 */
export function matchSessionTotals(input: {
  closed: boolean;
  runIds: readonly string[];
  coverage: CoverageGate;
  holds: readonly Hold[];
  ledger: readonly LedgerRow[] | null;
}): SessionTotals {
  const { closed, runIds, coverage, holds, ledger } = input;
  if (!closed) return unknown("open");
  if (!coverage || coverage.listedRuns !== runIds.length || runIds.length === 0) return unknown("unreadable");
  if (!coverage.listedRunsCovered || coverage.pending !== 0) return unknown("not-covered");
  if (!ledger) return unknown("unreadable");
  const members = new Set(runIds);
  // Settled holds are the calls. Open holds cannot exist here (pending 0);
  // cancelled holds are proven no-charge and carry no amount.
  const calls = new Map<string, Hold & { actual: bigint }>();
  const seen = new Set<string>();
  for (const hold of holds) {
    if (!members.has(hold.runId) || !hold.callId || seen.has(hold.callId)) return MISMATCH;
    seen.add(hold.callId);
    if (hold.state === "cancelled" && hold.actual === null) continue;
    if (hold.state !== "settled" || typeof hold.actual !== "bigint" || hold.actual < 0n) return unknown("not-covered");
    calls.set(hold.callId, { ...hold, actual: hold.actual });
  }
  const posted = new Map<string, bigint>();
  const tokens = new Map<string, { input: number; output: number } | null>();
  for (const row of ledger) {
    if (row.action !== SPEND && row.action !== TOKENS) continue;
    const d = row.details as Record<string, unknown> | null;
    const id = typeof d?.callId === "string" ? d.callId : undefined;
    const call = id === undefined ? undefined : calls.get(id);
    // A posting for a call the session's settled holds do not have, or on a
    // different run or step, is evidence we cannot place: never sum around it.
    if (!call || row.resourceId !== call.runId || d?.runStepId !== call.stepId) {
      if (row.action === SPEND || (id !== undefined && !seen.has(id))) return MISMATCH;
      continue;
    }
    if (row.action === SPEND) {
      const text = d?.actualMicros;
      if (typeof text !== "string" || !/^\d+$/.test(text)) return MISMATCH;
      const amount = BigInt(text);
      const prior = posted.get(call.callId);
      // The ledger writes one posting per settlement; a repeat is counted once,
      // a conflicting repeat is a mismatch.
      if ((prior !== undefined && prior !== amount) || amount !== call.actual) return MISMATCH;
      posted.set(call.callId, amount);
      continue;
    }
    const i = d?.inputTokens;
    const o = d?.outputTokens;
    const pair = count(i) && count(o) ? { input: i, output: o } : null;
    const prior = tokens.get(call.callId);
    if (prior === undefined) tokens.set(call.callId, pair);
    else if (!prior || !pair || prior.input !== pair.input || prior.output !== pair.output) tokens.set(call.callId, null);
  }
  if (posted.size !== calls.size) return MISMATCH;
  let total = 0n;
  for (const call of calls.values()) total += call.actual;
  // Cross-check with the coverage sum read from the same holds.
  if (total.toString() !== coverage.listedSettledMicroUsd) return MISMATCH;
  let inTok = 0;
  let outTok = 0;
  let known = tokens.size === calls.size;
  for (const pair of tokens.values()) {
    if (!pair) { known = false; break; }
    inTok += pair.input;
    outTok += pair.output;
  }
  if (!Number.isSafeInteger(inTok) || !Number.isSafeInteger(outTok)) known = false;
  return {
    version: VERSION,
    status: "matched",
    totalMicroUsd: total.toString(),
    calls: calls.size,
    tokens: known ? { inputTokens: inTok, outputTokens: outTok } : null,
  };
}

/** Holds and ledger rows of the session's runs, in the caller's transaction. Null ledger when over the read cap. */
export async function readSessionLedger(tx: Tx, tenantId: string, runIds: readonly string[]) {
  const holds = await tx.spendHold.findMany({
    where: { tenantId, runId: { in: [...runIds] } },
    select: { runId: true, callId: true, stepId: true, state: true, actual: true },
    orderBy: { callId: "asc" },
  });
  const rows = await tx.activityLog.findMany({
    where: { tenantId, actor: "system", resource: "run", resourceId: { in: [...runIds] }, action: { in: [SPEND, TOKENS] } },
    select: { resourceId: true, action: true, details: true },
    orderBy: { id: "asc" },
    take: SESSION_LEDGER_READ_CAP + 1,
  });
  const ledger = rows.length > SESSION_LEDGER_READ_CAP ? null
    : rows.map(row => ({ resourceId: row.resourceId ?? "", action: row.action, details: row.details }));
  return { holds, ledger };
}
