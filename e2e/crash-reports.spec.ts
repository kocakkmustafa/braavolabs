import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { UI } from "./ports";

/** The setting for crash reports in the web settings. Every API call is answered in the browser. */
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/");
const copyOf = (locale: string) => JSON.parse(readFileSync(join(process.cwd(), "packages/ui/messages", `${locale}.json`), "utf8")).app.crashReports;

/** `answer`: what the server says to a change, or null when it fails. */
async function open(page: Page, locale: string, stored: { granted: boolean; status?: number }, answer: (granted: boolean) => boolean | null) {
  const changes: unknown[] = [];
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: UI }]);
  await page.addInitScript(() => {
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1" }, version: 0 }));
  });
  await page.route(isApi, async (route) => {
    const request = route.request();
    const headers = {
      "access-control-allow-origin": UI, "access-control-allow-credentials": "true",
      "access-control-allow-headers": "Content-Type, Authorization, X-Requested-With", "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
    };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const path = new URL(request.url()).pathname.replace("/api/v1", "");
    if (path === "/users/me/crash-reports") {
      if (request.method() === "GET") return route.fulfill({ status: stored.status ?? 200, headers, json: { granted: stored.granted } });
      const body = request.postDataJSON();
      changes.push(body);
      const saved = answer(body.granted);
      return route.fulfill(saved === null ? { status: 500, headers, json: { error: "synthetic" } } : { status: 200, headers, json: { granted: saved } });
    }
    if (path === "/users/me") return route.fulfill({ status: 200, headers, json: { id: "u1", email: "e2e@example.invalid", name: "E2E", tenant: { id: "t1", name: "E2E", slug: "e2e", plan: "INDIVIDUAL" }, createdAt: "2025-03-04T10:00:00.000Z" } });
    return route.fulfill({ status: 200, headers, json: request.method() === "GET" ? [] : {} });
  });
  await page.goto(`${UI}/settings?tab=profile`);
  return changes;
}

for (const { locale, width } of [{ locale: "en", width: 1280 }, { locale: "de", width: 320 }, { locale: "ar", width: 390 }, { locale: "tr", width: 390 }]) {
  test(`off until switched on, and off again, in ${locale} at ${width}px, keyboard only`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 800 });
    const copy = copyOf(locale);
    const changes = await open(page, locale, { granted: false }, (granted) => granted);
    const box = page.getByTestId("crash-reports");
    const toggle = box.getByRole("switch", { name: copy.title });
    await expect(toggle).toHaveAttribute("aria-disabled", "false");
    await expect(toggle).not.toBeChecked();
    await expect(toggle).toHaveAccessibleDescription(copy.note);
    await toggle.press("Space");
    await expect(toggle).toBeChecked();
    await expect(toggle).toBeFocused();
    await info.attach(`on-${locale}`, { body: await box.screenshot(), contentType: "image/png" });
    await toggle.press("Enter");
    await expect(toggle).not.toBeChecked();
    expect(changes).toEqual([{ granted: true }, { granted: false }]);
    await expect(box.getByRole("alert")).toHaveCount(0);
    const { scroll, view } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, view: innerWidth }));
    expect(scroll, "no sideways scroll").toBeLessThanOrEqual(view + 1);
  });
}

test("a change that was not saved is said, and the switch shows what the server holds", async ({ page }) => {
  const copy = copyOf("en");
  await open(page, "en", { granted: true }, () => null);
  const box = page.getByTestId("crash-reports");
  const toggle = box.getByRole("switch");
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(box.getByRole("alert")).toHaveText(copy.failed);
  await expect(toggle).toBeChecked();
});

test("while the answer is not known the switch is off and cannot be used", async ({ page }) => {
  const copy = copyOf("en");
  const changes = await open(page, "en", { granted: true, status: 500 }, (granted) => granted);
  const box = page.getByTestId("crash-reports");
  await expect(box.getByRole("alert")).toHaveText(copy.unread);
  await expect(box.getByRole("switch")).not.toBeChecked();
  await box.getByRole("switch").click({ force: true });
  expect(changes).toEqual([]);
});

test("a server that does not know the setting does not show it", async ({ page }) => {
  const asked = page.waitForResponse((response) => response.url().endsWith("/users/me/crash-reports") && response.status() === 404);
  await open(page, "en", { granted: false, status: 404 }, (granted) => granted);
  await asked;
  await expect(page.getByTestId("crash-reports")).toHaveCount(0);
});
