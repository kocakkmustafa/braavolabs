/** EK4-04: seats bought through Stripe are the quantity of the Team price item, nothing else (never a price or amount). */
import { env } from "../../config/env";
import { recordCapacity } from "./store";

export interface StripeSeatItem { id: string; quantity: number }

type Subscription = { id: string; items?: { data?: { id: string; quantity?: number; price?: { id?: string } }[] } };

/** The Team item of a subscription; null when there is none or its number is unreadable. */
export function stripeSeatItem(subscription: Subscription): StripeSeatItem | null {
  const team = [env.STRIPE_PRO_PRICE_ID, env.STRIPE_PRO_YEARLY_PRICE_ID].filter(Boolean);
  const item = subscription.items?.data?.find(i => team.includes(i.price?.id));
  return item && Number.isSafeInteger(item.quantity) && item.quantity! >= 0 ? { id: item.id, quantity: item.quantity! } : null;
}

export async function recordStripeSeats(tenantId: string, subscription: Subscription, at: Date, eventId: string): Promise<boolean> {
  const item = stripeSeatItem(subscription);
  if (!item) return false;
  await recordCapacity({ tenantId, source: "stripe", streamId: subscription.id, quantity: item.quantity, at, eventId });
  return true;
}
