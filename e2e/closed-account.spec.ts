import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, type Download, type Page, type TestInfo } from "@playwright/test";
import { UI } from "./ports";

/**
 * "18 and over", and the account that support closed. Every API call is answered in the browser: no account exists.
 */
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && url.hostname !== "operator.example";
const auth = (locale: string) => JSON.parse(readFileSync(join(process.cwd(), "packages/ui/messages", `${locale}.json`), "utf8")).auth;
const claims = Buffer.from(JSON.stringify({ userId: "user", tenantId: "tenant", exp: 4_000_000_000 })).toString("base64url");
const PASS = `synthetic.${claims}.pass`;
const LIVE = `synthetic.${claims}.live`;
const REFUSAL = { status: 403, body: { error: "server sentence", code: "ACCOUNT_CLOSED", details: { closedAccountToken: PASS } } };
const EXPORT = {
  exportedAt: "2026-01-01T00:00:00Z", profile: { id: "user" }, tenant: { id: "tenant" },
  companyMemberships: [], approvalDecisions: [], ownedRuns: [], devices: [], activity: [],
  notificationPreferences: null, skillPublisher: null, subscription: { storeSubscriptions: [] },
  exportLimits: { perList: 1000, truncatedLists: [] as string[], page: 1, nextCursor: null as string | null },
};
type Call = { method: string; path: string; bearer?: string; body: unknown };
type Answer = { status: number; body: unknown };

async function open(page: Page, path: string, locale: string, answer: (call: Call) => Answer | undefined, session?: string) {
  const calls: Call[] = [];
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: UI }]);
  await page.addInitScript((token) => {
    localStorage.setItem("cookie_consent", "essential-only");
    if (token && !sessionStorage.getItem("seeded")) {
      sessionStorage.setItem("seeded", "1");
      localStorage.setItem("aicos-auth", JSON.stringify({ state: { token, refreshToken: null, tenantId: "tenant" }, version: 0 }));
    }
  }, session ?? "");
  await page.route(isApi, async (route) => {
    const request = route.request();
    const headers = {
      "access-control-allow-origin": UI, "access-control-allow-credentials": "true",
      "access-control-allow-headers": "Content-Type, Authorization, X-Requested-With", "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
    };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const url = new URL(request.url());
    const call = {
      method: request.method(), path: url.pathname.replace("/api/v1", "") + url.search,
      bearer: request.headers().authorization?.replace("Bearer ", ""), body: request.postDataJSON() as unknown,
    };
    calls.push(call);
    const { status, body } = answer(call) ?? { status: 200, body: request.method() === "GET" ? [] : {} };
    return route.fulfill({ status, headers, json: body });
  });
  await page.goto(`${UI}${path}`);
  return calls;
}

async function shot(page: Page, info: TestInfo, name: string) {
  const { scroll, view } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, view: innerWidth }));
  expect(scroll, "no sideways scroll").toBeLessThanOrEqual(view + 1);
  await info.attach(name, { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
}

async function signIn(page: Page) {
  await expect(page.getByRole("main")).toHaveClass(/\bmin-h-screen\b/);
  const form = page.locator('form:has(input[type="password"])').first();
  await form.locator('input[type="email"]').fill("synthetic@example.test");
  await form.locator('input[type="password"]').fill("Synthetic-only-123!");
  await form.locator('button[type="submit"]').click();
}

const storedToken = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("aicos-auth") ?? "{}").state?.token ?? null);

