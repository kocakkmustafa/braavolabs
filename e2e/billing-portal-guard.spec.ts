import { test, expect, type Page, type Route } from "@playwright/test";
import { UI } from "./ports";

/**
 * BRA-326 — "Manage Billing" must never navigate to a missing/unsafe portal address (it used to open `/settings/undefined`
 * when the portal answered without a `url`). Headless Chromium, API stubbed in the browser (page.route; no real API, no write).
 * Both buttons are covered: /billing and Settings → Plan & Usage.
 */
test.use({ locale: "en-US", timezoneId: "UTC" });

const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
const UNAVAILABLE = "Billing portal is unavailable right now. Please try again later.";
const PORTAL_OK = "https://billing.stripe.example/p/session/e2e";

type PortalReply = { status?: number; body: string };

async function stub(page: Page, portal: PortalReply, seen: { portalCalls: number; external: string[] }) {
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript(() => {
    try {
      localStorage.setItem("cookie_consent", "essential-only");
      localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1" }, version: 0 }));
    } catch { /* storage unavailable */ }
  });
  // The portal destination itself is never contacted for real: record the attempt and answer locally.
  await page.route(/^https:\/\/billing\.stripe\.example\//, (route: Route) => { seen.external.push(route.request().url()); return route.fulfill({ status: 200, contentType: "text/html", body: "<title>portal</title>" }); });
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    const json = (data: unknown) => route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(data) });
    if (path === "/billing/portal") { seen.portalCalls++; return route.fulfill({ status: portal.status ?? 200, headers: { ...cors, "content-type": "application/json" }, body: portal.body }); }
    if (path === "/billing/subscription") return json({ plan: "INDIVIDUAL", stripeCustomerId: "cus_e2e", subscription: null });
    if (path === "/billing/usage") return json({ plan: "INDIVIDUAL", period: { start: new Date().toISOString(), end: new Date(Date.now() + 864e5).toISOString() }, meters: [], live: { runs: 0, toolCalls: 0 } });
    if (path === "/users/me") return json({ id: "u1", email: "e2e@example.invalid", name: "E2E", tenant: { id: "t1", name: "E2E Workspace", slug: "e2e", plan: "INDIVIDUAL" }, createdAt: "2025-03-04T10:00:00.000Z" });
    if (path === "/auth/me") return json({ id: "u1", email: "e2e@example.invalid", name: "E2E", tenantId: "t1" });
    return json(req.method() === "GET" ? [] : {});
  });
}

const SURFACES = [
  { name: "/billing", url: `${UI}/billing`, button: (page: Page) => page.getByRole("button", { name: /Manage/i }).first() },
  { name: "Settings → Plan & Usage", url: `${UI}/settings?tab=billing`, button: (page: Page) => page.getByRole("button", { name: /^Manage Billing/ }) },
];

for (const surface of SURFACES) {
  test.describe(surface.name, () => {
    for (const [label, portal] of [
      ["an empty JSON object", { body: "{}" }],
      ["an empty response body", { body: "" }],
      ["a null url", { body: JSON.stringify({ url: null }) }],
      ["a relative url", { body: JSON.stringify({ url: "/settings/undefined" }) }],
      ["an http (not https) url", { body: JSON.stringify({ url: "http://billing.stripe.example/x" }) }],
    ] as Array<[string, PortalReply]>) {
      test(`${label}: address bar does not change and an error is shown`, async ({ page }) => {
        const seen = { portalCalls: 0, external: [] as string[] };
        await stub(page, portal, seen);
        await page.goto(surface.url);
        const before = page.url();
        const button = surface.button(page);
        await expect(button).toBeVisible();
        await button.click();
        const alert = page.getByRole("alert").filter({ hasText: /./ });
        await expect(alert.first()).toBeVisible();
        if (label !== "an empty response body") await expect(alert.first()).toContainText(UNAVAILABLE);
        expect(seen.portalCalls).toBe(1);
        expect(page.url()).toBe(before);
        expect(page.url()).not.toContain("undefined");
        expect(seen.external).toEqual([]);
        // retry stays possible: the button is enabled again and a second press sends a second request
        await expect(button).toBeEnabled();
        await button.click();
        await expect.poll(() => seen.portalCalls).toBe(2);
        expect(page.url()).toBe(before);
      });
    }

    test("a valid https address is opened", async ({ page }) => {
      const seen = { portalCalls: 0, external: [] as string[] };
      await stub(page, { body: JSON.stringify({ url: PORTAL_OK }) }, seen);
      await page.goto(surface.url);
      await surface.button(page).click();
      await expect.poll(() => seen.external).toEqual([PORTAL_OK]);
      expect(seen.portalCalls).toBe(1);
    });
  });
}
