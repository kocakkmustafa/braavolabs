/**
 * Billing Router — Faz 5
 *
 * Stripe usage metering + subscription management.
 */

import { Router, raw } from "express";
import { requirePermission } from "../../middleware/require-permission";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth";
import { systemScope } from "../../middleware/system-scope";
import { prisma } from "../../lib/db";
import { env } from "../../config/env";
import { logger } from "../../lib/logger";
import { SUBSCRIBE_IN_APP_COPY } from "../../lib/subscription-copy";
import { AppError } from "../../middleware/error";
import { ordinaryRuns } from "../run/anchor-run";
import { Prisma } from "@prisma/client";
import { computeSpendForecast } from "./forecast";
import { computeTenantSavings } from "./savings.service";
import { appendEntitlementEvent, getEffectivePlan, recordEntitlementEvent } from "./entitlement-ledger.service";
import { idDigest } from "./log-digest";
import { asksForThePeriod, noPaymentGrace, unpaidPeriodEnd } from "./payment-grace";
import {
  mapStripeSubscriptionUpdated,
  mapStripeSubscriptionDeleted,
  mapStripeChargeRefunded,
  resolveStripePricePlan,
} from "./entitlement-mapping";
import {
  createCustomer,
  createCheckoutSession,
  createCustomerPortalSession,
  getSubscription,
  constructWebhookEvent,
  getInvoiceChange,
} from "@ai-company-os/integrations";
import type { StripeConfig } from "@ai-company-os/integrations";
import { runWithTenant } from "../../lib/tenant-context";
import { teamSeatsEnabled } from "../team-seats/settings";
import { openMemberCount, renewalsSince, TAKEN_BACK, teamPeriodPaidBack } from "../team-seats/store";
import { isSeatChange, paysOnlyPast, stripePeriodStart, recordStripeSeats } from "../team-seats/stripe-seats";
import { seatsRouter } from "../team-seats/router";
import { refuseSecondPlan, stripeAnswer } from "./second-plan";

// A crashed handler must become retryable. A claim only excludes overlapping
// deliveries within this window, not a handler that runs longer than it.
const WEBHOOK_RECLAIM_AFTER_MS = 2 * 60 * 1000;

type WebhookClaim = "processed" | "pending" | { claimedAtMs: number };

/**
 * Every delivery needs a durable decision, even on a Redis hit. Use the
 * unique event id for first admission and compare-and-swap for each retry.
 * While processedAt is null, resultSummary holds the current attempt time.
 * Older open rows have no summary and use the original receipt time.
 */
async function claimWebhookEvent(
  eventId: string,
  type: string,
  livemode: boolean,
  rawPayload: unknown,
): Promise<WebhookClaim> {
  const claim = { claimedAtMs: Date.now() };
  const inserted = await prisma.stripeWebhookEvent.createMany({
    data: { stripeEventId: eventId, type, livemode, rawPayload: rawPayload as object, resultSummary: claim },
    skipDuplicates: true,
  });
  if (inserted.count === 1) return claim;

  const existing = await prisma.stripeWebhookEvent.findUnique({
    where: { stripeEventId: eventId },
    select: { id: true, processedAt: true, createdAt: true, resultSummary: true },
  });
  if (!existing) return "pending"; // Never acknowledge a vanished receipt.
  if (existing.processedAt !== null) return "processed";

  const previous = existing.resultSummary;
  const claimedAt = previous && typeof previous === "object" && !Array.isArray(previous)
    && typeof previous.claimedAtMs === "number" ? previous.claimedAtMs : existing.createdAt.getTime();
  if (claim.claimedAtMs - claimedAt < WEBHOOK_RECLAIM_AFTER_MS) return "pending";

  // A competing retry may have renewed the lease or finished since our read.
  // Preserve the original timestamp and payload for audit.
  const renewed = await prisma.stripeWebhookEvent.updateMany({
    where: {
      id: existing.id,
      processedAt: null,
      resultSummary: { equals: previous ?? Prisma.AnyNull },
    },
    data: { resultSummary: claim },
  });
  return renewed.count === 1 ? claim : "pending";
}

