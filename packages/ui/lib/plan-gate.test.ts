import { describe, expect, it } from "vitest";
import { planLabelView, showAppSubscribeBox } from "./plan-gate";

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

describe("planLabelView (BRA-273): the account's plan as a reader sees it", () => {
  it("never exposes the internal code: an unsubscribed account is 'none', not MANUAL_REVIEW/FREE", () => {
    for (const plan of ["MANUAL_REVIEW", "FREE", "BUSINESS", "ENTERPRISE"]) {
      expect(planLabelView(true, plan), plan).toEqual({ kind: "none" });
    }
  });
  it("a subscribed account keeps its readable plan name (legacy Creator/Pro map to Individual/Team)", () => {
    expect(planLabelView(true, "INDIVIDUAL")).toEqual({ kind: "named", name: "Individual" });
    expect(planLabelView(true, "TEAM")).toEqual({ kind: "named", name: "Team" });
    expect(planLabelView(true, "CREATOR")).toEqual({ kind: "named", name: "Individual" });
    expect(planLabelView(true, "PRO")).toEqual({ kind: "named", name: "Team" });
  });
  it("claims nothing while usage has not arrived/failed or the value is absent/unknown: 'pending', never 'no subscription'", () => {
    expect(planLabelView(false, "MANUAL_REVIEW")).toEqual({ kind: "pending" });
    expect(planLabelView(false, undefined)).toEqual({ kind: "pending" });
    for (const plan of ["", null, undefined, 3, "something-new"]) {
      expect(planLabelView(true, plan), String(plan)).toEqual({ kind: "pending" });
    }
  });
  it("agrees with the Subscribe-in-the-app box on every known plan value", () => {
    for (const plan of ["FREE", "MANUAL_REVIEW"]) {
      expect(planLabelView(true, plan).kind).toBe("none");
      expect(showAppSubscribeBox(true, plan)).toBe(true);
    }
    for (const plan of ["INDIVIDUAL", "TEAM", "CREATOR", "PRO"]) {
      expect(planLabelView(true, plan).kind).toBe("named");
      expect(showAppSubscribeBox(true, plan)).toBe(false);
    }
  });
});
