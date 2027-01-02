import { tenantTx } from "../../../lib/db";
import { unnamedPlan } from "../../team-seats/store";
import { iapLedgerStreamId } from "../entitlement-mapping";
import type { EntitlementSource } from "../entitlement-reducer";
import { noPaymentGrace } from "../payment-grace";
import { refusesTestTeam } from "../test-purchases";
import { webSubscriptionOver } from "../web-subscription-over";
import { env } from "../../../config/env";
import { verifyAppleReceipt } from "./apple";
import { accountTokenCheck, isForAnotherWorkspace } from "./purchase-account";

/** Both stores try a failed payment again for at most 60 days. */
const RETRY_WINDOW_MS = 60 * 86_400_000;
/** Google lets a subscription rest for at most three months, then it charges again. */
const PAUSE_WINDOW_MS = 100 * 86_400_000;
/** A person waits for the answer; Apple may be asked twice (production, then sandbox). */
const ASK_STORE_MS = 3_000;

export interface BesidePlan {
  /** A store purchase that runs now, also one our records of plans do not know. */
  storePlanRuns: boolean;
  /** Pays for a plan the entitlement answer cannot name. */
  unrecordedPlan: boolean;
  /** The store that may still collect a payment: the plan is off now and comes back with the money. */
  paymentRetry: "apple" | "google" | null;
  /** The part of `paymentRetry` a store has reported (ended but renewing, or in grace). A row that only waits for its notice is not in it. */
  paymentFailed: "apple" | "google" | null;
  /** Google goes on with this purchase, and charges for it, when its pause ends. */
  storePlanPaused: "google" | null;
  /** When the last of these two holds ends by itself, whatever the store does: the first day a new plan can be sold for sure. */
  storeHoldEndsAt: Date | null;
  /** Every open review is about a purchase that is over. */
  reviewsEnded: boolean;
}

type MobileRow = {
  id: string; provider: string; productId: string; originalTransactionId: string; expiresAt: Date; status: string; autoRenew: boolean;
  storeEnvironment: string | null;
};

/**
 * Google and Apple both report a purchase whose payment failed as ended while it still renews. One we still have as active
 * after its end renews too: the store has just not told us yet.
 * With NO_PAYMENT_GRACE a purchase in the store's grace is such a one too: no plan now, and it comes back with the money.
 */
const unpaid = (m: MobileRow) => m.status === "in_grace_period" && noPaymentGrace();
const mayRenew = (m: MobileRow, now: Date) => (m.status === "expired" || m.status === "active" || unpaid(m)) && m.autoRenew
  && m.expiresAt.getTime() > now.getTime() - RETRY_WINDOW_MS;

/**
 * The App Store's own signed answer that this purchase takes no money any more: a cancel we were never told of, or the
 * chain goes on for somebody outside this workspace, who then pays. Anything else, no answer included, leaves the row as
 * it is. Google cannot be asked: its purchase token is not kept.
 */
async function appleSaysOver(tenantId: string, m: MobileRow): Promise<boolean> {
  if (!env.APPLE_ISSUER_ID || !env.APPLE_KEY_ID || !env.APPLE_PRIVATE_KEY || !env.APPLE_BUNDLE_ID) return false;
  try {
    const told = await verifyAppleReceipt(m.originalTransactionId, m.productId, { timeoutMs: ASK_STORE_MS, verifySignature: true, anyProduct: accountTokenCheck() });
    if (told.originalTransactionId !== m.originalTransactionId || told.bundleId !== env.APPLE_BUNDLE_ID
      || told.storeEnvironment !== (m.storeEnvironment ?? "production")) return false;
    // Whose it is matters here also while a payment of theirs is tried again.
    if (await tenantTx(tx => isForAnotherWorkspace(tx, { tenantId, subscriptionId: m.id }, told.accountToken))) return true;
    return (told.productId ?? m.productId) === m.productId && (told.status === "revoked" || (told.status === "expired" && !told.autoRenew));
  } catch {
    return false;
  }
}

