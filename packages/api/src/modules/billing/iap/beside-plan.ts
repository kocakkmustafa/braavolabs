import { tenantTx } from "../../../lib/db";
import { unnamedPlan } from "../../team-seats/store";
import { iapLedgerStreamId } from "../entitlement-mapping";
import type { EntitlementSource } from "../entitlement-reducer";
import { refusesTestTeam } from "../test-purchases";

/** Both stores try a failed payment again for at most 60 days. */
const RETRY_WINDOW_MS = 60 * 86_400_000;

export interface BesidePlan {
  /** Pays for a plan the entitlement answer cannot name. */
  unrecordedPlan: boolean;
  /** The store that may still collect a failed payment: the plan is off now and comes back with the money. */
  paymentRetry: "apple" | "google" | null;
  /** Every open review is about a purchase that is over. */
  reviewsEnded: boolean;
}

/** What a phone has to know before it sells a plan to a workspace that has none in force. Read only. */
export async function besidePlan(tenantId: string, now = new Date()): Promise<BesidePlan> {
  return tenantTx(async tx => {
    const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { plan: true, legacyPlan: true } });
    if (!tenant) throw new Error("Tenant not visible");
    const rows = await tx.entitlementEvent.findMany({ where: { tenantId }, distinct: ["streamId"], select: { streamId: true } });
    const mobile = (await tx.mobileSubscription.findMany({
      where: { tenantId },
      select: { id: true, provider: true, originalTransactionId: true, expiresAt: true, status: true, autoRenew: true, storeEnvironment: true },
    })).map(m => ({ ...m, streamId: iapLedgerStreamId(m.provider as EntitlementSource, m.originalTransactionId) }));
    const reviews = await tx.activityLog.findMany({
      where: { tenantId, resource: "iap_manual_review", action: "billing.iap.manual_review.pending" }, select: { details: true },
    });
    const over = (m: (typeof mobile)[number]) => m.status !== "in_grace_period" && !(m.status === "active" && m.expiresAt > now);
    // Google and Apple both report a purchase whose payment failed as ended while it still renews.
    const retry = mobile.find(m => m.status === "expired" && m.autoRenew && m.expiresAt.getTime() > now.getTime() - RETRY_WINDOW_MS
      && !refusesTestTeam(tenantId, m.storeEnvironment));
    return {
      unrecordedPlan: unnamedPlan(tenantId, tenant, rows, mobile, now),
      paymentRetry: (retry?.provider as "apple" | "google" | undefined) ?? null,
      reviewsEnded: reviews.every(({ details }) => {
        const d = details as { subscriptionId?: unknown; reviewKind?: unknown } | null;
        const row = mobile.find(m => m.id === d?.subscriptionId);
        // A chain that waits for proof keeps an old row, so it never counts as over.
        return d?.reviewKind !== "google_lineage" && row !== undefined && over(row);
      }),
    };
  });
}
