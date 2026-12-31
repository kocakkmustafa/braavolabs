/**
 * Has the web subscription on record ended for good? Only Stripe's own answer counts: a cancelled one, or a customer that
 * Stripe knows and that has nothing that runs. No answer, an id Stripe does not know, no setting or a refusal of our own
 * outbound rules prove nothing. Read only: the id on record stays until a purchase or Stripe's own notice replaces it.
 */
import { askSubscription, isRunningSubscription } from "@ai-company-os/integrations";
import { env } from "../../config/env";

export interface StripeIds { stripeSubscriptionId: string | null; stripeCustomerId: string | null }

/** For each request; a person waits for the answer. */
const ASK_STRIPE = { timeout: 3_000, maxNetworkRetries: 0 };

export async function webSubscriptionOver(ids: StripeIds): Promise<boolean> {
  if (!ids.stripeSubscriptionId || !env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET) return false;
  try {
    const answer = await askSubscription(
      { secretKey: env.STRIPE_SECRET_KEY, webhookSecret: env.STRIPE_WEBHOOK_SECRET },
      { subscriptionId: ids.stripeSubscriptionId, customerId: ids.stripeCustomerId }, ASK_STRIPE);
    return answer.state === "none" || (answer.state === "found" && !isRunningSubscription(answer.subscription));
  } catch {
    return false;
  }
}
