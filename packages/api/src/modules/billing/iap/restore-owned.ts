import { normalizePlanForEntitlement } from "@ai-company-os/core";
import { prisma, tenantTx } from "../../../lib/db";
import { getEffectivePlan, lockTenantRow } from "../entitlement-ledger.service";
import { iapLedgerStreamId, mapAppleReverify } from "../entitlement-mapping";
import { PLAN_RANK } from "../entitlement-reducer";
import { verifyOwnedAppleSubscription } from "./apple";
import { getIapProduct } from "./catalog";
import { runsForAnotherWorkspace } from "./purchase-account";

/**
 * A session can refresh a previously linked Apple chain. Never create or
 * transfer ownership, process a refund, or provision a manual-review SKU.
 * Unknown and foreign chains have the same result and never reach Apple.
 * So a purchase whose first payment came late or whose app was closed is skipped here on purpose: nothing on record says
 * whose it is. The phone that opened the store sheet knows, and takes it up through /verify at its next start.
 */
export async function restoreOwnedApple(
  tenantId: string,
  actor: string,
  { originalTransactionId, productId }: { originalTransactionId: string; productId: string },
): Promise<boolean> {
  const product = getIapProduct(productId);
  if (!product?.publicTier || product.sale === "manual-review") return false;
  const publicTier = product.publicTier;
  const owner = {
    tenantId, originalTransactionId, productId, provider: "apple",
    storeEnvironment: "production", planTier: product.internalPlan,
  };
  const row = await prisma.mobileSubscription.findFirst({
    where: { ...owner, status: { in: ["active", "expired", "in_grace_period"] } },
    select: { id: true, status: true, expiresAt: true, lastVerifiedAt: true, updatedAt: true, autoRenew: true },
  });
  if (!row) return false;

  // The ledger is append-only. Count catches even a backdated event
  // arriving during the provider read. Never hold DB locks across HTTP.
  const stream = { tenantId, source: "apple", streamId: iapLedgerStreamId("apple", originalTransactionId) };
  const before = await prisma.entitlementEvent.count({ where: stream });
  const observedAt = new Date();
  const answer = await verifyOwnedAppleSubscription(originalTransactionId, productId);
  if (!answer || answer.originalTransactionId !== originalTransactionId || answer.storeEnvironment !== "production" ||
      answer.status !== "active" || answer.expiresAt < row.expiresAt) return false;
  if (await runsForAnotherWorkspace(prisma, { tenantId, subscriptionId: row.id }, answer)) return false;

  return tenantTx(async tx => {
    await lockTenantRow(tx, tenantId);
    if (await tx.entitlementEvent.count({ where: stream }) !== before) return false;
    const latest = await tx.entitlementEvent.findFirst({
      where: stream, orderBy: [{ sourceTimestamp: "desc" }, { id: "desc" }],
    });
    if (latest && (latest.sourceTimestamp >= observedAt || latest.type === "refund" ||
        (latest.storeEnvironment && latest.storeEnvironment !== "production") ||
        (latest.expiresAt && latest.expiresAt > answer.expiresAt))) return false;
    // An expired period also maps to revoke. Only a new, later period
    // can recover that row. Never reopen an explicit revocation.
    if (latest?.type === "revoke" && (row.status !== "expired" || answer.expiresAt <= row.expiresAt)) return false;
    const sameEvent = latest && (latest.type === "renewal" || latest.type === "purchase") &&
        normalizePlanForEntitlement(latest.planTier) === publicTier && latest.autoRenew === answer.autoRenew &&
        latest.expiresAt?.getTime() === answer.expiresAt.getTime();
    // A prior manual verification can stop between its event append and
    // reprojection. Repair the missing plan without a second renewal.
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { plan: true } });
    if (sameEvent && row.status === "active" && row.expiresAt.getTime() === answer.expiresAt.getTime() &&
        row.autoRenew === answer.autoRenew && PLAN_RANK[normalizePlanForEntitlement(tenant.plan)] >= PLAN_RANK[publicTier]) {
      return false;
    }

    const now = new Date();
    if (!(answer.expiresAt > now)) return false;
    // Lock and compare the exact observed owner before granting anything.
    const updated = await tx.mobileSubscription.updateMany({
      where: { ...owner, ...row },
      data: { status: "active", expiresAt: answer.expiresAt, autoRenew: answer.autoRenew, lastVerifiedAt: now },
    });
    if (updated.count !== 1) return false;

    if (!sameEvent) {
      const event = mapAppleReverify(answer, product.internalPlan, observedAt, latest?.sourceEventId);
      await tx.entitlementEvent.create({ data: { ...event, tenantId, planTier: product.internalPlan } });
    }
    const plan = await getEffectivePlan(tenantId, tenant.plan, { client: tx, now });
    // Abort the entire transaction if projection cannot account for the
    // restored right or would discard a stronger pre-ledger membership.
    if (tenant.plan === "BUSINESS" || tenant.plan === "ENTERPRISE" || PLAN_RANK[plan] < PLAN_RANK[publicTier] ||
        PLAN_RANK[plan] < PLAN_RANK[normalizePlanForEntitlement(tenant.plan)]) {
      throw new Error("Owned Apple restore cannot safely project the plan");
    }
    await tx.tenant.update({ where: { id: tenantId }, data: { plan } });
    await tx.activityLog.create({ data: {
      tenantId, actor, action: "billing.iap.restored", resource: "mobile_subscription",
      resourceId: row.id, details: { provider: "apple" },
    } });
    return true;
  });
}
