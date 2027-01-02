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

async function stub(page: Page, me: Me = { createdAt: "2025-03-04T10:00:00.000Z" }, billingPlan = "INDIVIDUAL") {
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
    if (path === "/billing/usage") return json({ plan: billingPlan, period: { start: new Date().toISOString(), end: new Date(Date.now() + 864e5).toISOString() }, meters: [], live: { runs: 0, toolCalls: 0 } });
    return json(req.method() === "GET" ? [] : {});
  });
}

const NAV_NAMES: Record<string, string> = {
  profile: "Profile", notifications: "Notifications", billing: "Plan & Usage", ai_provider: "AI Provider", integrations: "Integrations",
  governance: "Governance", api: "API & Auth", webhooks: "Webhooks", referral: "Referral",
};
/** A Settings menu item, by role and name (the page's other `nav` and the bell share some names, so scope to the menu that holds "Danger zone"). */
function settingsNav(page: Page, id: string) {
  // The accessible name starts with the icon's ligature text ("personProfile"), so match the visible name at its end.
  const name = NAV_NAMES[id].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return page.locator("nav", { hasText: "Danger zone" }).getByRole("button", { name: new RegExp(`${name}$`) });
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
    await expect.poll(() => page.evaluate(() => window.scrollY), "page has scrolled").toBeGreaterThan(100);
    const menu = page.getByRole("button", { name: "Open menu" });
    const title = page.locator("header").getByText("Settings", { exact: true });
    const [mb, tb] = await Promise.all([menu.boundingBox(), title.boundingBox()]);
    if (!mb || !tb) throw new Error("menu button or header title has no box");
    const box = (b: { x: number; y: number; width: number; height: number }) => ({ l: b.x, r: b.x + b.width, t: b.y, b: b.y + b.height });
    const menuOnTop = await menu.evaluate((el) => { const m = el.getBoundingClientRect(); const hit = document.elementFromPoint(m.left + m.width / 2, m.top + m.height / 2); return hit === el || el.contains(hit); });
    const r = { menu: box(mb), title: box(tb), menuOnTop };
    expect.soft(r.menuOnTop, "the menu button is the top-most element at its centre (the bar does not sit over it)").toBe(true);
    const overlap = r.title.l < r.menu.r && r.title.r > r.menu.l && r.title.t < r.menu.b && r.title.b > r.menu.t;
    expect.soft(overlap, `Settings title overlaps the menu button ${JSON.stringify(r)}`).toBe(false);
    await shot(page, testInfo, "3-390");
  });

  test("6 tapping a section moves keyboard focus to the panel heading, with a visible focus ring", async ({ page }, testInfo) => {
    await stub(page);
    await open(page, "profile");
    for (const id of SECTIONS.slice(1)) {
      await settingsNav(page, id).tap();
      await settle(page);
      await expect.soft.poll(() => page.evaluate(() => {
        const a = document.activeElement as HTMLElement | null;
        return { tag: a?.tagName, inPanel: !!a?.closest('[data-testid="settings-panel"]') };
      }), `${id}: focus lands on a heading inside the panel`).toMatchObject({ tag: "H2", inPanel: true });
    }
    // Keyboard activation: the ring must be drawn (programmatic focus after a key press matches :focus-visible).
    await settingsNav(page, "billing").focus();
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


/** Two boxes share any area. */
const intersects = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

for (const vp of [PHONE, DESKTOP]) {
  test.describe(`W4 ${vp.width}px`, () => {
    test.use({ viewport: vp });
    test(`4 the notification button and Sign out do not intersect (${vp.width})`, async ({ page }, testInfo) => {
      await stub(page);
      await open(page, "profile");
      const [out, bell] = await Promise.all([
        page.locator("header").getByRole("button", { name: /sign out/i }).boundingBox(),
        page.getByRole("button", { name: /^notifications/i, expanded: false }).boundingBox(), // the bell is a disclosure button; the Settings nav item of the same name is not
      ]);
      if (!out || !bell) throw new Error("Sign out or the notification button has no box");
      expect.soft(intersects(out, bell), `bell ${JSON.stringify(bell)} covers Sign out ${JSON.stringify(out)}`).toBe(false);
      await shot(page, testInfo, `4-${vp.width}`);
    });
  });
}

test.describe("W1 phone 390: long counter labels", () => {
  test.use({ viewport: PHONE });
  test("1 long labels wrap at word boundaries, at most two lines, and fit their card", async ({ page }, testInfo) => {
    await stub(page);
    await open(page, "referral");
    const labels = page.getByTestId("referral-stat-label");
    expect.soft(await labels.count()).toBe(2);
    // The labels are translated copy: swap in the longest real-world candidates (tr, de) and measure the real layout.
    await labels.evaluateAll((els, texts) => els.forEach((el, i) => { el.textContent = texts[i]; }), ["Weiterempfehlungen", "Dönüşüm sağlayanlar"]);
    const r = await labels.evaluateAll((els) => els.map((el) => {
      const lineHeight = parseFloat(getComputedStyle(el).lineHeight);
      return { text: el.textContent, lines: Math.round(el.getBoundingClientRect().height / lineHeight), overflow: el.scrollWidth > el.clientWidth + 1 };
    }));
    expect.soft(r.filter((x) => x.lines > 2 || x.overflow), JSON.stringify(r)).toEqual([]);
    expect.soft(await brokenWords(page, '[data-testid="referral-stat-label"]')).toEqual([]);
    await expectNoSidewaysScroll(page, "referral long labels");
    await shot(page, testInfo, "1-390-uzun-etiket");
  });
});

test("referral: two counts of people, and a redeem says in the app's words that the code was accepted", async ({ page }, testInfo) => {
  await stub(page);
  // A server that still sends its own `reward` sentence: the page must not show it.
  await page.route((url) => isApi(url) && url.pathname === "/api/v1/growth/referral/redeem", (route) => route.fulfill({
    status: 200, headers: { "access-control-allow-origin": UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "*" },
    json: { success: true, reward: "5 bonus runs added to your account" },
  }));
  await open(page, "referral");
  await expect(page.getByTestId("referral-stat-label")).toHaveText(["Referred", "Converted"]);
  const panel = page.getByTestId("settings-panel");
  await panel.getByPlaceholder("AICOS-XXXXXXXX").fill("AICOS-E2E");
  await panel.getByRole("button", { name: "Redeem", exact: true }).click();
  await expect(panel.getByText("Code accepted.", { exact: true })).toBeVisible();
  await expect(panel).not.toContainText(/bonus|reward/i);
  await shot(page, testInfo, "referral-accepted");
});

for (const width of [660, 700]) {
  test.describe(`W2 ${width}px`, () => {
    test.use({ viewport: { width, height: 900 } });
    test(`2 the longest provider name stays inside its button (${width})`, async ({ page }, testInfo) => {
      await stub(page);
      await open(page, "ai_provider");
      const r = await page.getByTestId("settings-panel").locator("button[aria-pressed]").evaluateAll((els) => els.flatMap((b) => {
        const label = b.querySelector("span.text-xs")!;
        const bb = b.getBoundingClientRect(), lb = label.getBoundingClientRect();
        const pad = parseFloat(getComputedStyle(b).paddingRight);
        const lines = Math.round(lb.height / parseFloat(getComputedStyle(label).lineHeight));
        const out = lb.right > bb.right - pad + 1 || label.scrollWidth > label.clientWidth + 1 || lines > 2 || !b.getAttribute("title");
        return out ? [{ name: label.textContent, lines, labelRight: lb.right, buttonRight: bb.right, title: b.getAttribute("title") }] : [];
      }));
      expect.soft(r, "names that leave their button, need >2 lines or have no title").toEqual([]);
      await expectNoSidewaysScroll(page, `ai_provider ${width}`);
      await shot(page, testInfo, `2-${width}`);
    });
  });
}

test.describe("r3 locked provider, 660px", () => {
  test.use({ viewport: { width: 660, height: 900 } });
  test("2 'Plan required' on a locked provider is never cut, even next to the longest name", async ({ page }, testInfo) => {
    await stub(page, undefined, "FREE"); // a plan without local providers locks Ollama / LM Studio / Custom
    await open(page, "ai_provider");
    const locked = page.getByTestId("settings-panel").locator("button[aria-pressed][disabled]");
    expect.soft(await locked.count(), "locked providers").toBeGreaterThan(0);
    const r = await locked.evaluateAll((els) => els.map((b) => {
      const tag = b.querySelector('[data-testid="provider-plan-required"]');
      if (!tag) return { name: b.textContent, missing: true };
      const bb = b.getBoundingClientRect(), tb = tag.getBoundingClientRect();
      const pad = parseFloat(getComputedStyle(b).paddingRight);
      let clipped = tag.scrollWidth > tag.clientWidth + 1;
      for (let a: Element | null = tag.parentElement; a && a !== b.parentElement; a = a.parentElement) {
        const cs = getComputedStyle(a);
        if (cs.overflow !== "visible" && (a.scrollHeight > a.clientHeight + 1 || a.scrollWidth > a.clientWidth + 1)) clipped = true; // line-clamp hides what does not fit
      }
      return { name: b.textContent, missing: false, clipped, outside: tb.right > bb.right - pad + 1 || tb.bottom > bb.bottom };
    }));
    expect.soft(r.filter((x) => x.missing || x.clipped || x.outside), JSON.stringify(r)).toEqual([]);
    expect.soft(await locked.filter({ hasText: "Custom OpenAI-compatible provider" }).count(), "the longest name is among the locked ones").toBe(1);
    await expectNoSidewaysScroll(page, "ai_provider locked 660");
    await shot(page, testInfo, "2-660-kilitli");
  });
});
