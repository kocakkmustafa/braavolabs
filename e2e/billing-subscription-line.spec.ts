import { test, expect, type Page, type Route } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UI } from "./ports";

/**
 * BRA-274 — the subscription line on /billing and /settings (headless Chromium, API stubbed in the browser; no real API, no write).
 *
 * Stripe record -> "Renews <date> · via Stripe"; store (Apple) entitlement -> "· via App Store"; a finished Stripe subscription ->
 * "Ended <date>" and never "Renews"; cancelled-but-running -> "Ends <date>"; an unknown provider or a Stripe record without a paid
 * plan -> no line and no raw value; a failed read of either record -> "can't be shown right now", never "No subscription".
 * Every negative claim first waits for the page's data to be on screen (the plan name is no longer the "—" placeholder).
 * A screenshot of each state is attached to the report (1280x900 and 390x844).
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
  subscription?: "fail";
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
    if (path === "/billing/subscription") return state.subscription === "fail" ? json({ error: "boom" }, 500) : json(subscription);
    if (path === "/billing/iap/entitlement") return state.entitlement === "fail" ? json({ error: "boom" }, 500) : json(state.entitlement);
    if (path === "/auth/me") return json({ id: "u1", email: "e2e@example.invalid", name: "E2E", tenantId: "t1" });
    return json(req.method() === "GET" ? [] : {});
  });
}

/** The left nav expands under the pointer and can cover the plan name: park the pointer on the page body. */
async function parkPointer(page: Page) {
  const vp = page.viewportSize();
  if (vp) await page.mouse.move(vp.width - 4, vp.height - 4);
}

