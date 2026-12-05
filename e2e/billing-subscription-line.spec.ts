import { test, expect, type Page, type Route } from "@playwright/test";
import { UI } from "./ports";

/**
 * BRA-274 — the subscription line on /billing and /settings (headless Chromium, API stubbed in the browser; no real API, no write).
 *
 * Stripe record -> "Renews <date> · via Stripe"; store (Apple) entitlement -> "· via App Store"; a finished Stripe subscription ->
 * "Ended <date>" and never "Renews"; a failed entitlement read, an unknown provider or a Stripe record without a paid plan -> no
 * line and no raw value. A screenshot of each state is attached to the report.
 */
test.use({ viewport: { width: 1280, height: 900 }, locale: "en-US", timezoneId: "UTC" });

const future = new Date(Date.now() + 20 * 864e5).toISOString();
const past = new Date(Date.now() - 5 * 864e5).toISOString();
const period = { start: new Date(Date.now() - 10 * 864e5).toISOString(), end: future };
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
const NONE = { effectiveTier: null, provider: null, expiresAt: null, autoRenew: null };

type State = {
  plan: string;
  stripe?: { status: string; end: string; cancel?: boolean };
  entitlement: Record<string, unknown> | "fail";
};

async function stub(page: Page, state: State) {
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript(() => {
    try {
      localStorage.setItem("cookie_consent", "essential-only");
      localStorage.setItem("braavo-theme", "light");
      localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1", theme: "light" }, version: 0 }));
    } catch { /* storage unavailable */ }
  });
  const subscription = {
    plan: state.plan,
    stripeCustomerId: state.stripe ? "cus_e2e" : null,
    subscription: state.stripe ? { id: "s1", status: state.stripe.status, currentPeriodEnd: state.stripe.end, cancelAtPeriodEnd: !!state.stripe.cancel } : null,
  };
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    const json = (data: unknown, status = 200) => route.fulfill({ status, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(data) });
    if (path === "/billing/usage") return json({ plan: state.plan, period, meters: [], live: { runs: 0, toolCalls: 0 } });
    if (path === "/billing/subscription") return json(subscription);
    if (path === "/billing/iap/entitlement") return state.entitlement === "fail" ? json({ error: "boom" }, 500) : json(state.entitlement);
    if (path === "/auth/me") return json({ id: "u1", email: "e2e@example.invalid", name: "E2E", tenantId: "t1" });
    return json(req.method() === "GET" ? [] : {});
  });
}

/** The date-bearing line of the plan card on /billing, or null when there is none. */
async function billingLine(page: Page): Promise<string | null> {
  await page.goto(`${UI}/billing`);
  const card = page.getByTestId("plan-summary-card");
  await expect(card).toBeVisible();
  const line = card.locator("p.bv-mono");
  return (await line.count()) ? ((await line.first().textContent()) ?? "").trim() : null;
}

test("Stripe subscriber: Renews <date> · via Stripe", async ({ page }, testInfo) => {
  await stub(page, { plan: "INDIVIDUAL", stripe: { status: "active", end: future }, entitlement: { effectiveTier: "INDIVIDUAL", provider: "stripe", expiresAt: future, autoRenew: true } });
  expect(await billingLine(page)).toMatch(/^Renews [A-Z][a-z]{2} \d{1,2}, \d{4} · via Stripe$/);
  await testInfo.attach("billing-stripe", { body: await page.screenshot(), contentType: "image/png" });
});

test("App Store subscriber (no Stripe record): via App Store, never via Stripe", async ({ page }, testInfo) => {
  await stub(page, { plan: "INDIVIDUAL", entitlement: { effectiveTier: "INDIVIDUAL", provider: "apple", expiresAt: future, autoRenew: true } });
  const line = await billingLine(page);
  expect(line).toMatch(/^Renews [A-Z][a-z]{2} \d{1,2}, \d{4} · via App Store$/);
  expect(line).not.toContain("Stripe");
  await testInfo.attach("billing-app-store", { body: await page.screenshot(), contentType: "image/png" });
});

test("auto-renew off: Cancels <date>", async ({ page }) => {
  await stub(page, { plan: "INDIVIDUAL", entitlement: { effectiveTier: "INDIVIDUAL", provider: "google", expiresAt: future, autoRenew: false } });
  expect(await billingLine(page)).toMatch(/^Cancels [A-Z][a-z]{2} \d{1,2}, \d{4} · via Google Play$/);
});

test("finished Stripe subscription: Ended <date>, never Renews", async ({ page }, testInfo) => {
  await stub(page, { plan: "MANUAL_REVIEW", stripe: { status: "canceled", end: past }, entitlement: NONE });
  const line = await billingLine(page);
  expect(line).toMatch(/^Ended [A-Z][a-z]{2} \d{1,2}, \d{4} · via Stripe$/);
  expect(line).not.toContain("Renews");
  await testInfo.attach("billing-ended", { body: await page.screenshot(), contentType: "image/png" });
});

test("Stripe record but no paid plan (BRA-311): 'No subscription' and no Renews line", async ({ page }) => {
  await stub(page, { plan: "MANUAL_REVIEW", stripe: { status: "active", end: future }, entitlement: NONE });
  expect(await billingLine(page)).toBeNull();
  await expect(page.getByTestId("plan-summary-card")).toContainText("No subscription");
});

test("failed entitlement read: no store source is invented and nothing says 'not a subscriber'", async ({ page }) => {
  await stub(page, { plan: "INDIVIDUAL", entitlement: "fail" });
  expect(await billingLine(page)).toBeNull();
  await expect(page.getByTestId("plan-summary-card")).not.toContainText("No subscription");
});

test("unknown provider: line without a source, the raw value never appears", async ({ page }) => {
  await stub(page, { plan: "INDIVIDUAL", entitlement: { effectiveTier: "INDIVIDUAL", provider: "revenuecat", expiresAt: future, autoRenew: true } });
  const line = await billingLine(page);
  expect(line).toMatch(/^Renews [A-Z][a-z]{2} \d{1,2}, \d{4}$/);
  await expect(page.locator("body")).not.toContainText("revenuecat");
});

test("/settings billing tab shows the same line (Ended for a finished Stripe subscription)", async ({ page }) => {
  await stub(page, { plan: "MANUAL_REVIEW", stripe: { status: "canceled", end: past }, entitlement: NONE });
  await page.goto(`${UI}/settings?tab=billing`);
  const billingTab = page.getByRole("button", { name: /billing/i }).first();
  if (await billingTab.count()) await billingTab.click();
  await expect(page.getByText(/^Ended [A-Z][a-z]{2} \d{1,2}, \d{4} · via Stripe$/)).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/Renews/);
});
