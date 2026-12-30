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

/** The statuses in which a subscription takes money or still can: an unpaid or paused one goes on once it is paid or resumed. */
const RUNNING: readonly string[] = ["active", "trialing", "past_due", "incomplete", "unpaid", "paused"];
export const isRunningSubscription = (subscription: Pick<Stripe.Subscription, "status">): boolean => RUNNING.includes(subscription.status);

export type SubscriptionAnswer =
  | { state: "found"; subscription: Stripe.Subscription }
  /** Proven: this customer has no subscription here that takes money. `customerGone`: it is of the test mode, no checkout works with it. */
  | { state: "none"; customerGone?: true }
  /** Stripe does not know the ids we have. That can also mean that our key belongs to another account or mode. */
  | { state: "unknown" }
  /** No answer; asking again can help. */
  | { state: "unread" };

const isMissing = (err: unknown) => (err as { code?: unknown } | null)?.code === "resource_missing";
/** Stripe's own words for an id of its test mode, asked for with a live key: no real money ever ran through it. */
const isTestObject = (err: unknown) =>
  /exists in test mode, but a live mode key was used/i.test(String((err as { message?: unknown } | null)?.message ?? ""));

export interface SubscriptionIds { subscriptionId: string | null; customerId: string | null }

/**
 * What a workspace pays at Stripe, told apart from "we do not know". An id Stripe no longer has is no proof by itself: a
 * wrong key sees nothing of the real subscriptions either. So the customer is asked too: an account that knows the customer
 * and lists nothing that runs is the right one. Throws only when our own outbound rules refuse the request.
 */
export async function askSubscription(
  config: StripeConfig,
  ids: SubscriptionIds,
  options?: Stripe.RequestOptions,
): Promise<SubscriptionAnswer> {
  const stripe = getStripe(config);
  let ended: Stripe.Subscription | null = null;
  let test = false;
  if (ids.subscriptionId) {
    try {
      const subscription = await stripe.subscriptions.retrieve(ids.subscriptionId, {}, options);
      if (isRunningSubscription(subscription) || !ids.customerId) return { state: "found", subscription };
      ended = subscription;
    } catch (err) {
      if (isStripeEgressRefusal(err)) throw err;
      if (!isMissing(err)) return { state: "unread" };
      test = isTestObject(err);
    }
  }
  if (!ids.customerId) return { state: ids.subscriptionId && !test ? "unknown" : "none" };
  try {
    // Stripe leaves the cancelled ones out by itself.
    for await (const subscription of stripe.subscriptions.list({ customer: ids.customerId, limit: 100 }, options)) {
      if (isRunningSubscription(subscription)) return { state: "found", subscription };
    }
    return ended ? { state: "found", subscription: ended } : { state: "none" };
  } catch (err) {
    if (isStripeEgressRefusal(err)) throw err;
    if (!isMissing(err)) return { state: "unread" };
    if (ended) return { state: "found", subscription: ended };
    return isTestObject(err) && (test || !ids.subscriptionId) ? { state: "none", customerGone: true } : { state: "unknown" };
  }
}

/** Each request of an ending answers or fails by then; the caller repeats the whole of it later. */
const ENDING: Stripe.RequestOptions = { timeout: 10_000, maxNetworkRetries: 0 };

/**
 * "ended": proven, nothing runs and no page is open. "pages_open": nothing runs, but a checkout page could not be closed; Stripe
 * closes it by itself 24 hours after it was made. The others mean that something may still run.
 */
export type EndAnswer = "ended" | "pages_open" | "unknown" | "unread" | "refused";
/** From the gravest: one customer that is not proven decides for all. */
const GRAVEST = ["refused", "unread", "unknown", "pages_open", "ended"] as const;

const failure = (err: unknown): "refused" | "unread" => isStripeEgressRefusal(err) ? "refused" : "unread";

/** Runs `end` for each object that is listed, also when one of them fails. An unknown customer has none: that is judged elsewhere. */
async function endEach<T extends { id: string }>(
  list: () => AsyncIterable<T>, end: (id: string) => Promise<unknown>,
): Promise<"refused" | "unread" | null> {
  let failed: "refused" | "unread" | null = null;
  const ids: string[] = [];
  try {
    for await (const { id } of list()) ids.push(id); // All first: ending one changes the list.
  } catch (err) {
    if (!isMissing(err)) failed = failure(err);
  }
  for (const id of ids) {
    try {
      await end(id);
    } catch (err) {
      if (!isMissing(err)) failed = failure(err);
    }
  }
  return failed;
}

async function endCustomer(config: StripeConfig, ids: SubscriptionIds): Promise<EndAnswer> {
  const { checkout, subscriptions } = getStripe(config);
  const { customerId: customer, subscriptionId } = ids;
  // First, or an open page could start a new subscription after the look below.
  const pages = customer && await endEach(
    () => checkout.sessions.list({ customer, status: "open", limit: 100 }, ENDING),
    id => checkout.sessions.expire(id, {}, ENDING));
  const cancel = (id: string) => subscriptions.cancel(id, { invoice_now: false, prorate: false }, ENDING);
  let failed: "refused" | "unread" | null = null;
  if (subscriptionId) {
    failed = await endEach(async function* () {
      const recorded = await subscriptions.retrieve(subscriptionId, {}, ENDING);
      if (isRunningSubscription(recorded)) yield recorded;
    }, cancel);
  }
  if (customer) {
    failed = await endEach(async function* () {
      for await (const s of subscriptions.list({ customer, limit: 100 }, ENDING)) if (isRunningSubscription(s)) yield s;
    }, cancel) ?? failed;
  }
  try {
    const now = await askSubscription(config, ids, ENDING);
    if (now.state === "unknown" || now.state === "unread") return now.state;
    if (now.state === "found" && isRunningSubscription(now.subscription)) return failed ?? "unread";
  } catch (err) {
    return failure(err);
  }
  return pages ? "pages_open" : "ended";
}

/**
 * Ends everything a workspace that is gone still pays, at once: no further invoice, no refund, no credit. Besides the customer on
 * record it looks for others that carry the id of the workspace: two checkouts at the same moment make two, and we record one.
 * Every step is tried, whatever becomes of the others. Safe to repeat, and never throws.
 * Stripe's search can be behind by a minute, at worst an hour: the caller looks once more after that time.
 */
export async function endSubscriptions(config: StripeConfig, ids: SubscriptionIds & { tenantId: string }): Promise<EndAnswer> {
  const { customers } = getStripe(config);
  const answers: EndAnswer[] = [await endCustomer(config, ids)];
  const others: string[] = [];
  try {
    const query = `metadata['tenantId']:'${ids.tenantId.replace(/[\\']/g, "\\$&")}'`;
    for await (const found of customers.search({ query, limit: 100 }, ENDING)) {
      // Compared again here: a customer of another workspace is never touched.
      if (found.metadata?.tenantId === ids.tenantId && found.id !== ids.customerId) others.push(found.id);
    }
  } catch (err) {
    answers.push(failure(err));
  }
  for (const customerId of others) answers.push(await endCustomer(config, { customerId, subscriptionId: null }));
  return GRAVEST.find(state => answers.includes(state))!;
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
