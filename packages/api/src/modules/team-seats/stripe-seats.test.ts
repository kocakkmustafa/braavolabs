import { describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ STRIPE_PRO_PRICE_ID: "month", STRIPE_PRO_YEARLY_PRICE_ID: "year" }));
vi.mock("../../config/env", () => ({ env }));
vi.mock("./store", () => ({}));
import { isSeatChange } from "./stripe-seats";

const line = (priceId: string | null, quantity: number | null, amount: number, proration = true) => ({ priceId, quantity, amount, proration });
const change = (...lines: ReturnType<typeof line>[]) => isSeatChange({ reason: "subscription_update", lines });

describe("EK4-04: is an invoice only a change of the number of seats?", () => {
  it("yes: other quantity on the same Team price", () => {
    expect(change(line("month", 2, -500), line("month", 4, 1000))).toBe(true);
    expect(change(line("year", 4, 1000), line("year", 2, -500))).toBe(true);
  });
  it.each([
    ["another plan", [line("solo", 1, -500), line("month", 3, 3000)]],
    ["another plan without a credit", [line("month", 3, 3000)]],
    ["another period", [line("month", 3, -500), line("year", 3, 9000, false)]],
    ["another period and number", [line("month", 2, -500), line("year", 3, 9000)]],
    ["a new full period with other seats", [line("month", 2, -500), line("month", 3, 3000, false)]],
    ["the same number", [line("month", 2, -500), line("month", 2, 500)]],
    ["a price that is not Team", [line("solo", 2, -500), line("solo", 4, 1000)]],
    ["something else on the bill", [line("month", 2, -500), line("month", 4, 1000), line(null, 1, 100)]],
    ["an unreadable number", [line("month", null, -500), line("month", 4, 1000)]],
    ["no line", []],
  ])("no: %s", (_name, lines) => { expect(change(...lines)).toBe(false); });
  it("no: another reason, or no Team price set", () => {
    const lines = [line("month", 2, -500), line("month", 4, 1000)];
    expect(isSeatChange({ reason: "subscription_cycle", lines })).toBe(false);
    env.STRIPE_PRO_PRICE_ID = "";
    expect(isSeatChange({ reason: "subscription_update", lines: lines.map(l => ({ ...l, priceId: "" })) })).toBe(false);
  });
});
