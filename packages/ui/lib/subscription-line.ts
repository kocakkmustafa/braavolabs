/**
 * BRA-274 — the subscription line under the plan name ("Renews <date> · via <source>").
 *
 * Two server records feed it (no new endpoint): GET /billing/subscription (Stripe record: status, period end,
 * cancelAtPeriodEnd) and GET /billing/iap/entitlement (the ledger's governing stream: provider stripe|apple|google,
 * expiresAt, autoRenew; effectiveTier null = nothing grants access right now).
 *
 * Rules: a date is only ever shown when a record gives it (no guessing); an unknown provider/status never reaches the
 * screen as a raw value; a failed read hides the line instead of claiming "not a subscriber"; "Renews" is
 * never printed for a date in the past or for an account whose plan is not a named paid plan.
 */
import type { PlanLabelView } from "./plan-gate";

export type SubscriptionSource = "stripe" | "apple" | "google";

export interface StripeSubscriptionView {
  status: string;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
}

export interface EntitlementView {
  effectiveTier: string | null;
  provider: string | null;
  expiresAt: string | null;
  autoRenew: boolean | null;
  /** "in_grace_period": the plan goes on while the payment is tried again. Older servers do not send it. */
  status?: string | null;
  /** The store may still collect a payment, so no second plan is sold. Also set before the store has reported anything. */
  paymentRetry?: string | null;
  /** The store that reported a failed payment of a plan that is off now; absent = none did. */
  paymentFailed?: string | null;
}

export interface SubscriptionLine {
  kind: "renews" | "ends" | "ended";
  /** ISO date taken from a server record. */
  date: string;
  /** null = say nothing about where it was bought. */
  source: SubscriptionSource | null;
}

/** Stripe statuses that still grant access / that mean the subscription is over. Anything else (incomplete, paused, unknown) shows no line. */
const STRIPE_LIVE = new Set(["active", "trialing", "past_due"]);
const STRIPE_ENDED = new Set(["canceled", "incomplete_expired", "unpaid"]);

/** Brand names, not translated. */
export const SOURCE_NAME: Record<SubscriptionSource, string> = { stripe: "Stripe", apple: "App Store", google: "Google Play" };

function knownSource(provider: string | null | undefined): SubscriptionSource | null {
  return provider === "stripe" || provider === "apple" || provider === "google" ? provider : null;
}

function timeOf(iso: string | null | undefined): number | null {
  if (typeof iso !== "string" || iso === "") return null;
  const value = Date.parse(iso);
  return Number.isFinite(value) ? value : null;
}

function endedStripeLine(stripe: StripeSubscriptionView | null | undefined, now: number): SubscriptionLine | null {
  if (!stripe || !STRIPE_ENDED.has(stripe.status)) return null;
  const end = timeOf(stripe.currentPeriodEnd);
  // An ended record whose end is still ahead would read "Ended <future date>": say nothing instead.
  if (end === null || end > now) return null;
  return { kind: "ended", date: stripe.currentPeriodEnd, source: "stripe" };
}

