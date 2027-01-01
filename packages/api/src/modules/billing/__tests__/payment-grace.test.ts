import { afterEach, expect, it, vi } from "vitest";
import { asksForThePeriod, noPaymentGrace, owesStripe, unpaidPeriodEnd } from "../payment-grace";

afterEach(() => { vi.unstubAllEnvs(); });

it("only the word true switches the grace off", () => {
  for (const value of ["", "false", "1", "TRUE"]) { vi.stubEnv("NO_PAYMENT_GRACE", value); expect(noPaymentGrace()).toBe(false); }
  vi.stubEnv("NO_PAYMENT_GRACE", "true");
  expect(noPaymentGrace()).toBe(true);
});

it("a Stripe subscription owes a payment unless it is active, and only with the switch on", () => {
  expect(owesStripe({ status: "past_due" })).toBe(false);
  vi.stubEnv("NO_PAYMENT_GRACE", "true");
  expect(["active", "past_due", "unpaid", undefined].map(status => owesStripe({ status }))).toEqual([false, true, true, true]);
});

it("an invoice is for the period unless Stripe names a reason beside it", () => {
  for (const reason of ["subscription_cycle", "subscription_create", "subscription", "something_new", null]) expect(asksForThePeriod(reason)).toBe(true);
  for (const reason of ["subscription_update", "subscription_threshold", "manual", "automatic_pending_invoice_item_invoice"]) expect(asksForThePeriod(reason)).toBe(false);
});

it("a failed invoice names the unpaid period only when it was written for the period", () => {
  const invoice = (billing_reason: unknown, ...ends: unknown[]) => ({ billing_reason, lines: { data: ends.map(end => ({ period: { end } })) } });
  for (const reason of ["subscription_cycle", "subscription_create"]) expect(unpaidPeriodEnd(invoice(reason, 100, 900, null))).toEqual(new Date(900_000));
  for (const reason of ["subscription_update", "manual", "something_new", null, undefined]) expect(unpaidPeriodEnd(invoice(reason, 900))).toBeNull();
  expect([unpaidPeriodEnd(invoice("subscription_cycle")), unpaidPeriodEnd({ billing_reason: "subscription_cycle" })]).toEqual([null, null]);
});
