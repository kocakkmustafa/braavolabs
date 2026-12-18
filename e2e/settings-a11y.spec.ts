import { test, expect, type Page, type Route } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UI } from "./ports";

/**
 * BRA-332 — Settings page accessibility + the measurement gaps left by BRA-324. Headless Chromium, API stubbed in the browser
 * (page.route; no real API). Selectors use roles and test ids, never the English visible text; expected names come from the
 * message catalogue of the locale under test (en and de run the same specs).
 */
const PHONE = { width: 390, height: 844 };
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
const messages = (file: string) => JSON.parse(readFileSync(join(process.cwd(), "packages/ui/messages", `${file}.json`), "utf8"));

const LOCALES = [{ tag: "en-US", file: "en" }, { tag: "de-DE", file: "de" }];
// order = the order of the menu on the page; "danger" lives in the uiCopy namespace
const NAV_KEYS = ["navProfile", "navNotifications", "navBilling", "navAi", "navIntegrations", "navGovernance", "navSecurity", "navApi", "navWebhooks", "navReferral"];
const SECTION_COUNT = NAV_KEYS.length + 1;

async function stub(page: Page, plan = "INDIVIDUAL", onExport?: () => Promise<{ status: number; data: unknown }>) {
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
    if (onExport && (path === "/users/me/export" || path === "/users/me/export/page")) {
      const { status, data } = await onExport();
      return route.fulfill({ status, headers: cors, json: data });
    }
    const json = (data: unknown) => route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(data) });
    if (path === "/growth/referral") return json({ code: "BRAAVO-E2E", stats: { totalReferred: 3, converted: 1, rewardsApplied: 1 }, referrals: [] });
    if (path === "/users/me") return json({ id: "u1", email: "e2e@example.invalid", name: "E2E", tenant: { id: "t1", name: "E2E Workspace", slug: "e2e", plan }, createdAt: "2025-03-04T10:00:00.000Z" });
    if (path === "/auth/me") return json({ id: "u1", email: "e2e@example.invalid", name: "E2E", tenantId: "t1" });
    if (path === "/billing/usage") return json({ plan, period: { start: new Date().toISOString(), end: new Date(Date.now() + 864e5).toISOString() }, meters: [], live: { runs: 0, toolCalls: 0 } });
    return json(req.method() === "GET" ? [] : {});
  });
}
async function open(page: Page, tab: string) {
  await page.goto(`${UI}/settings?tab=${tab}`);
  await expect(page.getByTestId("settings-panel")).toBeVisible();
}
const navButtons = (page: Page) => page.getByTestId("settings-nav").getByRole("button");

/** Accessible name and description of the n-th element matching `selector`, as the browser's accessibility tree computes them. */
async function ax(page: Page, selector: string, index: number): Promise<{ name: string; description: string }> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { result } = await cdp.send("Runtime.evaluate", { expression: `document.querySelectorAll(${JSON.stringify(selector)})[${index}]` });
    const { nodes } = await cdp.send("Accessibility.queryAXTree", { objectId: result.objectId });
    const node = nodes.find((n: any) => !n.ignored && n.role?.value === "button") ?? nodes[0];
    return { name: node?.name?.value ?? "", description: node?.description?.value ?? "" };
  } finally { await cdp.detach(); }
}