async function markWebhookEventProcessed(
  eventId: string,
  claim: { claimedAtMs: number },
  resultSummary: object,
): Promise<void> {
  try {
    // A late handler must not overwrite a newer attempt or its final summary.
    const done = await prisma.stripeWebhookEvent.updateMany({
      where: { stripeEventId: eventId, processedAt: null, resultSummary: { equals: claim } },
      data: { processedAt: new Date(), resultSummary },
    });
    if (done.count !== 1) logger.warn({ eventId }, "Stripe webhook: claim no longer current");
  } catch (err) {
    // Keep completion best-effort after the side effects already succeeded.
    logger.warn({ err, eventId }, "Stripe webhook: failed to mark processed");
  }
}

function getStripeConfig(): StripeConfig {
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) {
    throw new AppError(503, "Stripe not configured");
  }
  return {
    secretKey: env.STRIPE_SECRET_KEY,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
  };
}

export const billingRouter = Router();

/**
 * EK4-04: ends this stored Team renewal, because the money of its period went back. Dated right after it, so a later
 * period still wins. Safe to repeat.
 */
function takeBackRenewal(tenantId: string, streamId: string, renewal: { sourceEventId: string; sourceTimestamp: Date }) {
  return recordEntitlementEvent({
    tenantId, source: "stripe", streamId, sourceEventId: `${renewal.sourceEventId}${TAKEN_BACK}`,
    sourceTimestamp: new Date(renewal.sourceTimestamp.getTime() + 1),
    type: "refund", planTier: null, expiresAt: null, autoRenew: false,
  });
}

// ─── Authenticated endpoints ─────────────────────────────

const authedRouter = Router();
authedRouter.use(authMiddleware);

// GET /api/v1/billing/usage — current period usage meters
authedRouter.get("/usage", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const now = new Date();
    // UTC anchored to match incrementMeter/claimQuota in metering.ts —
    // local-tz drift would mis-count meters in the first hours of a new
    // month for non-UTC servers.
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

    const meters = await prisma.usageMeter.findMany({
      where: { tenantId, periodStart: { gte: periodStart } },
    });

    const tenant = await prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { plan: true },
    });

    // Also compute live counts
    const [runCount, toolCallCount] = await Promise.all([
      prisma.run.count({
        where: {
          createdAt: { gte: periodStart },
          pipeline: { company: { tenantId } },
          // One action on a computer (BIL-02), a draft being read (KOD-07) or a question to the phone (MOB-04) is no run of a pipeline.
          ...ordinaryRuns,
        },
      }),
      prisma.toolCall.count({
        where: {
          createdAt: { gte: periodStart },
          runStep: { run: { pipeline: { company: { tenantId } } } },
        },
      }),
    ]);

    res.json({
      plan: await getEffectivePlan(tenantId, tenant?.plan, { now }),
      period: { start: periodStart.toISOString(), end: now.toISOString() },
      meters: meters.map((m) => ({
        metric: m.metric,
        value: m.value,
      })),
      live: { runs: runCount, toolCalls: toolCallCount },
    });
  } catch (err) { next(err); }
});

// GET /api/v1/billing/forecast — month-end spend projection + budget bar
//
// Returns currentSpend / dailyAverage / projectedMonthEnd / budget +
// a 14-day sparkline + top-3 cost-driving tools. The dashboard
// renders a budget bar coloured per `status` ("under" / "nearing"
// / "over" / "no_budget"). `limitsStopCalls` says whether limits stop
// calls on this server, so the notice over budget says no more than that.
authedRouter.get("/forecast", async (req, res, next) => {
  try {
    const forecast = await computeSpendForecast(req.auth!.tenantId);
    res.json(forecast);
  } catch (err) { next(err); }
});

