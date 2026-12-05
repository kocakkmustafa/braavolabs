/** BRA-274 — subscription line: source from the ledger, "Ended" for finished subscriptions, never a guessed date or raw value. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import PlanSummaryCard from "../components/plan/PlanSummaryCard";
import { planLabelView } from "./plan-gate";
import { guardPlanView, planUnavailable, subscriptionLine, subscriptionLineText, SOURCE_NAME, type EntitlementView, type StripeSubscriptionView } from "./subscription-line";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const FUTURE = "2026-12-25T00:00:00.000Z";
const PAST = "2026-11-30T00:00:00.000Z";

const stripe = (over: Partial<StripeSubscriptionView> = {}): StripeSubscriptionView => ({ status: "active", currentPeriodEnd: FUTURE, cancelAtPeriodEnd: false, ...over });
const ent = (over: Partial<EntitlementView> = {}): EntitlementView => ({ effectiveTier: "INDIVIDUAL", provider: "stripe", expiresAt: FUTURE, autoRenew: true, ...over });
const line = (over: Partial<Parameters<typeof subscriptionLine>[0]> = {}) =>
  subscriptionLine({ stripe: null, entitlement: null, planNamed: true, now: NOW, ...over });

describe("subscriptionLine (BRA-274)", () => {
  it("(a) active Stripe subscription: Renews <date> via Stripe", () => {
    expect(line({ stripe: stripe(), entitlement: ent() })).toEqual({ kind: "renews", date: FUTURE, source: "stripe" });
  });
  it("(b) active store subscription: source is the store, not Stripe", () => {
    expect(line({ entitlement: ent({ provider: "apple" }) })).toEqual({ kind: "renews", date: FUTURE, source: "apple" });
    expect(line({ entitlement: ent({ provider: "google" }) })).toEqual({ kind: "renews", date: FUTURE, source: "google" });
    expect(SOURCE_NAME.apple).toBe("App Store");
    expect(SOURCE_NAME.google).toBe("Google Play");
  });
  it("(c) ended Stripe subscription: Ended <date>, never Renews", () => {
    for (const status of ["canceled", "incomplete_expired", "unpaid"]) {
      expect(line({ stripe: stripe({ status, currentPeriodEnd: PAST }), entitlement: ent({ effectiveTier: null, provider: null, expiresAt: null, autoRenew: null }), planNamed: false }), status)
        .toEqual({ kind: "ended", date: PAST, source: "stripe" });
    }
    // the ledger read failed: the Stripe record alone still reports the end
    expect(line({ stripe: stripe({ status: "canceled", currentPeriodEnd: PAST }), planNamed: false })).toEqual({ kind: "ended", date: PAST, source: "stripe" });
  });
  it("cancelled but still running: Ends <date>, never Renews", () => {
    expect(line({ entitlement: ent({ provider: "apple", autoRenew: false }) })).toEqual({ kind: "ends", date: FUTURE, source: "apple" });
    expect(line({ stripe: stripe({ cancelAtPeriodEnd: true }) })).toEqual({ kind: "ends", date: FUTURE, source: "stripe" });
  });
  it("ledger says auto-renew but the live Stripe record is cancelled at period end: Ends, never Renews", () => {
    expect(line({ stripe: stripe({ cancelAtPeriodEnd: true }), entitlement: ent({ autoRenew: true }) })).toEqual({ kind: "ends", date: FUTURE, source: "stripe" });
    // a store subscription is not affected by a Stripe record
    expect(line({ stripe: stripe({ cancelAtPeriodEnd: true }), entitlement: ent({ provider: "apple", autoRenew: true }) })).toEqual({ kind: "renews", date: FUTURE, source: "apple" });
  });
  it("no date known: no line (no guessing)", () => {
    expect(line({ entitlement: ent({ expiresAt: null }) })).toBeNull();
    expect(line({ entitlement: ent({ expiresAt: "not-a-date" }) })).toBeNull();
    expect(line({ stripe: stripe({ currentPeriodEnd: "" }) })).toBeNull();
    // store subscription that ended: the ledger has no date and there is no Stripe record -> nothing
    expect(line({ entitlement: ent({ effectiveTier: null, provider: null, expiresAt: null, autoRenew: null }), planNamed: false })).toBeNull();
  });
  it("never Renews/Cancels for a past date or for a plan that is not a named paid plan", () => {
    expect(line({ entitlement: ent({ expiresAt: PAST }) })).toBeNull();
    expect(line({ stripe: stripe({ currentPeriodEnd: PAST }) })).toBeNull();
    // Stripe record says active but the plan resolved to "No subscription": no contradictory Renews line
    expect(line({ stripe: stripe(), entitlement: ent({ effectiveTier: null, provider: null, expiresAt: null, autoRenew: null }), planNamed: false })).toBeNull();
    expect(line({ stripe: stripe(), planNamed: false })).toBeNull();
  });
  it("an ended record with a date still ahead says nothing", () => {
    expect(line({ stripe: stripe({ status: "canceled", currentPeriodEnd: FUTURE }), planNamed: false })).toBeNull();
  });
  it("unknown provider or status: safe default, the raw value is never exposed", () => {
    expect(line({ entitlement: ent({ provider: "revenuecat" }) })).toEqual({ kind: "renews", date: FUTURE, source: null });
    expect(line({ stripe: stripe({ status: "weird_new_status" }) })).toBeNull();
    expect(line({ stripe: stripe({ status: "paused" }), planNamed: false })).toBeNull();
    expect(JSON.stringify(line({ entitlement: ent({ provider: "revenuecat" }) }))).not.toContain("revenuecat");
  });
  it("renewal flag unknown: only a live Stripe record can decide; otherwise no line", () => {
    expect(line({ stripe: stripe(), entitlement: ent({ autoRenew: null }) })).toEqual({ kind: "renews", date: FUTURE, source: "stripe" });
    expect(line({ entitlement: ent({ provider: "apple", autoRenew: null }) })).toBeNull();
  });
  it("failed reads: nothing claims 'not a subscriber'", () => {
    expect(line({ stripe: null, entitlement: null })).toBeNull();
    expect(line({ stripe: undefined, entitlement: undefined, planNamed: false })).toBeNull();
  });
});

describe("subscriptionLineText + catalogues (BRA-274)", () => {
  const messages = (loc: string) => JSON.parse(readFileSync(join(process.cwd(), "messages", loc + ".json"), "utf8")).app.billing as Record<string, string>;
  const en = messages("en");
  const t = (key: string, values?: Record<string, string>) => {
    const raw = en[key.replace("app.billing.", "")];
    return values ? raw.replace(/\{(\w+)\}/g, (_m, name) => values[name]) : raw;
  };
  it("builds 'Renews <date> · via App Store' / 'Ended <date> · via Stripe' / no source suffix when unknown", () => {
    const fmt = (iso: string) => "D(" + iso.slice(0, 10) + ")";
    expect(subscriptionLineText({ kind: "renews", date: FUTURE, source: "apple" }, t, fmt)).toBe("Renews D(2026-12-25) · via App Store");
    expect(subscriptionLineText({ kind: "ended", date: PAST, source: "stripe" }, t, fmt)).toBe("Ended D(2026-11-30) · via Stripe");
    expect(subscriptionLineText({ kind: "ends", date: FUTURE, source: null }, t, fmt)).toBe("Ends D(2026-12-25)");
  });
  it("the old fixed 'via Stripe' suffix id is gone from the billing page", () => {
    expect(readFileSync(join(process.cwd(), "app/billing/page.tsx"), "utf8")).not.toContain("m2abded1f04d2");
  });
  it("app.billing.ends / ended / viaSource / planUnavailable exist in all 15 catalogues; viaSource keeps {source}; the retired cancels key is gone; no price or legal promise in the new copy", () => {
    const files = readdirSync(join(process.cwd(), "messages")).filter((f) => f.endsWith(".json"));
    expect(files.length).toBe(15);
    for (const file of files) {
      const m = messages(file.replace(".json", ""));
      expect(m.ended?.trim(), file).toBeTruthy();
      expect(m.ends?.trim(), file).toBeTruthy();
      expect(m.planUnavailable?.trim(), file).toBeTruthy();
      expect(m.cancels, file).toBeUndefined();
      for (const key of ["ends", "ended", "planUnavailable"]) expect(m[key], file + " " + key).not.toMatch(/[$€£¥₺]|\d/);
      expect(m.viaSource, file).toContain("{source}");
    }
  });
});

describe("a failed billing read never reads as 'No subscription' (BRA-274)", () => {
  const none = planLabelView(true, "MANUAL_REVIEW");
  const named = planLabelView(true, "INDIVIDUAL");
  const ok = { subscription: true, entitlement: true };
  it("'none' only when both subscription records were read; a failed/late read of either turns it into 'pending'", () => {
    expect(guardPlanView(none, ok)).toEqual({ kind: "none" });
    expect(guardPlanView(none, { subscription: false, entitlement: true })).toEqual({ kind: "pending" });
    expect(guardPlanView(none, { subscription: true, entitlement: false })).toEqual({ kind: "pending" });
    expect(guardPlanView(none, { subscription: false, entitlement: false })).toEqual({ kind: "pending" });
  });
  it("a named (paid) plan and a pending view are never changed by the guard", () => {
    expect(guardPlanView(named, { subscription: false, entitlement: false })).toEqual(named);
    expect(guardPlanView({ kind: "pending" }, ok)).toEqual({ kind: "pending" });
  });
  it("'can't be shown right now' only once loading is over and the plan is still unknown", () => {
    expect(planUnavailable({ kind: "pending" }, false)).toBe(false);
    expect(planUnavailable({ kind: "pending" }, true)).toBe(true);
    expect(planUnavailable(none, true)).toBe(false);
    expect(planUnavailable(named, true)).toBe(false);
  });
  const card = (view: ReturnType<typeof planLabelView>, unavailableText: string | null) => renderToStaticMarkup(
    <PlanSummaryCard view={view} plan="MANUAL_REVIEW" noSubscriptionLabel="No subscription" activeLabel="Active" priceSuffix="/month"
      runsRemainingLabel="runs remaining on" renewalText={null} runsRemaining={0} unavailableText={unavailableText} />,
  );
  it("card with a failed read: shows the unavailable text, not 'No subscription', no ACTIVE, no raw code", () => {
    const html = card(guardPlanView(none, { subscription: true, entitlement: false }), "Plan cannot be shown right now");
    expect(html).toContain("Plan cannot be shown right now");
    expect(html).not.toContain("No subscription");
    expect(html).not.toMatch(/Active|MANUAL_REVIEW|undefined|null|Invalid Date/);
  });
  it("card with both reads fine and no subscription: 'No subscription' and no unavailable text", () => {
    const html = card(guardPlanView(none, ok), null);
    expect(html).toContain("No subscription");
    expect(html).not.toContain("cannot be shown");
  });
});
