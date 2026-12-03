import { describe, expect, it } from "vitest";
import { showAppSubscribeBox } from "./plan-gate";

describe("showAppSubscribeBox (BRA-006)", () => {
  it("is offered only to a loaded, genuinely unsubscribed tenant", () => {
    expect(showAppSubscribeBox(true, "FREE")).toBe(true);
    expect(showAppSubscribeBox(true, "MANUAL_REVIEW")).toBe(true);
  });

  it("stays hidden while usage is loading or the request failed", () => {
    expect(showAppSubscribeBox(false, undefined)).toBe(false);
    expect(showAppSubscribeBox(false, "FREE")).toBe(false);
    expect(showAppSubscribeBox(false, "MANUAL_REVIEW")).toBe(false);
  });

  it("stays hidden for every subscribed or legacy paid plan, and for unknown values", () => {
    for (const plan of ["INDIVIDUAL", "TEAM", "CREATOR", "PRO", "BUSINESS", "ENTERPRISE", "", null, undefined, 3]) {
      expect(showAppSubscribeBox(true, plan), String(plan)).toBe(false);
    }
  });
});
