// SOH-09 (BRA-530): bind the phone digest's frequency and cost to the shared
// limit. Design and gaps: digest-limit.md.
//
// A digest is a SCHEDULED pipeline whose config carries `digest` (`true`, or
// `{ maxCostUsd }`). The marker only ever restricts: at scheduled admission a
// digest is admitted at most once per pipeline per DIGEST_MIN_GAP_MS and for at
// most DIGEST_COMPANY_DAILY pipelines per company per day, and only while every
// customer monthly limit that applies (tenant, company, authorized project)
// still has room. The admitted run carries a job budget (maxUsd) equal to the
// smallest remaining room and the digest's own ceiling, so MAL-01 holds and
// the job-budget governance stop the digest's model spend there. A job budget
// never unlocks paid tools (those need Run.budgetUsd, left unset). Unreadable
// or malformed limit data skips the digest (fail closed). The platform route
// stays refused by MAL-01 whatever this returns.
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { validateBudgetInput } from "../company/budget";
import { isHierarchicalPipeline } from "../run/retry";
import { proposalPrefix } from "../run/anchor-run";
import { authorizedScopeLimits, budgetMicros, parseBudget } from "../spend-cap/scope-limits";

type Tx = Prisma.TransactionClient;

export const DIGEST_KEY = "digest";
/** One digest per pipeline per local day; 22 h keeps a daily cron valid across a DST shift (23 h day). */
export const DIGEST_MIN_GAP_MS = 22 * 3600_000;
/** Digest pipelines of one company that may run in one day. */
export const DIGEST_COMPANY_DAILY = 3;
/** The longest local day (25 h, when the clock goes back), so a digest never misses one that ran earlier the same day. */
export const DIGEST_DAY_MS = 25 * 3600_000;
/** Company pipelines read to find digest pipelines; more counts as unreadable. */
export const DIGEST_PIPELINE_READ_CAP = 500;

export type DigestConfig = { maxCostMicros: bigint | null };

export type DigestSkipReason =
  | "digest_invalid"
  | "digest_frequency"
  | "digest_company_cap"
  | "digest_budget_exhausted"
  | "digest_budget_unreadable";

export type DigestAdmission =
  | { kind: "not-digest" }
  | { kind: "skip"; reason: DigestSkipReason; details: Record<string, unknown> }
  | { kind: "admit"; jobBudget: { maxUsd: number } | null };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * The digest marker of a pipeline config. `null` = not a digest; `false` =
 * malformed marker (skip, never run unbounded). Pure.
 */
export function parseDigestConfig(config: unknown): DigestConfig | null | false {
  if (!record(config) || !Object.prototype.hasOwnProperty.call(config, DIGEST_KEY)) return null;
  const raw = config[DIGEST_KEY];
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw === true) return { maxCostMicros: null };
  if (!record(raw)) return false;
  const keys = Object.keys(raw);
  if (keys.some(k => k !== "maxCostUsd")) return false;
  const ceiling = parseBudget(raw.maxCostUsd);
  if (ceiling === false) return false;
  return { maxCostMicros: ceiling === null ? null : budgetMicros(ceiling) };
}

/** Exact micro-USD from a Decimal-like value (string form, at most 6 decimals). `false` = unreadable. */
export function decimalMicros(value: unknown): bigint | null | false {
  if (value === null || value === undefined) return null;
  const text = typeof value === "number" ? (Number.isFinite(value) ? value.toFixed(6) : "") : String(value);
  const match = /^(\d+)(?:\.(\d{1,6})\d*)?$/.exec(text.trim());
  if (!match) return false;
  const [, whole, fraction = ""] = match;
  // Truncating digits past 6 could only understate a limit by < 1 micro; round a limit down, which narrows.
  return BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0"));
}

/** Micro-USD to the job budget's dollars, rounded DOWN to the micro (never widened). */
export function microsToUsd(micros: bigint): number {
  return Number(micros < 0n ? 0n : micros) / 1_000_000;
}

/** Smallest of the set values; `null` when none is set. Pure. */
export function smallest(values: readonly (bigint | null)[]): bigint | null {
  let low: bigint | null = null;
  for (const v of values) if (v !== null && (low === null || v < low)) low = v;
  return low;
}

export function monthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

type Scope = { tenantId: string; companyId: string; pipelineId: string };

