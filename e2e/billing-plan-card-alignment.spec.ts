import { test, expect, type Page, type Route } from "@playwright/test";
import { UI } from "./ports";

/**
 * BRA-273 — /billing plan card vs "Manage subscription" card at desktop width.
 *
 * The plan card used to be the grid's own cell; after the plan-name rework it sits in a wrapper column and must fill it, or a
 * subscriber's card ends 30-50px above its neighbour. Headless Chromium at 1280x900, the API is stubbed in the browser
 * (page.route; no real API, no write). Geometry comes from the real DOM; a screenshot of each state is attached to the report.
 */
test.use({ viewport: { width: 1280, height: 900 }, locale: "en-US", timezoneId: "UTC" });

const future = new Date(Date.now() + 20 * 864e5).toISOString();
const period = { start: new Date(Date.now() - 10 * 864e5).toISOString(), end: future };
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");

async function stub(page: Page, state: "individual" | "none") {
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript(() => {
    try {
      localStorage.setItem("cookie_consent", "essential-only");
      localStorage.setItem("braavo-theme", "light");
      localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1", theme: "light" }, version: 0 }));
    } catch { /* storage unavailable */ }
  });
  const plan = state === "individual" ? "INDIVIDUAL" : "MANUAL_REVIEW";
  const subscription = state === "individual"
    ? { plan, stripeCustomerId: null, subscription: { id: "s1", status: "active", currentPeriodEnd: future, cancelAtPeriodEnd: false } }
    : { plan, stripeCustomerId: null, subscription: null };
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    const json = (data: unknown) => route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(data) });
    if (path === "/billing/usage") return json({ plan, period, meters: [], live: { runs: 0, toolCalls: 0 } });
    if (path === "/billing/subscription") return json(subscription);
    if (path === "/auth/me") return json({ id: "u1", email: "e2e@example.invalid", name: "E2E", tenantId: "t1" });
    return json(req.method() === "GET" ? [] : {});
  });
}

/** The page staggers its blocks in (transform animation): measure only after every finite animation has ended. */
async function settle(page: Page) {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
    .map((a) => a.finished.catch(() => undefined))));
}

async function bottoms(page: Page) {
  const plan = page.getByTestId("plan-summary-card");
  const manage = page.getByTestId("manage-subscription-card");
  await expect(plan).toBeVisible();
  await expect(manage).toBeVisible();
  await settle(page);
  const [p, m] = await Promise.all([plan.boundingBox(), manage.boundingBox()]);
  if (!p || !m) throw new Error("card has no box");
  return { planBottom: p.y + p.height, manageBottom: m.y + m.height, planTop: p.y, manageTop: m.y };
}

test("subscriber: the plan card's bottom edge lines up with the Manage subscription card (1280px)", async ({ page }, testInfo) => {
  await stub(page, "individual");
  await page.goto(`${UI}/billing`);
  const b = await bottoms(page);
  expect(Math.abs(b.planTop - b.manageTop), "cards start on the same line").toBeLessThanOrEqual(1);
  expect(Math.abs(b.planBottom - b.manageBottom), `plan card bottom ${b.planBottom} vs manage card bottom ${b.manageBottom}`).toBeLessThanOrEqual(1);
  await testInfo.attach("billing-subscriber-1280x900", { body: await page.screenshot(), contentType: "image/png" });
});

test("no subscription: plan card + Subscribe-in-the-app box share the left column, which ends where the Manage subscription card ends", async ({ page }, testInfo) => {
  await stub(page, "none");
  await page.goto(`${UI}/billing`);
  const b = await bottoms(page);
  await settle(page);
  const box = await page.getByTestId("app-subscribe-box").boundingBox();
  if (!box) throw new Error("subscribe box missing");
  expect(box.y, "the subscribe box sits below the plan card").toBeGreaterThanOrEqual(b.planBottom - 1);
  expect(Math.abs(box.y + box.height - b.manageBottom), "left column and Manage subscription card end together").toBeLessThanOrEqual(1);
  await testInfo.attach("billing-no-subscription-1280x900", { body: await page.screenshot(), contentType: "image/png" });
});
