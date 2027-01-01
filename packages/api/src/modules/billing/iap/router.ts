/**
 * Mobile In-App Purchase (IAP) entitlement bridge.
 *
 * Mobile clients (iOS StoreKit / Android Play Billing) post their receipt
 * here after a successful purchase. This handler:
 *   1. Verifies the receipt with Apple App Store Server API or Google
 *      Play Developer API (or trusts a RevenueCat customer info payload
 *      when REVENUECAT_WEBHOOK_SECRET is set — covers both stores in
 *      one integration).
 *   2. Persists / upserts a `MobileSubscription` row keyed by
 *      `originalTransactionId` so renewals collapse onto the same chain.
 *   3. Returns the resolved plan tier so the mobile UI can show a
 *      success state without a second round-trip.
 *
 * Web login then reads `tenant.mobileSubscriptions[*]` alongside the
 * legacy Stripe path: whichever has the latest non-expired entitlement
 * wins. A user who purchases on iPhone and opens braavolabs.com 30s
 * later sees their plan upgrade live — no Stripe in the loop.
 *
 * The verification calls themselves are intentionally stubbed pending
 * Apple/Google credential setup (App Store Connect Server API key,
 * Google service account JSON). See docs/manual-tasks.md → "Mobile IAP
 * verification credentials" for the operator runbook.
 */

import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { authMiddleware } from "../../../middleware/auth";
import { requirePermission } from "../../../middleware/require-permission";
import { systemScope } from "../../../middleware/system-scope";
import { rateLimit } from "../../../middleware/rateLimit";
import { prisma, tenantTx } from "../../../lib/db";
import { AppError } from "../../../middleware/error";
import { env } from "../../../config/env";
import { logger } from "../../../lib/logger";
import { readAppleHistory, verifyAppleReceipt, parseAppleNotification, type VerifiedReceipt } from "./apple";
import { restoreOwnedApple } from "./restore-owned";
import { besidePlan } from "./beside-plan";
import { AppleNotificationScopeError } from "./apple-scope";
import { appleSourceIpLabel, isAppleSourceIp, type AppleSourceIpMode } from "./apple-source-ip";
import { APPLE_CERT_RETRY_WINDOW_MS, APPLE_SIGNED_PAYLOAD_MAX_CHARS, appleSignedInput, countAppleNotifyRejection } from "./limits";
import { JwsCertificateValidityError } from "./jws";
import { appleScopeRefusedCounter } from "../../../lib/telemetry";
import { knownGoogleAncestorResolver } from "./google-known-ancestry";
import { stampStoreEnvironment } from "./store-environment-write";
import { assertGoogleLineage, lineageAtFirstSight, persistGoogleLineage, googleLineageStore } from "./google-lineage";
import {
  acknowledgeGoogleReceipt,
  verifyGoogleReceipt,
  parseGoogleRtdnEnvelope,
  verifyPubSubPushToken,
  type GoogleSubscriptionNotification,
  type GoogleVoidedSubscriptionNotification,
  type GoogleRtdnNotification,
  type VerifiedGoogleReceipt,
} from "./google";
import {
  appleEndOnRecord,
  getEntitlementProjection,
  recordEntitlementEvent,
  recordGoogleEntitlementWithDecision,
  withCurrentGooglePurchase,
  GOOGLE_OBSERVATION_STALE,
} from "../entitlement-ledger.service";
import {
  iapCredentialDigest,
  iapCredentialReference,
  mapIapVerify,
  mapAppleNotify,
  mapGoogleNotify,
  presentEntitlement,
  grantExpiry,
} from "../entitlement-mapping";
import {
  getIapProduct,
  verificationResponseTier,
  type MobilePublicTier,
} from "./catalog";
import crypto from "node:crypto";
import {
  IapOrphanDeliveryError,
  IapPoisonDeliveryError,
  IapTransientDeliveryError,
  deliveryFingerprint,
  processIapDelivery,
} from "./delivery-ledger";
import {
  ensureManualReviewCase,
  getManualReviewCase,
  hasPendingManualReviewCases,
  manualReviewCaseId,
  transitionManualReviewCase,
  validateManualReviewReason,
  type ManualReviewStore,
} from "./manual-review.service";
import { accountTokenCheck, isForAnotherWorkspace, isOthersPurchase, ownPaidTime, ownPeriodOnly, runsForAnotherWorkspace } from "./purchase-account";
import { idDigest } from "../log-digest";
import { noPaymentGrace } from "../payment-grace";
import { runWithTenant } from "../../../lib/tenant-context";
import { applyAppleUnclaim, observeAppleSeats, syncAppleSeats } from "../../team-seats/apple-seats";
import { teamSeatsEnabled } from "../../team-seats/settings";
import { refusesTestTeam } from "../test-purchases";

export const iapRouter = Router();

// Each /verify call hits Apple/Google + writes to the DB; without a cap,
// a compromised or curious token can drain the store-API quota for the
// whole deployment (which then breaks legitimate verifications). 30/min
// per tenant covers normal post-purchase retries + dev testing.
const iapVerifyRateLimit = rateLimit({
  windowMs: 60_000,
  maxRequests: 30,
  keyPrefix: "rl:iap:verify",
});
const iapEntitlementRateLimit = rateLimit({
  windowMs: 60_000,
  maxRequests: 120,
  keyPrefix: "rl:iap:entitlement",
});
// Store webhooks are unauthenticated by design (Apple/Google sign the
// payload) — IP-keyed limit prevents flooding the parse + verify path
// with garbage. Real fan-out from Apple is well under 60/min/tenant.
const iapWebhookRateLimit = rateLimit({
  windowMs: 60_000,
  maxRequests: 120,
  keyPrefix: "rl:iap:webhook",
});

const verifySchema = z.object({
  // Provider the receipt comes from.
  provider: z.enum(["apple", "google", "revenuecat"]),
  // Apple: the base64 receipt blob from `appStoreReceiptURL`.
  // Google: the purchase token returned by `purchases.subscriptions.get`.
  // RevenueCat: the customer info JSON forwarded from the SDK.
  receipt: z.string().min(1).max(40_000),
  // Apple StoreKit2 productId / Google subscriptionId. Used for tier
  // mapping when the receipt itself doesn't carry tier metadata.
  productId: z.string().min(1).max(200),
  // For RevenueCat: app-user-id; for native flows we ignore this and
  // bind to req.auth.tenantId. Surfacing it lets us cross-check that
  // the mobile session matches the entitlement, catching account-mixup
  // bugs that would otherwise let user A's purchase upgrade user B.
  appUserId: z.string().max(200).optional(),
});

const manualReviewDecisionSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("approved_mapping"),
    targetTier: z.enum(["INDIVIDUAL", "TEAM"]),
    reason: z.string().trim().min(1).max(500),
    receipt: z.string().min(1).max(40_000),
  }).strict(),
  z.object({
    state: z.literal("rejected"),
    reason: z.string().trim().min(1).max(500),
  }).strict(),
  z.object({
    state: z.literal("expired"),
    reason: z.string().trim().min(1).max(500),
    receipt: z.string().min(1).max(40_000),
  }).strict(),
]);

type NativeIapProvider = "apple" | "google";

function isGrantingStatus(status: VerifiedReceipt["status"]): boolean {
  return status === "active" || status === "in_grace_period";
}

function publicProviderStatus(
  status: VerifiedReceipt["status"],
): "active" | "in_grace_period" | "inactive" {
  if (status === "active" || status === "in_grace_period") return status;
  return "inactive";
}

function effectiveTierFromPlan(plan: unknown): MobilePublicTier | null {
  return plan === "INDIVIDUAL" || plan === "TEAM" ? plan : null;
}

async function verifyNativeReceipt(
  provider: NativeIapProvider,
  receipt: string,
  productId: string,
  tenantId: string,
): Promise<VerifiedReceipt | VerifiedGoogleReceipt> {
  return provider === "apple"
    ? verifyAppleReceipt(receipt, productId)
    : verifyGoogleReceipt(receipt, productId, knownGoogleAncestorResolver(prisma.googlePurchaseAlias, tenantId, env.GOOGLE_PURCHASE_LINEAGE_ENABLED));
}

function safeVerificationFailure(provider: string, productId: string): void {
  logger.error(
    { provider, productId, code: "IAP_VERIFICATION_FAILED" },
    "IAP verification failed",
  );
}

function isOriginalTransactionIdUniqueConflict(error: unknown): boolean {
  if (!error || typeof error !== "object" || (error as { code?: unknown }).code !== "P2002") {
    return false;
  }

  const { target, modelName } = (error as { meta?: { target?: unknown; modelName?: unknown } }).meta ?? {};
  // PostgreSQL names no key to a role that may not see the row in the way. This id is the only one here that a store hands out.
  if (target == null) return modelName === "MobileSubscription";
  const targets = Array.isArray(target) ? target : [target];
  return targets.some(
    (candidate) =>
      typeof candidate === "string" &&
      (candidate.includes("originalTransactionId") || candidate.includes("original_transaction_id")),
  );
}

function iapActivityId(provider: "apple" | "google", deliveryId: string): string {
  return `iap_${deliveryFingerprint(`${provider}:${deliveryId}`)}`;
}

function retainInternalCatalogTier<T extends { planTier: string | null }>(
  event: T,
  internalTier: string,
): T {
  return {
    ...event,
    planTier: event.planTier === null ? null : internalTier,
  };
}

type ManualReviewObservationInput = Parameters<typeof ensureManualReviewCase>[0];

/**
 * Granting observations may open a review case. Terminal provider states may
 * only update a case that already exists: a revoked/refunded receipt must not
 * manufacture a new operator workflow merely by being replayed.
 */
async function observeManualReviewCase(
  input: ManualReviewObservationInput,
  allowCreate: boolean,
) {
  if (!allowCreate) {
    const caseId = manualReviewCaseId(input);
    if (!await getManualReviewCase(input.tenantId, caseId)) return null;
  }
  return ensureManualReviewCase(input);
}

const GOOGLE_PURCHASE_IDENTITY = /^google:[0-9a-f]{64}$/;

function normalizedGoogleAliases(verified: VerifiedGoogleReceipt): string[] {
  const aliases = [...new Set(verified.googlePurchaseAliases)];
  if (
    aliases.length === 0
    || aliases.length !== verified.googlePurchaseAliases.length
    || verified.googleCanonicalRootIdentity !== verified.originalTransactionId
    || aliases.at(-1) !== verified.googleCanonicalRootIdentity
    || aliases.some((identity) => !GOOGLE_PURCHASE_IDENTITY.test(identity))
  ) {
    throw new AppError(400, "Google purchase ownership metadata is invalid");
  }
  return aliases;
}

function googleEntitlementFence(
  subscriptionId: string,
  verified: VerifiedGoogleReceipt,
  readCompletedAt: Date,
) {
  return {
    subscriptionId,
    rootIdentity: verified.googleCanonicalRootIdentity,
    verifiedAliases: normalizedGoogleAliases(verified),
    readCompletedAt,
    requireDirectedLineage: env.GOOGLE_PURCHASE_LINEAGE_ENABLED,
  };
}

function googleObservationStale(): AppError {
  return new AppError(409, GOOGLE_OBSERVATION_STALE);
}

function googleOwnershipConflict(): AppError {
  return new AppError(409, "This subscription is already linked to a different account.", undefined, "IAP_OTHER_ACCOUNT");
}