for (const { locale, width } of [{ locale: "en", width: 1280 }, { locale: "de", width: 320 }, { locale: "ar", width: 390 }, { locale: "tr", width: 390 }]) {
  test(`the rule and the closed account in ${locale} at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 800 });
    const copy = auth(locale);
    const calls = await open(page, "/login", locale, (call) =>
      call.path === "/auth/login" ? REFUSAL : call.path.startsWith("/users/me/export") ? { status: 200, body: EXPORT }
        : call.method === "DELETE" ? { status: 200, body: { success: true } } : undefined);
    await expect(page.getByText(copy.adultsOnly)).toBeVisible();
    await expect(page.locator('main input[type="date"], main input[type="number"]')).toHaveCount(0);
    await shot(page, info, `login-${locale}`);

    await signIn(page);
    const panel = page.getByTestId("closed-account");
    await expect(panel.getByRole("heading", { name: copy.closed.title })).toBeFocused();
    await expect(panel).toContainText(copy.closed.body);
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    expect(await storedToken(page)).toBeNull();
    await shot(page, info, `closed-${locale}`);

    const download = page.waitForEvent("download");
    await panel.getByRole("button", { name: copy.closed.download }).click();
    expect((await download).suggestedFilename()).toMatch(/^braavolabs-data-export-.*\.json$/);
    await expect(panel.getByRole("status")).toHaveText(copy.closed.downloaded);

    // Deleting asks once more, and the way out is the first stop.
    await panel.getByRole("button", { name: copy.closed.delete, exact: true }).click();
    await expect(panel.getByRole("button", { name: copy.closed.cancel })).toBeFocused();
    await shot(page, info, `confirm-${locale}`);
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    await panel.getByRole("button", { name: copy.closed.deleteYes }).click();
    await expect(panel.getByRole("status")).toHaveText(copy.closed.deleted);
    await expect(panel.getByRole("button", { name: copy.closed.download })).toHaveCount(0);

    // The pass goes to the two open doors only.
    expect(calls.filter((call) => call.bearer).map(({ method, path, bearer }) => [method, path, bearer])).toEqual([
      ["GET", "/users/me/export?paged=1", PASS], ["DELETE", "/users/me", PASS],
    ]);
    expect(await storedToken(page)).toBeNull();
    await panel.getByRole("button", { name: copy.closed.back }).click();
    await expect(page.locator('input[type="password"]').first()).toBeVisible();
  });
}

test("a long export is one whole file, and deleting names what is left to do at Apple", async ({ page }, info) => {
  const copy = auth("en").closed;
  const activity = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ id: `row-${from + i}` }));
  const parts = [activity(0, 1000), activity(1000, 1000), activity(2000, 500)].map((rows, i) => ({
    ...EXPORT, activity: rows,
    exportLimits: { perList: 1000, truncatedLists: i < 2 ? ["activity"] : [], page: i + 1, nextCursor: i < 2 ? `cursor-${i}` : null },
  }));
  let asked = 0;
  await open(page, "/login", "en", (call) => call.path === "/auth/login" ? REFUSAL
    : call.path.startsWith("/users/me/export") ? { status: 200, body: parts[asked++] }
      : call.method === "DELETE" ? { status: 200, body: { success: true, appleAccessRemovalRequired: true } } : undefined);
  await signIn(page);
  const panel = page.getByTestId("closed-account");
  const files: Download[] = [];
  page.on("download", (file) => files.push(file));
  await panel.getByRole("button", { name: copy.download }).click();
  await expect(panel.getByRole("status")).toHaveText(copy.downloaded);
  await expect.poll(() => files.length).toBe(1);
  const saved = JSON.parse(readFileSync(await files[0].path(), "utf8"));
  expect(new Set(saved.activity.map((row: { id: string }) => row.id)).size).toBe(2500);
  expect(asked).toBe(3);

  await panel.getByRole("button", { name: copy.delete, exact: true }).click();
  await panel.getByRole("button", { name: copy.deleteYes }).click();
  await expect(panel.getByRole("status")).toContainText(copy.apple);
  await expect(panel.getByRole("link", { name: copy.appleLink })).toHaveAttribute("href", "https://support.apple.com/102571");
  await shot(page, info, "deleted-apple");
});

test("an ended pass asks for a new sign-in, another failure can be tried again", async ({ page }) => {
  const copy = auth("en").closed;
  let status = 500;
  await open(page, "/login", "en", (call) => call.path === "/auth/login" ? REFUSAL : call.method === "DELETE" ? { status, body: {} } : undefined);
  await signIn(page);
  const panel = page.getByTestId("closed-account");
  for (const [next, text] of [[500, copy.failed], [401, copy.expired]] as const) {
    status = next;
    await panel.getByRole("button", { name: copy.delete, exact: true }).click();
    await panel.getByRole("button", { name: copy.deleteYes }).click();
    await expect(panel.getByRole("status")).toHaveText(text);
  }
  await expect(panel.getByRole("button", { name: copy.delete, exact: true })).toHaveCount(0);
});

test("sign-in through a provider shows the same panel", async ({ page }) => {
  await open(page, "/auth/callback?code=synthetic-one-use-code", "en", (call) => call.path === "/auth/oauth/exchange" ? REFUSAL : undefined);
  await expect(page.getByTestId("closed-account")).toContainText(auth("en").closed.body);
  expect(await storedToken(page)).toBeNull();
});

test("an open session ends when support closes the account", async ({ page }) => {
  await open(page, "/dashboard", "en", (call) => call.bearer === LIVE ? { status: 403, body: { error: "closed", code: "ACCOUNT_CLOSED" } } : undefined, LIVE);
  const panel = page.getByTestId("closed-account");
  await expect(panel).toContainText(auth("en").closed.signInFirst);
  await expect(page).toHaveURL(/\/login\?closed=1$/);
  await expect(panel.getByRole("button", { name: auth("en").closed.download })).toHaveCount(0);
  expect(await storedToken(page)).toBeNull();
  await panel.getByRole("button", { name: auth("en").closed.back }).click();
  await expect(page.locator('input[type="password"]').first()).toBeVisible();
});

test("the rule stands on the sign-up page and in the account settings", async ({ page }, info) => {
  const me = { id: "user", email: "e2e@example.invalid", name: "E2E", tenant: { id: "tenant", name: "E2E", slug: "e2e", plan: "INDIVIDUAL" }, createdAt: "2025-03-04T10:00:00.000Z" };
  await open(page, "/login?tab=register", "en", (call) => call.path === "/users/me" ? { status: 200, body: me } : undefined, LIVE);
  await page.goto(`${UI}/settings`);
  await expect(page.getByTestId("settings-panel")).toContainText(auth("en").adultsOnly);
  await shot(page, info, "settings-en");
  await page.evaluate(() => localStorage.removeItem("aicos-auth"));
  await page.goto(`${UI}/register`);
  await expect(page.getByText(auth("en").adultsOnly)).toBeVisible();
  await shot(page, info, "register-en");
});