for (const loc of LOCALES) {
  test.describe(`BRA-332 ${loc.file} @390`, () => {
    test.use({ viewport: PHONE, locale: loc.tag, timezoneId: "UTC" });
    const m = messages(loc.file);

    test("BRA-070 export keeps keyboard focus and announces progress, retry and completion", async ({ page }) => {
      const copy = m.app.settings;
      let resume!: () => void;
      const paused = new Promise<void>(resolve => { resume = resolve; });
      let calls = 0;
      await stub(page, "INDIVIDUAL", async () => {
        const attempt = ++calls;
        if (attempt === 1) await paused;
        if (attempt === 2) return { status: 429, data: { error: "temporary" } };
        const first = attempt === 1;
        return { status: 200, data: {
          profile: { id: "u1" }, tenant: { id: "t1" }, exportedAt: "2026-01-01T00:00:00Z",
          companyMemberships: [], approvalDecisions: [], ownedRuns: [], devices: [], activity: [{ action: "test" }],
          notificationPreferences: null, skillPublisher: null, subscription: { storeSubscriptions: [] },
          exportLimits: { page: first ? 1 : 2, perList: 1000, truncatedLists: first ? ["activity"] : [], nextCursor: first ? "synthetic" : null },
        } };
      });
      await open(page, "profile");
      const button = page.getByRole("button", { name: copy.exportMyData, exact: true });
      const next = page.getByRole("button", { name: copy.exportNext.replace("{page}", "2"), exact: true });
      await button.focus();
      await page.keyboard.press("Enter");
      try {
        await expect.poll(() => calls).toBe(1);
        await expect(button).toBeFocused();
        await expect(button).toBeDisabled();
        await expect(button).toHaveAttribute("aria-busy", "true");
        await expect(button).toHaveAccessibleDescription(copy.exportMyDataHint + " " + copy.exportPreparing.replace("{page}", "1"));
        await page.keyboard.press("Space");
      } finally { resume(); }
      await expect(next).toBeFocused();
      expect(calls).toBe(1);
      const status = page.getByTestId("settings-panel").getByRole("status").filter({ hasText: /./ });
      await expect(status).toHaveText(copy.exportMore.replace("{page}", "1"));
      await page.keyboard.press("Space");
      await expect(status).toHaveText(copy.exportFailedToast);
      await expect(next).toBeFocused();
      await expect(next).toBeEnabled();
      await page.keyboard.press("Enter");
      await expect(status).toHaveText(copy.exportComplete);
      await expect(button).toBeFocused();
      expect(calls).toBe(3);
    });

    test("S1 Sign out is at least 44x44 CSS px", async ({ page }) => {
      await stub(page);
      await open(page, "profile");
      const box = await page.getByTestId("settings-sign-out").boundingBox();
      if (!box) throw new Error("Sign out has no box");
      expect.soft(box.width, `width ${box.width}`).toBeGreaterThanOrEqual(44);
      expect.soft(box.height, `height ${box.height}`).toBeGreaterThanOrEqual(44);
    });

    test("S2 exactly one menu item is marked current (aria-current=page) and it is the active section", async ({ page }) => {
      await stub(page);
      await open(page, "profile");
      const buttons = navButtons(page);
      await expect(buttons).toHaveCount(SECTION_COUNT);
      for (let i = 0; i < SECTION_COUNT; i++) {
        await buttons.nth(i).click();
        await expect(page.getByTestId("settings-nav").locator('[aria-current="page"]'), `after item ${i}`).toHaveCount(1);
        await expect(buttons.nth(i)).toHaveAttribute("aria-current", "page");
      }
    });

    test("S3 menu and Sign out names are their text only (icons are hidden from screen readers)", async ({ page }) => {
      await stub(page);
      await open(page, "profile");
      const nav = page.getByTestId("settings-nav");
      for (const key of NAV_KEYS) await expect(nav.getByRole("button", { name: m.app.settings[key], exact: true }), key).toHaveCount(1);
      await expect(nav.getByRole("button", { name: m.uiCopy.m2255caa19025, exact: true }), "danger zone").toHaveCount(1);
      await expect(page.getByTestId("settings-sign-out")).toHaveAccessibleName(m.app.settings.signOut);
    });

    test("S4 disabled Test Connection reads as disabled but legible: disabled attribute kept, opacity >= the repo's disabled style (0.5)", async ({ page }) => {
      await stub(page);
      await open(page, "ai_provider");
      const button = page.getByTestId("ai-test-connection");
      await expect(button).toBeDisabled();
      expect(await button.getAttribute("aria-disabled")).toBeNull();
      const opacity = await button.evaluate((el) => parseFloat(getComputedStyle(el).opacity));
      expect(opacity).toBeGreaterThanOrEqual(0.5);
      expect(opacity).toBeLessThan(1);
    });

    test("S5 'Plan required' is read once per locked provider (name + description together)", async ({ page }) => {
      await stub(page, "FREE");
      await open(page, "ai_provider");
      const sel = '[data-testid="settings-panel"] button[aria-pressed][disabled]';
      const count = await page.locator(sel).count();
      expect(count, "locked providers").toBeGreaterThan(0);
      for (let i = 0; i < count; i++) {
        const { name, description } = await ax(page, sel, i);
        const all = `${name} || ${description}`;
        expect(all.split(m.app.settings.planRequired).length - 1, all).toBe(1);
      }
      // the visible text is unchanged: the note is still on screen for every locked provider
      await expect(page.getByTestId("provider-plan-required")).toHaveCount(count);
      await expect(page.getByTestId("provider-plan-required").first()).toHaveText(m.app.settings.planRequired);
    });

    test("S6 locked provider row: no sideways overflow at 390; names stay within two lines and inside their button", async ({ page }) => {
      await stub(page, "FREE");
      await open(page, "ai_provider");
      const r = await page.getByTestId("settings-panel").locator("button[aria-pressed]").evaluateAll((els) => els.map((b) => {
        const label = b.querySelector("span.text-xs .line-clamp-2") as HTMLElement;
        const lines = Math.round(label.getBoundingClientRect().height / parseFloat(getComputedStyle(label).lineHeight));
        const bb = b.getBoundingClientRect(), lb = label.getBoundingClientRect();
        return { name: label.textContent, lines, overflowX: b.scrollWidth > b.clientWidth + 1, outside: lb.right > bb.right + 1 };
      }));
      expect(r.length).toBeGreaterThan(6);
      expect(r.filter((x) => x.lines > 2 || x.overflowX || x.outside), JSON.stringify(r)).toEqual([]);
      const over = await page.evaluate(() => { const e = document.scrollingElement!; return { scrollWidth: e.scrollWidth, clientWidth: e.clientWidth }; });
      expect(over.scrollWidth).toBeLessThanOrEqual(over.clientWidth);
      const locked = page.getByTestId("settings-panel").locator("button[aria-pressed][disabled]");
      const sizes = await locked.evaluateAll((els) => els.map((b) => ({ scrollWidth: b.scrollWidth, clientWidth: b.clientWidth })));
      expect(sizes.length).toBeGreaterThan(0);
      for (const s of sizes) expect(s.scrollWidth).toBeLessThanOrEqual(s.clientWidth);
    });
  });
}
