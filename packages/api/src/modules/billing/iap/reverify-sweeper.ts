/**
 * BRA-297a (md.31) — periodic Apple re-verification sweeper: the safety net for a lost Apple notification.
 *
 * Why: the App Store Connect notification address is empty, so Apple tells us nothing; a subscription row
 * only changes when the app itself calls /verify. A lapsed subscription whose end event never arrives would
 * keep its plan for ever (the grace path is not clock-gated). This sweeper asks Apple's Server API again for
 * the rows that are about to end, or ended without being closed, and writes the DIFFERENCE into the existing
 * entitlement ledger. Design note: scratch/2026-12-05-braavolabs-veri-7/bra297-yeniden-dogrulama-tasarim.md §0.
 *
 * Candidates (Apple rows only, processed in this order, newest lapse first):
 *   a_lapsed_recent  active/grace, ended ≤ 24 h ago and still open        → hourly per row
 *   a_expiring       active/grace, ends within the next 2 h               → hourly per row
 *   a_lapsed_old     active/grace, ended > 24 h ago and still open        → daily per row
 *   c_stale          active, ends later, last verified > 7 days ago       → daily per row
 * (Grace rows are inside the first three; a hard upper limit on grace is BRA-304 and writes no code here.)
 * "Per row" cadence = a Redis `SET NX EX` claim per row: it also makes several API instances safe.
 *
 * Rights are closed ONLY on an explicit Apple answer (`decideReverify`):
 *   - "revoked", or "expired" while Apple's own expiry has passed → close (revoke event + row closed);
 *   - "active"/"in_grace_period" → keep or update (renewal); a subscription renewed BEFORE its end is never closed;
 *   - anything uncertain (error, 404, 5xx, 429, timeout, paused, contradictory data, other id) → nothing is written;
 *   - sandbox rows and manual-review products are CLOSING-ONLY: a grant/extension answer writes nothing.
 * Writes: ledger event first (stamped with the moment BEFORE the Apple read, so a fresher /verify renewal
 * always sorts after it), then the row mirror with a compare-and-set on the state we listed, then an audit row.
 *
 * Switches (both default to the safe side, see config/env.ts):
 *   IAP_REVERIFY_ENABLED=false → this file does nothing (no timer, no query, no Apple call).
 *   IAP_REVERIFY_DRY_RUN=true  → counts only: no Apple call, no claim, no write.
 * Output: only buckets (0 | 1-4 | 5-19 | 20-99 | 100+); no tenant, id or exact count is ever logged.
 * No schema change: candidate selection uses existing columns (the (status, last_verified_at) index is BRA-297b).
 */
import type { Prisma } from "@prisma/client";
import { env } from "../../../config/env";
import { prisma } from "../../../lib/db";
import { logger } from "../../../lib/logger";
import { runWithTenant, runWithoutTenant } from "../../../lib/tenant-context";
import { recordEntitlementEvent } from "../entitlement-ledger.service";
import { mapAppleReverify } from "../entitlement-mapping";
import { getIapProduct, type IapSaleClass } from "./catalog";
import { verifyAppleReceipt, type VerifiedReceipt } from "./apple";

export const REVERIFY_LEAD_MS = 2 * 3_600_000;
export const REVERIFY_RECENT_LAPSE_MS = 24 * 3_600_000;
export const REVERIFY_STALE_MS = 7 * 24 * 3_600_000;
/** Per-row claim windows: a little under the cadence so an hourly/daily tick always finds the row eligible again. */
export const REVERIFY_HOURLY_CLAIM_S = 55 * 60;
export const REVERIFY_DAILY_CLAIM_S = 23 * 3_600;
/** Consecutive provider failures after which the tick backs off (Apple outage or 429). */
export const REVERIFY_MAX_CONSECUTIVE_FAILURES = 3;