/** Attach a screenshot to the report; with E2E_SHOT_DIR set it is also written there under a stable name. */
async function shot(page: Page, testInfo: import("@playwright/test").TestInfo, name: string) {
  // the page staggers its blocks in: shoot only after every finite animation has ended
  await page.evaluate(() => Promise.all(document.getAnimations().filter((x) => x.effect?.getComputedTiming().iterations !== Infinity).map((x) => x.finished.catch(() => undefined))));
  const body = await page.screenshot();
  await testInfo.attach(name, { body, contentType: "image/png" });
  const dir = process.env.E2E_SHOT_DIR;
  if (dir) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${name}.png`), body); }
}

/** Whole text on screen: inside the viewport, not clipped, nothing painted over its start, and the page does not scroll sideways. */
async function expectWhole(page: Page, locator: ReturnType<Page["locator"]>, label: string) {
  await locator.scrollIntoViewIfNeeded();
  const r = await locator.evaluate((node) => {
    const b = node.getBoundingClientRect();
    let clipped = node.scrollWidth > node.clientWidth + 1;
    for (let a = node.parentElement; a && a !== document.body; a = a.parentElement) {
      if (getComputedStyle(a).overflowX !== "visible" && a.getBoundingClientRect().right < b.right - 1) clipped = true;
    }
    const hit = document.elementFromPoint(b.left + 2, b.top + b.height / 2);
    return { left: b.left, right: b.right, vw: window.innerWidth, clipped, covered: !(hit && node.contains(hit)), overflow: (document.scrollingElement?.scrollWidth ?? 0) - window.innerWidth };
  });
  expect(r.left, `${label} starts inside the viewport`).toBeGreaterThanOrEqual(0);
  expect(r.right, `${label} ends inside the viewport (right=${r.right}, width=${r.vw})`).toBeLessThanOrEqual(r.vw);
  expect(r.clipped, `${label} is not clipped`).toBe(false);
  expect(r.covered, `${label} start is not covered`).toBe(false);
  expect(r.overflow, `${label}: page does not scroll sideways`).toBeLessThanOrEqual(0);
}

/** The date-bearing line of the plan card on /billing, or null when there is none. */
async function billingLine(page: Page): Promise<string | null> {
  // all three reads must have answered (ok or failed) before any negative claim is read off the page
  const reads = ["/billing/usage", "/billing/subscription", "/billing/iap/entitlement"].map((p) => page.waitForResponse((r) => new URL(r.url()).pathname.endsWith(p)));
  await page.goto(`${UI}/billing`);
  await Promise.all(reads);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const card = page.getByTestId("plan-summary-card");
  await expect(card).toBeVisible();
  // the card renders "—" before the data arrives: a negative assertion must not pass on that placeholder
  await expect(page.getByTestId("plan-summary-name")).not.toHaveText("—");
  await parkPointer(page);
  const line = card.locator("p.bv-mono");
  return (await line.count()) ? ((await line.first().textContent()) ?? "").trim() : null;
}

test("Stripe subscriber: Renews <date> · via Stripe", async ({ page }, testInfo) => {
  await stub(page, { plan: "INDIVIDUAL", stripe: { status: "active", end: future }, entitlement: { effectiveTier: "INDIVIDUAL", provider: "stripe", expiresAt: future, autoRenew: true } });
  expect(await billingLine(page)).toMatch(/^Renews [A-Z][a-z]{2} \d{1,2}, \d{4} · via Stripe$/);
  await shot(page, testInfo, "billing-abonelik-stripe-1280");
});

test("App Store subscriber (no Stripe record): via App Store, never via Stripe", async ({ page }, testInfo) => {
  await stub(page, { plan: "INDIVIDUAL", entitlement: { effectiveTier: "INDIVIDUAL", provider: "apple", expiresAt: future, autoRenew: true } });
  const line = await billingLine(page);
  expect(line).toMatch(/^Renews [A-Z][a-z]{2} \d{1,2}, \d{4} · via App Store$/);
  expect(line).not.toContain("Stripe");
  await shot(page, testInfo, "billing-abonelik-appstore-1280");
});

test("cancelled but still running: Ends <date>, never Renews", async ({ page }) => {
  await stub(page, { plan: "INDIVIDUAL", entitlement: { effectiveTier: "INDIVIDUAL", provider: "google", expiresAt: future, autoRenew: false } });
  expect(await billingLine(page)).toMatch(/^Ends [A-Z][a-z]{2} \d{1,2}, \d{4} · via Google Play$/);
});

test("finished Stripe subscription: Ended <date>, never Renews", async ({ page }, testInfo) => {
  await stub(page, { plan: "MANUAL_REVIEW", stripe: { status: "canceled", end: past }, entitlement: NONE });
  const line = await billingLine(page);
  expect(line).toMatch(/^Ended [A-Z][a-z]{2} \d{1,2}, \d{4} · via Stripe$/);
  expect(line).not.toContain("Renews");
  await shot(page, testInfo, "billing-bitmis-1280");
});

test("K1: plan card says Individual · ACTIVE (no ledger row) and an old ended Stripe record exists: the line never says 'Ended'", async ({ page }, testInfo) => {
  await stub(page, { plan: "INDIVIDUAL", stripe: { status: "unpaid", end: past }, entitlement: NONE });
  expect(await billingLine(page)).toBeNull();
  await expect(page.getByTestId("plan-summary-card")).toContainText(/active/i);
  await expect(page.locator("body")).not.toContainText("Ended");
  await shot(page, testInfo, "billing-abonelik-eski-stripe-kaydi-1280");
});

test("K1: same account, the entitlement read FAILED: still no 'Ended' next to ACTIVE", async ({ page }) => {
  await stub(page, { plan: "INDIVIDUAL", stripe: { status: "incomplete_expired", end: past }, entitlement: "fail" });
  expect(await billingLine(page)).toBeNull();
  await expect(page.getByTestId("plan-summary-card")).toContainText(/active/i);
  await expect(page.locator("body")).not.toContainText("Ended");
});

test("K2: past-due Stripe subscription: ACTIVE, no Renews and no date line", async ({ page }) => {
  await stub(page, { plan: "INDIVIDUAL", stripe: { status: "past_due", end: future }, entitlement: { effectiveTier: "INDIVIDUAL", provider: "stripe", expiresAt: future, autoRenew: true } });
  expect(await billingLine(page)).toBeNull();
  await expect(page.getByTestId("plan-summary-card")).toContainText(/active/i);
  await expect(page.locator("body")).not.toContainText("Renews");
});

test("K3: store entitlement plus a Stripe record: the line names the store that grants access", async ({ page }) => {
  await stub(page, { plan: "INDIVIDUAL", stripe: { status: "active", end: future, cancel: true }, entitlement: { effectiveTier: "INDIVIDUAL", provider: "apple", expiresAt: future, autoRenew: true } });
  const line = await billingLine(page);
  expect(line).toMatch(/^Renews [A-Z][a-z]{2} \d{1,2}, \d{4} · via App Store$/);
  expect(line).not.toContain("Stripe");
});

test("Stripe record but no paid plan (BRA-311): 'No subscription' and no Renews line", async ({ page }, testInfo) => {
  await stub(page, { plan: "MANUAL_REVIEW", stripe: { status: "active", end: future }, entitlement: NONE });
  expect(await billingLine(page)).toBeNull();
  await expect(page.getByTestId("plan-summary-card")).toContainText("No subscription");
  await shot(page, testInfo, "billing-abonesiz-1280");
});

test("failed entitlement read on a paid plan: no store source is invented and nothing says 'not a subscriber'", async ({ page }) => {
  await stub(page, { plan: "INDIVIDUAL", entitlement: "fail" });
  expect(await billingLine(page)).toBeNull();
  await expect(page.getByTestId("plan-summary-card")).not.toContainText("No subscription");
});

for (const failing of ["entitlement", "subscription"] as const) {
  test(`failed ${failing} read: 'can't be shown right now', never 'No subscription', no Subscribe-in-the-app box`, async ({ page }, testInfo) => {
    await stub(page, { plan: "MANUAL_REVIEW", entitlement: failing === "entitlement" ? "fail" : NONE, subscription: failing === "subscription" ? "fail" : undefined });
    await page.goto(`${UI}/billing`);
    await expect(page.getByTestId("plan-unavailable")).toHaveText("Your plan can't be shown right now.");
    await parkPointer(page);
    const card = page.getByTestId("plan-summary-card");
    await expect(card).not.toContainText("No subscription");
    await expect(card).not.toContainText(/active|MANUAL_REVIEW|undefined|Invalid Date/i);
    await expect(page.getByTestId("app-subscribe-box")).toHaveCount(0);
    await shot(page, testInfo, `billing-${failing}-okuma-hatasi-1280`);
  });
}