function activeAliasMatches(
  alias: {
    state: string;
    tenantId: string | null;
    mobileSubscriptionId: string | null;
    provider: string | null;
    canonicalRootIdentity: string | null;
  },
  tenantId: string,
  rootIdentity: string,
  subscriptionId?: string,
): boolean {
  return alias.state === "active"
    && alias.tenantId === tenantId
    && alias.provider === "google"
    && alias.canonicalRootIdentity === rootIdentity
    && alias.mobileSubscriptionId !== null
    && (subscriptionId === undefined || alias.mobileSubscriptionId === subscriptionId);
}

async function claimGooglePurchaseOwnership(
  tenantId: string,
  verified: VerifiedGoogleReceipt,
  createData: Prisma.MobileSubscriptionUncheckedCreateInput,
  updateData: Prisma.MobileSubscriptionUpdateManyMutationInput,
  readStartedAt: Date,
  readCompletedAt: Date,
) {
  const aliases = normalizedGoogleAliases(verified);
  const rootIdentity = verified.googleCanonicalRootIdentity;

  try {
    return await tenantTx(async (tx) => {
      const visibleBefore = await tx.googlePurchaseAlias.findMany({
        where: { tokenDigest: { in: aliases } },
      });
      if (visibleBefore.some((alias) => !activeAliasMatches(alias, tenantId, rootIdentity))) {
        throw googleOwnershipConflict();
      }

      const visibleOwnerIds = [...new Set(
        visibleBefore.map((alias) => alias.mobileSubscriptionId).filter((id): id is string => !!id),
      )];
      if (visibleOwnerIds.length > 1) throw googleOwnershipConflict();
      const proposedSubscriptionId = visibleOwnerIds[0] ?? crypto.randomUUID();

      // Existing roots take the same row lock as RTDN before inserting new
      // aliases. This serializes replacement claims with old-token updates
      // without reversing the row/alias lock order between the two paths.
      if (visibleOwnerIds[0]) {
        const lockedOwner = await tx.$queryRaw<Array<{ id: string; last_verified_at: Date }>>`
          SELECT id, last_verified_at FROM mobile_subscriptions
          WHERE id = ${proposedSubscriptionId}
            AND tenant_id = ${tenantId}
            AND provider = 'google'
            AND original_transaction_id = ${rootIdentity}
          FOR UPDATE
        `;
        if (lockedOwner.length !== 1) throw googleOwnershipConflict();
        // lastVerifiedAt records the previous provider read's completion.
        // If this read began before that completion, their observations may
        // overlap in either order; retry instead of guessing which is newer.
        if (lockedOwner[0]!.last_verified_at.getTime() >= readStartedAt.getTime()) {
          throw googleObservationStale();
        }
      }

      const inserted = await tx.googlePurchaseAlias.createMany({
        data: aliases.map((tokenDigest) => ({
          tokenDigest,
          state: "active",
          tenantId,
          mobileSubscriptionId: proposedSubscriptionId,
          provider: "google",
          canonicalRootIdentity: rootIdentity,
          ...lineageAtFirstSight(verified.googleLineageObservations, tokenDigest, readCompletedAt),
        })),
        skipDuplicates: true,
      });

      // A global unique conflict against an RLS-hidden row is intentionally
      // indistinguishable from an absent insert. Re-reading the COMPLETE set on
      // this tenant-bound connection turns either case into deterministic 409.
      const claimed = await tx.googlePurchaseAlias.findMany({
        where: { tokenDigest: { in: aliases } },
      });
      if (
        claimed.length !== aliases.length
        || claimed.some((alias) => !activeAliasMatches(
          alias,
          tenantId,
          rootIdentity,
          claimed[0]?.mobileSubscriptionId ?? undefined,
        ))
      ) {
        throw googleOwnershipConflict();
      }
      // Without a visible owner we took no subscription lock or freshness
      // check. A skipped first insert means a concurrent claim committed
      // during this read. After the ownership checks above, retry with a
      // fresh receipt before touching its lineage, subscription or ledger.
      if (visibleOwnerIds.length === 0 && inserted.count !== aliases.length) {
        throw googleObservationStale();
      }
      const subscriptionId = claimed[0]!.mobileSubscriptionId!;

      if (env.GOOGLE_PURCHASE_LINEAGE_ENABLED) {
        const fence = { tenantId, subscriptionId, rootIdentity, aliases };
        await persistGoogleLineage(googleLineageStore(tx.googlePurchaseAlias), {
          ...fence, observations: verified.googleLineageObservations ?? [], readComplete: readCompletedAt,
        });
        const complete = verified.googleLineageComplete === true
          && await assertGoogleLineage(googleLineageStore(tx.googlePurchaseAlias), fence);
        if (!complete) {
          const subscription = await tx.mobileSubscription.findUnique({ where: { id: subscriptionId } });
          if (!subscription || subscription.tenantId !== tenantId
            || subscription.provider !== "google" || subscription.originalTransactionId !== rootIdentity) {
            throw googleOwnershipConflict();
          }
          return { ...subscription, staleReplacedToken: false, lineageReviewRequired: true };
        }
      }

      // An older token's backwards-only linkedPurchaseToken chain omits any
      // replacement token already claimed for this root. Do not emit a
      // terminal or granting entitlement event from such a stale receipt.
      const newerOwnedAlias = await tx.googlePurchaseAlias.findFirst({
        where: {
          tenantId,
          mobileSubscriptionId: subscriptionId,
          provider: "google",
          canonicalRootIdentity: rootIdentity,
          state: "active",
          tokenDigest: { notIn: aliases },
        },
        select: { tokenDigest: true },
      });
      if (newerOwnedAlias) {
        const subscription = await tx.mobileSubscription.findUnique({
          where: { id: subscriptionId },
        });
        if (!subscription || subscription.tenantId !== tenantId) throw googleOwnershipConflict();
        return { ...subscription, staleReplacedToken: true };
      }

      const updated = await tx.mobileSubscription.updateMany({
        where: {
          id: subscriptionId,
          tenantId,
          provider: "google",
          originalTransactionId: rootIdentity,
        },
        data: updateData,
      });
      if (updated.count > 1) throw new Error("Google ownership update affected multiple rows");
      if (updated.count === 0) {
        const subscription = await tx.mobileSubscription.create({
          data: { ...createData, id: subscriptionId },
        });
        return { ...subscription, staleReplacedToken: false };
      }
      await stampStoreEnvironment(tx, { id: subscriptionId, tenantId }, verified.storeEnvironment);
      const subscription = await tx.mobileSubscription.findUnique({ where: { id: subscriptionId } });
      if (!subscription || subscription.tenantId !== tenantId) throw googleOwnershipConflict();
      return { ...subscription, staleReplacedToken: false };
    });
  } catch (error) {
    // Covers a rolling-deploy race where an older process creates the global
    // canonical subscription key without its alias rows. The transaction has
    // already rolled back; translate only that exact uniqueness target to the
    // same deterministic ownership response.
    if (isOriginalTransactionIdUniqueConflict(error)) throw googleOwnershipConflict();
    throw error;
  }
}

async function updateGoogleOwnedSubscription(
  verified: VerifiedGoogleReceipt,
  updateData: Prisma.MobileSubscriptionUpdateManyMutationInput,
  readStartedAt: Date,
  readCompletedAt: Date,
) {
  const aliases = normalizedGoogleAliases(verified);
  const rootIdentity = verified.googleCanonicalRootIdentity;

  return tenantTx(async (tx) => {
    const visibleBefore = await tx.googlePurchaseAlias.findMany({
      where: { tokenDigest: { in: aliases } },
    });
    const rootOwner = visibleBefore.find((alias) => alias.tokenDigest === rootIdentity);
    if (
      !rootOwner?.tenantId
      || !rootOwner.mobileSubscriptionId
      || !activeAliasMatches(rootOwner, rootOwner.tenantId, rootIdentity, rootOwner.mobileSubscriptionId)
      || visibleBefore.some((alias) => !activeAliasMatches(
        alias,
        rootOwner.tenantId!,
        rootIdentity,
        rootOwner.mobileSubscriptionId!,
      ))
    ) {
      throw googleOwnershipConflict();
    }

    // Serialize this RTDN with another update of the same owned root. A late
    // notification for an older purchase token must inspect the committed
    // replacement aliases after any current-token update has completed.
    const lockedOwner = await tx.$queryRaw<Array<{ id: string; last_verified_at: Date }>>`
      SELECT id, last_verified_at FROM mobile_subscriptions
      WHERE id = ${rootOwner.mobileSubscriptionId}
        AND tenant_id = ${rootOwner.tenantId}
        AND provider = 'google'
        AND original_transaction_id = ${rootIdentity}
      FOR UPDATE
    `;
    if (lockedOwner.length !== 1) throw googleOwnershipConflict();
    if (await runsForAnotherWorkspace(tx, { tenantId: rootOwner.tenantId, subscriptionId: rootOwner.mobileSubscriptionId }, verified)) {
      throw googleOwnershipConflict();
    }
    // Immutable evidence is also an effect. UNKNOWN/stale early returns must
    // not persist a read that overlapped a newer committed observation.
    if (env.GOOGLE_PURCHASE_LINEAGE_ENABLED
      && lockedOwner[0]!.last_verified_at.getTime() >= readStartedAt.getTime()) {
      throw googleObservationStale();
    }


    const visibleDigests = new Set(visibleBefore.map((alias) => alias.tokenDigest));
    const missingAliases = aliases.filter((tokenDigest) => !visibleDigests.has(tokenDigest));
    if (missingAliases.length > 0) {
      await tx.googlePurchaseAlias.createMany({
        data: missingAliases.map((tokenDigest) => ({
          tokenDigest,
          state: "active",
          tenantId: rootOwner.tenantId!,
          mobileSubscriptionId: rootOwner.mobileSubscriptionId!,
          provider: "google",
          canonicalRootIdentity: rootIdentity,
          ...lineageAtFirstSight(verified.googleLineageObservations, tokenDigest, readCompletedAt),
        })),
        skipDuplicates: true,
      });
    }

    // The root owner must pre-exist, so an RTDN can extend an established
    // replacement chain but can never bootstrap ownership. Re-reading the
    // complete set catches a concurrent or RLS-hidden conflicting alias.
    const claimed = missingAliases.length === 0
      ? visibleBefore
      : await tx.googlePurchaseAlias.findMany({
          where: { tokenDigest: { in: aliases } },
        });
    if (
      claimed.length !== aliases.length
      || claimed.some((alias) => !activeAliasMatches(
        alias,
        rootOwner.tenantId!,
        rootIdentity,
        rootOwner.mobileSubscriptionId!,
      ))
    ) {
      throw googleOwnershipConflict();
    }

    if (env.GOOGLE_PURCHASE_LINEAGE_ENABLED) {
      const fence = { tenantId: rootOwner.tenantId, subscriptionId: rootOwner.mobileSubscriptionId, rootIdentity, aliases };
      await persistGoogleLineage(googleLineageStore(tx.googlePurchaseAlias), {
        ...fence, observations: verified.googleLineageObservations ?? [], readComplete: readCompletedAt,
      });
      const complete = verified.googleLineageComplete === true
        && await assertGoogleLineage(googleLineageStore(tx.googlePurchaseAlias), fence);
      if (!complete) {
        const subscription = await tx.mobileSubscription.findUnique({ where: { id: rootOwner.mobileSubscriptionId } });
        if (!subscription || subscription.tenantId !== rootOwner.tenantId
          || subscription.provider !== "google" || subscription.originalTransactionId !== rootIdentity) {
          throw googleOwnershipConflict();
        }
        return { ...subscription, staleReplacedToken: false, lineageReviewRequired: true };
      }
    }

    // linkedPurchaseToken points backwards: an older token's verified alias
    // chain cannot contain a newer token. If a newer alias was already bound
    // to this root, this delivery remains auditable but cannot rewind the
    // subscription row or entitlement projection to the old token's state.
    const newerOwnedAlias = await tx.googlePurchaseAlias.findFirst({
      where: {
        tenantId: rootOwner.tenantId,
        mobileSubscriptionId: rootOwner.mobileSubscriptionId,
        provider: "google",
        canonicalRootIdentity: rootIdentity,
        state: "active",
        tokenDigest: { notIn: aliases },
      },
      select: { tokenDigest: true },
    });
    if (newerOwnedAlias) {
      const subscription = await tx.mobileSubscription.findUnique({
        where: { id: rootOwner.mobileSubscriptionId },
      });
      if (!subscription || subscription.tenantId !== rootOwner.tenantId) {
        throw googleOwnershipConflict();
      }
      return { ...subscription, staleReplacedToken: true };
    }
    // The prior provider read completed after this one began. An overlapping
    // ACTIVE/REVOKED pair cannot be ordered safely from request starts alone.
    if (lockedOwner[0]!.last_verified_at.getTime() >= readStartedAt.getTime()) {
      throw googleObservationStale();
    }

    const updated = await tx.mobileSubscription.updateMany({
      where: {
        id: rootOwner.mobileSubscriptionId,
        tenantId: rootOwner.tenantId,
        provider: "google",
        originalTransactionId: rootIdentity,
      },
      data: updateData,
    });
    if (updated.count !== 1) throw googleOwnershipConflict();
    await stampStoreEnvironment(
      tx,
      { id: rootOwner.mobileSubscriptionId, tenantId: rootOwner.tenantId },
      verified.storeEnvironment,
    );
    const subscription = await tx.mobileSubscription.findUnique({
      where: { id: rootOwner.mobileSubscriptionId },
    });
    if (!subscription || subscription.tenantId !== rootOwner.tenantId) {
      throw googleOwnershipConflict();
    }
    return { ...subscription, staleReplacedToken: false };
  });
}

