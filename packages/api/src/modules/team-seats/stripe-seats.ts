/** EK4-04: seats bought through Stripe are the quantity of the Team price item, nothing else (never a price or amount). */
import type { InvoiceChange } from "@ai-company-os/integrations";
import { env } from "../../config/env";
import { recordCapacity } from "./store";

export interface StripeSeatItem { id: string; quantity: number }

type Subscription = { id: string; items?: { data?: { id: string; quantity?: number; price?: { id?: string } }[] } };

const teamPrices = () => [env.STRIPE_PRO_PRICE_ID, env.STRIPE_PRO_YEARLY_PRICE_ID].filter(Boolean);

/**
 * Did this invoice only change the number of seats? Stripe gives the same reason for another plan or period, so the lines
 * decide: the old number credited and the new one charged, both for the rest of the period, on one Team price.
 * Whatever does not look exactly like that is not a seat change.
 */
export function isSeatChange({ reason, lines }: Pick<InvoiceChange, "reason" | "lines">): boolean {
  const price = lines[0]?.priceId;
  return reason === "subscription_update" && !!price && teamPrices().includes(price)
    && lines.every(l => l.proration && l.priceId === price && Number.isSafeInteger(l.quantity))
    && lines.some(l => l.amount < 0) && lines.some(l => l.amount > 0)
    && new Set(lines.map(l => l.quantity)).size > 1;
}

/** The Team item of a subscription; null when there is none or its number is unreadable. */
export function stripeSeatItem(subscription: Subscription): StripeSeatItem | null {
  const team = teamPrices();
  const item = subscription.items?.data?.find(i => team.includes(i.price?.id));
  return item && Number.isSafeInteger(item.quantity) && item.quantity! >= 0 ? { id: item.id, quantity: item.quantity! } : null;
}

export async function recordStripeSeats(tenantId: string, subscription: Subscription, at: Date, eventId: string): Promise<boolean> {
  const item = stripeSeatItem(subscription);
  if (!item) return false;
  await recordCapacity({ tenantId, source: "stripe", streamId: subscription.id, quantity: item.quantity, at, eventId });
  return true;
}