test("unknown provider: line without a source, the raw value never appears", async ({ page }) => {
  await stub(page, { plan: "INDIVIDUAL", entitlement: { effectiveTier: "INDIVIDUAL", provider: "revenuecat", expiresAt: future, autoRenew: true } });
  const line = await billingLine(page);
  expect(line).toMatch(/^Renews [A-Z][a-z]{2} \d{1,2}, \d{4}$/);
  await expect(page.locator("body")).not.toContainText("revenuecat");
});

test("/settings billing tab shows the same line (Ended for a finished Stripe subscription)", async ({ page }) => {
  await stub(page, { plan: "MANUAL_REVIEW", stripe: { status: "canceled", end: past }, entitlement: NONE });
  await page.goto(`${UI}/settings?tab=billing`);
    // the ?tab=billing deep link opens the tab by itself (no click: a name-based button lookup can hit another control)
  await expect(page.getByText(/^Ended [A-Z][a-z]{2} \d{1,2}, \d{4} · via Stripe$/)).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/Renews/);
});

test("/settings billing tab, failed entitlement read: 'can't be shown right now', never 'No subscription'", async ({ page }) => {
  await stub(page, { plan: "MANUAL_REVIEW", entitlement: "fail" });
  await page.goto(`${UI}/settings?tab=billing`);
    // the ?tab=billing deep link opens the tab by itself (no click: a name-based button lookup can hit another control)
  await expect(page.getByTestId("settings-plan-unavailable")).toHaveText("Your plan can't be shown right now.");
  await expect(page.locator("body")).not.toContainText("No subscription");
  await expect(page.getByTestId("app-subscribe-box")).toHaveCount(0);
});

