import { test, expect, type Page, type Route } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UI } from "./ports";

/**
 * BRA-273 — /billing plan card vs "Manage subscription" card at desktop width.
 *
 * The plan card used to be the grid's own cell; after the plan-name rework it sits in a wrapper column and must fill it, or a
 * subscriber's card ends 30-50px above its neighbour. Headless Chromium at 1280x900, the API is stubbed in the browser
 * (page.route; no real API, no write). Geometry comes from the real DOM; a screenshot of each state is attached to the report.
 */
test.use({ viewport: { width: 1280, height: 900 }, locale: "en-US", timezoneId: "UTC" });
const PHONE = { width: 390, height: 844 };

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
    if (path === "/growth/referral") return json({ code: "BRAAVO-E2E", stats: { totalReferred: 0, converted: 0, rewardsApplied: 0 }, referrals: [] });
    if (path === "/auth/me") return json({ id: "u1", email: "e2e@example.invalid", name: "E2E", tenantId: "t1" });
    return json(req.method() === "GET" ? [] : {});
  });
}

/** The page staggers its blocks in (transform animation): measure only after every finite animation has ended. */
async function settle(page: Page) {
  // The left nav expands on hover. Playwright parks the pointer at (0,0) = on the nav, which covered the start of the plan name
  // in the CI screenshots (test setup, not product behaviour): move the pointer onto the page body first.
  const vp = page.viewportSize();
  if (vp) await page.mouse.move(vp.width - 4, vp.height - 4);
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
  await shot(page, testInfo, "billing-abonesiz-1280");
});

for (const [locale, label] of [["en", "Pricing"], ["tr", "Fiyatlandırma"], ["ar", "الأسعار"]] as const) {
  test(`no subscription (${locale}): the page says where a plan is bought, links to the pricing page and offers no payment`, async ({ page }, testInfo) => {
    await stub(page, "none");
    await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: UI }]);
    await page.setViewportSize(PHONE);
    const asked: string[] = [];
    page.on("request", (r) => asked.push(new URL(r.url()).pathname));
    await page.goto(`${UI}/billing`);
    const box = page.getByTestId("app-subscribe-box");
    await expect(box).toContainText("App Store");
    await expect(box.getByRole("button")).toHaveCount(0);
    await expect(page.getByText("Stripe")).toHaveCount(0);
    await box.scrollIntoViewIfNeeded();
    await expectNoSidewaysScroll(page, locale);
    await shot(page, testInfo, `billing-where-to-buy-${locale}-390`);
    const price = (await box.textContent())!.match(/\d+[.,]\d\d/)![0];
    await box.getByRole("link", { name: label, exact: true }).click();
    await expect(page).toHaveURL(/\/pricing$/);
    await expect(page.getByTestId("app-subscribe-box")).toContainText(price);
    expect(asked.filter((path) => path.includes("/billing/checkout"))).toEqual([]);
  });
}