/** Durable review admission is ownership-bound and never grants or revokes. */
async function ensureGoogleLineageReview(
  verified: VerifiedGoogleReceipt,
  owner: { id: string; tenantId: string; originalTransactionId: string; lastVerifiedAt: Date },
  actor: string,
) {
  const product = getIapProduct(verified.googleProductId);
  if (!product) throw new AppError(400, "Google lineage product is unsupported");
  return tenantTx(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string; last_verified_at: Date }>>`
      SELECT id, last_verified_at FROM mobile_subscriptions
      WHERE id = ${owner.id} AND tenant_id = ${owner.tenantId}
        AND provider = 'google' AND original_transaction_id = ${owner.originalTransactionId}
      FOR UPDATE
    `;
    if (locked.length !== 1) throw googleOwnershipConflict();
    if (locked[0]!.last_verified_at.getTime() !== owner.lastVerifiedAt.getTime()) throw googleObservationStale();
    const aliases = normalizedGoogleAliases(verified);
    const rows = await tx.googlePurchaseAlias.findMany({ where: { tokenDigest: { in: aliases } } });
    if (rows.length !== aliases.length || rows.some(row => !activeAliasMatches(row, owner.tenantId, owner.originalTransactionId, owner.id))) {
      throw googleOwnershipConflict();
    }
    return ensureManualReviewCase({ tenantId: owner.tenantId, actor, provider: "google",
      productId: verified.googleProductId, internalPlan: product.internalPlan, subscriptionId: owner.id,
      providerIdentity: owner.originalTransactionId, providerStatus: publicProviderStatus(verified.status),
      expiresAt: verified.expiresAt, autoRenew: verified.autoRenew,
      reviewKind: "google_lineage", reasonCode: "GOOGLE_LINEAGE_UNKNOWN",
    }, tx as unknown as ManualReviewStore);
  });
}

// A dedicated endpoint is required: older /verify handlers ignore unknown
// fields and may create ownership. Never fall back to that path for replay.
const ownedRestoreSchema = z.object({
  originalTransactionId: z.string().regex(/^[0-9]{1,64}$/),
  productId: z.string().min(1).max(200),
}).strict();
const ownedRestoreLimit = rateLimit({ windowMs: 60_000, maxRequests: 6, keyPrefix: "rl:iap:restore-owned" });
iapRouter.post("/restore-owned", authMiddleware, ownedRestoreLimit, async (req, res) => {
  const skip = () => res.json({ outcome: "skipped" });
  if (!env.IAP_SILENT_RESTORE_ENABLED) return skip();
  const parsed = ownedRestoreSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: "Invalid restore request" });
  try {
    const restored = await restoreOwnedApple(req.auth!.tenantId, req.auth!.userId, parsed.data);
    return restored ? res.json({ outcome: "restored" }) : skip();
  } catch {
    // Neither provider messages nor database errors may expose the chain.
    logger.warn({ code: "IAP_RESTORE_UNAVAILABLE" }, "Owned Apple restore skipped");
    return skip();
  }
});

