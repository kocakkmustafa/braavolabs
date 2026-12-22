/**
 * OTO-01 — external automation health and cost (read-only).
 *
 * For one connected automation (n8n / Make / Zapier / generic endpoint) report:
 *  - the last REAL success: the provider-reported finish time of the newest
 *    mirrored run whose provider status maps to COMPLETED. A successful poll is
 *    not a success of the automation: `lastPolledAt`, the connection status
 *    (ACTIVE after any readable poll), row createdAt/updatedAt and our first
 *    observation time are never used as success evidence. They are reported
 *    separately under `query`.
 *  - a delay threshold and a verdict: OK (last success within the threshold),
 *    LATE (older), NO_SUCCESS (no successful run has been seen at all).
 *  - the provider-reported cost: Make operations, or a money amount with an ISO
 *    currency from a generic (and Zapier) endpoint. n8n reports no cost. A run
 *    without a reported cost is counted as unknown, never as zero.
 *
 * Nothing here calls the provider, writes, or spends: it reads mirrored rows.
 * Behind flag EXTERNAL_AUTOMATION_HEALTH (literal "true"), OFF by default.
 */
import { tenantTx } from "../../lib/db";

export const HEALTH_FLAG = "EXTERNAL_AUTOMATION_HEALTH";
export const healthEnabled = (): boolean => process.env[HEALTH_FLAG] === "true";

/** Server default delay threshold (a connection may set its own: late_after_sec). */
export const DEFAULT_LATE_AFTER_SEC = 24 * 3600;
export const MIN_LATE_AFTER_SEC = 5 * 60;
export const MAX_LATE_AFTER_SEC = 30 * 24 * 3600;
/** A provider finish time further than this in the future is not evidence. */
export const FUTURE_SKEW_MS = 5 * 60 * 1000;
export const COST_WINDOW_DAYS = 30;
export const COST_WINDOW_MAX_RUNS = 500;

export type HealthVerdict = "OK" | "LATE" | "NO_SUCCESS";

export type RunCost =
  | { kind: "operations"; amount: number }
  | { kind: "money"; amount: number; currency: string };

export interface ThresholdInfo {
  seconds: number;
  /** "poll_floor": the value was raised to two poll intervals, so neither the connection nor the env/default value is what applies. */
  source: "server_default" | "env" | "connection" | "poll_floor";
}

/** A stored per-connection threshold is used only when it is an integer inside the bounds (the column CHECK). */
const connectionThreshold = (v: number | null | undefined): number | null =>
  typeof v === "number" && Number.isInteger(v) && v >= MIN_LATE_AFTER_SEC && v <= MAX_LATE_AFTER_SEC ? v : null;

/**
 * Threshold: the connection's own late_after_sec when set, else
 * EXTERNAL_HEALTH_LATE_AFTER_SEC, else 24 h; bounded, and never shorter than two
 * poll intervals so a normal poll gap cannot read as LATE.
 */
export function lateThreshold(
  pollIntervalSec: number,
  env: NodeJS.ProcessEnv = process.env,
  connectionLateAfterSec: number | null = null,
): ThresholdInfo {
  const own = connectionThreshold(connectionLateAfterSec);
  const raw = env.EXTERNAL_HEALTH_LATE_AFTER_SEC;
  // Digits only; a value too large to represent is clamped to the maximum below.
  const digits = raw != null && /^\d+$/.test(raw.trim());
  const configured = digits ? Math.min(Number(raw!.trim()), MAX_LATE_AFTER_SEC) : null;
  const base = own ?? configured ?? DEFAULT_LATE_AFTER_SEC;
  const bounded = Math.min(MAX_LATE_AFTER_SEC, Math.max(MIN_LATE_AFTER_SEC, base));
  const interval = Number.isFinite(pollIntervalSec) && pollIntervalSec > 0 ? pollIntervalSec : 0;
  const floored = Math.min(MAX_LATE_AFTER_SEC, Math.max(bounded, 2 * interval));
  return {
    seconds: floored,
    source: floored > bounded ? "poll_floor" : own != null ? "connection" : configured == null ? "server_default" : "env",
  };
}

/** Above this a single provider-reported run cost is treated as malformed (unknown). */
export const MAX_RUN_COST = 1e12;

const finiteNonNegative = (v: unknown): number | null => {
  const n = typeof v === "number" ? v
    : typeof v === "string" && /^\d{1,15}(\.\d{1,9})?$/.test(v.trim()) ? Number(v.trim())
    : NaN;
  return Number.isFinite(n) && n >= 0 && n <= MAX_RUN_COST ? n : null;
};

/**
 * Cost as the provider reported it on the mirrored run's bounded raw snapshot.
 * Returns null when the provider reported nothing usable (unknown, not zero).
 */