/**
 * Money already used against one monthly scope: the largest of settled holds
 * this month and the recorded run and step cost of runs created this month
 * (they overlap, never added; legacy cost is never treated as free), plus
 * every open hold's worst case.
 */
async function used(tx: Tx, scope: Scope, level: "tenant" | "company" | "project", start: Date): Promise<bigint | false> {
  const { tenantId, companyId, pipelineId } = scope;
  const holdWhere = { tenantId, ...(level === "company" ? { companyId } : level === "project" ? { projectId: pipelineId } : {}) };
  const open = await tx.spendHold.aggregate({ where: { ...holdWhere, state: "open" }, _sum: { maximum: true } });
  const settled = await tx.spendHold.aggregate({
    where: { ...holdWhere, state: "settled", closedAt: { gte: start } }, _sum: { actual: true },
  });
  // Same population as the provider authority's legacy ledger: runs created
  // this month, filtered through the pipeline's company (Run.tenantId may be null).
  const runFilter = {
    createdAt: { gte: start },
    pipeline: { company: { tenantId }, ...(level === "company" ? { companyId } : {}) },
    ...(level === "project" ? { pipelineId } : {}),
  };
  const runs = decimalMicros((await tx.run.aggregate({ where: runFilter, _sum: { costUsd: true } }))._sum.costUsd);
  const steps = decimalMicros((await tx.runStep.aggregate({ where: { run: runFilter }, _sum: { costUsd: true } }))._sum.costUsd);
  if (runs === false || steps === false) return false;
  // Posted spend is the largest of the settled holds and the recorded run and
  // step costs (they overlap, never added); open holds' worst case comes on top.
  const posted = [settled._sum.actual ?? 0n, runs ?? 0n, steps ?? 0n].reduce((a, b) => (b > a ? b : a), 0n);
  return posted + (open._sum.maximum ?? 0n);
}

/** Digest pipelines of the company (a malformed marker counts: a refused digest is not a free slot). `false` = too many pipelines to read. */
export async function digestPipelineIds(tx: Pick<Tx, "pipeline">, { tenantId, companyId }: Omit<Scope, "pipelineId">): Promise<string[] | false> {
  const pipelines = await tx.pipeline.findMany({
    where: { companyId, company: { tenantId } }, select: { id: true, config: true }, take: DIGEST_PIPELINE_READ_CAP + 1,
  });
  if (pipelines.length > DIGEST_PIPELINE_READ_CAP) return false;
  return pipelines.filter(p => parseDigestConfig(p.config) !== null).map(p => p.id);
}

/**
 * A manager and its workers run in loops that read the job budget only through
 * the provider spend cap. With the cap off each loop could spend its own
 * default, above the digest's ceiling, so such a run is refused.
 */
export function digestCeilingUnenforced(config: unknown, pipelineType: string | null | undefined): boolean {
  const digest = parseDigestConfig(config);
  return !!digest && digest.maxCostMicros !== null && isHierarchicalPipeline({ pipelineType }) && process.env.PROVIDER_SPEND_CAP !== "true";
}

/**
 * Decide a scheduled tick of `scope.pipelineId` against the digest limits.
 * Called twice by the tick: through `admitDigest` as an unlocked first look,
 * then again under `lockCompanyDigests` and the schedule lock, in the
 * transaction that claims quota and inserts the run. Needs a tenant-bound
 * transaction. Never calls Redis or a provider.
 */