// POST /api/v1/billing/iap/verify — verify a mobile receipt
iapRouter.post("/verify", authMiddleware, iapVerifyRateLimit, async (req, res, next) => {
  const attempt = async (remainingGoogleRetries: number): Promise<void> => {
  try {
    const body = verifySchema.parse(req.body);
    const tenantId = req.auth!.tenantId;

    const catalogProduct = getIapProduct(body.productId);
    if (!catalogProduct) {
      throw new AppError(400, `Unknown productId: ${body.productId}`);
    }
    const planTier = catalogProduct.internalPlan;

    if (body.provider === "revenuecat") {
      // RevenueCat path — trust the SDK payload only when the shared
      // webhook secret is configured (mobile sends it in the receipt
      // as a signed envelope). Until that's wired we treat this branch
      // as not-yet-supported rather than an open hole.
      if (!env.REVENUECAT_WEBHOOK_SECRET) {
        throw new AppError(503, "RevenueCat path not configured");
      }
      throw new AppError(501, "RevenueCat verification not yet implemented");
    }
    const provider: NativeIapProvider = body.provider;
    const googleReadStartedAt = provider === "google" ? new Date() : null;
    // BRA-330: moment BEFORE the store read; lets the ledger refuse a stale answer over a fresher event.
    const verifyObservedAt = new Date();
    const verified = await verifyNativeReceipt(provider, body.receipt, body.productId, tenantId);
    const googleReadCompletedAt = provider === "google" ? new Date() : null;
    const storedVerifiedAt = googleReadCompletedAt ?? new Date();
    const groupSeats = provider === "apple" ? (verified as VerifiedReceipt).groupSeats : undefined;
    if (teamSeatsEnabled() && groupSeats?.assignedByGroup) {
      // EK4-04: this customer was given a seat by somebody else's purchase. It belongs to that team, not to a new one.
      throw new AppError(409, "This seat belongs to another team's subscription. Ask that team to add you.", undefined, "APPLE_SEAT_NOT_A_PURCHASE");
    }

    if (catalogProduct.publicTier === "TEAM" && isGrantingStatus(verified.status) && refusesTestTeam(tenantId, verified.storeEnvironment)) {
      throw new AppError(422, "This is a test purchase of the store. It cost nothing and gives no Team plan here.", undefined, "TEAM_TEST_PURCHASE");
    }

    const rejectDifferentOwner = (): never => {
      logger.warn(
        {
          identityRef: iapCredentialReference(provider, verified.originalTransactionId),
          callerTenantDigest: idDigest(tenantId),
        },
        "IAP verify rejected — receipt belongs to a different tenant",
      );
      throw new AppError(409, "This subscription is already linked to a different account.", undefined, "IAP_OTHER_ACCOUNT");
    };
    // Before anything is claimed or acknowledged: the account it was bought for can still hand it in.
    if (isOthersPurchase(verified, tenantId, req.auth!.userId)) rejectDifferentOwner();

    const createData = {
        tenantId,
        provider,
        productId: body.productId,
        originalTransactionId: verified.originalTransactionId,
        latestReceipt: null,
        status: verified.status,
        planTier,
        startedAt: verified.startedAt,
        expiresAt: verified.expiresAt,
        autoRenew: verified.autoRenew,
        lastVerifiedAt: storedVerifiedAt,
        // BRA-253: a NEW row records the environment the store reported (NULL when it told us nothing)
        ...(verified.storeEnvironment === undefined ? {} : { storeEnvironment: verified.storeEnvironment }),
    };
    const updateData = {
        // R2 fix (2026-08-19): productId/planTier were missing here, so a
        // tier UPGRADE via /verify (same originalTransactionId — tier
        // changes reuse the same row) updated status/expiresAt/autoRenew
        // correctly but left planTier frozen at whatever the FIRST
        // purchase set. Harmless before this PR (nothing downstream read
        // the column), but this PR's notify handlers now feed it into
        // entitlement-granting renewal events — the next ROUTINE
        // renewal (no user action) would silently revert the tenant to
        // their pre-upgrade tier. See mapAppleNotify/mapGoogleNotify's
        // own defense-in-depth fix for the same root cause.
        productId: body.productId,
        planTier,
        latestReceipt: null,
        status: verified.status,
        expiresAt: verified.expiresAt,
        autoRenew: verified.autoRenew,
        lastVerifiedAt: storedVerifiedAt,
    };

    const updateSameOwner = async () => {
      const updated = await prisma.mobileSubscription.updateMany({
        where: {
          originalTransactionId: verified.originalTransactionId,
          tenantId,
        },
        data: updateData,
      });
      if (updated.count === 0) return null;
      if (updated.count !== 1) throw new Error("IAP guarded update affected multiple rows");
      await stampStoreEnvironment(
        prisma,
        { originalTransactionId: verified.originalTransactionId, tenantId },
        verified.storeEnvironment,
      );

      const subscription = await prisma.mobileSubscription.findUnique({
        where: {
          originalTransactionId: verified.originalTransactionId,
          tenantId,
        },
      });
      if (!subscription || subscription.tenantId !== tenantId) {
        throw new Error("IAP subscription missing after guarded update");
      }
      return subscription;
    };

    // A tenant-guarded update handles the normal renewal fast path without
    // reading another tenant's row. If no owned row exists, create competes on
    // the globally unique originalTransactionId and becomes the atomic claim.
    // After a matching P2002, retrying the guarded update distinguishes a
    // same-owner concurrent retry from a different owner even when RLS hides
    // cross-tenant rows.
    let subscription;
    if (provider === "google") {
      subscription = await claimGooglePurchaseOwnership(
        tenantId,
        verified as VerifiedGoogleReceipt,
        createData,
        updateData,
        googleReadStartedAt!,
        googleReadCompletedAt!,
      );
    } else {
      subscription = await updateSameOwner();
      if (!subscription) {
        try {
          subscription = await prisma.mobileSubscription.create({ data: createData });
        } catch (error) {
          if (!isOriginalTransactionIdUniqueConflict(error)) throw error;

          subscription = await updateSameOwner();
          if (!subscription) rejectDifferentOwner();
        }
      }
    }
    if (!subscription) throw new Error("IAP subscription ownership resolution failed");
    if ("lineageReviewRequired" in subscription && subscription.lineageReviewRequired) {
      const review = await ensureGoogleLineageReview(verified as VerifiedGoogleReceipt, subscription, req.auth!.userId);
      const projection = await getEntitlementProjection(tenantId);
      res.json({ outcome: "manual_review", reasonCode: "GOOGLE_LINEAGE_UNKNOWN", receiptTier: null,
        effectiveTier: projection.effectiveTier, providerStatus: publicProviderStatus(verified.status),
        expiresAt: grantExpiry(verified), reviewCaseId: review.caseId });
      return;
    }
    if ("staleReplacedToken" in subscription && subscription.staleReplacedToken) {
      throw new AppError(409, "Replaced Google purchase is no longer current", undefined, "GOOGLE_PURCHASE_REPLACED");
    }
    const currentGoogleAlias = provider === "google"
      ? normalizedGoogleAliases(verified as VerifiedGoogleReceipt)[0]
      : undefined;

    const recordVerifiedEntitlement = (event: Parameters<typeof recordEntitlementEvent>[0]) =>
      provider === "google"
        ? recordEntitlementEvent(
            event,
            googleEntitlementFence(subscription.id, verified as VerifiedGoogleReceipt, googleReadCompletedAt!),
          )
        : recordEntitlementEvent(event);

    const providerStatus = publicProviderStatus(verified.status);
    const granting = isGrantingStatus(verified.status);
    let receiptTier = verificationResponseTier(catalogProduct);
    let reviewCaseId: string | undefined;
    if (catalogProduct.sale === "manual-review") {
      const review = await observeManualReviewCase({
        tenantId,
        actor: req.auth!.userId,
        provider,
        productId: body.productId,
        internalPlan: planTier,
        subscriptionId: subscription.id,
        providerIdentity: verified.originalTransactionId,
        providerStatus,
        expiresAt: verified.expiresAt,
        autoRenew: verified.autoRenew,
      }, granting);
      reviewCaseId = review?.caseId;
      if (review?.state !== "approved_mapping" || !review.targetTier) {
        receiptTier = null;
        if (granting) {
          if (!reviewCaseId) throw new Error("Manual review case was not persisted");
          const projection = await getEntitlementProjection(tenantId);
          res.json({
            outcome: "manual_review",
            receiptTier: null,
            effectiveTier: projection.effectiveTier,
            providerStatus,
            expiresAt: grantExpiry(verified),
            reviewCaseId,
          });
          return;
        }
      } else {
        receiptTier = review.targetTier;
      }
    }

    if (!granting) {
      const terminalTier = catalogProduct.sale === "manual-review" ? receiptTier : planTier;
      if (terminalTier) {
        const terminalEvent = mapIapVerify(provider, verified, terminalTier, currentGoogleAlias, verifyObservedAt);
        try {
          const projected = await recordVerifiedEntitlement({
            tenantId,
            ...(catalogProduct.sale === "manual-review"
              ? terminalEvent
              : retainInternalCatalogTier(terminalEvent, planTier)),
          });
          if (projected === null) {
            throw new AppError(409, "Replaced Google purchase is no longer current", undefined, "GOOGLE_PURCHASE_REPLACED");
          }
        } catch (error) {
          if (error instanceof AppError) throw error;
          throw new AppError(503, "Entitlement persistence temporarily unavailable");
        }
      }

      const projection = await getEntitlementProjection(tenantId);
      await prisma.activityLog.create({
        data: {
          tenantId,
          actor: req.auth!.userId,
          action: "billing.iap.verified",
          resource: "mobile_subscription",
          resourceId: subscription.id,
          details: {
            provider,
            productId: body.productId,
            planTier,
            status: providerStatus,
            identityRef: iapCredentialReference(provider, verified.originalTransactionId),
          } as any,
        },
      });
      res.json({
        outcome: "inactive",
        receiptTier: null,
        effectiveTier: projection.effectiveTier,
        providerStatus,
        expiresAt: verified.expiresAt,
      });
      return;
    }

    if (!receiptTier) {
      throw new AppError(409, "Verified receipt is not eligible for entitlement", undefined, "IAP_NOT_ELIGIBLE");
    }

    const mappedEvent = mapIapVerify(provider, verified, receiptTier, currentGoogleAlias, verifyObservedAt);

    let projectedPlan;
    try {
      projectedPlan = await recordVerifiedEntitlement({
        tenantId,
        ...(catalogProduct.sale === "manual-review"
          ? mappedEvent
          : retainInternalCatalogTier(mappedEvent, planTier)),
      });
      if (projectedPlan === null) {
        throw new AppError(409, "Replaced Google purchase is no longer current", undefined, "GOOGLE_PURCHASE_REPLACED");
      }
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(503, "Entitlement persistence temporarily unavailable");
    }

    const googleVerified = provider === "google"
      ? verified as VerifiedGoogleReceipt
      : null;
    if (googleVerified?.googleAcknowledgementPending) {
      try {
        await acknowledgeGoogleReceipt(body.receipt, body.productId);
      } catch {
        throw new AppError(503, "Google purchase acknowledgement failed");
      }
    }

    await prisma.activityLog.create({
      data: {
        tenantId,
        actor: req.auth!.userId,
        action: "billing.iap.verified",
        resource: "mobile_subscription",
        resourceId: subscription.id,
        details: {
          provider,
          productId: body.productId,
          planTier,
          status: providerStatus,
          identityRef: iapCredentialReference(provider, verified.originalTransactionId),
        } as any,
      },
    });

    if (teamSeatsEnabled() && provider === "apple" && catalogProduct.publicTier === "TEAM") {
      // The purchase is granted either way. Until the seats are counted nobody loses one; refresh counts again.
      try {
        const counted = await observeAppleSeats({ tenantId, verified, eventId: `verify:${crypto.randomUUID()}` });
        if (counted) await syncAppleSeats(tenantId);
      } catch {
        logger.warn({ provider: "apple", code: "APPLE_SEATS_UNAVAILABLE" }, "Bought seats could not be counted yet");
      }
    }

    if (verified.status === "in_grace_period" && noPaymentGrace()) {
      // Recorded above, and it gives nothing until it is paid: the same answer as for any purchase that does not run.
      res.json({
        outcome: "inactive", receiptTier: null, effectiveTier: effectiveTierFromPlan(projectedPlan),
        providerStatus: "inactive", expiresAt: verified.expiresAt,
      });
      return;
    }

    res.json({
      outcome: "granted",
      receiptTier,
      effectiveTier: effectiveTierFromPlan(projectedPlan),
      providerStatus,
      // In grace the paid period is over, and the phone takes a past date for an unreadable answer.
      expiresAt: grantExpiry(verified),
    });
  } catch (err) {
    if (err instanceof AppError && err.message === GOOGLE_OBSERVATION_STALE) {
      if (remainingGoogleRetries > 0) {
        // This read overlapped a committed Google read. Re-fetch the provider
        // before deciding; a later REVOKED observation must not be discarded
        // simply because an older ACTIVE read committed first.
        await attempt(remainingGoogleRetries - 1);
        return;
      }
      next(new AppError(503, "Google purchase verification is temporarily busy; retry"));
      return;
    }
    if (err instanceof AppError) return next(err);
    const provider = typeof req.body?.provider === "string" ? req.body.provider : "unknown";
    const productId = typeof req.body?.productId === "string" ? req.body.productId : "unknown";
    safeVerificationFailure(provider, productId);
    next(new AppError(500, "Receipt verification failed"));
  }
  };
  await attempt(3);
});

// Mapping a historical receipt can directly grant paid access, so the
// dedicated OWNER permission executes before body parsing or service work.
iapRouter.post(
  "/manual-reviews/:caseId/decide",
  authMiddleware,
  requirePermission("billing:iap-review"),
  async (req, res, next) => {
    try {
      const body = manualReviewDecisionSchema.parse(req.body);
      const reason = validateManualReviewReason(
        body.reason,
        "receipt" in body ? [body.receipt] : [],
      );
      const tenantId = req.auth!.tenantId;
      const actor = req.auth!.userId;
      const current = await getManualReviewCase(tenantId, req.params.caseId);
      if (!current) throw new AppError(404, "Manual review case not found");

      if (body.state === "rejected") {
        const decided = await transitionManualReviewCase({
          tenantId,
          actor,
          caseId: req.params.caseId,
          state: body.state,
          reason,
        });
        res.json({ caseId: decided.caseId, state: decided.state, targetTier: decided.targetTier });
        return;
      }

      if (current.reviewKind === "google_lineage" && body.state === "approved_mapping") {
        throw new AppError(409, "Google lineage must be provider-verified before any entitlement decision");
      }

      // approved_mapping and expired both require a fresh provider read. The
      // receipt stays ephemeral and is never forwarded to the review store.
      const googleReadStartedAt = current.provider === "google" ? new Date() : null;
      // BRA-330: moment BEFORE the store read (Apple only consumes it), same as /verify.
      const decisionObservedAt = new Date();
      const verified = await verifyNativeReceipt(current.provider, body.receipt, current.productId, tenantId);
      const googleReadCompletedAt = current.provider === "google" ? new Date() : null;
      validateManualReviewReason(reason, [body.receipt, verified.originalTransactionId]);
      if (
        iapCredentialDigest(current.provider, verified.originalTransactionId)
        !== current.identityRef
      ) {
        throw new AppError(409, "Verified receipt does not match the review case");
      }

      if (current.provider === "google") {
        const subscription = await updateGoogleOwnedSubscription(
          verified as VerifiedGoogleReceipt,
          {
            productId: current.productId,
            planTier: current.internalPlan,
            latestReceipt: null,
            status: verified.status,
            expiresAt: verified.expiresAt,
            autoRenew: verified.autoRenew,
            lastVerifiedAt: googleReadCompletedAt!,
          },
          googleReadStartedAt!,
          googleReadCompletedAt!,
        );
        if (
          subscription.id !== current.subscriptionId
          || subscription.tenantId !== tenantId
          || subscription.provider !== current.provider
          || subscription.productId !== current.productId
        ) {
          throw new AppError(409, "Verified receipt ownership does not match the review case");
        }
        if ("lineageReviewRequired" in subscription && subscription.lineageReviewRequired) {
          throw new AppError(409, "Google lineage remains unresolved");
        }
        if (subscription.staleReplacedToken) {
          throw new AppError(409, "Replaced Google purchase is no longer current");
        }
      } else {
        if (await runsForAnotherWorkspace(prisma, { tenantId, subscriptionId: current.subscriptionId }, verified)) throw googleOwnershipConflict();
        const updated = await prisma.mobileSubscription.updateMany({
          where: {
            id: current.subscriptionId,
            tenantId,
            provider: current.provider,
            productId: current.productId,
            originalTransactionId: verified.originalTransactionId,
          },
          data: {
            latestReceipt: null,
            status: verified.status,
            expiresAt: verified.expiresAt,
            autoRenew: verified.autoRenew,
            lastVerifiedAt: new Date(),
          },
        });
        if (updated.count !== 1) {
          throw new AppError(409, "Verified receipt ownership does not match the review case");
        }
        await stampStoreEnvironment(
          prisma,
          { id: current.subscriptionId, tenantId, originalTransactionId: verified.originalTransactionId },
          verified.storeEnvironment,
        );
      }

      if (body.state === "expired") {
        if (isGrantingStatus(verified.status)) {
          throw new AppError(409, "Provider still reports an active entitlement");
        }
        const decisionInput = {
          tenantId,
          actor,
          caseId: req.params.caseId,
          state: "expired" as const,
          reason,
        };
        const decided = current.provider === "google"
          ? (await withCurrentGooglePurchase(
              tenantId,
              googleEntitlementFence(current.subscriptionId, verified as VerifiedGoogleReceipt, googleReadCompletedAt!),
              (tx) => transitionManualReviewCase(decisionInput, tx as unknown as ManualReviewStore),
            ))?.value
          : await transitionManualReviewCase(decisionInput);
        if (!decided) throw new AppError(409, "Replaced Google purchase is no longer current");
        res.json({ caseId: decided.caseId, state: decided.state, targetTier: decided.targetTier });
        return;
      }

      if (!isGrantingStatus(verified.status)) {
        throw new AppError(409, "Provider does not report an active entitlement");
      }

      const decisionInput = {
        tenantId,
        actor,
        caseId: req.params.caseId,
        state: "approved_mapping" as const,
        targetTier: body.targetTier,
        reason,
      };
      const currentGoogleAlias = current.provider === "google"
        ? normalizedGoogleAliases(verified as VerifiedGoogleReceipt)[0]
        : undefined;
      const mappedEvent = mapIapVerify(current.provider, verified, body.targetTier, currentGoogleAlias, decisionObservedAt);
      if (!mappedEvent) throw new AppError(409, "Verified receipt is not eligible for entitlement");

      let decided;
      let projectedPlan;
      try {
        if (current.provider === "google") {
          const fenced = await recordGoogleEntitlementWithDecision(
              { tenantId, ...mappedEvent },
              googleEntitlementFence(current.subscriptionId, verified as VerifiedGoogleReceipt, googleReadCompletedAt!),
              (tx) => transitionManualReviewCase(decisionInput, tx as unknown as ManualReviewStore),
            );
          if (!fenced) throw new AppError(409, "Replaced Google purchase is no longer current");
          decided = fenced.decision;
          projectedPlan = fenced.plan;
        } else {
          decided = await transitionManualReviewCase(decisionInput);
          projectedPlan = await recordEntitlementEvent({ tenantId, ...mappedEvent });
        }
      } catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError(503, "Entitlement persistence temporarily unavailable");
      }

      if (
        current.provider === "google"
        && (verified as VerifiedGoogleReceipt).googleAcknowledgementPending
      ) {
        try {
          await acknowledgeGoogleReceipt(body.receipt, current.productId);
        } catch {
          throw new AppError(503, "Google purchase acknowledgement failed");
        }
      }

      res.json({
        caseId: decided.caseId,
        state: decided.state,
        targetTier: decided.targetTier,
        effectiveTier: effectiveTierFromPlan(projectedPlan),
      });
    } catch (err) {
      if (err instanceof AppError) return next(err);
      safeVerificationFailure("manual-review", req.params.caseId ?? "unknown");
      next(new AppError(500, "Manual review decision failed"));
    }
  },
);