/** What a phone has to know before it sells a plan to a workspace that has none in force. Read only. */
export async function besidePlan(tenantId: string, now = new Date()): Promise<BesidePlan> {
  const { tenant, rows, mobile, reviews } = await tenantTx(async tx => {
    const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { plan: true, legacyPlan: true, stripeSubscriptionId: true, stripeCustomerId: true } });
    if (!tenant) throw new Error("Tenant not visible");
    const rows = await tx.entitlementEvent.findMany({ where: { tenantId }, distinct: ["streamId"], select: { streamId: true } });
    const mobile = (await tx.mobileSubscription.findMany({
      where: { tenantId },
      select: { id: true, provider: true, productId: true, originalTransactionId: true, expiresAt: true, status: true, autoRenew: true, storeEnvironment: true },
    })).map(m => ({ ...m, streamId: iapLedgerStreamId(m.provider as EntitlementSource, m.originalTransactionId) }));
    const reviews = await tx.activityLog.findMany({
      where: { tenantId, resource: "iap_manual_review", action: "billing.iap.manual_review.pending" }, select: { details: true },
    });
    return { tenant, rows, mobile, reviews };
  });

  // Asked outside the transaction. Newest first: that is the one a missed notice is about.
  const doubtful = mobile.filter(m => m.provider === "apple" && mayRenew(m, now) && m.expiresAt <= now)
    .sort((a, b) => b.expiresAt.getTime() - a.expiresAt.getTime()).slice(0, 3);
  const toldOver = new Set((await Promise.all(doubtful.map(async m => await appleSaysOver(tenantId, m) ? [m.id] : []))).flat());

  const renews = (m: MobileRow) => mayRenew(m, now) && !toldOver.has(m.id);
  const runs = (m: MobileRow) => (m.status === "in_grace_period" && !unpaid(m)) || (m.status === "active" && m.expiresAt > now);
  const over = (m: MobileRow) => !runs(m) && !renews(m);
  // Google moves the end of an unpaid purchase forward while it tries again.
  const retries = mobile.filter(m => renews(m) && (m.expiresAt <= now || unpaid(m)) && !refusesTestTeam(tenantId, m.storeEnvironment));
  const failed = retries.find(m => m.status !== "active");
  const paused = mobile.filter(m => m.provider === "google" && m.status === "paused" && m.expiresAt.getTime() > now.getTime() - PAUSE_WINDOW_MS
    && !refusesTestTeam(tenantId, m.storeEnvironment));
  const holdEnds = [...retries.map(m => m.expiresAt.getTime() + RETRY_WINDOW_MS), ...paused.map(m => m.expiresAt.getTime() + PAUSE_WINDOW_MS)];
  const unnamed = unnamedPlan(tenantId, tenant, rows, mobile, now);
  // The old plan came from purchases we know, in a store or on the web, and they are over: it pays for nothing any more.
  // Stripe is asked last, and only when its answer decides.
  const boughtAndOver = unnamed && rows.length === 0 && mobile.every(over)
    && (tenant.stripeSubscriptionId === null ? mobile.length > 0 : await webSubscriptionOver(tenant));
  return {
    storePlanRuns: mobile.some(m => runs(m) && !refusesTestTeam(tenantId, m.storeEnvironment)),
    unrecordedPlan: unnamed && !boughtAndOver,
    storePlanPaused: paused.length ? "google" : null,
    paymentRetry: (retries[0]?.provider as "apple" | "google" | undefined) ?? null,
    paymentFailed: (failed?.provider as "apple" | "google" | undefined) ?? null,
    storeHoldEndsAt: holdEnds.length ? new Date(Math.max(...holdEnds)) : null,
    reviewsEnded: reviews.every(({ details }) => {
      const d = details as { subscriptionId?: unknown; reviewKind?: unknown } | null;
      const row = mobile.find(m => m.id === d?.subscriptionId);
      // A chain that waits for proof keeps an old row, so it never counts as over.
      return d?.reviewKind !== "google_lineage" && row !== undefined && over(row);
    }),
  };
}