// GET /api/v1/billing/savings — tokens-saved report vs. a naive
// always-frontier baseline. Optional `?days=N` (1-90, default 7) window.
// See savings.service.ts for the honest-data-quality tradeoffs baked
// into this report (run_steps doesn't log per-call token splits).
authedRouter.get("/savings", async (req, res, next) => {
  try {
    const days = req.query.days !== undefined ? Number(req.query.days) : undefined;
    const result = await computeTenantSavings(req.auth!.tenantId, days);
    res.json(result);
  } catch (err) { next(err); }
});

// PATCH /api/v1/billing/budget — set or clear the monthly cap
//
// Body: { monthlyBudgetUsd: number | null }. Passing null clears the
// cap (back to informational-only mode). 1¢ minimum to disambiguate
// from "null clears" — a $0 budget would block every action.
const budgetSchema = z.object({
  monthlyBudgetUsd: z.union([z.number().min(0.01).max(1_000_000), z.null()]),
});
authedRouter.patch("/budget", requirePermission("billing:budget"), async (req, res, next) => {
  try {
    const { monthlyBudgetUsd } = budgetSchema.parse(req.body);
    await prisma.tenant.update({
      where: { id: req.auth!.tenantId },
      data: { monthlyBudgetUsd },
    });
    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "billing.budget_update",
        resource: "tenant",
        resourceId: req.auth!.tenantId,
        details: { monthlyBudgetUsd },
      },
    });
    res.json({ success: true, monthlyBudgetUsd });
  } catch (err) { next(err); }
});

// GET /api/v1/billing/subscription — subscription details
authedRouter.get("/subscription", async (req, res, next) => {
  try {
    const tenant = await prisma.tenant.findUnique({
      where: { id: req.auth!.tenantId },
      select: {
        plan: true,
        stripeCustomerId: true,
        stripeSubscriptionId: true,
      },
    });
    if (!tenant) throw new AppError(404, "Tenant not found");

    // Our own outbound rules refusing the read throws: "no subscription" would be false.
    // A customer without a subscription on record may have paid just now, and the notice is still on its way.
    const answer = !tenant.stripeSubscriptionId && !tenant.stripeCustomerId ? null
      : env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET ? await stripeAnswer(getStripeConfig(), tenant) : { state: "unread" as const };
    const subscription = answer?.state === "found" ? answer.subscription : null;

    res.json({
      plan: await getEffectivePlan(req.auth!.tenantId, tenant.plan),
      stripeCustomerId: tenant.stripeCustomerId,
      subscription: subscription
        ? {
            id: subscription.id,
            status: subscription.status,
            currentPeriodEnd: new Date(subscription.current_period_end * 1000).toISOString(),
            cancelAtPeriodEnd: subscription.cancel_at_period_end,
          }
        : null,
      // Additive: there may be a subscription and Stripe did not answer about it, which is not "none".
      ...(answer?.state === "unread" || answer?.state === "unknown" ? { subscriptionUnread: true } : {}),
      // Additive: Stripe answered and does not know the subscription; asking again does not help, a person has to look.
      ...(answer?.state === "unknown" ? { subscriptionUnknown: true } : {}),
    });
  } catch (err) { next(err); }
});

// POST /api/v1/billing/checkout — create Stripe checkout session
const checkoutSchema = z.object({
  plan: z.enum(["INDIVIDUAL", "TEAM"]),
  billingCycle: z.literal("monthly").default("monthly"),
}).strict();