// GET /api/v1/billing/iap/entitlement — current mobile entitlement
//
// Mobile reads this on launch to render the right plan badge / decide
// whether to surface the upgrade CTA. Web reads the same row in
// /users/me to drive plan-gating across the app.
iapRouter.get("/entitlement", authMiddleware, iapEntitlementRateLimit, async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const [projection, hasPendingManualReview] = await Promise.all([
      getEntitlementProjection(tenantId),
      hasPendingManualReviewCases(tenantId),
    ]);
    const beside = projection.effectiveTier === null ? await besidePlan(tenantId) : null;

    res.json({
      hasActiveMobileSubscription: projection.effectiveTier !== null,
      planTier: projection.effectiveTier,
      effectiveTier: projection.effectiveTier,
      expiresAt: projection.expiresAt ?? projection.winner?.expiresAt ?? null,
      provider: projection.source ?? projection.winner?.source ?? null,
      autoRenew: projection.autoRenew ?? projection.winner?.autoRenew ?? null,
      hasManualReview: projection.hasManualReview || hasPendingManualReview,
      // BRA-327 (additive): "in_grace_period" while the store retries payment, with the end of that extension.
      ...presentEntitlement(projection.winner, projection.effectiveTier !== null),
      // Additive, each only when it says something: what else a phone has to know before it sells a plan.
      ...(beside?.unrecordedPlan || beside?.storePlanRuns ? { unrecordedPlan: true } : {}),
      ...(beside?.storePlanPaused ? { storePlanPaused: beside.storePlanPaused } : {}),
      ...(beside?.paymentRetry ? { paymentRetry: beside.paymentRetry } : {}),
      ...(beside?.paymentFailed ? { paymentFailed: beside.paymentFailed } : {}),
      ...(beside?.storeHoldEndsAt ? { storeHoldEndsAt: beside.storeHoldEndsAt } : {}),
      ...(hasPendingManualReview && !projection.hasManualReview && beside?.reviewsEnded ? { manualReviewEnded: true } : {}),
    });
  } catch (err) {
    next(err);
  }
});

// ─── STORE WEBHOOKS ──────────────────────────────────────
//
// Apple App Store Server Notifications V2 + Google Real-Time Developer
// Notifications keep our row current without polling. They share a
// common shape from our perspective: a state change for an existing
// originalTransactionId, propagated to the matching MobileSubscription
// row + tenant.plan downgrade when entitlement expires. Both endpoints
// are unauthenticated by design — Apple/Google sign their payloads;
// our /verify trust comes from the signature, not from a bearer token.

// POST /api/v1/billing/iap/apple/notify
//
// Apple posts a JSON body with `signedPayload` (a JWS). The payload
// signature itself is Apple-signed; integrity comes from HTTPS plus
// the JWS. We re-fetch the canonical subscription state via the
// Server API so a malicious replay (which we'd never accept anyway
// because we only trust the JWS structure for the transactionId) can't
// move our row past what Apple actually says is active.
type AppleNotification = Awaited<ReturnType<typeof parseAppleNotification>>;
type GoogleNotification = GoogleSubscriptionNotification | GoogleVoidedSubscriptionNotification;
type GoogleOperationalNotice = Extract<
  GoogleRtdnNotification,
  { kind: "pending-refund-review" | "one-time" | "voided-one-time" }
>;

function providerFailure(error: unknown, provider: "APPLE" | "GOOGLE"): never {
  if (error instanceof AppError && (error.statusCode === 400 || error.statusCode === 401)) {
    throw new IapPoisonDeliveryError(`${provider}_PROVIDER_REJECTED`);
  }
  throw new IapTransientDeliveryError(`${provider}_PROVIDER_UNAVAILABLE`);
}

/**
 * BRA-302 r4: may a Prisma "record not found" on the subscription row be read as "no such row"? Only when this
 * process binds the system scope (RLS_BIND_SYSTEM_SCOPE === true), because only then row-level security cannot
 * hide a row that exists. With the flag off (the default) a missing row is "cannot tell" and the caller keeps
 * answering 503, so orphan counting does not run at all. No database read is involved.
 */
function rowVisibilityIsTrustworthy(): boolean {
  return env.RLS_BIND_SYSTEM_SCOPE === true;
}

/** EK4-04: the App Store took seats back. The row lookup runs system-scoped like every notification, the rest as the tenant. */
async function applyAppleSeatsUnclaimed(note: AppleNotification): Promise<void> {
  try {
    const row = await prisma.mobileSubscription.findUnique({
      where: { originalTransactionId: note.originalTransactionId }, select: { tenantId: true },
    });
    if (!row) {
      if (rowVisibilityIsTrustworthy()) throw new IapOrphanDeliveryError();
      throw new Error("subscription not visible");
    }
    await runWithTenant(row.tenantId, async () => {
      await applyAppleUnclaim(row.tenantId, note.unclaimSeatIds ?? []);
      await syncAppleSeats(row.tenantId);
    });
  } catch (error) {
    if (error instanceof IapOrphanDeliveryError) throw error;
    throw new IapTransientDeliveryError("APPLE_PERSISTENCE_FAILED");
  }
}

/**
 * The last purchase of this chain was made for another workspace. Null: it was not, or nobody has the chain here. The
 * workspace that has the row keeps its own paid time, and neither what the other purchase gives nor what it is ever stands
 * on the row: refused while the own time runs or when its end is on record already, otherwise that end is what there is
 * to record. The row is closed before the ledger, so a closed row alone does not say that the end is on record: a notice that
 * was cut in between is finished here by its repetition or by the next one.
 * A refund of the own paid time ends it at once, a refund that is taken back gives it back, and the end of the other
 * purchase leaves it alone. The answer about the chain names only the last purchase, so the App Store's history decides;
 * where it does not tell, an end is taken for the end of the own time too.
 */
async function ownPeriodOfApple(note: AppleNotification, verified: VerifiedReceipt, observedAt: Date) {
  // The end is an event of its own: the same notice may have recorded something else before.
  const end = { ...note, notificationUUID: `${note.notificationUUID}:own-end`, signedDate: observedAt };
  let row;
  let recorded = false;
  try {
    row = verified.accountToken === undefined || !accountTokenCheck() ? null : await prisma.mobileSubscription.findUnique({
      where: { originalTransactionId: verified.originalTransactionId },
      select: { id: true, tenantId: true, productId: true, status: true, expiresAt: true },
    });
    if (!row) return null;
    const owner = { tenantId: row.tenantId, subscriptionId: row.id };
    if (!await runWithTenant(owner.tenantId, () => isForAnotherWorkspace(prisma, owner, verified.accountToken))) return null;
    recorded = await runWithTenant(owner.tenantId, () => appleEndOnRecord(owner.tenantId, verified.originalTransactionId, end.notificationUUID));
  } catch {
    throw new IapTransientDeliveryError("APPLE_PERSISTENCE_FAILED");
  }
  const open = row.status === "active" || row.status === "in_grace_period";
  const runs = row.expiresAt.getTime() > Date.now();
  const otherRuns = isGrantingStatus(verified.status);
  const own = { row, note: { ...end, productId: row.productId }, verified: ownPeriodOnly(verified, row) };
  const refund = note.status === "revoked";
  // Also when the row is open: a notice that was cut short after the row comes again. It names the payment it is about.
  const back = note.notificationType === "REFUND_REVERSED" && (row.status === "revoked" || row.status === "active")
    && note.productId === row.productId && note.expiresAt.getTime() === row.expiresAt.getTime();
  if (runs && (back || (open && (refund || !otherRuns)))) {
    const told = await ownPaidTimeOf(row, verified);
    if (open && told === "refunded") return { ...own, verified: { ...own.verified, status: "revoked" as const } };
    if (back && told === "paid") {
      return { ...own, note: { ...own.note, notificationUUID: `${note.notificationUUID}:own-back` }, verified: { ...own.verified, status: "active" as const } };
    }
    if (open && told === "paid") throw new IapPoisonDeliveryError("APPLE_OWNERSHIP_UNRESOLVED");
  }
  if (open ? runs && otherRuns : recorded) throw new IapPoisonDeliveryError("APPLE_OWNERSHIP_UNRESOLVED");
  return open && runs ? { ...own, verified: { ...own.verified, status: "revoked" as const } } : own;
}

async function ownPaidTimeOf(row: { id: string; tenantId: string; productId: string; expiresAt: Date }, verified: VerifiedReceipt) {
  let history: Awaited<ReturnType<typeof readAppleHistory>>;
  try {
    history = await readAppleHistory({
      originalTransactionId: verified.originalTransactionId, productId: row.productId, expiresAt: row.expiresAt, storeEnvironment: verified.storeEnvironment,
    });
  } catch (error) {
    providerFailure(error, "APPLE");
  }
  try {
    return await runWithTenant(row.tenantId, () => ownPaidTime(prisma, { tenantId: row.tenantId, subscriptionId: row.id }, history));
  } catch {
    throw new IapTransientDeliveryError("APPLE_PERSISTENCE_FAILED");
  }
}

