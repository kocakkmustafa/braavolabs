/** EK4-04: seats bought through Stripe are the quantity of the Team price item, nothing else (never a price or amount). */
import type { InvoiceChange } from "@ai-company-os/integrations";
import { env } from "../../config/env";
import { owesStripe } from "../billing/payment-grace";
import { recordCapacity } from "./store";

export interface StripeSeatItem { id: string; quantity: number }

type Subscription = { id: string; status?: unknown; items?: { data?: { id: string; quantity?: number; price?: { id?: string }; current_period_start?: unknown }[] } };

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

/**
 * Did this invoice pay only for time that was already over when its money went back? Then the running period stays paid.
 * A line without a readable end, or an invoice without lines, is not such an invoice.
 */
export function paysOnlyPast({ lines }: Pick<InvoiceChange, "lines">, refundedAt: number): boolean {
  return lines.length > 0 && lines.every(l => typeof l.periodEnd === "number" && l.periodEnd > 0 && l.periodEnd <= refundedAt);
}

/** When the paid period began. Newer Stripe versions say it on the item, no longer on the subscription. Null when unreadable. */
export function stripePeriodStart(subscription: Subscription & { current_period_start?: unknown }): Date | null {
  const team = teamPrices();
  const item = subscription.items?.data?.find(i => team.includes(i.price?.id));
  const at = subscription.current_period_start ?? item?.current_period_start;
  return typeof at === "number" && Number.isSafeInteger(at) && at > 0 ? new Date(at * 1000) : null;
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
  await recordCapacity({ tenantId, source: "stripe", streamId: subscription.id, quantity: item.quantity, at, eventId, unpaid: owesStripe(subscription) });
  return true;
}
