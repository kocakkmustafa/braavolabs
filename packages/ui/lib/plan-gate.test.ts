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

  it("stays hidden for the plan values the billing API sends for a subscribed tenant, and for unknown values", () => {
    // /billing/usage normalizes with normalizePlanForEntitlement: CREATOR → INDIVIDUAL, PRO → TEAM.
    for (const plan of ["INDIVIDUAL", "TEAM", "CREATOR", "PRO", "", null, undefined, 3]) {
      expect(showAppSubscribeBox(true, plan), String(plan)).toBe(false);
    }
  });

  it("shows the box for a legacy BUSINESS/ENTERPRISE tenant, because the server sends it as MANUAL_REVIEW", () => {
    // Accepted by Yönetim: the box only explains how to subscribe in the iOS app; it sells nothing on the web.
    // Raw legacy names never reach the client, so the gate sees MANUAL_REVIEW, not BUSINESS/ENTERPRISE.
    expect(showAppSubscribeBox(true, "MANUAL_REVIEW")).toBe(true);
  });
});
