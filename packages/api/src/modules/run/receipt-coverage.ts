import type { Prisma } from "@prisma/client";
import { SPEND_ACTION, SPEND_READ_CAP, sumRecordedSpend } from "../approval/paid-spend";

// MAL-03 coverage: what a run's provider receipts do NOT cover. Read in the
// caller's repeatable-read transaction together with the receipts themselves.
// Settled-only: an open hold is pending, never an amount; an unpriced call is
// counted as a call with its reported tokens, never as a cost.
export const UNPRICED_ACTION = "model.cost.unknown";
/**
 * EK1-04: a send to the tenant's own CUSTOM endpoint, which may be a paid service at a price we do not know. Counted here like an
 * unpriced call; a separate action because budgets must not read it (own endpoints are exempt).
 */
export const OWN_ENDPOINT_ACTION = "model.endpoint.call";
/** Calls without an amount of ours. */
export const NO_PRICE: ReadonlySet<string> = new Set([UNPRICED_ACTION, OWN_ENDPOINT_ACTION]);
const COVERAGE_READ_CAP = 1000;
export const SESSION_COVERAGE_RUN_CAP = 50;
const TERMINAL = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

type Tx = Prisma.TransactionClient;
export type Held = { heldCalls: number; pending: number; settledMicros: bigint };
export type RunCoverage = {
  version: "run-receipt-coverage.v1";
  heldCalls: number;
  pending: number;
  unpricedCalls: number;
  unpricedTokens: { inputTokens: number; outputTokens: number } | null;
  toolCharges: number;
  outsideMicroUsd: string | null;
  covered: boolean;
};

const micros = (value: unknown): bigint | null => {
  if (value === null || value === undefined) return 0n;
  const text = String(value);
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(text);
  return match ? BigInt(match[1]) * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0")) : null;
};
const count = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Pure part: classify the run's ledger rows against its settled receipts. */
export function classifyCoverage(
  held: Held,
  entries: readonly { id: string; action: string; details: unknown }[],
  // `detail`: cost beyond receipts step by step and model by model (receipt-causes.ts);
  // null = it could not be told, undefined = totals only.
  recorded: { run: unknown; steps: unknown; terminal: boolean; detail?: bigint | null },
  scope: { tenantId: string; runId: string },
): RunCoverage | null {
  const { heldCalls, pending, settledMicros } = held;
  if (!count(heldCalls) || !count(pending) || pending > heldCalls || settledMicros < 0n) return null;
  let unpricedCalls = 0;
  let input = 0;
  let output = 0;
  let tokensKnown = true;
  const tools: { id: string; action: string; details: unknown }[] = [];
  for (const entry of entries) {
    if (entry.action === SPEND_ACTION.reserve || entry.action === SPEND_ACTION.adjust) {
      tools.push(entry);
      continue;
    }
    if (!NO_PRICE.has(entry.action)) return null;
    // One row per answered turn and per failed send that may have been charged (own endpoints: per turn attempt), so a retried step counts twice.
    unpricedCalls++;
    const d = entry.details as Record<string, unknown> | null;
    if (count(d?.inputTokens) && count(d?.outputTokens)) {
      input += d!.inputTokens as number;
      output += d!.outputTokens as number;
    } else tokensKnown = false;
  }
  const toolCharges = tools.filter(t => t.action === SPEND_ACTION.reserve).length;
  const toolSpend = sumRecordedSpend(tools, scope);
  const run = micros(recorded.run);
  const steps = micros(recorded.steps);
  let outside: bigint | null = null;
  // An open hold may have a fail-expensive estimate inside the run cost, and a
  // live run can still record cost without a new receipt revision (a streamed
  // frame is not refreshed then). So the gap is known only for a finished run
  // with every hold closed; before that it is null, never a stale zero. Same
  // rule as MAL-01's outside ledger: run/step cost beyond settled receipts, or
  // paid tools, whichever is higher. The step and model detail is never netted, so
  // a settled amount missing from the run cost cannot mask an equal unheld cost.
  if (recorded.terminal && recorded.detail !== null && pending === 0 && run !== null && steps !== null && toolSpend.micros !== Number.MAX_SAFE_INTEGER) {
    const legacy = (run > steps ? run : steps) - settledMicros;
    const tool = BigInt(toolSpend.micros);
    outside = legacy > tool ? legacy : tool;
    if (recorded.detail !== undefined && recorded.detail > outside) outside = recorded.detail;
    if (outside < 0n) outside = 0n;
  }
  const unpricedTokens = tokensKnown && Number.isSafeInteger(input + output)
    ? { inputTokens: input, outputTokens: output } : null;
  return {
    version: "run-receipt-coverage.v1",
    heldCalls,
    pending,
    unpricedCalls,
    unpricedTokens,
    toolCharges,
    outsideMicroUsd: outside === null ? null : outside.toString(),
    covered: outside === 0n && unpricedCalls === 0 && toolCharges === 0,
  };
}

