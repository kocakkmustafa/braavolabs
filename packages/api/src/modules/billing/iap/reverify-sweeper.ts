// Tenancy note: the discovery queries (count/findMany of candidate rows) run in system scope, without a tenant.
// Every tenant-specific read and write happens inside runWithTenant with the row's own tenantId.
// Precedent: run/pending-sweeper.ts (accepted exception, decided by Braavolabs Orchestration).
/**
 * BRA-297a (md.31) — periodic Apple re-verification sweeper: the safety net for a lost Apple notification.
 *
 * Why: the App Store Connect notification address is empty, so Apple tells us nothing; a subscription row
 * only changes when the app itself calls /verify. A lapsed subscription whose end event never arrives would
 * keep its plan for ever (the grace path is not clock-gated). This sweeper asks Apple's Server API again for
 * the rows that are about to end, or ended without being closed, and writes the DIFFERENCE into the existing
 * entitlement ledger. Design note: local maintainer notes (outside this repository).
 *
 * Candidates (Apple rows only, processed in this order, newest lapse first; BRA-297b adds the last one):
 *   a_lapsed_recent  active/grace, ended ≤ 24 h ago and still open        → hourly per row
 *   a_expiring       active/grace, ends within the next 2 h               → hourly per row
 *   a_lapsed_old     active/grace, ended > 24 h ago and still open        → daily per row
 *   c_stale          active, ends later, last verified > 7 days ago       → daily per row
 *   d_recovery       "expired", ended ≤ 60 days ago, environment not sandbox → daily per row (BRA-297b, md.36 c)
 * (Grace rows are inside the first three; a hard upper limit on grace is BRA-304 and writes no code here.)
 * "Per row" cadence = a Redis `SET NX EX` claim per row: it also makes several API instances safe.
 *
 * RECOVERY (BRA-297b, K1/K2): a row closed as "expired" in the last 60 days (by an earlier tick or a lost notification) is
 * asked again. Only a SIGNED Apple "active" that passes every right rule (bundle id, transaction, environment, catalog;
 * `decideReverify`) writes a renewal (ledger event + row reopened). EVERY other answer — expired, revoked, grace, paused,
 * 400/404, bad or missing signature, bundle/environment/transaction mismatch — leaves the row UNTOUCHED: in doubt a right is
 * neither cut nor given. It is the LAST group and shares the tick budget, so it never starves the groups before it.
 * Count/shadow only count (own buckets: candidates, recovered, recovery_held). A "sandbox" row is never selected; an unknown
 * environment (NULL) counts as real. Environment rule (A1): whatever the row's own environment, an answer whose signed
 * environment is not "production" (other, test, sandbox, unrecognised, missing) never reopens a closed row.
 * Races (R4, R5, A3): only when our event id is ALREADY in the ledger (a repeated state), an event of a different state that
 * another writer put there WHILE Apple was read (not older than ours) is never stacked under: no event AND no row write, the
 * row is left as "changed" and the next tick reads Apple again (a latest event stamped in the future keeps the row "changed"
 * until that time; the entitlement is then what it was before this rule). A new id is written as before. The row mirror's
 * compare-and-set carries status, end AND autoRenew, so a flip between our read and write is not overwritten.
 *
 * Rights are closed ONLY on an explicit, SIGNED Apple answer (`decideReverify`):
 *   - "revoked", or "expired" while Apple's own expiry has passed → close (revoke event + row closed). Apple's billing
 *     retry (status 3) reads as "expired" in verifyAppleReceipt: the right drops (Orchestration md.36);
 *   - "active"/"in_grace_period" → keep or update (renewal); a subscription renewed BEFORE its end is never closed;
 *   - anything uncertain (error, 404, product change 400, 5xx, 429, timeout, bad signature, wrong bundle or environment,
 *     paused, contradictory data, other id) → nothing is written;
 *   - sandbox rows and manual-review products are CLOSING-ONLY: a grant/extension answer writes nothing.
 * The Apple answer is read with signature verification (x5c chain + ES256) and its bundle id must equal ours, an explicit
 * 10 s timeout applies, and `latestReceipt` is never touched (it stays NULL by design).
 * Errors are classified: 404 (not found) and 400 (product change) are PERMANENT per row and never cut the tick; only
 * transient ones (5xx, 429, network, timeout, signature) count toward the 3-in-a-row back-off.
 * Claims (cadence) are per CATEGORY and per mode: an hourly check is never blocked by an earlier daily one, and shadow never blocks write.
 * Event id (BRA-297b, K3): content-derived. When the plain id is already in the ledger but the stream's latest event is a
 * DIFFERENT state (autoRenew off → on → off in one period), the new event gets a superseding id (see mapAppleReverify);
 * when the latest event already carries the state it is a re-delivery and nothing is written twice.
 * Writes: ledger event first (stamped with the moment BEFORE the Apple read, so a fresher /verify renewal
 * always sorts after it), then the row mirror with a compare-and-set on the state we listed, then an audit row.
 *
 * Switches (all default to the safe side, see config/env.ts) = three separate go-live steps (count → shadow → write):
 *   IAP_REVERIFY_ENABLED=false → this file does nothing (no timer, no query, no Apple call).
 *   ENABLED=true, DRY_RUN=true, SHADOW=false → COUNT: candidate counts only (no Apple call, no claim, no write).
 *   ENABLED=true, DRY_RUN=true, SHADOW=true  → SHADOW: asks Apple and runs the decision, logs only bucketed
 *                                              would-close / would-update counts; no database write, no ledger event.
 *   ENABLED=true, DRY_RUN=false              → WRITE.
 * Output: only buckets (0 | 1-4 | 5-19 | 20-99 | 100+); no tenant, id or exact count is ever logged.
 * No schema change: candidate selection uses existing columns (the (status, last_verified_at) index is BRA-297b).
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { env } from "../../../config/env";
import { prisma } from "../../../lib/db";
import { logger } from "../../../lib/logger";
import { runWithTenant, runWithoutTenant } from "../../../lib/tenant-context";
import { recordEntitlementEvent, reprojectEntitlement } from "../entitlement-ledger.service";
import { mapAppleReverify, type EntitlementEventInput } from "../entitlement-mapping";
import { observeAppleSeats, syncAppleSeats } from "../../team-seats/apple-seats";
import { teamSeatsEnabled } from "../../team-seats/settings";
import { getIapProduct, type IapSaleClass } from "./catalog";
import { accountTokenCheck, isForAnotherWorkspace, ownPaidTime, ownPeriodOnly } from "./purchase-account";
import { readAppleHistory, verifyAppleReceipt, type VerifiedReceipt, type VerifyAppleReceiptOptions } from "./apple";

export const REVERIFY_LEAD_MS = 2 * 3_600_000;
export const REVERIFY_RECENT_LAPSE_MS = 24 * 3_600_000;
export const REVERIFY_STALE_MS = 7 * 24 * 3_600_000;
/** BRA-297b: how far back a closed ("expired") real-environment row is still asked again. */
export const REVERIFY_RECOVERY_WINDOW_MS = 60 * 24 * 3_600_000;
/** Explicit timeout of the Apple HTTP read (a hung call must not stall the tick). */
export const REVERIFY_APPLE_TIMEOUT_MS = 10_000;
/** Per-row claim windows: a little under the cadence so an hourly/daily tick always finds the row eligible again. */
export const REVERIFY_HOURLY_CLAIM_S = 55 * 60;
export const REVERIFY_DAILY_CLAIM_S = 23 * 3_600;
/** Candidate pages per category and tick: claimed rows are skipped, so look past them, but never scan without a bound. */
export const REVERIFY_MAX_PAGES = 10;
/** Consecutive provider failures after which the tick backs off (Apple outage or 429). */
export const REVERIFY_MAX_CONSECUTIVE_FAILURES = 3;

