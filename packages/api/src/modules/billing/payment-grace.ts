/**
 * NO_PAYMENT_GRACE, off by default. On: a plan runs exactly as long as it is paid. The time in which the App Store, Google
 * Play or Stripe tries a failed renewal again gives no access; it comes back with the payment. Paid time is never cut.
 *
 * What the provider reports is recorded the same way in both positions (type "grace"), and the switch decides when the
 * ledger is read. So it also holds for a retry that began before, and switching it off brings the access of a running one back.
 */
export const noPaymentGrace = (): boolean => process.env.NO_PAYMENT_GRACE === "true";

/** What was added to a Stripe subscription that owes a payment is not paid yet. */
export const owesStripe = (subscription: { status?: unknown }): boolean => noPaymentGrace() && subscription.status !== "active";

/**
 * Stripe's reasons for an invoice that asks for more than, or something else than, the running period: other seats, another plan,
 * usage, something added by hand. While only such an invoice is unpaid, the period itself stays paid.
 */
const BESIDE_THE_PERIOD: readonly (string | null)[] =
  ["subscription_update", "subscription_threshold", "manual", "automatic_pending_invoice_item_invoice"];
export const asksForThePeriod = (reason: string | null): boolean => !BESIDE_THE_PERIOD.includes(reason);