/** Attach a screenshot to the report; with E2E_SHOT_DIR set it is also written there under a stable name (for the human review). */
async function shot(page: Page, testInfo: import("@playwright/test").TestInfo, name: string) {
  const body = await page.screenshot();
  await testInfo.attach(name, { body, contentType: "image/png" });
  const dir = process.env.E2E_SHOT_DIR;
  if (dir) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${name}.png`), body); }
}

/** The page itself must not scroll sideways (the document's scrolling element, not just the element under test). */
async function expectNoSidewaysScroll(page: Page, label: string) {
  const over = await page.evaluate(() => (document.scrollingElement?.scrollWidth ?? 0) - window.innerWidth);
  expect(over, `${label}: page does not scroll sideways`).toBeLessThanOrEqual(0);
}

/** The element's text is whole (not clipped by itself or an ancestor), inside the viewport, and nothing is painted over its start. */
async function expectFullyVisible(page: Page, testId: string, text: string) {
  const el = page.getByTestId(testId);
  await expect(el).toHaveText(text);
  await settle(page);
  await el.scrollIntoViewIfNeeded(); // stacked layouts put it below the fold; elementFromPoint only sees the viewport
  const r =await el.evaluate((node) => {
    const b = node.getBoundingClientRect();
    let clipped = node.scrollWidth > node.clientWidth + 1;
    for (let a = node.parentElement; a && a !== document.body; a = a.parentElement) {
      const o = getComputedStyle(a).overflowX;
      if (o !== "visible" && a.getBoundingClientRect().right < b.right - 1) clipped = true;
    }
    const hit = document.elementFromPoint(b.left + 2, b.top + b.height / 2);
    return { left: b.left, right: b.right, vw: window.innerWidth, clipped, covered: !(hit && node.contains(hit)) };
  });
  expect(r.left, `${testId} starts inside the viewport`).toBeGreaterThanOrEqual(0);
  expect(r.right, `${testId} ends inside the viewport (right=${r.right}, width=${r.vw})`).toBeLessThanOrEqual(r.vw);
  expect(r.clipped, `${testId} is not clipped`).toBe(false);
  expect(r.covered, `${testId} start is not covered by another element`).toBe(false);
  await expectNoSidewaysScroll(page, testId);
}

test.describe("phone 390x844", () => {
  test.use({ viewport: PHONE });

  test("no subscription: the plan card says 'No subscription' in full and has no ACTIVE badge", async ({ page }, testInfo) => {
    await stub(page, "none");
    await page.goto(`${UI}/billing`);
    await expectFullyVisible(page, "plan-summary-name", "No subscription");
    const card = page.getByTestId("plan-summary-card");
    await expect(card).not.toContainText(/active/i);
    await expect(card).not.toContainText("MANUAL_REVIEW");
    await shot(page, testInfo, "billing-abonesiz-390");
  });

  test("subscriber: the plan card shows the plan name, ACTIVE and the price", async ({ page }, testInfo) => {
    await stub(page, "individual");
    await page.goto(`${UI}/billing`);
    await expectFullyVisible(page, "plan-summary-name", "Individual");
    const card = page.getByTestId("plan-summary-card");
    await expect(card).toContainText(/active/i);
    await expect(card).toContainText("$19.99");
    await shot(page, testInfo, "billing-abonelik-390");
  });

  test("no subscription: the Settings plan badge reads 'No subscription' in full and the page does not scroll sideways", async ({ page }, testInfo) => {
    await stub(page, "none");
    await page.goto(`${UI}/settings`);
    await expectFullyVisible(page, "settings-plan-badge", "No subscription");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), "no horizontal overflow").toBeLessThanOrEqual(0);
    await shot(page, testInfo, "settings-profil-abonesiz-390");
  });
});

const SECTIONS = ["profile", "notifications", "billing", "ai_provider", "integrations", "governance", "api", "webhooks", "referral", "danger"] as const;

test.describe("Settings on a phone (390x844)", () => {
  test.use({ viewport: PHONE });

  /** The nth button of the section menu (nine sections + the danger zone). */
  const menuButton = (page: Page, n: number) => page.locator("nav button").nth(n);
  const panelTop = (page: Page) => page.getByTestId("settings-panel").evaluate((el) => el.getBoundingClientRect().top);

  test("R1: tapping a section brings its panel into view; the first load does not scroll by itself", async ({ page }) => {
    await stub(page, "individual");
    await page.goto(`${UI}/settings`);
    await expect(page.getByTestId("settings-panel")).toBeVisible();
    await settle(page);
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.scrollY), "no self-scroll on first load").toBe(0);
    // the panel starts below the menu: out of the first screen
    expect(await panelTop(page), "panel starts at the bottom edge, under the whole menu, before the tap").toBeGreaterThan(500);
    await menuButton(page, SECTIONS.indexOf("webhooks")).click();
    await expect.poll(() => panelTop(page), { message: "panel scrolled into the visible area", timeout: 5000 }).toBeLessThan(PHONE.height / 2);
    expect(await panelTop(page)).toBeGreaterThanOrEqual(0);
  });

  test("R1: with reduced motion the jump is instant", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await stub(page, "individual");
    await page.goto(`${UI}/settings`);
    await expect(page.getByTestId("settings-panel")).toBeVisible();
    await menuButton(page, SECTIONS.indexOf("referral")).click();
    // no waiting for a smooth scroll: one frame after the tap the panel is already there
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    expect(await panelTop(page)).toBeLessThan(PHONE.height / 2);
  });

  test("R1: a ?tab= deep link does not scroll the page by itself", async ({ page }) => {
    await stub(page, "individual");
    await page.goto(`${UI}/settings?tab=webhooks`);
    await expect(page.getByTestId("settings-panel")).toBeVisible();
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  });

  test("R2: no section makes the page scroll sideways; one screenshot per section", async ({ page }, testInfo) => {
    await stub(page, "individual");
    await page.goto(`${UI}/settings`);
    await expect(page.getByTestId("settings-panel")).toBeVisible();
    await settle(page);
    const overflowing: string[] = [];
    for (const [n, id] of SECTIONS.entries()) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await menuButton(page, n).click();
      await expect.poll(() => panelTop(page), { message: `${id}: panel in view`, timeout: 5000 }).toBeLessThan(PHONE.height - 150);
      await page.waitForTimeout(300);
      await settle(page);
      const over = await page.evaluate(() => (document.scrollingElement?.scrollWidth ?? 0) - window.innerWidth);
      if (over > 0) overflowing.push(`${id} (+${over}px)`);
      await shot(page, testInfo, id === "profile" ? "settings-profil-390" : `settings-${id}-390`);
    }
    expect(overflowing, "sections whose content pushes the page wider than 390px").toEqual([]);
  });
});

test("settings-profil-1280: the Settings profile at desktop width", async ({ page }, testInfo) => {
  await stub(page, "individual");
  await page.goto(`${UI}/settings`);
  await expect(page.getByTestId("settings-panel")).toBeVisible();
  await settle(page);
  await shot(page, testInfo, "settings-profil-1280");
});