export type ReverifyCategory = "a_lapsed_recent" | "a_expiring" | "a_lapsed_old" | "c_stale" | "d_recovery";
// d_recovery is LAST: it shares the tick budget and never starves the groups before it.
const CATEGORIES: readonly ReverifyCategory[] = ["a_lapsed_recent", "a_expiring", "a_lapsed_old", "c_stale", "d_recovery"];
const DAILY: ReadonlySet<ReverifyCategory> = new Set<ReverifyCategory>(["a_lapsed_old", "c_stale", "d_recovery"]);

export function bucketLabel(n: number): "0" | "1-4" | "5-19" | "20-99" | "100+" {
  if (n <= 0) return "0";
  if (n < 5) return "1-4";
  if (n < 20) return "5-19";
  if (n < 100) return "20-99";
  return "100+";
}

export interface ReverifyRow {
  id: string;
  tenantId: string;
  originalTransactionId: string;
  productId: string;
  status: string;
  expiresAt: Date;
  autoRenew: boolean;
  storeEnvironment: string | null;
  lastVerifiedAt: Date;
}

export type ReverifyDecision =
  | { action: "close"; reason: "apple_revoked" | "apple_expired" }
  | { action: "update"; reason: "state_changed" }
  | { action: "noop"; reason: "unchanged" }
  | { action: "hold"; reason: string };