export function subscriptionLine(input: {
  stripe: StripeSubscriptionView | null | undefined;
  /** null/undefined = the entitlement read failed or has not arrived. */
  entitlement: EntitlementView | null | undefined;
  /** true only for a named paid plan (Individual/Team); false for "No subscription" and "unknown". */
  planNamed: boolean;
  /** true only when the plan is KNOWN to be unpaid ("No subscription"); false for a paid plan and for "unknown / cannot be shown". */
  planNone: boolean;
  now?: number;
}): SubscriptionLine | null {
  const now = input.now ?? Date.now();
  const { stripe, entitlement } = input;

  // K3: without the ledger it is unknown WHICH source grants access (a store stream may be the real grant), so neither a source
  // nor a date is written, not even from an ended Stripe record (the plan card cannot be "No subscription" here either: it is guarded).
  if (!entitlement) return null;

  // K1: the line never contradicts the plan card. "Ended" is only for a plan that is NOT paid; a tenant the card shows as
  // Individual/Team (e.g. no ledger row yet, or paying through a store) never reads "Ended" because of an old Stripe record.
  // "Ended" only while the plan is KNOWN to be unpaid: when the card says "—" (unknown) we stay silent.
  if (!entitlement.effectiveTier) return input.planNone ? endedStripeLine(stripe, now) : null;
  if (!input.planNamed) return null;
  const end = timeOf(entitlement.expiresAt);
  if (end === null || end <= now) return null;
  const source = knownSource(entitlement.provider);
  // K3: a Stripe record exists next to a grant whose source we cannot name: it is unclear which one grants, so say nothing.
  if (source === null && stripe) return null;
  // K2: a past-due (grace) Stripe subscription: when it will renew is uncertain, so the date line stays hidden.
  // Likewise a Stripe grant whose own record already reads cancelled/ended (the ledger may lag): never "Renews".
  // Same silence when the Stripe record could not be read (a past-due grace looks exactly like a healthy grant then), and for
  // any status that is not plainly live (paused, incomplete, ended): "when in doubt, say nothing".
  if (source === "stripe" && (!stripe || stripe.status === "past_due" || !STRIPE_LIVE.has(stripe.status))) return null;
  // A live Stripe record that says "cancel at period end" wins over a ledger flag that may lag: never "Renews" for a cancelled one.
  if (entitlement.autoRenew === true) {
    const cancelled = source === "stripe" && stripe && STRIPE_LIVE.has(stripe.status) && stripe.cancelAtPeriodEnd;
    return { kind: cancelled ? "ends" : "renews", date: entitlement.expiresAt!, source };
  }
  if (entitlement.autoRenew === false) return { kind: "ends", date: entitlement.expiresAt!, source };
  // Renewal flag unknown: only a live Stripe record can say it; otherwise no line.
  if (source === "stripe" && stripe && STRIPE_LIVE.has(stripe.status)) {
    return { kind: stripe.cancelAtPeriodEnd ? "ends" : "renews", date: entitlement.expiresAt!, source };
  }
  return null;
}

export interface PaymentNotice {
  /** Where the plan was bought; null = say nothing about it. */
  source: SubscriptionSource | null;
  /** True only when the plan is known to be off now: it comes back with the payment. */
  planOff: boolean;
}

/**
 * The last payment failed and may still go through, as the phone reads the same two records (`readPlanSale`). A plan that
 * is granted now speaks for itself; an unpaid web subscription beside a plan from a store is not its payment.
 */
export function paymentNotice(input: {
  stripe: StripeSubscriptionView | null | undefined;
  entitlement: EntitlementView | null | undefined;
  planNone: boolean;
}): PaymentNotice | null {
  const { stripe, entitlement, planNone } = input;
  const stripeOwes = stripe?.status === "past_due" || stripe?.status === "unpaid";
  if (entitlement?.effectiveTier) {
    const source = knownSource(entitlement.provider);
    return entitlement.status === "in_grace_period" || (source === "stripe" && stripeOwes) ? { source, planOff: false } : null;
  }
  // Without the ledger it is unknown which source grants the plan, so nothing is said about a payment either.
  if (!entitlement) return null;
  if (stripeOwes) return { source: "stripe", planOff: planNone };
  const store = knownSource(entitlement.paymentFailed);
  return store && store !== "stripe" ? { source: store, planOff: planNone } : null;
}

/** "Renews Dec 25, 2026 · via App Store". `t` is next-intl's root translator; the keys live under app.billing. */
export function subscriptionLineText(
  line: SubscriptionLine,
  t: (key: string, values?: Record<string, string>) => string,
  formatDate: (iso: string) => string,
): string {
  const head = `${t(`app.billing.${line.kind}`)} ${formatDate(line.date)}`;
  return line.source ? `${head} ${t("app.billing.viaSource", { source: SOURCE_NAME[line.source] })}` : head;
}

/**
 * Contract: when either billing read (GET /billing/subscription, GET /billing/iap/entitlement) failed or has not arrived,
 * the page must not say "No subscription" (a paying user would be shown an unsubscribed screen) and must not offer the
 * "Subscribe in the app" box. `reads*` is true only for a successful read (a failed read is null).
 */
export function guardPlanView(view: PlanLabelView, reads: { subscription: boolean; entitlement: boolean }): PlanLabelView {
  return view.kind === "none" && !(reads.subscription && reads.entitlement) ? { kind: "pending" } : view;
}

/** The server's outbound rules refused the request to Stripe, so the subscription is not known. */
export function stripeBlocked(error: unknown): boolean {
  return (error as { code?: unknown } | null | undefined)?.code === "STRIPE_EGRESS_DENIED";
}

/** True while the plan cannot be stated: show "can't be shown right now" once loading is over (not while it is still loading). */
export function planUnavailable(view: PlanLabelView, settled: boolean): boolean {
  return settled && view.kind === "pending";
}
