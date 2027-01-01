/** BRA-274 — subscription line: source from the ledger, "Ended" for finished subscriptions, never a guessed date or raw value. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import PlanSummaryCard from "../components/plan/PlanSummaryCard";
import { planLabelView } from "./plan-gate";
import { guardPlanView, paymentNotice, planUnavailable, stripeBlocked, subscriptionLine, subscriptionLineText, SOURCE_NAME, type EntitlementView, type StripeSubscriptionView } from "./subscription-line";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const FUTURE = "2026-12-25T00:00:00.000Z";
const PAST = "2026-11-30T00:00:00.000Z";

const stripe = (over: Partial<StripeSubscriptionView> = {}): StripeSubscriptionView => ({ status: "active", currentPeriodEnd: FUTURE, cancelAtPeriodEnd: false, ...over });
const ent = (over: Partial<EntitlementView> = {}): EntitlementView => ({ effectiveTier: "INDIVIDUAL", provider: "stripe", expiresAt: FUTURE, autoRenew: true, ...over });
const line = (over: Partial<Parameters<typeof subscriptionLine>[0]> = {}) =>
  subscriptionLine({ stripe: null, entitlement: null, planNamed: true, now: NOW, ...over, planNone: over.planNone ?? !(over.planNamed ?? true) });

describe("Stripe refused by the server's outbound rules (ONY-09)", () => {
  it("is told apart from every other failure", () => {
    expect(stripeBlocked({ status: 503, code: "STRIPE_EGRESS_DENIED" })).toBe(true);
    for (const e of [{ status: 503 }, new Error("STRIPE_EGRESS_DENIED"), null, undefined]) expect(stripeBlocked(e)).toBe(false);
  });
});

describe("paymentNotice (N074a)", () => {
  const off = ent({ effectiveTier: null, provider: null, expiresAt: null, autoRenew: null });
  const said = (s: StripeSubscriptionView | null, e: EntitlementView | null, planNone = false) => paymentNotice({ stripe: s, entitlement: e, planNone });
  it("the plan goes on while the payment is tried again: said, without a word about a return", () => {
    for (const source of ["stripe", "apple", "google"] as const) expect(said(null, ent({ provider: source, status: "in_grace_period" }))).toEqual({ source, planOff: false });
    expect(said(stripe({ status: "past_due" }), ent())).toEqual({ source: "stripe", planOff: false });
    expect(said(null, ent({ provider: "revenuecat", status: "in_grace_period" }))).toEqual({ source: null, planOff: false });
  });
  it("the plan is off and comes back with the payment", () => {
    for (const source of ["apple", "google"] as const) expect(said(null, { ...off, paymentFailed: source }, true)).toEqual({ source, planOff: true });
    for (const status of ["past_due", "unpaid"]) expect(said(stripe({ status }), off, true)).toEqual({ source: "stripe", planOff: true });
    // the plan itself cannot be named, or is granted by an older record: no claim that it is off
    expect(said(null, { ...off, paymentFailed: "apple" })).toEqual({ source: "apple", planOff: false });
    expect(said(stripe({ status: "unpaid" }), off)).toEqual({ source: "stripe", planOff: false });
  });
  it("paid, never bought, over, or not known: nothing is said", () => {
    expect(said(stripe(), ent({ status: "active" }))).toBeNull();
    expect(said(null, off, true)).toBeNull();
    // a renewal the store has not reported on: a second sale stays blocked, but no payment failed
    expect(said(null, { ...off, paymentRetry: "apple" }, true)).toBeNull();
    for (const status of ["canceled", "incomplete", "incomplete_expired", "paused", "trialing", "new"]) expect(said(stripe({ status }), off, true)).toBeNull();
    for (const paymentFailed of [null, "stripe", "other"]) expect(said(null, { ...off, paymentFailed }, true)).toBeNull();
    expect(said(stripe({ status: "past_due" }), null)).toBeNull();
    // an unpaid web subscription beside a plan that a store grants
    expect(said(stripe({ status: "past_due" }), ent({ provider: "apple", status: "active" }))).toBeNull();
  });
  it("every language says it in its own words", () => {
    const dir = join(__dirname, "../messages");
    const words = readdirSync(dir).map((file) => JSON.parse(readFileSync(join(dir, file), "utf8")).app.billing);
    expect(words).toHaveLength(15);
    for (const key of ["paymentFailed", "paymentBoughtAt", "paymentReturns", "noActivePlan"]) {
      expect(words.every((w) => typeof w[key] === "string" && w[key] !== ""), key).toBe(true);
      expect(new Set(words.map((w) => w[key])).size, key).toBeGreaterThanOrEqual(14); // the two Spanish files may agree
    }
    expect(words.every((w) => w.paymentBoughtAt.includes("{source}"))).toBe(true);
  });
});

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
    // the ledger read failed: it is unknown which source grants access, so even an ended Stripe record claims nothing (K3)
    expect(line({ stripe: stripe({ status: "canceled", currentPeriodEnd: PAST }), planNamed: false })).toBeNull();
  });
  it("cancelled but still running: Ends <date>, never Renews", () => {
    expect(line({ entitlement: ent({ provider: "apple", autoRenew: false }) })).toEqual({ kind: "ends", date: FUTURE, source: "apple" });
    // with the ledger unread the grant source is unknown: nothing is claimed (K3); with the ledger read it speaks
    expect(line({ stripe: stripe({ cancelAtPeriodEnd: true }) })).toBeNull();
    expect(line({ stripe: stripe({ cancelAtPeriodEnd: true }), entitlement: ent({ autoRenew: null }) })).toEqual({ kind: "ends", date: FUTURE, source: "stripe" });
  });
  it("ledger says auto-renew but the live Stripe record is cancelled at period end: Ends, never Renews", () => {
    expect(line({ stripe: stripe({ cancelAtPeriodEnd: true }), entitlement: ent({ autoRenew: true }) })).toEqual({ kind: "ends", date: FUTURE, source: "stripe" });
    // a store subscription is not affected by a Stripe record
    expect(line({ stripe: stripe({ cancelAtPeriodEnd: true }), entitlement: ent({ provider: "apple", autoRenew: true }) })).toEqual({ kind: "renews", date: FUTURE, source: "apple" });
  });
  // ---- #411 r2 decisions K1-K3 ----
  const ENDED_STRIPE = { status: "canceled", currentPeriodEnd: PAST };
  const NO_TIER: EntitlementView = { effectiveTier: null, provider: null, expiresAt: null, autoRenew: null };
  it("K1a: plan card says paid, the entitlement read FAILED, an old ended Stripe record exists: never 'Ended'", () => {
    for (const status of ["canceled", "unpaid", "incomplete_expired"]) {
      expect(line({ stripe: stripe({ ...ENDED_STRIPE, status }), entitlement: null, planNamed: true }), status).toBeNull();
    }
  });
  it("K1b: plan card says paid (tenant without a ledger row), ledger tier is null, an old ended Stripe record exists: never 'Ended'", () => {
    for (const status of ["canceled", "unpaid", "incomplete_expired"]) {
      expect(line({ stripe: stripe({ ...ENDED_STRIPE, status }), entitlement: NO_TIER, planNamed: true }), status).toBeNull();
    }
  });
  it("K1c: 'Ended' still appears when the plan is NOT paid (no subscription + ended Stripe record)", () => {
    expect(line({ stripe: stripe(ENDED_STRIPE), entitlement: NO_TIER, planNamed: false })).toEqual({ kind: "ended", date: PAST, source: "stripe" });
  });
  it("K2: a past-due (grace) Stripe subscription never says Renews/Ends: the date line is hidden", () => {
    const pastDue = stripe({ status: "past_due" });
    expect(line({ stripe: pastDue, entitlement: ent({ autoRenew: true }) })).toBeNull();
    expect(line({ stripe: pastDue, entitlement: ent({ autoRenew: false }) })).toBeNull();
    expect(line({ stripe: pastDue, entitlement: ent({ autoRenew: null }) })).toBeNull();
    expect(line({ stripe: stripe({ status: "past_due", cancelAtPeriodEnd: true }), entitlement: null })).toBeNull();
    // a healthy Stripe record next to it is unaffected
    expect(line({ stripe: stripe(), entitlement: ent({ autoRenew: true }) })).toEqual({ kind: "renews", date: FUTURE, source: "stripe" });
  });
  it("r3-1 (K2): the Stripe record could not be read, the ledger says Stripe grants + will renew: no Renews, the date part is hidden", () => {
    // a past-due subscription looks exactly like this when the Stripe read drops (ledger grace: future date, auto-renew true)
    expect(line({ stripe: null, entitlement: ent({ provider: "stripe", autoRenew: true }) })).toBeNull();
    expect(line({ stripe: undefined, entitlement: ent({ provider: "stripe", autoRenew: false }) })).toBeNull();
    // a store grant never needs the Stripe record
    expect(line({ stripe: null, entitlement: ent({ provider: "apple", autoRenew: true }) })).toEqual({ kind: "renews", date: FUTURE, source: "apple" });
  });
  it("r3-2a: the plan is unknown / cannot be shown (not known to be unpaid): never 'Ended'", () => {
    const pending = { planNamed: false, planNone: false };
    expect(line({ stripe: stripe({ status: "unpaid", currentPeriodEnd: PAST }), entitlement: NO_TIER, ...pending })).toBeNull();
    expect(line({ stripe: stripe({ status: "canceled", currentPeriodEnd: PAST }), entitlement: NO_TIER, ...pending })).toBeNull();
    // known to be unpaid: Ended still appears
    expect(line({ stripe: stripe({ status: "unpaid", currentPeriodEnd: PAST }), entitlement: NO_TIER, planNamed: false, planNone: true })).toEqual({ kind: "ended", date: PAST, source: "stripe" });
  });
  it("r3-2b: a paused (or incomplete) Stripe record next to a lagging ledger: never Renews", () => {
    for (const status of ["paused", "incomplete"]) {
      expect(line({ stripe: stripe({ status }), entitlement: ent({ provider: "stripe", autoRenew: true }) }), status).toBeNull();
    }
  });
  it("K2/K3 (review): past-due Stripe record and the ledger source is unknown: still no Renews", () => {
    expect(line({ stripe: stripe({ status: "past_due" }), entitlement: ent({ provider: null, autoRenew: true }) })).toBeNull();
    expect(line({ stripe: stripe({ status: "past_due" }), entitlement: ent({ provider: "revenuecat", autoRenew: true }) })).toBeNull();
  });
  it("K3 (review): a Stripe record exists and the ledger source is unknown: neither source nor date", () => {
    expect(line({ stripe: stripe(), entitlement: ent({ provider: "revenuecat", autoRenew: true }) })).toBeNull();
    // without any Stripe record an unknown source still yields the ledger's own date (no source part)
    expect(line({ stripe: null, entitlement: ent({ provider: "revenuecat", autoRenew: true }) })).toEqual({ kind: "renews", date: FUTURE, source: null });
  });
  it("(review) ledger says Stripe grants and auto-renews but the Stripe record is already cancelled/ended: never Renews", () => {
    for (const status of ["canceled", "unpaid", "incomplete_expired"]) {
      expect(line({ stripe: stripe({ status }), entitlement: ent({ provider: "stripe", autoRenew: true }) }), status).toBeNull();
    }
  });
  it("K3a: store and Stripe records both exist: the line shows the source the ledger says GRANTS access", () => {
    expect(line({ stripe: stripe(), entitlement: ent({ provider: "apple", autoRenew: true }) })).toEqual({ kind: "renews", date: FUTURE, source: "apple" });
    // the Stripe cancel flag is not applied to a store-granted entitlement
    expect(line({ stripe: stripe({ cancelAtPeriodEnd: true }), entitlement: ent({ provider: "google", autoRenew: true }) })).toEqual({ kind: "renews", date: FUTURE, source: "google" });
    // and the Stripe record's own date is never used for a store grant
    expect(line({ stripe: stripe({ currentPeriodEnd: "2027-06-01T00:00:00.000Z" }), entitlement: ent({ provider: "apple", expiresAt: FUTURE }) })?.date).toBe(FUTURE);
  });
  it("K3b: which source grants is unknown: neither source nor date is written", () => {
    // ledger unread, live Stripe record present (a store stream could be the real grant)
    expect(line({ stripe: stripe(), entitlement: null, planNamed: true })).toBeNull();
    expect(line({ stripe: stripe({ cancelAtPeriodEnd: true }), entitlement: undefined, planNamed: true })).toBeNull();
    // ledger knows a grant but not its source and not the renewal flag: nothing to say
    expect(line({ stripe: stripe(), entitlement: ent({ provider: "revenuecat", autoRenew: null }) })).toBeNull();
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
      // "Ends" (will end) and "Ended" (has ended) must read differently in every language
      expect(m.ends, file + ": ends differs from ended").not.toBe(m.ended);
      // a label that ends in a colon uses the same colon kind for both (full-width in CJK)
      const colon = (v: string) => (/[：]$/.test(v) ? "full" : /:$/.test(v) ? "ascii" : "none");
      if (/^(ja|zh)/.test(file)) { expect(colon(m.ends), file).not.toBe("ascii"); expect(colon(m.ended), file).not.toBe("ascii"); }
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