authedRouter.post("/checkout", requirePermission("billing:checkout"), async (req, res, next) => {
  try {
    // Plans are sold in the iOS app. Off unless WEB_CHECKOUT is exactly "true"; the portal and the webhooks do not ask it.
    if (process.env.WEB_CHECKOUT !== "true") {
      throw new AppError(409, `Plans are not sold on the web. ${SUBSCRIBE_IN_APP_COPY}`, undefined, "WEB_CHECKOUT_OFF");
    }
    const config = getStripeConfig();
    const { plan, billingCycle } = checkoutSchema.parse(req.body);

    // Existing env slots are temporary aliases until the manual Stripe
    // catalog gate assigns the canonical external IDs.
    const priceMap: Record<typeof plan, string | undefined> = {
      INDIVIDUAL: env.STRIPE_CREATOR_PRICE_ID,
      TEAM: env.STRIPE_PRO_PRICE_ID,
    };
    const priceId = priceMap[plan];
    if (!priceId) throw new AppError(400, `No price configured for plan: ${plan} (${billingCycle})`);

    const tenant = await prisma.tenant.findUnique({
      where: { id: req.auth!.tenantId },
      include: { users: { take: 1 } },
    });
    if (!tenant) throw new AppError(404, "Tenant not found");

    // A second subscription beside one that runs, here or in a store, would be paid twice.
    const { customerGone } = await refuseSecondPlan(config, tenant.id, tenant);

    // The current schema has no inactive-membership marker, so tenant users
    // are the canonical local active-seat proxy for this migration. Never
    // accept quantity from the client; Team is server-counted and fails safe
    // to one seat, while Individual is always one account.
    // EK4-04 (TEAM_SEATS on): a closed account needs no seat, so it is not bought one.
    const seatQuantity = plan === "TEAM"
      ? teamSeatsEnabled() ? await openMemberCount(tenant.id) : Math.max(1, await prisma.user.count({ where: { tenantId: tenant.id } }))
      : 1;

    // Create Stripe customer if needed
    let customerId = customerGone ? null : tenant.stripeCustomerId;
    if (!customerId) {
      customerId = await createCustomer(
        config,
        tenant.id,
        tenant.name,
        tenant.users[0]?.email ?? `${tenant.slug}@braavolabs.com`,
      );
      await prisma.tenant.update({
        where: { id: tenant.id },
        data: { stripeCustomerId: customerId },
      });
    }

    const url = await createCheckoutSession(
      config,
      customerId,
      priceId,
      `${env.APP_URL}/settings?billing=success`,
      `${env.APP_URL}/settings?billing=cancelled`,
      seatQuantity,
    );

    await prisma.activityLog.create({
      data: {
        tenantId: tenant.id,
        actor: req.auth!.userId,
        action: "billing.checkout_started",
        resource: "tenant",
        resourceId: tenant.id,
        details: { plan, billingCycle, seatQuantity },
      },
    });

    res.json({ url });
  } catch (err) { next(err); }
});

// POST /api/v1/billing/portal — Stripe customer portal link
authedRouter.post("/portal", requirePermission("billing:portal"), async (req, res, next) => {
  try {
    const config = getStripeConfig();
    const tenant = await prisma.tenant.findUnique({
      where: { id: req.auth!.tenantId },
      select: { stripeCustomerId: true },
    });
    if (!tenant?.stripeCustomerId) {
      throw new AppError(400, "No billing account found. Subscribe to a plan first.");
    }

    const url = await createCustomerPortalSession(
      config,
      tenant.stripeCustomerId,
      `${env.APP_URL}/settings`,
    );

    res.json({ url });
  } catch (err) { next(err); }
});

authedRouter.use("/seats", seatsRouter);

billingRouter.use(authedRouter);

// ─── Stripe Webhook (no auth, raw body) ──────────────────

export const stripeWebhookRouter = Router();
// BR-P0-004: signature-verified provider ingress — no authenticated tenant.
// Marked PER-ROUTE, not router-wide: a router-level marker stays active while
// Express cascades next() out to sibling routers mounted on the same prefix,
// which would hand them a marker they never declared.