test.describe("a payment that failed", () => {
  const FAILED = "The last payment did not go through. Check the payment method where the plan was bought.";
  const RETURNS = "No plan is active right now. It comes back once the payment goes through.";
  const notice = (page: Page) => page.getByTestId("billing-payment-failed");

  for (const c of [
    { name: "web", bought: "Stripe", state: { plan: "MANUAL_REVIEW", stripe: { status: "unpaid", end: past }, entitlement: NONE } },
    { name: "App Store", bought: "App Store", state: { plan: "MANUAL_REVIEW", entitlement: { ...NONE, status: "inactive", paymentRetry: "apple", paymentFailed: "apple" } } },
  ] satisfies { name: string; bought: string; state: State }[]) {
    test(`${c.name}: the plan is off and comes back with the payment; not "No subscription", not "Ended", no second plan offered`, async ({ page }, testInfo) => {
      await stub(page, c.state);
      expect(await billingLine(page)).toBeNull();
      await expect(notice(page).getByText(FAILED)).toHaveText(`${FAILED} Bought through ${c.bought}.`);
      await expect(notice(page).getByText(RETURNS)).toBeVisible();
      await expect(page.getByTestId("plan-summary-name")).toHaveText("No active plan");
      await expect(page.locator("main")).not.toContainText(/No subscription|Ended|Renews/);
      await expect(page.getByTestId("app-subscribe-box")).toHaveCount(0);
      for (const width of [1280, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        for (const text of [FAILED, RETURNS]) await expectWhole(page, notice(page).getByText(text), `${text} at ${width}`);
        await shot(page, testInfo, `billing-payment-${c.bought === "Stripe" ? "web" : "store"}-${width}`);
      }
    });
  }

  test("/settings billing tab says the same", async ({ page }) => {
    await stub(page, { plan: "MANUAL_REVIEW", stripe: { status: "unpaid", end: past }, entitlement: { ...NONE, status: "inactive" } });
    await page.goto(`${UI}/settings?tab=billing`);
    await expect(notice(page)).toHaveText(`${FAILED} Bought through Stripe.${RETURNS}`);
    await expect(page.locator("main")).toContainText("No active plan");
    await expect(page.locator("main")).not.toContainText(/No subscription|Ended|Renews/);
    await expect(page.getByTestId("app-subscribe-box")).toHaveCount(0);
  });

  test("the plan goes on while the payment is tried again: said, and nothing about a plan that is off", async ({ page }) => {
    await stub(page, { plan: "INDIVIDUAL", entitlement: { effectiveTier: "INDIVIDUAL", provider: "google", expiresAt: future, autoRenew: true, status: "in_grace_period", gracePeriodExpiresAt: future } });
    expect(await billingLine(page)).toBeNull();
    await expect(notice(page)).toHaveText(`${FAILED} Bought through Google Play.`);
    await expect(page.getByTestId("plan-summary-card")).toContainText(/Individual.*active/i);
  });

  test("paid, and no plan: nothing is said, and only without a plan the app is offered", async ({ page, context }) => {
    await stub(page, { plan: "INDIVIDUAL", entitlement: { effectiveTier: "INDIVIDUAL", provider: "apple", expiresAt: future, autoRenew: true, status: "active", gracePeriodExpiresAt: null } });
    expect(await billingLine(page)).toMatch(/^Renews /);
    await expect(notice(page)).toHaveCount(0);
    await expect(page.getByTestId("app-subscribe-box")).toHaveCount(0);
    const none = await context.newPage();
    await stub(none, { plan: "MANUAL_REVIEW", entitlement: { ...NONE, status: "inactive" } });
    expect(await billingLine(none)).toBeNull();
    await expect(notice(none)).toHaveCount(0);
    await expect(none.getByTestId("plan-summary-name")).toHaveText("No subscription");
    await expect(none.getByTestId("app-subscribe-box")).toBeVisible();
  });
});

test.describe("phone 390x844", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  const cases: Array<{ name: string; file: string; state: State; line: RegExp | null; nameText: string }> = [
    { name: "active (Stripe)", file: "billing-abonelik-390", nameText: "Individual", line: /^Renews [A-Z][a-z]{2} \d{1,2}, \d{4} · via Stripe$/,
      state: { plan: "INDIVIDUAL", stripe: { status: "active", end: future }, entitlement: { effectiveTier: "INDIVIDUAL", provider: "stripe", expiresAt: future, autoRenew: true } } },
    { name: "ended", file: "billing-bitmis-390", nameText: "No subscription", line: /^Ended [A-Z][a-z]{2} \d{1,2}, \d{4} · via Stripe$/,
      state: { plan: "MANUAL_REVIEW", stripe: { status: "canceled", end: past }, entitlement: NONE } },
    { name: "no subscription", file: "billing-abonesiz-390", nameText: "No subscription", line: null,
      state: { plan: "MANUAL_REVIEW", entitlement: NONE } },
  ];
  for (const c of cases) {
    test(`/billing ${c.name}: the plan name and line read in full, the page does not scroll sideways`, async ({ page }, testInfo) => {
      await stub(page, c.state);
      const line = await billingLine(page);
      await expect(page.getByTestId("plan-summary-name")).toHaveText(c.nameText);
      await expectWhole(page, page.getByTestId("plan-summary-name"), "plan name");
      if (c.line) {
        expect(line).toMatch(c.line);
        await expectWhole(page, page.getByTestId("plan-summary-card").locator("p.bv-mono").first(), "subscription line");
      } else {
        expect(line).toBeNull();
      }
      await shot(page, testInfo, c.file);
    });
  }

  test("/settings billing tab, ended: the line reads in full, the page does not scroll sideways", async ({ page }, testInfo) => {
    await stub(page, cases[1].state);
    await page.goto(`${UI}/settings?tab=billing`);
    // the ?tab=billing deep link opens the tab by itself (no click: a name-based button lookup can hit another control)
    const lineEl = page.getByText(/^Ended [A-Z][a-z]{2} \d{1,2}, \d{4} · via Stripe$/);
    await expect(lineEl).toBeVisible();
    await parkPointer(page);
    await expectWhole(page, lineEl, "settings subscription line");
    await shot(page, testInfo, "settings-bitmis-390");
  });
});
