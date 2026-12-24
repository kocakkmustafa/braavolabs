/**
 * Stripe Billing — Faz 5
 *
 * Usage-based metering + subscription management.
 * Uses Stripe's Billing Meter API for usage-based pricing.
 */

import Stripe from "stripe";
import { checkSdkEgress, isStripeEgressRefusal } from "../lib/egress";

export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
}

let _stripe: Stripe | null = null;

/**
 * The SDK's own default Node client, checked against the egress rules before
 * each attempt. It never follows a redirect. A refusal must be a rejection: the
 * SDK never settles the call when makeRequest throws synchronously.
 */
function egressBoundHttpClient(): Stripe.HttpClient {
  const client = Stripe.createNodeHttpClient();
  const send = client.makeRequest.bind(client);
  client.makeRequest = async (...args) => {
    const [host, port, path, method, , , protocol] = args;
    checkSdkEgress(`${protocol}://${host}:${port}${path}`, method);
    return send(...args);
  };
  return client;
}

function getStripe(config: StripeConfig): Stripe {
  if (!_stripe) {
    _stripe = new Stripe(config.secretKey, {
      apiVersion: "2025-02-24.acacia",
      httpClient: egressBoundHttpClient(),
    });
  }
  return _stripe;
}

// ─── CUSTOMER MANAGEMENT ────────────────────────────────

export async function createCustomer(
  config: StripeConfig,
  tenantId: string,
  name: string,
  email: string,
): Promise<string> {
  const stripe = getStripe(config);
  const customer = await stripe.customers.create({
    name,
    email,
    metadata: { tenantId },
  });
  return customer.id;
}

export async function getCustomer(
  config: StripeConfig,
  customerId: string,
): Promise<Stripe.Customer | null> {
  const stripe = getStripe(config);
  try {
    const customer = await stripe.customers.retrieve(customerId);
    if (customer.deleted) return null;
    return customer as Stripe.Customer;
  } catch (err) {
    // Never asked, so "not found" would be a false answer.
    if (isStripeEgressRefusal(err)) throw err;
    return null;
  }
}

// ─── SUBSCRIPTION MANAGEMENT ────────────────────────────

export interface CreateSubscriptionParams {
  customerId: string;
  priceId: string; // Stripe price ID for the plan
}

export async function createSubscription(
  config: StripeConfig,
  params: CreateSubscriptionParams,
): Promise<Stripe.Subscription> {
  const stripe = getStripe(config);
  return stripe.subscriptions.create({
    customer: params.customerId,
    items: [{ price: params.priceId }],
    payment_behavior: "default_incomplete",
    expand: ["latest_invoice.payment_intent"],
  });
}

export async function getSubscription(
  config: StripeConfig,
  subscriptionId: string,
): Promise<Stripe.Subscription | null> {
  const stripe = getStripe(config);
  try {
    return await stripe.subscriptions.retrieve(subscriptionId);
  } catch (err) {
    if (isStripeEgressRefusal(err)) throw err;
    return null;
  }
}

export interface InvoiceChange {
  /** "subscription_update" = a change in the middle of a period: other seats, another plan or another period. */
  reason: string | null;
  subscriptionId: string | null;
  /** periodEnd: end of the time this line pays for, in seconds; null when Stripe does not say. */
  lines: { priceId: string | null; quantity: number | null; amount: number; proration: boolean; periodEnd: number | null }[];
}

/** Why Stripe wrote this invoice, with all of its lines. Throws when unreadable. */
export async function getInvoiceChange(config: StripeConfig, invoiceId: string): Promise<InvoiceChange> {
  const { invoices } = getStripe(config);
  const { billing_reason: reason, subscription } = await invoices.retrieve(invoiceId);
  const lines: InvoiceChange["lines"] = [];
  for await (const l of invoices.listLineItems(invoiceId, { limit: 100 })) {
    lines.push({ priceId: l.price?.id ?? null, quantity: l.quantity, amount: l.amount, proration: l.proration, periodEnd: l.period?.end ?? null });
  }
  return { reason, subscriptionId: typeof subscription === "string" ? subscription : subscription?.id ?? null, lines };
}

/**
 * Set how many seats a Team subscription item has. The difference for the running period is prorated by Stripe's own
 * default; the caller has shown the new number to the person who pays. The signed webhook reports the result.
 */
export async function updateSubscriptionSeats(
  config: StripeConfig,
  subscriptionId: string,
  itemId: string,
  quantity: number,
  more: boolean,
): Promise<void> {
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new Error("Invalid seat quantity");
  await getStripe(config).subscriptions.update(subscriptionId, {
    items: [{ id: itemId, quantity }],
    // More seats are invoiced now and count only once that invoice is paid; fewer are credited on the next one.
    ...(more ? { proration_behavior: "always_invoice", payment_behavior: "pending_if_incomplete" } : {}),
  });
}

export async function cancelSubscription(
  config: StripeConfig,
  subscriptionId: string,
): Promise<Stripe.Subscription> {
  const stripe = getStripe(config);
  return stripe.subscriptions.update(subscriptionId, {
    cancel_at_period_end: true,
  });
}

// ─── USAGE-BASED METERING ───────────────────────────────

/**
 * Report usage to Stripe via usage records on a metered subscription item.
 * Tracks: runs, tool_calls, tokens consumed.
 */
export async function reportUsage(
  config: StripeConfig,
  subscriptionItemId: string,
  quantity: number,
  timestamp?: number,
): Promise<Stripe.UsageRecord> {
  const stripe = getStripe(config);
  return stripe.subscriptionItems.createUsageRecord(subscriptionItemId, {
    quantity,
    timestamp: timestamp ?? Math.floor(Date.now() / 1000),
    action: "increment",
  });
}

/**
 * Get usage summary for a subscription item in the current billing period.
 */
export async function getUsageSummary(
  config: StripeConfig,
  subscriptionItemId: string,
): Promise<{ totalUsage: number }> {
  const stripe = getStripe(config);
  const records = await stripe.subscriptionItems.listUsageRecordSummaries(
    subscriptionItemId,
    { limit: 1 },
  );
  const total = records.data[0]?.total_usage ?? 0;
  return { totalUsage: total };
}

// ─── CUSTOMER PORTAL ────────────────────────────────────

export async function createCustomerPortalSession(
  config: StripeConfig,
  customerId: string,
  returnUrl: string,
): Promise<string> {
  const stripe = getStripe(config);
  const session = await stripe.billingPortal.sessions.create({
    customer: customerId,
    return_url: returnUrl,
  });
  return session.url;
}

// ─── CHECKOUT SESSION ───────────────────────────────────

export async function createCheckoutSession(
  config: StripeConfig,
  customerId: string,
  priceId: string,
  successUrl: string,
  cancelUrl: string,
  seatQuantity = 1,
): Promise<string> {
  const stripe = getStripe(config);
  const quantity = Number.isSafeInteger(seatQuantity) && seatQuantity > 0
    ? seatQuantity
    : 1;
  const session = await stripe.checkout.sessions.create({
    customer: customerId,
    mode: "subscription",
    line_items: [{ price: priceId, quantity }],
    success_url: successUrl,
    cancel_url: cancelUrl,
  });
  return session.url!;
}

// ─── WEBHOOK VERIFICATION ───────────────────────────────

export function constructWebhookEvent(
  config: StripeConfig,
  payload: string | Buffer,
  signature: string,
): Stripe.Event {
  const stripe = getStripe(config);
  return stripe.webhooks.constructEvent(payload, signature, config.webhookSecret);
}
