/** BRA-273 — /billing plan card: no internal code, no ACTIVE badge / price / telemetry without a subscription. */
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import PlanSummaryCard from "../components/plan/PlanSummaryCard";
import { planLabelView } from "./plan-gate";

const card = (plan: string, over: Partial<React.ComponentProps<typeof PlanSummaryCard>> = {}) =>
  renderToStaticMarkup(
    <PlanSummaryCard
      view={planLabelView(true, plan)} plan={plan === "CREATOR" ? "INDIVIDUAL" : plan}
      noSubscriptionLabel="No subscription" activeLabel="Active" priceSuffix="/month" runsRemainingLabel="runs remaining on"
      renewalText={null} runsRemaining={0} {...over}
    />,
  );

describe("PlanSummaryCard (BRA-273)", () => {
  it("no subscription: reads 'No subscription'; no MANUAL_REVIEW/FREE, no ACTIVE badge, no price, no '0 runs remaining'", () => {
    for (const plan of ["MANUAL_REVIEW", "FREE", "BUSINESS", "ENTERPRISE"]) {
      const html = card(plan);
      expect(html, plan).toContain("No subscription");
      expect(html, plan).not.toMatch(/MANUAL_REVIEW|FREE|BUSINESS|ENTERPRISE/);
      expect(html, plan).not.toContain("Active");
      expect(html, plan).not.toContain("bv-pill");
      expect(html, plan).not.toContain("$");
      expect(html, plan).not.toContain("runs remaining");
    }
  });
  it("fills its grid column (flex-1) so a subscriber's plan card stays bottom-aligned with the Manage subscription card at >=1024px", () => {
    for (const plan of ["INDIVIDUAL", "TEAM", "MANUAL_REVIEW"]) {
      expect(card(plan), plan).toMatch(/class="[^"]*\bbv-glass\b[^"]*\bflex-1\b/);
    }
  });
  it("Individual: name, ACTIVE badge, price line and run telemetry are unchanged", () => {
    const html = card("INDIVIDUAL", { runsRemaining: null, renewalText: "Renews Jan 1, 2027" });
    expect(html).toContain("Individual");
    expect(html).toContain("Active");
    expect(html).toContain("$19.99");
    expect(html).toContain("/month");
    expect(html).toContain("∞");
    expect(html).toContain("runs remaining on Individual");
    expect(html).toContain("Renews Jan 1, 2027");
  });
  it("legacy Team keeps its name and badge but shows no price line", () => {
    const html = card("TEAM", { runsRemaining: 7 });
    expect(html).toContain("Team");
    expect(html).toContain("Active");
    expect(html).not.toContain("$");
    expect(html).toContain(">7<");
  });
  it("usage not loaded: claims nothing (dash), no badge, no telemetry", () => {
    const html = renderToStaticMarkup(
      <PlanSummaryCard view={planLabelView(false, undefined)} plan="MANUAL_REVIEW" noSubscriptionLabel="No subscription" activeLabel="Active" priceSuffix="/month" runsRemainingLabel="runs remaining on" renewalText={null} runsRemaining={0} />,
    );
    expect(html).toContain("—");
    expect(html).not.toContain("No subscription");
    expect(html).not.toContain("bv-pill");
    expect(html).not.toContain("runs remaining");
  });
});

describe("BRA-273 catalogue keys", () => {
  const dir = join(process.cwd(), "messages");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  it("app.billing.noSubscription and app.billing.unlimited exist, non-empty, in all 15 catalogues; no catalogue string shows the raw code", () => {
    expect(files.length).toBe(15);
    for (const f of files) {
      const billing = JSON.parse(readFileSync(join(dir, f), "utf8")).app.billing;
      for (const key of ["noSubscription", "unlimited"]) {
        expect(typeof billing[key], `${f}:${key}`).toBe("string");
        expect(billing[key].trim().length, `${f}:${key}`).toBeGreaterThan(0);
        expect(billing[key], `${f}:${key}`).not.toMatch(/MANUAL_REVIEW/);
      }
    }
  });
});