stripeWebhookRouter.post(
  "/stripe", systemScope("webhook:stripe"),
  raw({ type: "application/json" }),
  async (req, res) => {
    let config: StripeConfig;
    try {
      config = getStripeConfig();
    } catch {
      // MED-7 fix: when Stripe is mid-rotation or env is briefly missing,
      // we want Stripe to RETRY the event (3 days of retries on 5xx),
      // not permanently mark it failed (some events never retry on 4xx).
      // 503 instead of 400 keeps event delivery resilient against
      // momentary config blips. Drive-by probes still get a uniform
      // "service unavailable" — no information leak about Stripe state.
      logger.warn({ hasSig: !!req.headers["stripe-signature"] }, "Stripe webhook hit while not configured");
      res.status(503).json({ error: "Service temporarily unavailable" });
      return;
    }

    const sig = req.headers["stripe-signature"];
    if (!sig || typeof sig !== "string") {
      // Same uniform 400 — don't distinguish "missing header" from
      // "wrong header value", which the next branch already handles.
      res.status(400).json({ error: "Invalid request" });
      return;
    }

    let event;
    try {
      event = constructWebhookEvent(config, req.body, sig);
    } catch (err) {
      logger.error({ err }, "Stripe webhook signature verification failed");
      res.status(400).json({ error: "Invalid signature" });
      return;
    }

    logger.info({ type: event.type, id: event.id }, "Stripe webhook received");

    let claim: WebhookClaim;
    try {
      claim = await claimWebhookEvent(event.id, event.type, event.livemode ?? false, event);
    } catch (err) {
      logger.error({ err, eventId: event.id }, "Stripe webhook: could not claim event");
      res.status(503).json({ error: "Service temporarily unavailable" });
      return;
    }
    if (claim === "processed") {
      res.json({ received: true, duplicate: true });
      return;
    }
    if (claim === "pending") {
      // The current handler could still fail. Keep delivery retryable.
      res.status(503).json({ error: "Service temporarily unavailable" });
      return;
    }

    try {
      switch (event.type) {
        case "checkout.session.completed": {
          const session = event.data.object as any;
          const customerId = session.customer as string;
          const subscriptionId = session.subscription as string;

          // Find tenant by stripe customer ID
          const tenant = await prisma.tenant.findFirst({
            where: { stripeCustomerId: customerId },
          });

          if (tenant && subscriptionId) {
            await prisma.tenant.update({
              where: { id: tenant.id },
              data: { stripeSubscriptionId: subscriptionId },
            });

            await prisma.activityLog.create({
              data: {
                tenantId: tenant.id,
                actor: "stripe",
                action: "billing.subscription_created",
                resource: "tenant",
                resourceId: tenant.id,
                details: { subscriptionId, stripeEventId: event.id },
              },
            });
          }
          break;
        }

        case "customer.subscription.updated": {
          const subscription = event.data.object as any;
          const customerId = subscription.customer as string;
          const status = subscription.status as string;
          const priceId = subscription.items?.data?.[0]?.price?.id;

          const tenant = await prisma.tenant.findFirst({
            where: { stripeCustomerId: customerId },
          });

          if (tenant) {
            const plan = resolveStripePricePlan(priceId, {
              individual: [env.STRIPE_CREATOR_PRICE_ID, env.STRIPE_CREATOR_YEARLY_PRICE_ID],
              team: [env.STRIPE_PRO_PRICE_ID, env.STRIPE_PRO_YEARLY_PRICE_ID],
              ambiguousLegacy: [
                env.STRIPE_BUSINESS_PRICE_ID,
                env.STRIPE_BUSINESS_YEARLY_PRICE_ID,
                env.STRIPE_ENTERPRISE_PRICE_ID,
                env.STRIPE_ENTERPRISE_YEARLY_PRICE_ID,
              ],
            });
            if (plan === "MANUAL_REVIEW") {
              logger.warn(
                { tenantDigest: idDigest(tenant.id), priceId, status, subscriptionId: subscription.id },
                "Stripe webhook: unknown or ambiguous price ID — manual review required",
              );
            }

            // EK4-04: a subscription that is over is not one the workspace still pays for.
            const over = teamSeatsEnabled() && (status === "canceled" || status === "incomplete_expired");
            await prisma.tenant.update({
              where: { id: tenant.id },
              data: { stripeSubscriptionId: over ? null : subscription.id },
            });

            // Entitlement ledger — BR-P0-003. Appends this event and
            // recomputes tenant.plan from the tenant's FULL event
            // history (all sources), not a blind write of `plan`. A
            // delayed/out-of-order delivery of this same webhook can no
            // longer overwrite a chronologically newer state.
            const update = mapStripeSubscriptionUpdated(event, subscription, plan);
            // EK4-04: any later change of the subscription would give Team back for the period whose money went back.
            const paidBack = async () => teamSeatsEnabled() && plan === "TEAM" && update.type === "renewal" &&
              await runWithTenant(tenant.id, () => teamPeriodPaidBack(tenant.id, update.streamId, stripePeriodStart(subscription)));
            const before = await paidBack();
            // NO_PAYMENT_GRACE: an unpaid change within a period leaves the plan and the time that are paid; only whether it
            // renews is taken over. Without an answer about the invoice this fails, and Stripe repeats the event.
            const paidAllTheSame = update.type === "grace" && noPaymentGrace() && typeof subscription.latest_invoice === "string"
              && !asksForThePeriod((await getInvoiceChange(config, subscription.latest_invoice)).reason);
            // What was found out is written down first: the "grace" row alone ends nothing (foldStream).
            if (update.type === "grace" && noPaymentGrace() && !paidAllTheSame) {
              await appendEntitlementEvent({ tenantId: tenant.id, ...update, type: "period_unpaid", sourceEventId: `${event.id}:period` });
            }
            if (!before && !paidAllTheSame) await recordEntitlementEvent({ tenantId: tenant.id, ...update });
            // A first row would end a plan from before the ledger, so this one only follows another.
            if (paidAllTheSame && await prisma.entitlementEvent.count({ where: { tenantId: tenant.id, source: "stripe", streamId: update.streamId } })) {
              await recordEntitlementEvent({ tenantId: tenant.id, ...update, type: "auto_renew" });
            }
            // The refund may arrive while this event is written, or between two deliveries of it. Each side writes first
            // and looks for the other one afterwards, so at least one of them sees both.
            if (before || await paidBack()) {
              const stored = (await runWithTenant(tenant.id, () => renewalsSince(tenant.id, update.streamId, update.sourceTimestamp)))
                .find(r => r.sourceEventId === event.id);
              if (stored) await takeBackRenewal(tenant.id, update.streamId, stored);
            }
            // EK4-04: the signed event also says how many seats were bought. A failure answers 500 and Stripe repeats
            // the event; both writes are idempotent.
            if (teamSeatsEnabled() && plan === "TEAM") {
              await runWithTenant(tenant.id, () => recordStripeSeats(
                tenant.id, subscription, new Date(event.created * 1000), event.id));
            }

            await prisma.activityLog.create({
              data: {
                tenantId: tenant.id,
                actor: "stripe",
                action: "billing.plan_changed",
                resource: "tenant",
                resourceId: tenant.id,
                details: { plan, status, priceId, stripeEventId: event.id },
              },
            });
          }
          break;
        }

        case "customer.subscription.deleted": {
          const subscription = event.data.object as any;
          const customerId = subscription.customer as string;

          const tenant = await prisma.tenant.findFirst({
            where: { stripeCustomerId: customerId },
          });

          if (tenant) {
            // Stripe's subscription.deleted fires either:
            //   (a) at period end when cancel_at_period_end=true was set
            //       earlier — at this point the user has used what they
            //       paid for and downgrade is correct;
            //   (b) immediately if an admin/support cancels the sub mid
            //       period (rare path) — also correct to downgrade since
            //       refunds are issued separately.
            // The risk we want to *flag* (not silently swallow) is path
            // (b) when current_period_end is still in the future: that
            // tenant has paid for time they're now losing access to.
            const periodEndUnix = Number(subscription.current_period_end ?? 0);
            const periodEndsAt = periodEndUnix > 0 ? new Date(periodEndUnix * 1000) : null;
            const earlyCancel = !!periodEndsAt && periodEndsAt.getTime() > Date.now();

            await prisma.tenant.update({
              where: { id: tenant.id },
              data: { stripeSubscriptionId: null },
            });

            await recordEntitlementEvent({
              tenantId: tenant.id,
              ...mapStripeSubscriptionDeleted(event, subscription),
            });

            if (earlyCancel) {
              logger.warn(
                {
                  tenantDigest: idDigest(tenant.id),
                  subscriptionId: subscription.id,
                  periodEndsAt: periodEndsAt!.toISOString(),
                  stripeEventId: event.id,
                },
                "Subscription cancelled before paid period ended — manual refund review may be needed",
              );
            }

            await prisma.activityLog.create({
              data: {
                tenantId: tenant.id,
                actor: "stripe",
                action: "billing.subscription_cancelled",
                resource: "tenant",
                resourceId: tenant.id,
                details: {
                  stripeEventId: event.id,
                  earlyCancel,
                  periodEndsAt: periodEndsAt?.toISOString() ?? null,
                },
              },
            });
          }
          break;
        }

        case "invoice.payment_failed": {
          const invoice = event.data.object as any;
          const customerId = invoice.customer as string;
          const tenant = await prisma.tenant.findFirst({
            where: { stripeCustomerId: customerId },
          });
          if (tenant) {
            await prisma.activityLog.create({
              data: {
                tenantId: tenant.id,
                actor: "stripe",
                action: "billing.payment_failed",
                resource: "tenant",
                resourceId: tenant.id,
                details: {
                  invoiceId: invoice.id,
                  amountDue: invoice.amount_due,
                  attemptCount: invoice.attempt_count,
                  stripeEventId: event.id,
                },
              },
            });
            logger.warn({ tenantDigest: idDigest(tenant.id), invoiceId: invoice.id }, "Stripe payment failed");
            // For a later NO_PAYMENT_GRACE: this payment was for the period itself. One row a period, only beside others of the
            // subscription (a first row would end a plan from before the ledger). It decides no plan while the switch is off,
            // so a failure here does not fail the event.
            const end = unpaidPeriodEnd(invoice);
            if (end && typeof invoice.subscription === "string") {
              const stream = { tenantId: tenant.id, source: "stripe" as const, streamId: invoice.subscription as string };
              try {
                if (await prisma.entitlementEvent.count({ where: stream })) {
                  await appendEntitlementEvent({
                    ...stream, sourceEventId: `${stream.streamId}:unpaid:${end.getTime()}`, sourceTimestamp: new Date(event.created * 1000),
                    type: "period_unpaid", planTier: null, expiresAt: end, autoRenew: true,
                  });
                }
              } catch (err) {
                logger.warn({ err, tenantDigest: idDigest(tenant.id), stripeEventId: event.id }, "Stripe webhook: unpaid period not noted");
              }
            }
          }
          break;
        }

        case "invoice.payment_action_required": {
          const invoice = event.data.object as any;
          const customerId = invoice.customer as string;
          const tenant = await prisma.tenant.findFirst({
            where: { stripeCustomerId: customerId },
          });
          if (tenant) {
            await prisma.activityLog.create({
              data: {
                tenantId: tenant.id,
                actor: "stripe",
                action: "billing.payment_action_required",
                resource: "tenant",
                resourceId: tenant.id,
                details: {
                  invoiceId: invoice.id,
                  hostedInvoiceUrl: invoice.hosted_invoice_url,
                  stripeEventId: event.id,
                },
              },
            });
          }
          break;
        }

        case "customer.subscription.trial_will_end": {
          const subscription = event.data.object as any;
          const customerId = subscription.customer as string;
          const tenant = await prisma.tenant.findFirst({
            where: { stripeCustomerId: customerId },
          });
          if (tenant) {
            await prisma.activityLog.create({
              data: {
                tenantId: tenant.id,
                actor: "stripe",
                action: "billing.trial_will_end",
                resource: "tenant",
                resourceId: tenant.id,
                details: {
                  subscriptionId: subscription.id,
                  trialEnd: subscription.trial_end,
                  stripeEventId: event.id,
                },
              },
            });
          }
          break;
        }

        case "charge.refunded": {
          const charge = event.data.object as any;
          const customerId = charge.customer as string;
          if (customerId) {
            const tenant = await prisma.tenant.findFirst({
              where: { stripeCustomerId: customerId },
            });
            if (tenant) {
              // Full refund → downgrade to FREE, UNLESS the tenant still
              // holds an active mobile (Apple/Google IAP) entitlement.
              // FINDINGS M4's original fix mirrored the IAP notify path's
              // "stillActive" check by hand; BR-P0-003 replaces that
              // per-call-site check with recordEntitlementEvent + the
              // shared reducer's combineStreams, which picks the
              // highest still-granting stream across ALL sources — a
              // still-active mobile stream is preserved automatically,
              // no manual "is there another active one" query needed.
              const fullyRefunded = charge.amount_refunded >= charge.amount;
              // EK4-04: seats added within a period have an invoice of their own. Paying that back does not end the plan,
              // and the seats count until their number is lowered: Stripe goes on billing them at the next renewal.
              const invoice = fullyRefunded && teamSeatsEnabled() && typeof charge.invoice === "string"
                ? await getInvoiceChange(config, charge.invoice) : null;
              const onlyAChange = invoice !== null && isSeatChange(invoice);
              // Money for an earlier period does not end the one that is running: that one was paid with its own invoice.
              const onlyPast = invoice !== null && paysOnlyPast(invoice, event.created);
              // The invoice names its subscription; the workspace's own field may already hold another one, or none.
              const subscriptionId = invoice?.subscriptionId ?? tenant.stripeSubscriptionId;
              let downgraded = false;
              if (fullyRefunded && !onlyAChange && !onlyPast && subscriptionId) {
                const resultingPlan = await recordEntitlementEvent({
                  tenantId: tenant.id,
                  ...mapStripeChargeRefunded(event, subscriptionId),
                });
                downgraded = resultingPlan === "MANUAL_REVIEW";
                // EK4-04: a change made after the refund can arrive before it, and would win by its later time.
                const refundedAt = new Date(event.created * 1000);
                // Read before Stripe is asked: a renewal stored later has seen this refund and decides for itself.
                const [newest] = teamSeatsEnabled()
                  ? await runWithTenant(tenant.id, () => renewalsSince(tenant.id, subscriptionId, refundedAt)) : [];
                if (newest) {
                  const current = await getSubscription(config, subscriptionId);
                  // Answers 500, and Stripe repeats the event.
                  if (!current) throw new Error("Refunded subscription is unreadable");
                  const start = stripePeriodStart(current);
                  if (start === null || start < refundedAt) {
                    downgraded = await takeBackRenewal(tenant.id, subscriptionId, newest) === "MANUAL_REVIEW";
                  }
                }
              }
              await prisma.activityLog.create({
                data: {
                  tenantId: tenant.id,
                  actor: "stripe",
                  action: "billing.refunded",
                  resource: "tenant",
                  resourceId: tenant.id,
                  details: {
                    chargeId: charge.id,
                    amountRefunded: charge.amount_refunded,
                    fullyRefunded,
                    ...(onlyAChange ? { seatChangeOnly: true } : {}),
                    ...(onlyPast ? { pastPeriodOnly: true } : {}),
                    downgradedToFree: downgraded,
                    stripeEventId: event.id,
                  },
                },
              });
            }
          }
          break;
        }

        default:
          // Known but unhandled event types — log and move on
          logger.debug({ type: event.type, id: event.id }, "Stripe webhook event unhandled");
      }
    } catch (err) {
      logger.error({ err, eventType: event.type, eventId: event.id }, "Error processing Stripe webhook");
      // Leave the receipt unprocessed for retry after the claim expires.
      res.status(500).json({ error: "Webhook processing failed" });
      return;
    }

    await markWebhookEventProcessed(event.id, claim, {
      type: event.type,
      handledAt: new Date().toISOString(),
    });

    res.json({ received: true });
  },
);