async function applyAppleReliable(note: AppleNotification): Promise<void> {
  if (note.notificationType === "UNCLAIM_SEATS") return applyAppleSeatsUnclaimed(note);
  const observedAt = new Date(); // before the read: a purchase handed in meanwhile sorts after what is recorded here
  let verified: Awaited<ReturnType<typeof verifyAppleReceipt>>;
  try {
    // A refund names the purchase that was given back, while the chain may go on with another product for somebody else.
    const anyProduct = accountTokenCheck() && (note.status === "revoked" || note.notificationType === "REFUND_REVERSED");
    verified = await verifyAppleReceipt(note.originalTransactionId, note.productId, ...(anyProduct ? [{ anyProduct }] : []));
  } catch (error) {
    providerFailure(error, "APPLE");
  }

  const own = await ownPeriodOfApple(note, verified, observedAt);
  if (!own && verified.productId !== undefined && verified.productId !== note.productId) throw new IapPoisonDeliveryError("APPLE_PROVIDER_REJECTED");
  if (own) ({ note, verified } = own);

  const catalogProduct = getIapProduct(note.productId);
  if (!catalogProduct) {
    throw new IapPoisonDeliveryError("APPLE_PRODUCT_UNKNOWN");
  }
  const catalogTier = catalogProduct.internalPlan;

  let updated;
  try {
    updated = await prisma.mobileSubscription.update({
      where: {
        originalTransactionId: verified.originalTransactionId,
        // The end of its own paid time is written on the row it was read from, never over a purchase handed in meanwhile.
        ...(own ? { tenantId: own.row.tenantId, status: own.row.status, expiresAt: own.row.expiresAt } : {}),
      },
      data: {
        latestReceipt: null,
        status: verified.status,
        expiresAt: verified.expiresAt,
        autoRenew: verified.autoRenew,
        lastVerifiedAt: new Date(),
        // After a plan change in the App Store the next read has to ask for the new product.
        productId: note.productId,
        planTier: catalogTier,
      },
    });
  } catch (error) {
    // BRA-302: Prisma P2025 = no local row for this transaction (the user never reached /verify). Bounded by the
    // delivery ledger; any other database failure stays a plain transient error.
    // Only when "no visible row" really means "no row": that holds only while the system scope is bound
    // (RLS_BIND_SYSTEM_SCOPE); with the flag off a missing row stays a 503 (BRA-302 r4).
    if ((error as { code?: string } | null)?.code === "P2025" && !own && rowVisibilityIsTrustworthy()) {
      throw new IapOrphanDeliveryError();
    }
    throw new IapTransientDeliveryError("APPLE_PERSISTENCE_FAILED");
  }
  try {
    await stampStoreEnvironment(
      prisma,
      { originalTransactionId: verified.originalTransactionId, tenantId: updated.tenantId },
      verified.storeEnvironment,
    );
  } catch {
    throw new IapTransientDeliveryError("APPLE_PERSISTENCE_FAILED");
  }

  if (catalogProduct.sale === "manual-review") {
    const reviewInput = {
      tenantId: updated.tenantId,
      actor: "apple-asn",
      provider: "apple" as const,
      productId: note.productId,
      internalPlan: catalogTier,
      subscriptionId: updated.id,
      providerIdentity: verified.originalTransactionId,
      providerStatus: publicProviderStatus(verified.status),
      expiresAt: verified.expiresAt,
      autoRenew: verified.autoRenew,
    };
    const review = await observeManualReviewCase(
      reviewInput,
      isGrantingStatus(verified.status),
    );
    if (review?.state !== "approved_mapping" || !review.targetTier) return;

    try {
      await recordEntitlementEvent({
        tenantId: updated.tenantId,
        ...mapAppleNotify(note, verified, review.targetTier),
      });
      const activityId = iapActivityId("apple", note.notificationUUID);
      await prisma.activityLog.upsert({
        where: { id: activityId },
        create: {
          id: activityId,
          tenantId: updated.tenantId,
          actor: "apple-asn",
          action: "billing.iap.notification",
          resource: "mobile_subscription",
          resourceId: updated.id,
          details: {
            type: note.notificationType,
            subtype: note.subtype,
            status: verified.status,
          } as any,
        },
        update: {},
      });
    } catch {
      throw new IapTransientDeliveryError("APPLE_PERSISTENCE_FAILED");
    }
    return;
  }

  try {
    await recordEntitlementEvent({
      tenantId: updated.tenantId,
      ...retainInternalCatalogTier(mapAppleNotify(note, verified, catalogTier), catalogTier),
    });
    const activityId = iapActivityId("apple", note.notificationUUID);
    await prisma.activityLog.upsert({
      where: { id: activityId },
      create: {
        id: activityId,
        tenantId: updated.tenantId,
        actor: "apple-asn",
        action: "billing.iap.notification",
        resource: "mobile_subscription",
        resourceId: updated.id,
        details: {
          type: note.notificationType,
          subtype: note.subtype,
          status: verified.status,
        } as any,
      },
      update: {},
    });
  } catch {
    throw new IapTransientDeliveryError("APPLE_PERSISTENCE_FAILED");
  }

  // EK4-04: every notification of a Team purchase with several seats is a reason to count again (added seats, a
  // smaller renewal, a partial refund). A failed count is retried by Apple; the steps above are all repeatable.
  // The seats of a chain that goes on for another workspace are not this one's.
  if (!own && teamSeatsEnabled() && catalogProduct.publicTier === "TEAM") {
    try {
      await runWithTenant(updated.tenantId, async () => {
        const counted = await observeAppleSeats({ tenantId: updated.tenantId, verified, eventId: note.notificationUUID });
        if (counted) await syncAppleSeats(updated.tenantId);
      });
    } catch {
      throw new IapTransientDeliveryError("APPLE_SEATS_UNAVAILABLE");
    }
  }
}

/**
 * BRA-300 (B3): make a refused scope visible. A genuine Production notification must NEVER be refused for its
 * bundle id (a wrong APPLE_BUNDLE_ID would silently swallow every real event, and Apple does not resend a 200),
 * so a refusal of a Production notification is logged at error level, and a refusal of any other environment
 * (Sandbox, Xcode, LocalTesting, unknown or missing) is expected noise (warn). BRA-538: the level follows the
 * environment of the VERIFIED payload (carried by the error as a fixed label), not the refusal code. Counted by
 * fixed code and route mode. Only the fixed code and the environment label are ever written, never a raw value.
 */
function reportAppleScopeRefusal(error: AppleNotificationScopeError, mode: "reliable" | "legacy"): void {
  const fields = { provider: "apple", code: error.code, environment: error.environment, mode, event: "iap.apple.scope_refused" };
  if (error.environment === "Production") {
    logger.error(fields, "Apple Production notification refused");
  } else {
    logger.warn(fields, "Apple notification refused");
  }
  try {
    appleScopeRefusedCounter.add(1, { code: error.code, mode });
  } catch {
    // metrics must never change the answer
  }
}

/**
 * BRA-303: source address check of the Apple notify endpoint (APPLE_NOTIFY_SOURCE_IP_MODE, default off). Returns
 * true when the request may go on. The address is `req.ip` only (Express trust proxy = TRUST_PROXY_HOPS); no
 * forwarding header is read. The address itself is never logged, only a fixed label or its /8 prefix.
 * enforce: outside (or unknown) answers 403 here, before any signature work, and no ledger row is written.
 */
function appleSourceIpAllows(req: Request, res: Response, mode: "reliable" | "legacy"): boolean {
  const ipMode: AppleSourceIpMode = env.APPLE_NOTIFY_SOURCE_IP_MODE ?? "off";
  if (ipMode === "off" || isAppleSourceIp(req.ip)) return true;
  try {
    logger.warn(
      {
        provider: "apple",
        code: "APPLE_SOURCE_IP_OUTSIDE_RANGE",
        event: "iap.apple.source_ip_outside_range",
        mode: ipMode,
        route: mode,
        source: appleSourceIpLabel(req.ip),
      },
      "Apple notification from outside the Apple address range",
    );
  } catch {
    // log only
  }
  // log mode does not reject the request, so it is not counted under the "rejected" reason
  countAppleNotifyRejection(ipMode === "enforce" ? "source_ip_outside_range" : "source_ip_logged");
  if (ipMode === "enforce") {
    res.status(403).json({ ok: false, reason: "source-not-allowed" });
    return false;
  }
  return true;
}

