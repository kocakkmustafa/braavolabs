import { afterEach, expect, it, vi } from "vitest";
import { asksForThePeriod, noPaymentGrace } from "../payment-grace";

afterEach(() => { vi.unstubAllEnvs(); });

it("only the word true switches the grace off", () => {
  for (const value of ["", "false", "1", "TRUE"]) { vi.stubEnv("NO_PAYMENT_GRACE", value); expect(noPaymentGrace()).toBe(false); }
  vi.stubEnv("NO_PAYMENT_GRACE", "true");
  expect(noPaymentGrace()).toBe(true);
});

it("an invoice is for the period unless Stripe names a reason beside it", () => {
  for (const reason of ["subscription_cycle", "subscription_create", "subscription", "something_new", null]) expect(asksForThePeriod(reason)).toBe(true);
  for (const reason of ["subscription_update", "subscription_threshold", "manual", "automatic_pending_invoice_item_invoice"]) expect(asksForThePeriod(reason)).toBe(false);
});
