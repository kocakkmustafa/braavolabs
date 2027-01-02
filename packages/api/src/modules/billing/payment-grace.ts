/**
 * NO_PAYMENT_GRACE, off by default. On: a plan runs exactly as long as it is paid. The time in which the App Store, Google
 * Play or Stripe tries a failed renewal again gives no access; it comes back with the payment. Paid time is never cut.
 *
 * The switch decides when the ledger is read, and for Stripe also what is written. Apple and Google: a failed renewal is a
 * "grace" row in both positions, so the switch also holds for a retry that began before. Stripe: a "grace" row alone does not say
 * whether the period or only a change within it is unpaid. Off, every unpaid state is such a row. On, Stripe is asked what the
 * invoice is for, and a change leaves an "auto_renew" row at most. In both positions a period that is not paid gets a
 * "period_unpaid" row, and only with that row a Stripe plan ends before the time on record. So after switching on:
 * - a failed renewal whose report (invoice.payment_failed) did not reach this version runs on until the next report, or the end
 *   on record;
 * - seats that were counted while they were unpaid stay counted until Stripe names a smaller number.
 * After switching off a running retry has its access back; a change that failed while it was on reads as paid, not as grace.
 */
export const noPaymentGrace = (): boolean => process.env.NO_PAYMENT_GRACE === "true";

/** What was added to a Stripe subscription that owes a payment is not paid yet. */
export const owesStripe = (subscription: { status?: unknown }): boolean => noPaymentGrace() && subscription.status !== "active";

/** What a failed invoice proves without asking Stripe: the end of the period it was for, or null when it was for something else. */
export function unpaidPeriodEnd(invoice: { billing_reason?: unknown; lines?: { data?: { period?: { end?: unknown } | null }[] } }): Date | null {
  if (invoice.billing_reason !== "subscription_cycle" && invoice.billing_reason !== "subscription_create") return null;
  // Usage and credits on the same invoice are for the time before; the plan itself reaches furthest.
  const ends = (invoice.lines?.data ?? []).map(l => l.period?.end).filter((end): end is number => Number.isSafeInteger(end));
  return ends.length ? new Date(Math.max(...ends) * 1000) : null;
}

/**
 * Stripe's reasons for an invoice that asks for more than, or something else than, the running period: other seats, another plan,
 * usage, something added by hand. While only such an invoice is unpaid, the period itself stays paid.
 */
const BESIDE_THE_PERIOD: readonly (string | null)[] =
  ["subscription_update", "subscription_threshold", "manual", "automatic_pending_invoice_item_invoice"];
export const asksForThePeriod = (reason: string | null): boolean => !BESIDE_THE_PERIOD.includes(reason);
