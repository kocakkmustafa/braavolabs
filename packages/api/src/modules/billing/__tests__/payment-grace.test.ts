import { afterEach, expect, it, vi } from "vitest";
import { asksForThePeriod, noPaymentGrace, owesStripe } from "../payment-grace";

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
