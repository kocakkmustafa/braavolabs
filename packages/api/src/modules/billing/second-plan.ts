/** Before the web sells a plan: whether this workspace pays, or may still pay, for one somewhere else. Read only. */
import { askSubscription, isRunningSubscription, isStripeEgressRefusal } from "@ai-company-os/integrations";
import type { StripeConfig, SubscriptionAnswer } from "@ai-company-os/integrations";
import { AppError } from "../../middleware/error";
import { teamSeatsEnabled } from "../team-seats/settings";
import { readSeats } from "../team-seats/store";
import { getEntitlementProjection } from "./entitlement-ledger.service";
import { besidePlan } from "./iap/beside-plan";
import { hasPendingManualReviewCases } from "./iap/manual-review.service";

export interface StripeIds { stripeSubscriptionId: string | null; stripeCustomerId: string | null }

export const stripeRefused = () =>
  new AppError(503, "Subscription status is unavailable: outbound destination rules refused the request to Stripe.", undefined, "STRIPE_EGRESS_DENIED");

/** Any failure but a refusal of our own outbound rules is "no answer". */
export async function stripeAnswer(config: StripeConfig, ids: StripeIds): Promise<SubscriptionAnswer> {
  try {
    return await askSubscription(config, { subscriptionId: ids.stripeSubscriptionId, customerId: ids.stripeCustomerId });
  } catch (err) {
    if (isStripeEgressRefusal(err)) throw stripeRefused();
    return { state: "unread" };
  }
}

async function paysHere(tenantId: string): Promise<boolean> {
  const projection = await getEntitlementProjection(tenantId);
  if (projection.effectiveTier !== null || projection.hasManualReview) return true;
  // Two subscriptions of which one is not the plan in force; what we cannot name is asked below and at Stripe.
  if (teamSeatsEnabled() && (await readSeats(tenantId)).pays === "recorded") return true;
  const beside = await besidePlan(tenantId);
  if (beside.unrecordedPlan || beside.paymentRetry || beside.storePlanPaused) return true;
  return !beside.reviewsEnded && await hasPendingManualReviewCases(tenantId);
}

/** Throws unless a new subscription is the only one. What we cannot find out is not sold. */
export async function refuseSecondPlan(config: StripeConfig, tenantId: string, ids: StripeIds): Promise<void> {
  const paid = () => new AppError(409, "This workspace already pays for a plan. Change or end that plan where it was bought.", undefined, "PLAN_ALREADY_PAID");
  if (await paysHere(tenantId)) throw paid();
  const answer = await stripeAnswer(config, ids);
  if (answer.state === "found" && isRunningSubscription(answer.subscription)) throw paid();
  if (answer.state === "unread" || answer.state === "unknown") {
    throw new AppError(503, "We could not check whether this workspace already pays for a plan, so nothing was sold.", undefined, "PLAN_NOT_CHECKED");
  }
}