async function handleAppleReliable(req: Request, res: Response): Promise<void> {
  const signedPayload = (req.body as { signedPayload?: string })?.signedPayload;
  let note: AppleNotification;

  // BRA-301: this endpoint is unauthenticated. Nothing that has not passed the Apple signature check may cost
  // a database row (a stream of distinct garbage bodies would otherwise grow the ledger without bound), so the
  // checks below answer without writing; only a SIGNED refusal is recorded (see the catch block).
  if (!signedPayload || typeof signedPayload !== "string") {
    logger.warn({ provider: "apple", code: "APPLE_SIGNED_PAYLOAD_MISSING" }, "Apple notification rejected before verification");
    res.status(200).json({ ok: false, reason: "apple_signed_payload_missing" });
    return;
  }
  if (signedPayload.length > APPLE_SIGNED_PAYLOAD_MAX_CHARS) {
    logger.warn({ provider: "apple", code: "APPLE_PAYLOAD_TOO_LARGE" }, "Apple notification rejected before verification");
    countAppleNotifyRejection("payload_too_large");
    res.status(413).json({ ok: false, reason: "payload-too-large" });
    return;
  }
  // K1: only a strictly shaped compact JWS is verified at all; the signature segment is read loosely by the JWS
  // library, so a malformed one is unsigned. The poison row key comes from the signed bytes (header.payload).
  const signedInput = appleSignedInput(signedPayload);
  if (signedInput === null) {
    logger.warn({ provider: "apple", code: "APPLE_JWS_INVALID" }, "Apple notification rejected (malformed JWS): no ledger row");
    res.status(200).json({ ok: false, reason: "apple_jws_invalid" });
    return;
  }
  const fingerprint = deliveryFingerprint(signedInput);

  try {
    note = await parseAppleNotification(signedPayload);
    if (!note.notificationUUID) {
      throw new IapPoisonDeliveryError("APPLE_NOTIFICATION_ID_MISSING");
    }
  } catch (error) {
    if (error instanceof AppleNotificationScopeError) reportAppleScopeRefusal(error, "reliable");
    if (error instanceof AppleNotificationScopeError && error.retryable) {
      // BRA-300: our own configuration is incomplete (no bundle id): this says nothing about the notification.
      // Never acknowledge and drop a genuine event for that: Apple retries on 503.
      res.status(503).json({ ok: false, reason: "retry-required" });
      return;
    }
    // K2, three classes (table in the PR body):
    //  (b) the signature verified and we refuse for good: scope refusal, signed payload without the transaction,
    //      missing notification id -> the fixed-code poison row, keyed by the signed bytes;
    //  (a) the signature or chain is certainly invalid (AppError 401 wraps every JwsVerificationError of the OUTER
    //      JWS) -> answered, logged, no row;
    //  (c) everything else is OUR fault or unproven (unexpected error, nested JWS that did not verify, certificate
    //      validity window, configuration): a real Apple notification must not vanish for it -> 503 so Apple
    //      retries, no row, error log, counter.
    const signedRefusal =
      error instanceof AppleNotificationScopeError ||
      error instanceof IapPoisonDeliveryError ||
      (error instanceof AppError && error.statusCode === 400);
    if (!signedRefusal) {
      if (error instanceof AppError && error.statusCode === 401) {
        logger.warn({ provider: "apple", code: "APPLE_JWS_INVALID" }, "Apple notification rejected (unsigned): no ledger row");
        res.status(200).json({ ok: false, reason: "apple_jws_invalid" });
        return;
      }
      // A genuine chain outside its validity window: retried only if Apple's own signed clock says OUR clock may be
      // wrong (signedDate close to now AND the chain valid at signedDate); anything else is an old JWS replayed.
      if (
        error instanceof JwsCertificateValidityError &&
        !(error.validAtSignedDate && error.signedDate !== undefined && Math.abs(Date.now() - error.signedDate) <= APPLE_CERT_RETRY_WINDOW_MS)
      ) {
        logger.warn({ provider: "apple", code: "APPLE_CERT_STALE" }, "Apple notification certificate outside its validity window at signedDate: no ledger row");
        countAppleNotifyRejection("stale_certificate");
        res.status(200).json({ ok: false, reason: "apple_jws_invalid" });
        return;
      }
      logger.error({ provider: "apple", code: "APPLE_NOTIFY_INTERNAL" }, "Apple notification failed for an internal reason: retry required, no ledger row");
      countAppleNotifyRejection("internal");
      res.status(503).json({ ok: false, reason: "retry-required" });
      return;
    }
    const code = error instanceof IapPoisonDeliveryError || error instanceof AppleNotificationScopeError
      ? error.code
      : "APPLE_JWS_INVALID"; // unchanged stored code for the signed-but-no-transaction refusal
    const result = await processIapDelivery(
      { provider: "apple", deliveryId: `poison:${fingerprint}`, fingerprint },
      async () => {
        throw new IapPoisonDeliveryError(code);
      },
    );
    res.status(result.httpStatus).json({ ok: false, reason: code.toLowerCase() });
    return;
  }

  try {
    const identityFingerprint = deliveryFingerprint(`apple:${note.notificationUUID}`);
    const result = await processIapDelivery(
      {
        provider: "apple",
        deliveryId: note.notificationUUID,
        fingerprint: identityFingerprint,
      },
      // BRA-303: a TEST notification is recorded SUCCEEDED and nothing else happens (no Apple call, no ownership,
      // entitlement or subscription work).
      note.notificationType === "TEST" ? async () => undefined : () => applyAppleReliable(note),
      undefined,
      env.IAP_DELIVERY_MAX_ATTEMPTS,
    );
    if (result.reason === "ORPHAN_TRANSACTION") {
      // The same bounded reference /verify logs, never the transaction id itself; logging must not change the answer.
      try {
        logger.warn(
          {
            provider: "apple",
            code: "ORPHAN_TRANSACTION",
            event: "iap.apple.orphan_transaction",
            identityRef: iapCredentialReference("apple", note.originalTransactionId),
          },
          "Apple notification for a transaction without a local subscription recorded as poisoned after bounded retries",
        );
      } catch {
        // log only
      }
    }
    res.status(result.httpStatus).json({ ok: true, disposition: result.disposition });
  } catch (error) {
    const code = error instanceof IapTransientDeliveryError
      ? error.code
      : "DELIVERY_RETRY_REQUIRED";
    logger.warn({ provider: "apple", code }, "IAP delivery scheduled for provider retry");
    res.status(503).json({ ok: false, reason: "retry-required" });
  }
}

iapRouter.post("/apple/notify", systemScope("webhook:iap-apple"), iapWebhookRateLimit, async (req, res) => {
  if (!appleSourceIpAllows(req, res, env.IAP_DELIVERY_RELIABILITY_ENABLED ? "reliable" : "legacy")) return;
  if (env.IAP_DELIVERY_RELIABILITY_ENABLED) {
    try {
      await handleAppleReliable(req, res);
    } catch {
      logger.warn(
        { provider: "apple", code: "DELIVERY_LEDGER_UNAVAILABLE" },
        "IAP delivery admission failed",
      );
      res.status(503).json({ ok: false, reason: "retry-required" });
    }
    return;
  }
  const signedPayload = (req.body as { signedPayload?: string })?.signedPayload;
  if (!signedPayload || typeof signedPayload !== "string") {
    res.status(400).json({ error: "missing signedPayload" });
    return;
  }
  let note: AppleNotification;
  // BRA-301 r2 (K1, K3): the same size cap and strict JWS shape as the reliable path, and the poison key below
  // comes from the signed bytes. Nothing else about this route changes.
  if (signedPayload.length > APPLE_SIGNED_PAYLOAD_MAX_CHARS) {
    logger.warn({ provider: "apple", code: "APPLE_PAYLOAD_TOO_LARGE" }, "Apple notification rejected before verification");
    countAppleNotifyRejection("payload_too_large");
    res.status(413).json({ ok: false, reason: "payload-too-large" });
    return;
  }
  const signedInput = appleSignedInput(signedPayload);
  if (signedInput === null) {
    logger.warn({ provider: "apple", code: "APPLE_JWS_INVALID" }, "Apple notification rejected (malformed JWS)");
    res.status(200).json({ ok: false, reason: "invalid-signature" });
    return;
  }
  try {
    // This verifies the JWS chain before any provider or database work.
    note = await parseAppleNotification(signedPayload);
  } catch (error) {
    if (error instanceof AppleNotificationScopeError) {
      reportAppleScopeRefusal(error, "legacy");
      if (error.retryable) {
        res.status(503).json({ ok: false, reason: "retry-required" });
        return;
      }
      // Durable record (B2): the same fixed-code POISONED ledger row the reliable path writes (the Google legacy
      // route records its refusals there too). Best effort: if the ledger is unavailable the answer stays 200
      // (as before this change) and the error log + counter above remain the record.
      try {
        const fingerprint = deliveryFingerprint(signedInput);
        await processIapDelivery(
          { provider: "apple", deliveryId: `poison:${fingerprint}`, fingerprint },
          async () => {
            throw new IapPoisonDeliveryError(error.code);
          },
        );
      } catch {
        logger.warn({ provider: "apple", code: "DELIVERY_LEDGER_UNAVAILABLE" }, "Apple scope refusal not recorded");
      }
      res.status(200).json({ ok: false, reason: error.code.toLowerCase() });
      return;
    }
    logger.warn({ provider: "apple", code: "APPLE_JWS_INVALID" }, "Apple notification rejected");
    res.status(200).json({ ok: false, reason: "invalid-signature" });
    return;
  }
  // BRA-303: a TEST notification carries nothing to apply (it never reaches Apple or the database).
  if (note.notificationType === "TEST") {
    res.status(200).json({ ok: true });
    return;
  }
  try {
    await applyAppleReliable(note);
    res.status(200).json({ ok: true });
  } catch (error) {
    if (error instanceof IapPoisonDeliveryError) {
      res.status(200).json({
        ok: false,
        reason: error.code === "APPLE_PRODUCT_UNKNOWN" ? "unknown-product" : "provider-rejected",
      });
      return;
    }
    const code = error instanceof IapTransientDeliveryError
      ? error.code
      : "APPLE_NOTIFICATION_PROCESSING_FAILED";
    logger.warn({ provider: "apple", code }, "Apple notification retry required");
    res.status(503).json({ ok: false, reason: "retry-required" });
  }
});

// POST /api/v1/billing/iap/google/notify
//
// Google forwards RTDN messages via a Pub/Sub push subscription. The
// envelope wraps a base64-encoded JSON body describing the change.
// We re-fetch authoritative state via verifyGoogleReceipt — the
// notification only carries `purchaseToken + notificationType`, the
// truth is behind the API.
function googleActivityDetails(
  note: GoogleNotification,
  verified: VerifiedGoogleReceipt,
  staleReplacedToken = false,
) {
  if (note.kind === "subscription") {
    return { type: note.notificationType, status: verified.status, staleReplacedToken };
  }
  const latestOrder = verified.googleLatestSuccessfulOrderId;
  const currentOrderMatch = latestOrder ? latestOrder === note.orderId : null;
  const reviewRequired = !staleReplacedToken
    && isGrantingStatus(verified.status) && currentOrderMatch !== false;
  return {
    type: "VOIDED_PURCHASE",
    status: verified.status,
    staleReplacedToken,
    refundType: note.refundType,
    orderIdDigest: deliveryFingerprint(`google:order:${note.orderId}`),
    currentOrderMatch,
    reviewRequired,
  };
}

async function recordGoogleActivity(
  note: GoogleNotification,
  verified: VerifiedGoogleReceipt,
  updated: { tenantId: string; id: string },
  staleReplacedToken = false,
): Promise<void> {
  const details = googleActivityDetails(note, verified, staleReplacedToken);
  const activityId = iapActivityId("google", note.messageId);
  await prisma.activityLog.upsert({
    where: { id: activityId },
    create: {
      id: activityId,
      tenantId: updated.tenantId,
      actor: "google-rtdn",
      action: note.kind === "subscription"
        ? "billing.iap.notification"
        : "billing.iap.voided_purchase",
      resource: "mobile_subscription",
      resourceId: updated.id,
      details: details as any,
    },
    update: {},
  });
  if (note.kind === "voided-subscription" && details.reviewRequired) {
    logger.warn(
      { provider: "google", code: "GOOGLE_VOIDED_CURRENT_ORDER_REVIEW", activityId },
      "Voided Google subscription order requires manual entitlement review",
    );
  }
}