/** Paid-tool and unpriced-call rows of one run. Null when over the read cap. */
export async function readRunEntries(tx: Tx, tenantId: string, runId: string) {
  const entries = await tx.activityLog.findMany({
    where: { tenantId, actor: "system", resource: "run", resourceId: runId,
      action: { in: [...NO_PRICE, SPEND_ACTION.reserve, SPEND_ACTION.adjust] } },
    select: { id: true, action: true, details: true }, orderBy: { id: "asc" }, take: COVERAGE_READ_CAP + 1,
  });
  if (entries.length > COVERAGE_READ_CAP ||
      entries.filter(e => !NO_PRICE.has(e.action)).length >= SPEND_READ_CAP) return null;
  return entries;
}

/** Coverage of one run, read inside the caller's transaction. Null when unreadable. */
export async function readRunCoverage(tx: Tx, tenantId: string, runId: string, held: Held,
  entries: readonly { id: string; action: string; details: unknown }[], detail: bigint | null): Promise<RunCoverage | null> {
  const run = await tx.run.findFirst({ where: { id: runId, pipeline: { company: { tenantId } } }, select: { costUsd: true, status: true } });
  if (!run) return null;
  const steps = await tx.runStep.aggregate({ where: { runId, run: { pipeline: { company: { tenantId } } } }, _sum: { costUsd: true } });
  // A stopped run can leave a step RUNNING whose in-flight turn still records
  // cost afterwards, so the run is settled only when no step is running.
  const running = await tx.runStep.count({ where: { runId, status: "RUNNING", run: { pipeline: { company: { tenantId } } } } });
  return classifyCoverage(held, entries, { run: run.costUsd, steps: steps._sum.costUsd, terminal: TERMINAL.has(run.status) && running === 0, detail }, { tenantId, runId });
}

/**
 * Coverage over the listed member runs only. Membership completeness stays
 * unproven (`complete: false`), so every field is named for listed runs and
 * none of it is a session total.
 */
export function sessionCoverage(closed: boolean, runs: readonly (RunCoverage & { settledMicros: bigint })[]) {
  let settled = 0n;
  let outside: bigint | null = 0n;
  let heldCalls = 0;
  let pending = 0;
  let unpricedCalls = 0;
  let toolCharges = 0;
  for (const run of runs) {
    settled += run.settledMicros;
    heldCalls += run.heldCalls;
    pending += run.pending;
    unpricedCalls += run.unpricedCalls;
    toolCharges += run.toolCharges;
    outside = outside === null || run.outsideMicroUsd === null ? null : outside + BigInt(run.outsideMicroUsd);
  }
  return {
    version: "work-session-coverage.v1",
    listedRuns: runs.length,
    listedSettledMicroUsd: settled.toString(),
    heldCalls,
    pending,
    unpricedCalls,
    toolCharges,
    outsideMicroUsd: outside === null ? null : outside.toString(),
    listedRunsCovered: closed && runs.length > 0 && runs.every(run => run.covered),
  } as const;
}