export function runCost(platform: string, raw: unknown): RunCost | null {
  if (raw == null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (platform === "MAKE") {
    const ops = finiteNonNegative(r.operations);
    return ops == null || !Number.isInteger(ops) ? null : { kind: "operations", amount: ops };
  }
  if (platform === "GENERIC" || platform === "ZAPIER") {
    const amount = finiteNonNegative(r.cost);
    const currency = typeof r.currency === "string" ? r.currency.trim().toUpperCase() : "";
    if (amount == null || !/^[A-Z]{3}$/.test(currency)) return null;
    return { kind: "money", amount, currency };
  }
  // n8n's public executions API reports no cost.
  return null;
}

export interface CostRow {
  raw: unknown;
}

export interface CostSummary {
  /** Totals cover only the runs mirrored by the poller (each poll reads the provider's newest 50–100). */
  scope: "MIRRORED_RUNS";
  windowDays: number;
  runs: number;
  /** Runs whose provider reported a usable cost. */
  reportedRuns: number;
  /** Runs without a reported cost: the totals below do not include them. */
  unknownRuns: number;
  /** True when the window held more mirrored runs than were read. */
  truncated: boolean;
  /**
   * True only when every mirrored run in the window reported a cost and none were
   * cut. Runs the poller never mirrored (polling gaps, before connecting) are not
   * known here, so this is not a claim about the provider's full bill.
   */
  allMirroredRunsReported: boolean;
  operations: number | null;
  money: { currency: string; amount: number }[];
  /** Why a cost is missing, when the platform cannot report one. */
  unavailableReason: "PROVIDER_REPORTS_NO_COST" | null;
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

export function summarizeCost(platform: string, rows: CostRow[], truncated: boolean): CostSummary {
  let operations: number | null = null;
  const money = new Map<string, number>();
  let reported = 0;
  for (const row of rows) {
    const c = runCost(platform, row.raw);
    if (!c) continue;
    reported++;
    if (c.kind === "operations") operations = (operations ?? 0) + c.amount;
    else money.set(c.currency, (money.get(c.currency) ?? 0) + c.amount);
  }
  const unknown = rows.length - reported;
  return {
    scope: "MIRRORED_RUNS",
    windowDays: COST_WINDOW_DAYS,
    runs: rows.length,
    reportedRuns: reported,
    unknownRuns: unknown,
    truncated,
    allMirroredRunsReported: !truncated && unknown === 0 && rows.length > 0,
    operations,
    money: [...money.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, amount]) => ({ currency, amount: round6(amount) })),
    unavailableReason: platform === "N8N" ? "PROVIDER_REPORTS_NO_COST" : null,
  };
}

/**
 * "finished": the provider's finish time. "started": the provider reported the run
 * as successful but no finish time (e.g. Make logs), so its start time is shown as
 * a lower bound: the success happened at or after it. Never a poll or row time.
 */
export type SuccessBasis = "finished" | "started";

export interface RunEvidence {
  externalId: string;
  workflowName: string | null;
  at: Date;
  basis: SuccessBasis;
  raw: unknown;
}

export interface ConnectionForHealth {
  id: string;
  tenantId: string;
  platform: string;
  enabled: boolean;
  status: string;
  pollIntervalSec: number;
  lastPolledAt: Date | null;
  lastError: string | null;
  /** Per-connection delay threshold in seconds; null = server default. */
  lateAfterSec?: number | null;
}

export interface ConnectionHealth {
  connectionId: string;
  platform: string;
  verdict: HealthVerdict;
  lastSuccess: {
    at: string;
    basis: SuccessBasis;
    ageSec: number;
    externalId: string;
    workflowName: string | null;
    cost: RunCost | null;
  } | null;
  lastFailureAt: string | null;
  threshold: ThresholdInfo;
  /** Seconds past the threshold when LATE, else 0. */
  lateBySec: number;
  /** Poll (query) facts. Never success evidence. */
  query: {
    lastQueriedAt: string | null;
    status: string;
    error: string | null;
    enabled: boolean;
  };
  cost: CostSummary;
  checkedAt: string;
}

export function buildHealth(args: {
  conn: ConnectionForHealth;
  lastSuccess: RunEvidence | null;
  lastFailureAt: Date | null;
  costRows: CostRow[];
  costTruncated: boolean;
  now: Date;
  env?: NodeJS.ProcessEnv;
}): ConnectionHealth {
  const { conn, now } = args;
  const threshold = lateThreshold(conn.pollIntervalSec, args.env ?? process.env, conn.lateAfterSec ?? null);
  // Defensive: the query already excludes future times beyond the skew.
  const success =
    args.lastSuccess && args.lastSuccess.at.getTime() <= now.getTime() + FUTURE_SKEW_MS
      ? args.lastSuccess
      : null;
  let verdict: HealthVerdict = "NO_SUCCESS";
  let lateBySec = 0;
  let lastSuccess: ConnectionHealth["lastSuccess"] = null;
  if (success) {
    const ageSec = Math.max(0, Math.floor((now.getTime() - success.at.getTime()) / 1000));
    verdict = ageSec <= threshold.seconds ? "OK" : "LATE";
    lateBySec = verdict === "LATE" ? ageSec - threshold.seconds : 0;
    lastSuccess = {
      at: success.at.toISOString(),
      basis: success.basis,
      ageSec,
      externalId: success.externalId,
      workflowName: success.workflowName,
      cost: runCost(conn.platform, success.raw),
    };
  }
  return {
    connectionId: conn.id,
    platform: conn.platform,
    verdict,
    lastSuccess,
    lastFailureAt: args.lastFailureAt ? args.lastFailureAt.toISOString() : null,
    threshold,
    lateBySec,
    query: {
      lastQueriedAt: conn.lastPolledAt ? conn.lastPolledAt.toISOString() : null,
      status: conn.status,
      error: conn.lastError,
      enabled: conn.enabled,
    },
    cost: summarizeCost(conn.platform, args.costRows, args.costTruncated),
    checkedAt: now.toISOString(),
  };
}

