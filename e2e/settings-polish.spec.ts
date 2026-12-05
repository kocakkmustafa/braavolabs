import { test, expect, type Page, type Route, type TestInfo } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UI } from "./ports";

/**
 * BRA-324 — Settings polish at 390 (phone) and 1280 (desktop). Headless Chromium, API stubbed in the browser (page.route; no real
 * API, no write). Geometry comes from the real DOM. With E2E_SHOT_DIR set, screenshots are written there as `<defect>-<width>.png`.
 */
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 900 };
test.use({ locale: "en-US", timezoneId: "UTC" });

const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
type Me = { createdAt?: string | null };
const SECTIONS = ["profile", "notifications", "billing", "ai_provider", "integrations", "governance", "api", "webhooks", "referral"];

async function stub(page: Page, me: Me = { createdAt: "2025-03-04T10:00:00.000Z" }) {
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript(() => {
    try {
      localStorage.setItem("cookie_consent", "essential-only");
      localStorage.setItem("braavo-theme", "light");
      localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1", theme: "light" }, version: 0 }));
    } catch { /* storage unavailable */ }
  });
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    const json = (data: unknown) => route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(data) });
    if (path === "/growth/referral") return json({ code: "BRAAVO-E2E", stats: { totalReferred: 3, converted: 1, rewardsApplied: 1 }, referrals: [] });
    if (path === "/users/me") return json({ id: "u1", email: "e2e@example.invalid", name: "E2E", tenant: { id: "t1", name: "E2E Workspace", slug: "e2e", plan: "INDIVIDUAL" }, ...me });
    if (path === "/auth/me") return json({ id: "u1", email: "e2e@example.invalid", name: "E2E", tenantId: "t1" });
    if (path === "/billing/usage") return json({ plan: "INDIVIDUAL", period: { start: new Date().toISOString(), end: new Date(Date.now() + 864e5).toISOString() }, meters: [], live: { runs: 0, toolCalls: 0 } });
    return json(req.method() === "GET" ? [] : {});
  });
}

async function open(page: Page, tab: string) {
  await page.goto(`${UI}/settings?tab=${tab}`);
  await expect.soft(page.getByTestId("settings-panel")).toBeVisible();
  await settle(page);
}

async function settle(page: Page) {
  const vp = page.viewportSize();
  if (vp) await page.mouse.move(vp.width - 4, vp.height - 4); // the left nav expands on hover; park the pointer on the page body
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
    .map((a) => a.finished.catch(() => undefined))));
}

async function shot(page: Page, testInfo: TestInfo, name: string) {
  const body = await page.screenshot({ fullPage: true });
  await testInfo.attach(name, { body, contentType: "image/png" });
  const dir = process.env.E2E_SHOT_DIR;
  if (dir) { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, `${name}.png`), body); }
}

async function expectNoSidewaysScroll(page: Page, label: string) {
  const over = await page.evaluate(() => (document.scrollingElement?.scrollWidth ?? 0) - window.innerWidth);
  expect.soft(over, `${label}: page does not scroll sideways`).toBeLessThanOrEqual(0);
}

/** Words of `selector`'s text that are split across two lines (a word that does not fit is broken in the middle). */
async function brokenWords(page: Page, selector: string): Promise<string[]> {
  return page.evaluate((sel) => {
    const out: string[] = [];
    for (const root of Array.from(document.querySelectorAll(sel))) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = n.textContent ?? "";
        for (const m of text.matchAll(/[^\s-]+/g)) { // a break at a space or hyphen is a word boundary
          const r = document.createRange();
          r.setStart(n, m.index!); r.setEnd(n, m.index! + m[0].length);
          const tops = new Set(Array.from(r.getClientRects()).map((c) => Math.round(c.top)));
          if (tops.size > 1) out.push(m[0]);
        }
      }
    }
    return out;
  }, selector);
}

for (const vp of [PHONE, DESKTOP]) {
  test.describe(`${vp.width}px`, () => {
    test.use({ viewport: vp });

    test(`1 Referral: no word is broken in the middle (${vp.width})`, async ({ page }, testInfo) => {
      await stub(page);
      await open(page, "referral");
      await expect.soft(page.getByTestId("settings-panel")).toContainText("Converted");
      expect.soft(await brokenWords(page, '[data-testid="settings-panel"]')).toEqual([]);
      await expectNoSidewaysScroll(page, "referral");
      await shot(page, testInfo, `1-${vp.width}`);
    });

    test(`2 AI Provider: provider names are whole (${vp.width})`, async ({ page }, testInfo) => {
      await stub(page);
      await open(page, "ai_provider");
      const buttons = page.getByTestId("settings-panel").locator("button[aria-pressed]");
      expect.soft(await buttons.count()).toBeGreaterThan(6);
      const clipped = await buttons.evaluateAll((els) => els.flatMap((b) => {
        const label = b.querySelector("span.text-xs") ?? b;
        return label.scrollWidth > label.clientWidth + 1 ? [label.textContent ?? ""] : [];
      }));
      expect.soft(clipped, "provider names that are cut").toEqual([]);
      expect.soft(await brokenWords(page, '[data-testid="settings-panel"] button[aria-pressed]')).toEqual([]);
      await expectNoSidewaysScroll(page, "ai_provider");
      await shot(page, testInfo, `2-${vp.width}`);
    });

    test(`5 Member since: never NaN; hidden without a usable date (${vp.width})`, async ({ page }, testInfo) => {
      for (const bad of [{}, { createdAt: null }, { createdAt: "not-a-date" }, { createdAt: "" }]) {
        await page.unrouteAll({ behavior: "ignoreErrors" });
        await stub(page, bad);
        await open(page, "profile");
        await expect.soft(page.getByTestId("settings-panel")).toContainText("E2E Workspace");
        await expect.soft(page.locator("body")).not.toContainText("NaN");
        await expect.soft(page.locator("body")).not.toContainText("Member since");
        if (Object.keys(bad).length === 0) await shot(page, testInfo, `5-${vp.width}`);
      }
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await stub(page);
      await open(page, "profile");
      await expect.soft(page.getByTestId("settings-panel")).toContainText("Member since 2025");
    });
  });
}

