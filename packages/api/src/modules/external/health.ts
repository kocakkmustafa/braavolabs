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
import { prisma } from "../../lib/db";

export const HEALTH_FLAG = "EXTERNAL_AUTOMATION_HEALTH";
export const healthEnabled = (): boolean => process.env[HEALTH_FLAG] === "true";

/** Server default delay threshold; per-connection storage needs a schema column. */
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
  source: "server_default" | "env";
}

/**
 * Threshold from EXTERNAL_HEALTH_LATE_AFTER_SEC (else 24 h), bounded, and never
 * shorter than two poll intervals so a normal poll gap cannot read as LATE.
 */
export function lateThreshold(pollIntervalSec: number, env: NodeJS.ProcessEnv = process.env): ThresholdInfo {
  const raw = env.EXTERNAL_HEALTH_LATE_AFTER_SEC;
  const parsed = raw != null && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  const configured = Number.isSafeInteger(parsed) ? parsed : null;
  const base = configured ?? DEFAULT_LATE_AFTER_SEC;
  const bounded = Math.min(MAX_LATE_AFTER_SEC, Math.max(MIN_LATE_AFTER_SEC, base));
  const interval = Number.isFinite(pollIntervalSec) && pollIntervalSec > 0 ? pollIntervalSec : 0;
  return {
    seconds: Math.min(MAX_LATE_AFTER_SEC, Math.max(bounded, 2 * interval)),
    source: configured == null ? "server_default" : "env",
  };
}

const finiteNonNegative = (v: unknown): number | null => {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v === "string" && /^\d+(\.\d+)?$/.test(v.trim())) return Number(v.trim());
  return null;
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
  windowDays: number;
  runs: number;
  /** Runs whose provider reported a usable cost. */
  reportedRuns: number;
  /** Runs without a reported cost: the totals below do not include them. */
  unknownRuns: number;
  /** True when the window held more runs than were read. */
  truncated: boolean;
  /** Totals are complete only when every run in the window reported a cost. */
  complete: boolean;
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
    windowDays: COST_WINDOW_DAYS,
    runs: rows.length,
    reportedRuns: reported,
    unknownRuns: unknown,
    truncated,
    complete: !truncated && unknown === 0 && rows.length > 0,
    operations,
    money: [...money.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, amount]) => ({ currency, amount: round6(amount) })),
    unavailableReason: platform === "N8N" ? "PROVIDER_REPORTS_NO_COST" : null,
  };
}

export interface RunEvidence {
  externalId: string;
  workflowName: string | null;
  finishedAt: Date;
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
}

export interface ConnectionHealth {
  connectionId: string;
  platform: string;
  verdict: HealthVerdict;
  lastSuccess: {
    at: string;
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
  const threshold = lateThreshold(conn.pollIntervalSec, args.env);
  // Defensive: the query already excludes future finish times beyond the skew.
  const success =
    args.lastSuccess && args.lastSuccess.finishedAt.getTime() <= now.getTime() + FUTURE_SKEW_MS
      ? args.lastSuccess
      : null;
  let verdict: HealthVerdict = "NO_SUCCESS";
  let lateBySec = 0;
  let lastSuccess: ConnectionHealth["lastSuccess"] = null;
  if (success) {
    const ageSec = Math.max(0, Math.floor((now.getTime() - success.finishedAt.getTime()) / 1000));
    verdict = ageSec <= threshold.seconds ? "OK" : "LATE";
    lateBySec = verdict === "LATE" ? ageSec - threshold.seconds : 0;
    lastSuccess = {
      at: success.finishedAt.toISOString(),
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

/** Read the mirrored runs of one already-scoped connection and build its health. */
export async function connectionHealth(conn: ConnectionForHealth, now = new Date()): Promise<ConnectionHealth> {
  const latest = new Date(now.getTime() + FUTURE_SKEW_MS);
  const since = new Date(now.getTime() - COST_WINDOW_DAYS * 24 * 3600 * 1000);
  const [success, failure, windowRows] = await Promise.all([
    prisma.externalRun.findFirst({
      where: { connectionId: conn.id, connection: { tenantId: conn.tenantId }, status: "COMPLETED", finishedAt: { not: null, lte: latest } },
      orderBy: [{ finishedAt: "desc" }, { id: "desc" }],
      select: { externalId: true, workflowName: true, finishedAt: true, raw: true },
    }),
    prisma.externalRun.findFirst({
      where: { connectionId: conn.id, connection: { tenantId: conn.tenantId }, status: "FAILED", finishedAt: { not: null, lte: latest } },
      orderBy: [{ finishedAt: "desc" }, { id: "desc" }],
      select: { finishedAt: true },
    }),
    prisma.externalRun.findMany({
      where: {
        connectionId: conn.id,
        connection: { tenantId: conn.tenantId },
        OR: [{ startedAt: { gte: since, lte: latest } }, { finishedAt: { gte: since, lte: latest } }],
      },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      take: COST_WINDOW_MAX_RUNS + 1,
      select: { raw: true },
    }),
  ]);
  const truncated = windowRows.length > COST_WINDOW_MAX_RUNS;
  return buildHealth({
    conn,
    lastSuccess: success?.finishedAt
      ? { externalId: success.externalId, workflowName: success.workflowName, finishedAt: success.finishedAt, raw: success.raw }
      : null,
    lastFailureAt: failure?.finishedAt ?? null,
    costRows: truncated ? windowRows.slice(0, COST_WINDOW_MAX_RUNS) : windowRows,
    costTruncated: truncated,
    now,
  });
}