async function applyGoogleReliable(note: GoogleNotification): Promise<void> {
  let verified: Awaited<ReturnType<typeof verifyGoogleReceipt>>;
  const googleReadStartedAt = new Date();
  let googleReadCompletedAt = googleReadStartedAt;
  try {
    verified = await verifyGoogleReceipt(note.purchaseToken, undefined, knownGoogleAncestorResolver(prisma.googlePurchaseAlias, undefined, env.GOOGLE_PURCHASE_LINEAGE_ENABLED));
    googleReadCompletedAt = new Date();
  } catch (error) {
    if (
      note.kind === "voided-subscription"
      && error instanceof AppError
      && error.statusCode === 400
    ) {
      throw new IapTransientDeliveryError("GOOGLE_VOIDED_LOOKUP_UNRESOLVED");
    }
    providerFailure(error, "GOOGLE");
  }

  const catalogProduct = getIapProduct(verified.googleProductId);
  if (!catalogProduct) {
    if (note.kind === "voided-subscription") {
      throw new IapTransientDeliveryError("GOOGLE_VOIDED_PRODUCT_UNSUPPORTED");
    }
    throw new IapPoisonDeliveryError("GOOGLE_PRODUCT_UNKNOWN");
  }
  const catalogTier = catalogProduct.internalPlan;

  let updated;
  try {
    updated = await updateGoogleOwnedSubscription(verified, {
      latestReceipt: null,
      status: verified.status,
      expiresAt: verified.expiresAt,
      autoRenew: verified.autoRenew,
      lastVerifiedAt: googleReadCompletedAt,
    }, googleReadStartedAt, googleReadCompletedAt);
  } catch (error) {
    if (error instanceof AppError && error.message === GOOGLE_OBSERVATION_STALE) {
      throw new IapTransientDeliveryError("GOOGLE_OBSERVATION_STALE");
    }
    if (error instanceof AppError && error.statusCode === 409) {
      if (note.kind === "voided-subscription") {
        throw new IapTransientDeliveryError("GOOGLE_VOIDED_OWNERSHIP_UNRESOLVED");
      }
      throw new IapPoisonDeliveryError("GOOGLE_OWNERSHIP_UNRESOLVED");
    }
    throw new IapTransientDeliveryError("GOOGLE_PERSISTENCE_FAILED");
  }

  if ("lineageReviewRequired" in updated && updated.lineageReviewRequired) {
    try {
      await ensureGoogleLineageReview(verified, updated, "google-rtdn");
    } catch {
      throw new IapTransientDeliveryError("GOOGLE_LINEAGE_REVIEW_PERSISTENCE_FAILED");
    }
    return;
  }

  if (updated.staleReplacedToken) {
    try {
      await recordGoogleActivity(note, verified, updated, true);
    } catch {
      throw new IapTransientDeliveryError("GOOGLE_PERSISTENCE_FAILED");
    }
    return;
  }

  if (catalogProduct.sale === "manual-review") {
    const reviewInput = {
      tenantId: updated.tenantId,
      actor: "google-rtdn",
      provider: "google" as const,
      productId: verified.googleProductId,
      internalPlan: catalogTier,
      subscriptionId: updated.id,
      providerIdentity: verified.originalTransactionId,
      providerStatus: publicProviderStatus(verified.status),
      expiresAt: verified.expiresAt,
      autoRenew: verified.autoRenew,
    };
    const review = await observeManualReviewCase(
      reviewInput,
      isGrantingStatus(verified.status),
    );
    if (review?.state !== "approved_mapping" || !review.targetTier) {
      if (note.kind === "voided-subscription") {
        try {
          await recordGoogleActivity(note, verified, updated);
        } catch {
          throw new IapTransientDeliveryError("GOOGLE_PERSISTENCE_FAILED");
        }
      }
      return;
    }

    try {
      const projected = await recordEntitlementEvent({
        tenantId: updated.tenantId,
        ...mapGoogleNotify(note, verified, review.targetTier),
      }, googleEntitlementFence(updated.id, verified, googleReadCompletedAt));
      await recordGoogleActivity(note, verified, updated, projected === null);
      if (projected === null) return;
    } catch {
      throw new IapTransientDeliveryError("GOOGLE_PERSISTENCE_FAILED");
    }
    if (note.kind === "subscription" && verified.googleAcknowledgementPending) {
      try {
        await acknowledgeGoogleReceipt(note.purchaseToken, verified.googleProductId);
      } catch {
        throw new IapTransientDeliveryError("GOOGLE_ACKNOWLEDGEMENT_FAILED");
      }
    }
    return;
  }

  try {
    const projected = await recordEntitlementEvent({
      tenantId: updated.tenantId,
      ...retainInternalCatalogTier(mapGoogleNotify(note, verified, catalogTier), catalogTier),
    }, googleEntitlementFence(updated.id, verified, googleReadCompletedAt));
    await recordGoogleActivity(note, verified, updated, projected === null);
    if (projected === null) return;
  } catch {
    throw new IapTransientDeliveryError("GOOGLE_PERSISTENCE_FAILED");
  }
  if (note.kind === "subscription" && verified.googleAcknowledgementPending) {
    try {
      await acknowledgeGoogleReceipt(note.purchaseToken, verified.googleProductId);
    } catch {
      throw new IapTransientDeliveryError("GOOGLE_ACKNOWLEDGEMENT_FAILED");
    }
  }
}

function googleEnvelopeMessageId(body: unknown): string | null {
  const value = (body as { message?: { messageId?: unknown } })?.message?.messageId;
  return typeof value === "string" && value.length > 0 && value.length <= 256
    ? value
    : null;
}

async function rejectGoogleEnvelope(
  body: unknown,
  parsed: GoogleRtdnNotification | null,
  res: Response,
): Promise<void> {
  const rawFingerprint = deliveryFingerprint(JSON.stringify(body ?? null));
  const sourceMessageId = googleEnvelopeMessageId(body);
  const result = await processIapDelivery(
    {
      provider: "google",
      deliveryId: sourceMessageId ?? `poison:${rawFingerprint}`,
      fingerprint: sourceMessageId
        ? deliveryFingerprint(`google:${sourceMessageId}`)
        : rawFingerprint,
    },
    async () => {
      throw new IapPoisonDeliveryError(
        parsed ? "GOOGLE_MESSAGE_ID_MISSING" : "GOOGLE_ENVELOPE_INVALID",
      );
    },
  );
  res.status(result.httpStatus).json({ ok: false, reason: "envelope-not-recognised" });
}

async function rejectGooglePackage(
  parsed: GoogleRtdnNotification,
  res: Response,
): Promise<void> {
  const result = await processIapDelivery(
    {
      provider: "google",
      deliveryId: parsed.messageId,
      fingerprint: deliveryFingerprint(`google:${parsed.messageId}`),
    },
    async () => { throw new IapPoisonDeliveryError("GOOGLE_PACKAGE_MISMATCH"); },
  );
  res.status(result.httpStatus).json({ ok: false, reason: "package-mismatch" });
}

async function handleGoogleOperationalNotice(
  parsed: GoogleOperationalNotice,
  res: Response,
): Promise<void> {
  if (parsed.kind === "pending-refund-review") {
    // A chargeback review needs an operator response through Google's
    // ReviewRefund API within 24 hours. Keep the Pub/Sub delivery retryable
    // so its protected payload remains available to the external DLQ.
    logger.error(
      { provider: "google", code: "GOOGLE_REFUND_REVIEW_ACTION_REQUIRED", deliveryId: parsed.messageId },
      "Google pending refund review requires operator action",
    );
    try {
      await processIapDelivery(
        {
          provider: "google",
          deliveryId: parsed.messageId,
          fingerprint: deliveryFingerprint(`google:${parsed.messageId}`),
        },
        async () => { throw new IapTransientDeliveryError("GOOGLE_REFUND_REVIEW_ACTION_REQUIRED"); },
        undefined,
        env.IAP_DELIVERY_MAX_ATTEMPTS,
      );
    } catch {
      // A failed admission is also a retry, not an acknowledgement.
    }
    res.status(503).json({ ok: false, reason: "refund-review-action-required" });
    return;
  }

  if (parsed.kind === "one-time" || parsed.kind === "voided-one-time") {
    const code = parsed.kind === "one-time"
      ? "GOOGLE_ONE_TIME_UNSUPPORTED"
      : "GOOGLE_ONE_TIME_VOIDED_UNSUPPORTED";
    try {
      const result = await processIapDelivery(
        {
          provider: "google",
          deliveryId: parsed.messageId,
          fingerprint: deliveryFingerprint(`google:${parsed.messageId}`),
        },
        async () => { throw new IapPoisonDeliveryError(code); },
        undefined,
        env.IAP_DELIVERY_MAX_ATTEMPTS,
      );
      logger.warn({ provider: "google", code, deliveryId: parsed.messageId },
        "Google one-time product notification has no subscription entitlement mapping");
      res.status(result.httpStatus).json({ ok: false, reason: "unsupported-one-time" });
    } catch {
      res.status(503).json({ ok: false, reason: "retry-required" });
    }
    return;
  }
}

async function handleGoogleReliable(req: Request, res: Response): Promise<void> {
  const parsed = parseGoogleRtdnEnvelope(req.body);
  const sourceMessageId = googleEnvelopeMessageId(req.body);

  if (!parsed || !sourceMessageId) {
    await rejectGoogleEnvelope(req.body, parsed, res);
    return;
  }

  if (env.GOOGLE_PLAY_PACKAGE_NAME && parsed.packageName !== env.GOOGLE_PLAY_PACKAGE_NAME) {
    await rejectGooglePackage(parsed, res);
    return;
  }

  if (parsed.kind === "test") {
    try {
      const result = await processIapDelivery(
        {
          provider: "google",
          deliveryId: parsed.messageId,
          fingerprint: deliveryFingerprint(`google:${parsed.messageId}`),
        },
        async () => undefined,
        undefined,
        env.IAP_DELIVERY_MAX_ATTEMPTS,
      );
      res.status(result.httpStatus).json({ ok: true, disposition: result.disposition });
    } catch {
      res.status(503).json({ ok: false, reason: "retry-required" });
    }
    return;
  }

  if (parsed.kind !== "subscription" && parsed.kind !== "voided-subscription") {
    await handleGoogleOperationalNotice(parsed, res);
    return;
  }

  try {
    const identityFingerprint = deliveryFingerprint(`google:${parsed.messageId}`);
    const result = await processIapDelivery(
      {
        provider: "google",
        deliveryId: parsed.messageId,
        fingerprint: identityFingerprint,
      },
      () => applyGoogleReliable(parsed),
      undefined,
      env.IAP_DELIVERY_MAX_ATTEMPTS,
    );
    res.status(result.httpStatus).json({ ok: true, disposition: result.disposition });
  } catch (error) {
    const code = error instanceof IapTransientDeliveryError
      ? error.code
      : "DELIVERY_RETRY_REQUIRED";
    logger.warn({ provider: "google", code }, "IAP delivery scheduled for provider retry");
    res.status(503).json({ ok: false, reason: "retry-required" });
  }
}

iapRouter.post("/google/notify", systemScope("webhook:iap-google"), iapWebhookRateLimit, async (req, res) => {
  // Authenticate once, before the delivery-mode branch. Both the legacy and
  // durable-ledger paths therefore share the same fail-closed boundary and no
  // envelope, provider or persistence work can run after an OIDC rejection.
  const oidc = await verifyPubSubPushToken(req.headers.authorization);
  if (!oidc.ok) {
    logger.warn({ provider: "google", code: oidc.reason }, "Google RTDN OIDC rejected");
    res.status(401).json({ error: "unauthorized" });
    return;
  }

  if (env.IAP_DELIVERY_RELIABILITY_ENABLED) {
    try {
      await handleGoogleReliable(req, res);
    } catch {
      logger.warn(
        { provider: "google", code: "DELIVERY_LEDGER_UNAVAILABLE" },
        "IAP delivery admission failed",
      );
      res.status(503).json({ ok: false, reason: "retry-required" });
    }
    return;
  }
  let parsed;
  try {
    parsed = parseGoogleRtdnEnvelope(req.body);
  } catch {
    parsed = null;
  }
  if (!parsed || !googleEnvelopeMessageId(req.body)) {
    try {
      await rejectGoogleEnvelope(req.body, parsed, res);
    } catch {
      res.status(503).json({ ok: false, reason: "retry-required" });
    }
    return;
  }
  if (env.GOOGLE_PLAY_PACKAGE_NAME && parsed.packageName !== env.GOOGLE_PLAY_PACKAGE_NAME) {
    try {
      await rejectGooglePackage(parsed, res);
    } catch {
      res.status(503).json({ ok: false, reason: "retry-required" });
    }
    return;
  }
  if (parsed.kind === "test") {
    res.status(200).json({ ok: true, disposition: "test" });
    return;
  }
  if (parsed.kind !== "subscription" && parsed.kind !== "voided-subscription") {
    await handleGoogleOperationalNotice(parsed, res);
    return;
  }
  try {
    await applyGoogleReliable(parsed);
    res.status(200).json({ ok: true });
  } catch (error) {
    if (error instanceof IapPoisonDeliveryError) {
      res.status(200).json({
        ok: false,
        reason: error.code === "GOOGLE_PRODUCT_UNKNOWN"
          ? "unknown-product"
          : "ownership-unresolved",
      });
      return;
    }
    const code = error instanceof IapTransientDeliveryError
      ? error.code
      : "GOOGLE_NOTIFICATION_PROCESSING_FAILED";
    logger.warn({ provider: "google", code }, "Google notification retry required");
    res.status(503).json({ ok: false, reason: "retry-required" });
  }
});