/**
 * Pure decision: what an Apple answer means for one row. The ONLY place where a right can be closed.
 * `catalogSale` undefined = product not in the catalog (grants cannot be mapped → hold; closing still allowed).
 */
export function decideReverify(input: {
  row: Pick<ReverifyRow, "status" | "expiresAt" | "autoRenew" | "storeEnvironment"> & { originalTransactionId?: string };
  verified: VerifiedReceipt;
  now: number;
  catalogSale: IapSaleClass | undefined;
  /** When given, an answer for a different transaction is held. */
  expectedTransactionId?: string;
  /** When given, an answer whose signed bundle id differs or is missing (unproven) is held, whatever it says. */
  expectedBundleId?: string;
}): ReverifyDecision {
  const { row, verified, now } = input;
  const expectedId = input.expectedTransactionId ?? row.originalTransactionId;
  if (expectedId !== undefined && verified.originalTransactionId !== expectedId) {
    return { action: "hold", reason: "transaction_mismatch" };
  }
  if (input.expectedBundleId !== undefined && verified.bundleId !== input.expectedBundleId) {
    return { action: "hold", reason: "bundle_unproven_or_mismatch" };
  }
  // A row we know as one store environment answered by the other (e.g. production row, sandbox base) is never applied.
  if (row.storeEnvironment && verified.storeEnvironment && row.storeEnvironment !== verified.storeEnvironment) {
    return { action: "hold", reason: "environment_mismatch" };
  }
  if (verified.status === "revoked") return { action: "close", reason: "apple_revoked" };
  if (verified.status === "expired") {
    // Apple's own end must already have passed; "expired" with a future end is contradictory → uncertain.
    return verified.expiresAt.getTime() <= now
      ? { action: "close", reason: "apple_expired" }
      : { action: "hold", reason: "expired_with_future_end" };
  }
  if (verified.status !== "active" && verified.status !== "in_grace_period") {
    return { action: "hold", reason: "unknown_status" };
  }
  // Grant side (active / grace): never closes. Contradictory data and closing-only classes write nothing.
  if (verified.status === "active" && verified.expiresAt.getTime() <= now) {
    return { action: "hold", reason: "active_with_past_end" };
  }
  const sandbox = row.storeEnvironment === "sandbox" || verified.storeEnvironment === "sandbox";
  if (sandbox) return { action: "hold", reason: "sandbox_closing_only" };
  if (input.catalogSale === undefined) return { action: "hold", reason: "product_not_in_catalog" };
  if (input.catalogSale === "manual-review") return { action: "hold", reason: "manual_review_closing_only" };
  const changed =
    verified.status !== row.status ||
    verified.expiresAt.getTime() !== row.expiresAt.getTime() ||
    verified.autoRenew !== row.autoRenew;
  return changed ? { action: "update", reason: "state_changed" } : { action: "noop", reason: "unchanged" };
}

export type ReverifyMode = "off" | "count" | "shadow" | "write";

export interface ReverifySweepResult {
  enabled: boolean;
  mode: ReverifyMode;
  /** true in count and shadow mode (no database write). */
  dryRun: boolean;
  unconfigured: boolean;
  aborted: boolean;
  /** Exact candidate counts (internal: tests only; the log carries buckets). */
  candidates: Record<ReverifyCategory, number>;
  processed: number;
  closed: number;
  updated: number;
  unchanged: number;
  held: number;
  /** BRA-297b recovery (own bucket): closed rows Apple answered "active" for (shadow: would recover; write: reopened). */
  recovered: number;
  /** BRA-297b recovery (own bucket): closed rows left untouched because the answer was uncertain (permanent error, mismatch, grace, ...). */
  recoveryHeld: number;
  skippedClaimed: number;
  skippedChanged: number;
  /** Transient provider failures (5xx, 429, network, timeout, bad signature): the only ones that count toward the back-off. */
  providerErrors: number;
  /** Permanent per row, never cut the tick: Apple 404 (no record) and 400 (product change). */
  notFound: number;
  productMismatch: number;
  errors: number;
}

