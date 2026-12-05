import { test, expect, type Locator, type Page } from "@playwright/test";
import { UI } from "./ports";

/**
 * BRA-272 — the cookie banner must not hide the first screen on a phone.
 *
 * 390x844, no stored choice: the home hero buttons stay above the banner without scrolling, the banner is compact,
 * and on /pricing the price card and its CTA can be scrolled clear of the banner (the page keeps the banner's height
 * as bottom space, so the last content is reachable). Headless Chromium; every check is geometry from the real DOM.
 * A screenshot of each state is attached (CI uploads it with the playwright-report artifact).
 */
test.use({ viewport: { width: 390, height: 844 }, locale: "en-US" });

async function openFresh(page: Page, path: string): Promise<Locator> {
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.goto(`${UI}${path}`);
  const banner = page.getByRole("dialog", { name: /cookies/i });
  await expect(banner).toBeVisible();
  // let the banner's own layout (compact rules, published height) settle
  await page.waitForTimeout(300);
  return banner;
}

async function box(locator: Locator) {
  const b = await locator.boundingBox();
  if (!b) throw new Error("element has no box");
  return b;
}

/** True when the element at the centre of `target` is `target` itself (or inside it): nothing sits on top of it. */
async function uncovered(page: Page, target: Locator): Promise<boolean> {
  return target.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && (hit === el || el.contains(hit));
  });
}

test("home: both hero buttons are fully visible above the banner on first load, banner is compact", async ({ page }, testInfo) => {
  const banner = await openFresh(page, "/");
  const bannerBox = await box(banner);
  expect(bannerBox.height, "compact banner: at most a quarter of a 844px phone screen").toBeLessThanOrEqual(844 * 0.25);

  const launch = page.getByRole("link", { name: /launch app/i }).first();
  const docs = page.getByRole("link", { name: /read docs/i }).first();
  for (const [name, link] of [["Launch app", launch], ["Read docs", docs]] as const) {
    const b = await box(link);
    expect(b.y, `${name} starts inside the screen`).toBeGreaterThanOrEqual(0);
    expect(b.y + b.height, `${name} ends above the banner (banner top ${bannerBox.y})`).toBeLessThanOrEqual(bannerBox.y + 0.5);
    expect(await uncovered(page, link), `${name} is not covered`).toBe(true);
  }
  await testInfo.attach("home-390x844", { body: await page.screenshot(), contentType: "image/png" });
});

test("pricing: the price card and its CTA can be scrolled clear of the banner; the page end is reachable", async ({ page }, testInfo) => {
  const banner = await openFresh(page, "/pricing");
  await testInfo.attach("pricing-first-screen-390x844", { body: await page.screenshot(), contentType: "image/png" });

  const bannerTop = (await box(banner)).y;
  const card = page.getByTestId("app-subscribe-box");
  const cta = page.getByTestId("app-subscribe-cta");
  await expect(card).toBeVisible();
  await expect(cta).toBeVisible();

  for (const [name, target] of [["price card", card], ["CTA", cta]] as const) {
    // scroll so the target's bottom edge sits just above the banner (clamped to the page end), as a user would
    await target.evaluate((el, top) => {
      const r = el.getBoundingClientRect();
      const wanted = window.scrollY + r.bottom - top + 8;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      window.scrollTo({ top: Math.max(0, Math.min(max, wanted)), behavior: "instant" }); // the site uses smooth scrolling: jump, do not animate
    }, bannerTop);
    await page.waitForTimeout(150);
    const b = await box(target);
    expect(b.y + b.height, `${name} can be brought fully above the banner`).toBeLessThanOrEqual(bannerTop + 0.5);
    expect(await uncovered(page, target), `${name} is not covered once scrolled`).toBe(true);
  }
  await testInfo.attach("pricing-scrolled-390x844", { body: await page.screenshot(), contentType: "image/png" });

  // the very end of the page (footer) sits above the banner: the page keeps the banner's height as bottom space
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));
  await page.waitForTimeout(150);
  const footerLink = page.locator("footer a").last();
  if (await footerLink.count()) {
    const b = await box(footerLink);
    expect(b.y + b.height, "last footer link is above the banner at the page end").toBeLessThanOrEqual(bannerTop + 0.5);
  }
  await testInfo.attach("pricing-page-end-390x844", { body: await page.screenshot(), contentType: "image/png" });
});