test.describe("phone 390 only", () => {
  test.use({ viewport: PHONE, hasTouch: true });

  test("3 the sticky Settings header does not run under the menu button after scrolling", async ({ page }, testInfo) => {
    await stub(page);
    await open(page, "profile");
    await page.evaluate(() => window.scrollTo(0, 400));
    await page.waitForTimeout(300);
    const r = await page.evaluate(() => {
      const box = (e: Element) => { const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom }; };
      const menuEl = document.querySelector<HTMLElement>('button[aria-label="Open menu"]')!;
      const head = document.querySelector("header")!;
      const title = Array.from(head.querySelectorAll("span")).find((s) => s.textContent?.trim() === "Settings")!;
      const m = menuEl.getBoundingClientRect();
      const hit = document.elementFromPoint(m.left + m.width / 2, m.top + m.height / 2);
      return { menu: box(menuEl), title: box(title), menuOnTop: hit === menuEl || menuEl.contains(hit) };
    });
    expect.soft(r.menuOnTop, "the menu button is the top-most element at its centre (the bar does not sit over it)").toBe(true);
    const overlap = r.title.l < r.menu.r && r.title.r > r.menu.l && r.title.t < r.menu.b && r.title.b > r.menu.t;
    expect.soft(overlap, `Settings title overlaps the menu button ${JSON.stringify(r)}`).toBe(false);
    await shot(page, testInfo, "3-390");
  });

  test("6 tapping a section moves keyboard focus to the panel heading, with a visible focus ring", async ({ page }, testInfo) => {
    await stub(page);
    await open(page, "profile");
    for (const id of SECTIONS.slice(1)) {
      await page.locator("nav button").nth(SECTIONS.indexOf(id)).tap();
      await settle(page);
      await expect.soft.poll(() => page.evaluate(() => {
        const a = document.activeElement as HTMLElement | null;
        return { tag: a?.tagName, inPanel: !!a?.closest('[data-testid="settings-panel"]') };
      }), `${id}: focus lands on a heading inside the panel`).toMatchObject({ tag: "H2", inPanel: true });
    }
    // Keyboard activation: the ring must be drawn (programmatic focus after a key press matches :focus-visible).
    await page.locator("nav button").nth(2).focus();
    await page.keyboard.press("Enter");
    await settle(page);
    const ring = await page.evaluate(() => {
      const a = document.activeElement as HTMLElement;
      const c = getComputedStyle(a);
      return { tag: a.tagName, style: c.outlineStyle, width: parseFloat(c.outlineWidth), match: a.matches(":focus-visible") };
    });
    expect.soft(ring.tag).toBe("H2");
    expect.soft(ring.match).toBe(true);
    expect.soft(ring.style).not.toBe("none");
    expect.soft(ring.width).toBeGreaterThan(0);
    await shot(page, testInfo, "6-390");
  });

  test("no section scrolls sideways", async ({ page }) => {
    await stub(page);
    for (const id of SECTIONS) { await open(page, id); await expectNoSidewaysScroll(page, id); }
  });
});

test.describe("desktop 1280 only", () => {
  test.use({ viewport: DESKTOP });

  test("4 the notification button does not cover Sign out", async ({ page }, testInfo) => {
    await stub(page);
    await open(page, "profile");
    const r = await page.evaluate(() => {
      const box = (e: Element) => { const b = e.getBoundingClientRect(); return { l: b.left, r: b.right, t: b.top, b: b.bottom }; };
      const signOut = Array.from(document.querySelectorAll("header button")).find((b) => /sign out/i.test(b.textContent ?? ""))!;
      const bell = document.querySelector('div[style*="z-index: 100"] button')!;
      return { out: box(signOut), bell: box(bell) };
    });
    const overlap = r.out.l < r.bell.r && r.out.r > r.bell.l && r.out.t < r.bell.b && r.out.b > r.bell.t;
    expect.soft(overlap, `bell covers Sign out ${JSON.stringify(r)}`).toBe(false);
    await shot(page, testInfo, "4-1280");
  });
});

test.describe("desktop 1280 layout of other sections is unchanged (screenshots for before/after comparison)", () => {
  test.use({ viewport: DESKTOP });
  for (const id of ["notifications", "billing", "webhooks"]) {
    test(`1280 ${id}`, async ({ page }, testInfo) => {
      await stub(page);
      await open(page, id);
      await shot(page, testInfo, `masaustu-${id}-1280`);
    });
  }
});