export interface ReverifySweepOptions {
  now?: number;
  /** Overrides the env switches (tests). */
  enabled?: boolean;
  dryRun?: boolean;
  shadow?: boolean;
  /** Our bundle id (default env.APPLE_BUNDLE_ID); a closing/granting answer must carry exactly this signed bundle id. */
  bundleId?: string;
  batch?: number;
  tenantId?: string;
  /** Apple Server API configured? default: all four credentials present. */
  configured?: boolean;
  verify?: (originalTransactionId: string, productId: string, options: VerifyAppleReceiptOptions) => Promise<VerifiedReceipt>;
  /** Cadence claim per (category, row); default Redis SET NX EX. Returns true when this tick may process the row. */
  claim?: (key: string, ttlSeconds: number) => Promise<boolean>;
  /** Pause between Apple calls (default ≈1 s + jitter). */
  pause?: (ms: number) => Promise<void>;
}

const emptyResult = (mode: ReverifyMode): ReverifySweepResult => ({
  enabled: mode !== "off",
  mode,
  dryRun: mode !== "write",
  unconfigured: false,
  aborted: false,
  candidates: { a_lapsed_recent: 0, a_expiring: 0, a_lapsed_old: 0, c_stale: 0, d_recovery: 0 },
  processed: 0,
  closed: 0,
  updated: 0,
  unchanged: 0,
  held: 0,
  recovered: 0,
  recoveryHeld: 0,
  skippedClaimed: 0,
  skippedChanged: 0,
  providerErrors: 0,
  notFound: 0,
  productMismatch: 0,
  errors: 0,
});

/** The ONLY thing that is ever logged: buckets. */
export function logBuckets(r: ReverifySweepResult): Record<string, string | boolean> {
  const would = r.mode === "write" ? "" : "would_"; // count/shadow never wrote anything: say so in the key
  return {
    mode: r.mode,
    aborted: r.aborted,
    a_lapsed_recent: bucketLabel(r.candidates.a_lapsed_recent),
    a_expiring: bucketLabel(r.candidates.a_expiring),
    a_lapsed_old: bucketLabel(r.candidates.a_lapsed_old),
    c_stale: bucketLabel(r.candidates.c_stale),
    d_recovery: bucketLabel(r.candidates.d_recovery),
    processed: bucketLabel(r.processed),
    [`${would}closed`]: bucketLabel(r.closed),
    [`${would}updated`]: bucketLabel(r.updated),
    held: bucketLabel(r.held),
    [`${would}recovered`]: bucketLabel(r.recovered),
    recovery_held: bucketLabel(r.recoveryHeld),
    providerErrors: bucketLabel(r.providerErrors),
    notFound: bucketLabel(r.notFound),
    productMismatch: bucketLabel(r.productMismatch),
    errors: bucketLabel(r.errors),
  };
}

const OPEN: Prisma.MobileSubscriptionWhereInput["status"] = { in: ["active", "in_grace_period"] };

function categoryWhere(category: ReverifyCategory, now: number, tenantId?: string): Prisma.MobileSubscriptionWhereInput {
  const at = (ms: number) => new Date(ms);
  const base: Prisma.MobileSubscriptionWhereInput = { provider: "apple", ...(tenantId ? { tenantId } : {}) };
  switch (category) {
    case "a_lapsed_recent":
      return { ...base, status: OPEN, expiresAt: { lt: at(now), gte: at(now - REVERIFY_RECENT_LAPSE_MS) } };
    case "a_expiring":
      return { ...base, status: OPEN, expiresAt: { gte: at(now), lte: at(now + REVERIFY_LEAD_MS) } };
    case "a_lapsed_old":
      return { ...base, status: OPEN, expiresAt: { lt: at(now - REVERIFY_RECENT_LAPSE_MS) } };
    case "c_stale":
      return { ...base, status: "active", expiresAt: { gt: at(now + REVERIFY_LEAD_MS) }, lastVerifiedAt: { lt: at(now - REVERIFY_STALE_MS) } };
    case "d_recovery":
      return {
        ...base,
        status: "expired",
        expiresAt: { gte: at(now - REVERIFY_RECOVERY_WINDOW_MS), lt: at(now) },
        // not sandbox, unknown (NULL) counts as real: in SQL a bare `not` would drop the NULL rows, hence the explicit OR
        OR: [{ storeEnvironment: null }, { storeEnvironment: { not: "sandbox" } }],
      };
  }
}

const categoryOrder = (category: ReverifyCategory): Prisma.MobileSubscriptionOrderByWithRelationInput =>
  category === "a_expiring" ? { expiresAt: "asc" } : category === "c_stale" ? { lastVerifiedAt: "asc" } : { expiresAt: "desc" };

const ROW_SELECT = {
  id: true,
  tenantId: true,
  originalTransactionId: true,
  productId: true,
  status: true,
  expiresAt: true,
  autoRenew: true,
  storeEnvironment: true,
  lastVerifiedAt: true,
} as const;