export async function digestAdmission(tx: Tx, scope: Scope, now: Date = new Date()): Promise<DigestAdmission> {
  const { tenantId, companyId, pipelineId } = scope;
  const pipeline = await tx.pipeline.findFirst({
    where: { id: pipelineId, companyId, company: { tenantId } }, select: { config: true, pipelineType: true },
  });
  // A vanished pipeline is the caller's concern (its own rechecks skip it).
  if (!pipeline) return { kind: "not-digest" };
  const digest = parseDigestConfig(pipeline.config);
  if (digest === null) return { kind: "not-digest" };
  if (digest === false) return { kind: "skip", reason: "digest_invalid", details: {} };
  // The runner would refuse this run: skip it before it uses quota or a sibling's place in the company cap.
  if (digestCeilingUnenforced(pipeline.config, pipeline.pipelineType)) {
    return { kind: "skip", reason: "digest_invalid", details: { cause: "ceiling_unenforced" } };
  }

  // Frequency: one digest per pipeline per gap, counted from durable run rows.
  const since = new Date(now.getTime() - DIGEST_MIN_GAP_MS);
  const last = await tx.run.findFirst({
    where: { pipelineId, pipeline: { company: { tenantId } }, trigger: "scheduled", createdAt: { gte: since },
      NOT: { id: { startsWith: proposalPrefix } } },
    orderBy: { createdAt: "desc" }, select: { id: true, createdAt: true },
  });
  if (last) {
    return { kind: "skip", reason: "digest_frequency", details: { lastRunId: last.id, lastAt: last.createdAt.toISOString() } };
  }

  // Company cap: how many OTHER digest pipelines ran within a day. Counting pipelines, not runs, and leaving this one
  // to the frequency check above lets three daily digests always keep their slots, however few milliseconds early a
  // tick is or however short the day; a run count would still see yesterday's three.
  const digestIds = await digestPipelineIds(tx, scope);
  if (digestIds === false) {
    return { kind: "skip", reason: "digest_budget_unreadable", details: { cause: "too_many_pipelines" } };
  }
  const today = (await tx.run.groupBy({
    by: ["pipelineId"],
    where: { pipelineId: { in: digestIds.filter(id => id !== pipelineId) }, pipeline: { company: { tenantId } }, trigger: "scheduled",
      createdAt: { gte: new Date(now.getTime() - DIGEST_DAY_MS) }, NOT: { id: { startsWith: proposalPrefix } } },
  })).length;
  if (today >= DIGEST_COMPANY_DAILY) {
    return { kind: "skip", reason: "digest_company_cap", details: { admittedToday: today, cap: DIGEST_COMPANY_DAILY } };
  }

  // Cost: every customer monthly limit that applies, from its authorized source.
  const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { monthlyBudgetUsd: true } });
  const company = await tx.company.findFirst({ where: { id: companyId, tenantId }, select: { config: true } });
  if (!tenant || !company) return { kind: "skip", reason: "digest_budget_unreadable", details: { cause: "scope_missing" } };
  const tenantLimit = decimalMicros(tenant.monthlyBudgetUsd);
  const rawCompany = record(company.config) ? company.config.monthlyBudgetUsd : undefined;
  const companyParsed = rawCompany == null ? null : validateBudgetInput(rawCompany);
  const authorized = await authorizedScopeLimits(tx, { tenantId, projectId: pipelineId });
  if (tenantLimit === false || (companyParsed && !companyParsed.ok) || !authorized) {
    return { kind: "skip", reason: "digest_budget_unreadable", details: { cause: "limit_malformed" } };
  }
  const limits = {
    tenant: tenantLimit,
    company: companyParsed && companyParsed.ok ? budgetMicros(companyParsed.value) : null,
    project: authorized.project,
  } as const;
  const start = monthStart(now);
  const room: Record<string, bigint> = {};
  for (const level of ["tenant", "company", "project"] as const) {
    const limit = limits[level];
    if (limit === null) continue;
    const spent = await used(tx, scope, level, start);
    if (spent === false) return { kind: "skip", reason: "digest_budget_unreadable", details: { cause: "cost_malformed", level } };
    const left = limit - spent;
    // 0 means paid calls OFF for that scope; a digest has nothing to run on.
    if (left <= 0n) return { kind: "skip", reason: "digest_budget_exhausted", details: { level } };
    room[level] = left;
  }
  const cap = smallest([digest.maxCostMicros, room.tenant ?? null, room.company ?? null, room.project ?? null]);
  if (cap !== null && cap <= 0n) return { kind: "skip", reason: "digest_budget_exhausted", details: { level: "digest" } };
  return { kind: "admit", jobBudget: cap === null ? null : { maxUsd: microsToUsd(cap) } };
}

/**
 * The scheduled tick's first look: `digestAdmission` in its own read
 * transaction bound to the pipeline's tenant, so a skip takes no lock. The tick worker runs system-scoped, and the
 * spend_holds policy shows rows only to a bound tenant (no system-scope
 * branch): unbound, every hold would read as zero and the limit would fail
 * open. Called before the schedule lock (no second connection under it); an
 * admission is decided again under the lock before the run is inserted.
 */
export function admitDigest(scope: Scope, now: Date = new Date()): Promise<DigestAdmission> {
  return runWithTenant(scope.tenantId, () => tenantTx(tx => digestAdmission(tx, scope, now)));
}