export type ReverifyCategory = "a_lapsed_recent" | "a_expiring" | "a_lapsed_old" | "c_stale";
const CATEGORIES: readonly ReverifyCategory[] = ["a_lapsed_recent", "a_expiring", "a_lapsed_old", "c_stale"];
const DAILY: ReadonlySet<ReverifyCategory> = new Set<ReverifyCategory>(["a_lapsed_old", "c_stale"]);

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
}): ReverifyDecision {
  const { row, verified, now } = input;
  const expectedId = input.expectedTransactionId ?? row.originalTransactionId;
  if (expectedId !== undefined && verified.originalTransactionId !== expectedId) {
    return { action: "hold", reason: "transaction_mismatch" };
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

export interface ReverifySweepResult {
  enabled: boolean;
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
  skippedClaimed: number;
  skippedChanged: number;
  providerErrors: number;
  errors: number;
}

export interface ReverifySweepOptions {
  now?: number;
  /** Overrides the env switches (tests). */
  enabled?: boolean;
  dryRun?: boolean;
  batch?: number;
  tenantId?: string;
  /** Apple Server API configured? default: all four credentials present. */
  configured?: boolean;
  verify?: (originalTransactionId: string, productId: string) => Promise<VerifiedReceipt>;
  /** Per-row cadence claim; default Redis SET NX EX. Returns true when this tick may process the row. */
  claim?: (rowId: string, ttlSeconds: number) => Promise<boolean>;
  /** Pause between Apple calls (default ≈1 s + jitter). */
  pause?: (ms: number) => Promise<void>;
}

const emptyResult = (enabled: boolean, dryRun: boolean): ReverifySweepResult => ({
  enabled,
  dryRun,
  unconfigured: false,
  aborted: false,
  candidates: { a_lapsed_recent: 0, a_expiring: 0, a_lapsed_old: 0, c_stale: 0 },
  processed: 0,
  closed: 0,
  updated: 0,
  unchanged: 0,
  held: 0,
  skippedClaimed: 0,
  skippedChanged: 0,
  providerErrors: 0,
  errors: 0,
});

/** The ONLY thing that is ever logged: buckets. */
export function logBuckets(r: ReverifySweepResult): Record<string, string | boolean> {
  return {
    dryRun: r.dryRun,
    aborted: r.aborted,
    a_lapsed_recent: bucketLabel(r.candidates.a_lapsed_recent),
    a_expiring: bucketLabel(r.candidates.a_expiring),
    a_lapsed_old: bucketLabel(r.candidates.a_lapsed_old),
    c_stale: bucketLabel(r.candidates.c_stale),
    processed: bucketLabel(r.processed),
    closed: bucketLabel(r.closed),
    updated: bucketLabel(r.updated),
    held: bucketLabel(r.held),
    providerErrors: bucketLabel(r.providerErrors),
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

async function redisClaim(rowId: string, ttlSeconds: number): Promise<boolean> {
  const { redis } = await import("../../../lib/redis"); // lazy: no Redis connection unless a write tick runs
  return (await redis.set(`iap:reverify:claim:${rowId}`, "1", "EX", ttlSeconds, "NX")) === "OK";
}

const defaultPause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const APPLE_PAUSE_MS = 1_000;

type Outcome = "closed" | "updated" | "unchanged" | "held" | "changed";

/** One row: Apple read → decision → writes. Throws only provider/persistence errors (caller counts them). */
async function reverifyOne(
  row: ReverifyRow,
  verify: NonNullable<ReverifySweepOptions["verify"]>,
  now: number,
): Promise<Outcome | { providerError: true }> {
  const observedAt = new Date(); // BEFORE the Apple read (see mapAppleReverify)
  let verified: VerifiedReceipt;
  try {
    verified = await verify(row.originalTransactionId, row.productId);
  } catch {
    return { providerError: true }; // error / 404 / 5xx / 429 / timeout: uncertain → nothing written
  }
  const product = getIapProduct(row.productId);
  const decision = decideReverify({
    row,
    verified,
    now,
    catalogSale: product?.sale,
    expectedTransactionId: row.originalTransactionId,
  });
  if (decision.action === "hold") return "held";

  return runWithTenant(row.tenantId, async (): Promise<Outcome> => {
    // Fresh tenant-scoped read: if /verify (or anything else) moved the row since it was listed, leave it.
    const fresh = await prisma.mobileSubscription.findFirst({
      where: { id: row.id, tenantId: row.tenantId },
      select: ROW_SELECT,
    });
    if (
      !fresh ||
      fresh.status !== row.status ||
      fresh.expiresAt.getTime() !== row.expiresAt.getTime() ||
      fresh.autoRenew !== row.autoRenew
    ) {
      return "changed";
    }

    if (decision.action === "noop") {
      await prisma.mobileSubscription.updateMany({
        where: { id: row.id, tenantId: row.tenantId },
        data: { lastVerifiedAt: new Date() },
      });
      return "unchanged";
    }

    const tier = product?.internalPlan ?? "FREE";
    const mapped = mapAppleReverify(verified, tier, observedAt);
    // Same as the notify path: a granting event carries the catalog's internal tier unchanged.
    const event = { ...mapped, planTier: mapped.planTier === null ? null : tier };
    // Ledger first: if the row write then fails, the next tick re-reads, the event dedupes, the row is fixed.
    await recordEntitlementEvent({ tenantId: row.tenantId, ...event });
    const mirrored = await prisma.mobileSubscription.updateMany({
      where: { id: row.id, tenantId: row.tenantId, status: row.status, expiresAt: row.expiresAt },
      data: {
        latestReceipt: null,
        status: verified.status,
        expiresAt: verified.expiresAt,
        autoRenew: verified.autoRenew,
        lastVerifiedAt: new Date(),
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
      logger.warn({ err }, "IAP reverify: audit row failed (non-fatal)");
    }
    return decision.action === "close" ? "closed" : "updated";
  });
}

export async function sweepIapReverify(opts: ReverifySweepOptions = {}): Promise<ReverifySweepResult> {
  const enabled = opts.enabled ?? env.IAP_REVERIFY_ENABLED;
  const dryRun = opts.dryRun ?? env.IAP_REVERIFY_DRY_RUN;
  const result = emptyResult(enabled, dryRun);
  if (!enabled) return result; // flag OFF = nothing at all
  const now = opts.now ?? Date.now();
  const batch = opts.batch ?? env.IAP_REVERIFY_BATCH;

  if (dryRun) {
    // Counts only: no Apple call, no claim, no write.
    for (const category of CATEGORIES) {
      result.candidates[category] = await prisma.mobileSubscription.count({ where: categoryWhere(category, now, opts.tenantId) });
    }
    logger.info(logBuckets(result), "IAP reverify dry-run");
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
  let consecutiveFailures = 0;

  outer: for (const category of CATEGORIES) {
    if (result.processed >= batch) break;
    const rows: ReverifyRow[] = await prisma.mobileSubscription.findMany({
      where: categoryWhere(category, now, opts.tenantId),
      select: ROW_SELECT,
      orderBy: categoryOrder(category),
      take: batch * 3, // claimed rows are skipped, so look past the first `batch`
    });
    result.candidates[category] = rows.length;
    for (const row of rows) {
      if (result.processed >= batch) break outer;
      try {
        if (!(await claim(row.id, DAILY.has(category) ? REVERIFY_DAILY_CLAIM_S : REVERIFY_HOURLY_CLAIM_S))) {
          result.skippedClaimed++;
          continue;
        }
        if (result.processed > 0) await pause(APPLE_PAUSE_MS + Math.floor(Math.random() * 500));
        result.processed++;
        const outcome = await reverifyOne(row, verify, now);
        if (typeof outcome === "object") {
          result.providerErrors++;
          if (++consecutiveFailures >= REVERIFY_MAX_CONSECUTIVE_FAILURES) {
            result.aborted = true; // Apple outage or rate limit: back off, the rest waits for the next tick
            break outer;
          }
          continue;
        }
        consecutiveFailures = 0;
        if (outcome === "closed") result.closed++;
        else if (outcome === "updated") result.updated++;
        else if (outcome === "unchanged") result.unchanged++;
        else if (outcome === "held") result.held++;
        else result.skippedChanged++;
      } catch (err) {
        result.errors++;
        logger.error({ err }, "IAP reverify: one row failed — continuing with the rest");
      }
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
      .catch((err) => logger.error({ err }, "IAP reverify tick failed"))
      .finally(() => {
        running = false;
      });
  }, env.IAP_REVERIFY_INTERVAL_MIN * 60_000);
  timer.unref();
  logger.info({ dryRun: env.IAP_REVERIFY_DRY_RUN }, "IAP reverify sweeper initialized");
}

export function stopIapReverifySweeper(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