const appleConfigured = (): boolean =>
  !!env.APPLE_ISSUER_ID && !!env.APPLE_KEY_ID && !!env.APPLE_PRIVATE_KEY && !!env.APPLE_BUNDLE_ID;

async function redisClaim(key: string, ttlSeconds: number): Promise<boolean> {
  const { redis } = await import("../../../lib/redis"); // lazy: no Redis connection unless a shadow/write tick runs
  return (await redis.set(`iap:reverify:claim:${key}`, "1", "EX", ttlSeconds, "NX")) === "OK";
}

/** Only these two fields of an error are ever logged: Prisma/Redis messages can carry identifiers. */
const safeError = (err: unknown): { name?: string; code?: unknown } => ({
  name: err instanceof Error ? err.name : typeof err,
  code: (err as { code?: unknown } | null)?.code,
});

type ProviderFailure = "not_found" | "product_mismatch" | "transient";
function classifyProviderError(err: unknown): ProviderFailure {
  const code = (err as { statusCode?: unknown } | null)?.statusCode;
  if (code === 404) return "not_found";
  if (code === 400) return "product_mismatch";
  return "transient";
}

const defaultPause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const APPLE_PAUSE_MS = 1_000;

type Outcome = "closed" | "updated" | "unchanged" | "held" | "changed" | "recovered" | "recovery_held";

interface LedgerState {
  type: string;
  planTier?: string | null;
  expiresAt?: Date | null;
  autoRenew?: boolean;
}
const sameLedgerState = (a: LedgerState, b: LedgerState): boolean =>
  a.type === b.type &&
  // planTier is deliberately NOT compared: /verify writes the canonical plan, the sweeper the catalog tier. A product change
  // cannot hide here: Apple's read then errors (400) and the sweeper writes nothing.
  (a.expiresAt?.getTime() ?? null) === (b.expiresAt?.getTime() ?? null) &&
  a.autoRenew === b.autoRenew;

/**
 * Ledger append for one Apple answer, inside the row's own tenant (K3, BRA-297b). Never writes the same change twice, and never
 * lets a RECURRING state (autoRenew off → on → off in one period) hide behind the first event's id:
 *  - plain id not in the ledger → append it (the id every earlier version produced);
 *  - plain id there and it is the stream's latest event, or the latest event already carries this state → re-delivery,
 *    only reproject;
 *  - plain id there but the latest event is another state → a real new change: append with the id that supersedes that
 *    latest event (deterministic, so a retry finds it and writes nothing).
 * The ledger logs {tenantId, sourceEventId} when it meets a duplicate: every path looks first so that is never taken here.
 */
async function appendReverifyEvent(
  tenantId: string,
  plain: EntitlementEventInput,
  superseding: (latestSourceEventId: string) => EntitlementEventInput,
): Promise<"written" | "existing" | "fresher"> {
  const exists = (sourceEventId: string) =>
    prisma.entitlementEvent.findFirst({ where: { tenantId, source: "apple", sourceEventId }, select: { id: true } });
  const duplicate = await exists(plain.sourceEventId);
  if (!duplicate) {
    await recordEntitlementEvent({ tenantId, ...plain });
    return "written";
  }
  const latest = await prisma.entitlementEvent.findFirst({
    where: { tenantId, source: "apple", streamId: plain.streamId },
    orderBy: [{ sourceTimestamp: "desc" }, { id: "desc" }],
    select: { id: true, sourceEventId: true, sourceTimestamp: true, type: true, planTier: true, expiresAt: true, autoRenew: true },
  });
  if (latest && latest.id !== duplicate.id && !sameLedgerState(latest, plain)) {
    // R4: an event written while we were reading Apple (its timestamp is not older than ours) is fresher than our answer:
    // never stack an older answer's event on top of it; nothing is written and the caller leaves the row alone too (A3).
    if (latest.sourceTimestamp && latest.sourceTimestamp.getTime() >= plain.sourceTimestamp.getTime()) {
      await reprojectEntitlement(tenantId);
      return "fresher";
    }
    const next = superseding(latest.sourceEventId);
    if (!(await exists(next.sourceEventId))) {
      await recordEntitlementEvent({ tenantId, ...next });
      return "written";
    }
  }
  await reprojectEntitlement(tenantId);
  return "existing";
}