/** Candidates read per evidence query before the observed-time check below. */
const CANDIDATES = 5;

/**
 * A provider time is evidence only if we could have seen it. When the poller
 * recorded `finishedObservedAt` (server time of the first poll that saw this
 * run finished, set once) the time must not be later than that plus skew, so a
 * provider clock running ahead cannot make a success look younger than it is.
 * A provider whose clock runs more than the skew ahead (e.g. local time
 * without a zone read as UTC) therefore shows no success instead of a too young
 * one: the honest answer when its times cannot be trusted. A finished row
 * without it (a legacy row the poller no longer re-reads) falls back to our last
 * write of the row (updatedAt): weaker, because the poller re-upserts the newest
 * runs on every poll, but it still rejects a time we cannot have seen. A legacy
 * row the poller still re-reads is stamped at its first poll after deploy, which
 * bounds it no better than that poll's time. A start time
 * (basis "started", no finish reported) has no observation column: updatedAt.
 */
export function observed(time: Date | null, rowUpdatedAt: Date, observedAt: Date | null = null): time is Date {
  const seen = observedAt ?? rowUpdatedAt;
  return time != null && time.getTime() <= seen.getTime() + FUTURE_SKEW_MS;
}

/** Read the mirrored runs of one already-scoped connection and build its health. */
export async function connectionHealth(conn: ConnectionForHealth, now = new Date()): Promise<ConnectionHealth> {
  const latest = new Date(now.getTime() + FUTURE_SKEW_MS);
  const since = new Date(now.getTime() - COST_WINDOW_DAYS * 24 * 3600 * 1000);
  const scope = { connectionId: conn.id, connection: { tenantId: conn.tenantId } };
  const evidence = { externalId: true, workflowName: true, startedAt: true, finishedAt: true, finishedObservedAt: true, updatedAt: true, raw: true } as const;
  // One tenant transaction, queries in sequence: one pooled connection per request,
  // one snapshot (RepeatableRead) so a concurrent poll cannot hide the newest run.
  const { finished, startedOnly, failures, windowRows } = await tenantTx(async (tx) => ({
    finished: await tx.externalRun.findMany({
      where: { ...scope, status: "COMPLETED", finishedAt: { not: null, lte: latest } },
      orderBy: [{ finishedAt: "desc" }, { id: "desc" }],
      take: CANDIDATES,
      select: evidence,
    }),
    startedOnly: await tx.externalRun.findMany({
      where: { ...scope, status: "COMPLETED", finishedAt: null, startedAt: { not: null, lte: latest } },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      take: CANDIDATES,
      select: evidence,
    }),
    failures: await tx.externalRun.findMany({
      where: { ...scope, status: "FAILED", finishedAt: { not: null, lte: latest } },
      orderBy: [{ finishedAt: "desc" }, { id: "desc" }],
      take: CANDIDATES,
      select: { finishedAt: true, finishedObservedAt: true, updatedAt: true },
    }),
    windowRows: await tx.externalRun.findMany({
      where: { ...scope, OR: [{ startedAt: { gte: since, lte: latest } }, { finishedAt: { gte: since, lte: latest } }] },
      orderBy: [{ startedAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
      take: COST_WINDOW_MAX_RUNS + 1,
      select: { raw: true },
    }),
  }), { isolationLevel: "RepeatableRead" });
  const pick = (rows: typeof finished, basis: SuccessBasis): RunEvidence | null => {
    for (const r of rows) {
      const at = basis === "finished" ? r.finishedAt : r.startedAt;
      if (observed(at, r.updatedAt, basis === "finished" ? r.finishedObservedAt : null)) {
        return { externalId: r.externalId, workflowName: r.workflowName, at, basis, raw: r.raw };
      }
    }
    return null;
  };
  const a = pick(finished, "finished");
  const b = pick(startedOnly, "started");
  const lastSuccess = a && b ? (b.at.getTime() > a.at.getTime() ? b : a) : a ?? b;
  const truncated = windowRows.length > COST_WINDOW_MAX_RUNS;
  return buildHealth({
    conn,
    lastSuccess,
    lastFailureAt: failures.find((f) => observed(f.finishedAt, f.updatedAt, f.finishedObservedAt))?.finishedAt ?? null,
    costRows: truncated ? windowRows.slice(0, COST_WINDOW_MAX_RUNS) : windowRows,
    costTruncated: truncated,
    now,
  });
}
