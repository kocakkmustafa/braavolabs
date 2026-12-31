/** Before the web sells a plan: whether this workspace pays, or may still pay, for one somewhere else. Read only. */
import { askSubscription, isRunningSubscription, isStripeEgressRefusal } from "@ai-company-os/integrations";
import type { StripeConfig, SubscriptionAnswer } from "@ai-company-os/integrations";
import { AppError } from "../../middleware/error";
import { teamSeatsEnabled } from "../team-seats/settings";
import { readSeats } from "../team-seats/store";
import { getEntitlementProjection } from "./entitlement-ledger.service";
import { besidePlan } from "./iap/beside-plan";
import { hasPendingManualReviewCases } from "./iap/manual-review.service";
import type { StripeIds } from "./web-subscription-over";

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

/** "pays": a plan that has a place to change or end it. "unplaced": one only our support can place, maybe long over. */
async function paysHere(tenantId: string): Promise<"pays" | "unplaced" | null> {
  const projection = await getEntitlementProjection(tenantId);
  if (projection.effectiveTier !== null) return "pays";
  // Two subscriptions of which one is not the plan in force; what we cannot name is asked below and at Stripe.
  if (teamSeatsEnabled() && (await readSeats(tenantId)).pays === "recorded") return "pays";
  const beside = await besidePlan(tenantId);
  if (beside.storePlanRuns || beside.paymentRetry || beside.storePlanPaused) return "pays";
  const unplaced = projection.hasManualReview || beside.unrecordedPlan || (!beside.reviewsEnded && await hasPendingManualReviewCases(tenantId));
  return unplaced ? "unplaced" : null;
}

/**
 * Throws unless a new subscription is the only one. What we cannot find out is not sold. `customerGone`: the customer on
 * record cannot buy (Stripe's test mode), a new one is needed.
 */
export async function refuseSecondPlan(config: StripeConfig, tenantId: string, ids: StripeIds): Promise<{ customerGone: boolean }> {
  const paid = () => new AppError(409, "This workspace already pays for a plan. Change or end that plan where it was bought.", undefined, "PLAN_ALREADY_PAID");
  const unchecked = (status: 409 | 503) =>
    new AppError(status, "We could not check whether this workspace already pays for a plan, so nothing was sold.", undefined, "PLAN_NOT_CHECKED");
  const here = await paysHere(tenantId);
  if (here === "pays") throw paid();
  // Asking again does not help here, so it is no 503. The same for ids Stripe does not know: a person has to look.
  if (here === "unplaced") throw unchecked(409);
  const answer = await stripeAnswer(config, ids);
  if (answer.state === "found" && isRunningSubscription(answer.subscription)) throw paid();
  if (answer.state === "unknown") throw unchecked(409);
  if (answer.state === "unread") throw unchecked(503);
  return { customerGone: answer.state === "none" && answer.customerGone === true };
}