/** EK4-04: like a store message, an acting check of a Team purchase counts its seats again. False = could not be counted. */
async function countSeats(tenantId: string, verified: VerifiedReceipt, product: ReturnType<typeof getIapProduct>): Promise<boolean> {
  if (!teamSeatsEnabled() || product?.publicTier !== "TEAM") return true;
  try {
    if (await observeAppleSeats({ tenantId, verified, eventId: `reverify:${randomUUID()}` })) await syncAppleSeats(tenantId);
    return true;
  } catch (err) {
    logger.warn(safeError(err), "IAP reverify: seats not counted, asked again later");
    return false;
  }
}

/** One row: Apple read → decision → writes. Throws only provider/persistence errors (caller counts them). */
async function reverifyOne(
  row: ReverifyRow,
  verify: NonNullable<ReverifySweepOptions["verify"]>,
  now: number,
  write: boolean,
  bundleId: string | undefined,
  category: ReverifyCategory,
): Promise<Outcome | { providerError: ProviderFailure }> {
  const recovery = category === "d_recovery";
  const observedAt = new Date(); // BEFORE the Apple read (see mapAppleReverify)
  let verified: VerifiedReceipt;
  try {
    verified = await verify(row.originalTransactionId, row.productId, {
      timeoutMs: REVERIFY_APPLE_TIMEOUT_MS,
      verifySignature: true,
      ...(accountTokenCheck() ? { anyProduct: true } : {}),
    });
  } catch (err) {
    return { providerError: classifyProviderError(err) }; // uncertain → nothing written
  }
  const owner = { tenantId: row.tenantId, subscriptionId: row.id };
  if (await runWithTenant(row.tenantId, () => isForAnotherWorkspace(prisma, owner, verified.accountToken))) {
    const otherRuns = verified.status === "active" || verified.status === "in_grace_period";
    const ownRuns = row.expiresAt.getTime() > now;
    let told: Awaited<ReturnType<typeof ownPaidTime>> = null;
    if (ownRuns) {
      let history: Awaited<ReturnType<typeof readAppleHistory>>;
      try {
        history = await readAppleHistory({ ...row, storeEnvironment: verified.storeEnvironment });
      } catch (err) {
        return { providerError: classifyProviderError(err) };
      }
      told = await runWithTenant(row.tenantId, () => ownPaidTime(prisma, owner, history));
    }
    if (told === "paid") return "held"; // the end of the other purchase is not the end of this one's paid time
    if (told || otherRuns || !ownRuns) verified = { ...ownPeriodOnly(verified, row), ...(told ? { status: "revoked" } : {}), productId: row.productId };
  }
  if (verified.productId !== undefined && verified.productId !== row.productId) return { providerError: "product_mismatch" };
  const product = getIapProduct(row.productId);
  const decision = decideReverify({
    row,
    verified,
    now,
    catalogSale: product?.sale,
    expectedTransactionId: row.originalTransactionId,
    expectedBundleId: bundleId,
  });
  if (recovery) {
    // K1/K2: a closed row is only ever REOPENED, and only by a clean "active" that passed every rule; never closed again.
    if (decision.action === "hold") return "recovery_held";
    // Apple confirms the closure: nothing to do, and the row is left exactly as it is.
    if (verified.status === "expired" || verified.status === "revoked") return "unchanged";
    if (verified.status !== "active" || decision.action !== "update") return "recovery_held";
    // R2/A1: "unknown environment = real" holds for the ROW's selection; an answer that does not come from production is not
    // enough to grant a right back, whatever the row's own environment. Recovery only: decideReverify is unchanged elsewhere.
    if (verified.storeEnvironment !== "production") return "recovery_held";
    if (!write) return "recovered"; // SHADOW / count: the decision is the whole result
  } else if (decision.action === "hold") {
    return "held";
  } else if (!write) {
    // SHADOW: the decision is the whole result; nothing is written.
    return decision.action === "close" ? "closed" : decision.action === "update" ? "updated" : "unchanged";
  }

  return runWithTenant(row.tenantId, async (): Promise<Outcome> => {
    // The value we read; a null is compared as `equals: null` (Prisma's null filter form).
    const readVerifiedAt = (row.lastVerifiedAt ?? { equals: null }) as Date;
    // Fresh tenant-scoped read: if /verify (or anything else) moved the row since it was listed, leave it.
    const fresh = await prisma.mobileSubscription.findFirst({
      where: { id: row.id, tenantId: row.tenantId },
      select: ROW_SELECT,
    });
    if (
      !fresh ||
      fresh.status !== row.status ||
      fresh.expiresAt.getTime() !== row.expiresAt.getTime() ||
      fresh.autoRenew !== row.autoRenew ||
      (fresh.lastVerifiedAt?.getTime() ?? null) !== (row.lastVerifiedAt?.getTime() ?? null)
    ) {
      return "changed";
    }

    if (decision.action === "noop") {
      // Before the row is marked as looked at, so a failed count is asked again with the next claim of this row. Not a
      // provider error: Apple answered about the plan, and seats must not cut the check of the other rows short.
      if (!await countSeats(row.tenantId, verified, product)) return "unchanged";
      await prisma.mobileSubscription.updateMany({
        where: { id: row.id, tenantId: row.tenantId, lastVerifiedAt: readVerifiedAt },
        data: { lastVerifiedAt: new Date() },
      });
      return "unchanged";
    }

    const tier = product?.internalPlan ?? "FREE";
    const mapped = mapAppleReverify(verified, tier, observedAt);
    // Same as the notify path: a granting event carries the catalog's internal tier unchanged.
    const withTier = (m: EntitlementEventInput): EntitlementEventInput => ({ ...m, planTier: m.planTier === null ? null : tier });
    const event = withTier(mapped);
    // Ledger first: if the row write then fails, the next tick re-reads, the event dedupes, the row is fixed.
    const appended = await appendReverifyEvent(row.tenantId, event, (latest) => withTier(mapAppleReverify(verified, tier, observedAt, latest)));
    // A3: a fresher ledger event means our answer is already outdated: leave the row too, so ledger and row never disagree
    if (appended === "fresher") return "changed";
    const counted = await countSeats(row.tenantId, verified, product);
    const mirrored = await prisma.mobileSubscription.updateMany({
      // autoRenew too (R5): a flip between our fresh read and this write must not be overwritten
      // lastVerifiedAt too (BRA-297b): a /verify write that left status, end and autoRenew as they were still moves it
      where: { id: row.id, tenantId: row.tenantId, status: row.status, expiresAt: row.expiresAt, autoRenew: row.autoRenew, lastVerifiedAt: readVerifiedAt },
      data: {
        // `latestReceipt` is deliberately NOT written: the sweeper never touches it (Orchestration md.36)
        status: verified.status,
        expiresAt: verified.expiresAt,
        autoRenew: verified.autoRenew,
        // The plan never waits for the seats. Not counted = not marked as looked at, so the stale check comes back to it.
        ...(counted ? { lastVerifiedAt: new Date() } : {}),
      },
    });
    if (mirrored.count !== 1) return "changed"; // someone moved the row first; the ledger already holds the truth
    try {
      await prisma.activityLog.create({
        data: {
          tenantId: row.tenantId,
          actor: "iap-reverify",
          action: "billing.iap.reverify",
          resource: "mobile_subscription",
          resourceId: row.id,
          details: { outcome: decision.action, reason: decision.reason, status: verified.status } as never,
        },
      });
    } catch (err) {
      logger.warn(safeError(err), "IAP reverify: audit row failed (non-fatal)");
    }
    return recovery ? "recovered" : decision.action === "close" ? "closed" : "updated";
  });
}

export async function sweepIapReverify(opts: ReverifySweepOptions = {}): Promise<ReverifySweepResult> {
  const enabled = opts.enabled ?? env.IAP_REVERIFY_ENABLED;
  const dryRun = opts.dryRun ?? env.IAP_REVERIFY_DRY_RUN;
  const shadow = opts.shadow ?? env.IAP_REVERIFY_SHADOW;
  const mode: ReverifyMode = !enabled ? "off" : dryRun ? (shadow ? "shadow" : "count") : "write";
  const result = emptyResult(mode);
  if (mode === "off") return result; // flag OFF = nothing at all
  const now = opts.now ?? Date.now();
  const batch = opts.batch ?? env.IAP_REVERIFY_BATCH;

  if (mode === "count") {
    // Counts only: no Apple call, no claim, no write.
    for (const category of CATEGORIES) {
      result.candidates[category] = await prisma.mobileSubscription.count({ where: categoryWhere(category, now, opts.tenantId) });
    }
    logger.info(logBuckets(result), "IAP reverify count");
    return result;
  }

  if (!(opts.configured ?? appleConfigured())) {
    result.unconfigured = true;
    logger.warn("IAP reverify: Apple Server API credentials missing — tick skipped");
    return result;
  }

  const verify = opts.verify ?? verifyAppleReceipt;
  const claim = opts.claim ?? redisClaim;
  const pause = opts.pause ?? defaultPause;
  const bundleId = opts.bundleId ?? env.APPLE_BUNDLE_ID;
  const write = mode === "write";
  const claimPrefix = write ? "" : "shadow:"; // shadow never uses up a write claim and vice versa
  let consecutiveFailures = 0;

  outer: for (const category of CATEGORIES) {
    if (result.processed >= batch) break;
    // Claimed rows keep their place in the ordering, so the first page alone could be claimed for hours while a later
    // row (that Apple would close) is never reached: page on until the budget is spent or the category is exhausted.
    const pageSize = batch * 3;
    let offset = 0;
    let seen = 0;
    for (let page = 0; page < REVERIFY_MAX_PAGES; page++) {
      const rows: ReverifyRow[] = await prisma.mobileSubscription.findMany({
        where: categoryWhere(category, now, opts.tenantId),
        select: ROW_SELECT,
        orderBy: [categoryOrder(category), { id: "asc" }],
        skip: offset,
        take: pageSize,
      });
      seen += rows.length;
      result.candidates[category] = seen;
      let leftTheSet = 0; // closed/updated rows no longer match the query: the next page starts that much earlier
      for (const row of rows) {
        if (result.processed >= batch) break outer;
        let claimed: boolean;
        try {
          claimed = await claim(
            `${claimPrefix}${category}:${row.id}`,
            DAILY.has(category) ? REVERIFY_DAILY_CLAIM_S : REVERIFY_HOURLY_CLAIM_S,
          );
        } catch (err) {
          // No working claim store (e.g. Redis down): without it the cadence cannot be kept, so the tick stops.
          result.errors++;
          result.aborted = true;
          logger.error(safeError(err), "IAP reverify: claim store failed — tick aborted");
          break outer;
        }
        if (!claimed) {
          result.skippedClaimed++;
          continue;
        }
        try {
          if (result.processed > 0) await pause(APPLE_PAUSE_MS + Math.floor(Math.random() * 500));
          result.processed++;
          const outcome = await reverifyOne(row, verify, now, write, bundleId, category);
          if (typeof outcome === "object") {
            if (outcome.providerError === "not_found") {
              result.notFound++; // permanent for this row: says nothing about Apple's health
              if (category === "d_recovery") result.recoveryHeld++; // K2: held, row untouched
            } else if (outcome.providerError === "product_mismatch") {
              result.productMismatch++; // permanent for this row (product change): ticket, not an outage
              if (category === "d_recovery") result.recoveryHeld++;
            } else {
              result.providerErrors++;
              if (++consecutiveFailures >= REVERIFY_MAX_CONSECUTIVE_FAILURES) {
                result.aborted = true; // Apple outage or rate limit: back off, the rest waits for the next tick
                break outer;
              }
            }
            continue;
          }
          consecutiveFailures = 0;
          if (outcome === "closed") {
            result.closed++;
            if (write) leftTheSet++;
          } else if (outcome === "updated") {
            result.updated++;
            if (write) leftTheSet++;
          } else if (outcome === "unchanged") {
            result.unchanged++;
            if (write && category === "c_stale") leftTheSet++; // its lastVerifiedAt was just refreshed
          } else if (outcome === "held") {
            result.held++;
          } else if (outcome === "recovered") {
            result.recovered++;
            if (write) leftTheSet++; // reopened: no longer "expired"
          } else if (outcome === "recovery_held") {
            result.recoveryHeld++;
          } else {
            result.skippedChanged++;
          }
        } catch (err) {
          result.errors++;
          logger.error(safeError(err), "IAP reverify: one row failed — continuing with the rest");
        }
      }
      if (rows.length < pageSize) break; // category exhausted
      offset += rows.length - leftTheSet;
    }
  }
  logger.info(logBuckets(result), "IAP reverify tick");
  return result;
}

let timer: NodeJS.Timeout | null = null;
let running = false;

/** Does nothing while IAP_REVERIFY_ENABLED is false. */
export function initIapReverifySweeper(): void {
  if (!env.IAP_REVERIFY_ENABLED || timer) return;
  timer = setInterval(() => {
    if (running) return;
    running = true;
    runWithoutTenant("cron:iap-reverify", () => sweepIapReverify())
      .catch((err) => logger.error(safeError(err), "IAP reverify tick failed"))
      .finally(() => {
        running = false;
      });
  }, env.IAP_REVERIFY_INTERVAL_MIN * 60_000);
  timer.unref();
  logger.info({ dryRun: env.IAP_REVERIFY_DRY_RUN, shadow: env.IAP_REVERIFY_SHADOW }, "IAP reverify sweeper initialized");
}

export function stopIapReverifySweeper(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
