import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect, type Page, type TestInfo, type Locator } from "@playwright/test";
import { UI } from "./ports";

/** GUV-01: the code after the first proof, and its settings. Every API call is answered in the browser. */
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && url.hostname !== "operator.example";
const auth = (locale: string) => JSON.parse(readFileSync(join(process.cwd(), "packages/ui/messages", `${locale}.json`), "utf8")).auth;
const claims = Buffer.from(JSON.stringify({ userId: "user", tenantId: "tenant", exp: 4_000_000_000 })).toString("base64url");
const LIVE = `synthetic.${claims}.live`;
const PASS = `synthetic.${claims}.pass`;
const HANDLE = randomUUID();
const GOOD = "246813";
const SESSION = {
  token: LIVE, refreshToken: "synthetic", user: { id: "user", email: "e2e@example.invalid", name: "E2E", role: "OWNER" },
  tenant: { id: "tenant", name: "E2E", slug: "e2e", plan: "INDIVIDUAL" },
};
type Call = { method: string; path: string; bearer?: string; body: any };
type Answer = { status: number; body: unknown };
const refuse = (code: string, status = 400, details?: object): Answer => ({ status, body: { error: "server sentence", code, details } });
const ASKED = refuse("SECOND_STEP_REQUIRED", 403, { secondStepHandle: HANDLE });

async function open(page: Page, path: string, locale: string, answer: (call: Call) => Answer | undefined, session = "") {
  const calls: Call[] = [];
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: UI }]);
  await page.addInitScript((token) => {
    localStorage.setItem("cookie_consent", "essential-only");
    if (token) localStorage.setItem("aicos-auth", JSON.stringify({ state: { token, refreshToken: null, tenantId: "tenant" }, version: 0 }));
  }, session);
  await page.route(isApi, async (route) => {
    const request = route.request();
    const headers = {
      "access-control-allow-origin": UI, "access-control-allow-credentials": "true",
      "access-control-allow-headers": "Content-Type, Authorization, X-Requested-With", "access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
    };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const url = new URL(request.url());
    const call = {
      method: request.method(), path: url.pathname.replace("/api/v1", ""),
      bearer: request.headers().authorization?.replace("Bearer ", ""), body: request.postDataJSON(),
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
  await form.locator('input[type="password"]').fill(randomUUID());
  await form.locator('button[type="submit"]').click();
}

/** The card ignores Enter while it is still busy reading what is true now, which can be after the next view already shows. */
const ready = (card: Locator) => expect(card.locator('button[type="submit"]')).toHaveAttribute("aria-disabled", "false");
const storedToken = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem("aicos-auth") ?? "{}").state?.token ?? null);
const step = (call: Call): Answer | undefined => {
  if (call.path === "/auth/login") return ASKED;
  if (call.path === "/auth/second-step") return call.body.code === GOOD ? { status: 200, body: SESSION } : refuse("SECOND_STEP_WRONG");
};

for (const { locale, width } of [{ locale: "en", width: 1280 }, { locale: "de", width: 320 }, { locale: "ar", width: 390 }, { locale: "tr", width: 390 }]) {
  test(`the code after the password in ${locale} at ${width}px, keyboard only`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 800 });
    const copy = auth(locale).secondStep;
    const calls = await open(page, "/login", locale, step);
    await signIn(page);
    const form = page.getByTestId("second-step");
    const code = form.getByLabel(copy.codeLabel);
    await expect(code).toBeFocused();
    await expect(form.getByRole("heading", { name: copy.title })).toBeVisible();
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    expect(await storedToken(page)).toBeNull();
    await shot(page, info, `code-${locale}`);

    // Refused twice: the same sentence, and each time the empty field has the focus again.
    for (let i = 0; i < 2; i++) {
      await page.keyboard.type("111111");
      await page.keyboard.press("Enter");
      await expect(form.getByRole("alert")).toHaveText(copy.wrong);
      await expect(code).toHaveValue("");
      await expect(code).toBeFocused();
    }
    await shot(page, info, `wrong-${locale}`);

    await form.getByRole("button", { name: copy.useRecovery }).press("Enter");
    await expect(form.getByLabel(copy.recoveryLabel)).toBeFocused();
    await expect(form.getByRole("alert")).toHaveCount(0);
    await shot(page, info, `recovery-${locale}`);
    await form.getByRole("button", { name: copy.useCode }).press("Enter");
    await expect(code).toBeFocused();
    await page.keyboard.type(GOOD);
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(`${UI}/dashboard`);
    expect(await storedToken(page)).toBe(LIVE);
    const sent = calls.filter((call) => call.path === "/auth/second-step");
    expect(sent.map((call) => call.body)).toEqual(["111111", "111111", GOOD].map((c) => ({ handle: HANDLE, code: c })));
    expect(calls.filter((call) => call.bearer?.includes(HANDLE))).toEqual([]);
  });
}

test("a sign-in that ran out leads back to the password", async ({ page }) => {
  const copy = auth("en").secondStep;
  await open(page, "/login", "en", (call) => (call.path === "/auth/second-step" ? refuse("SECOND_STEP_EXPIRED") : step(call)));
  await signIn(page);
  const form = page.getByTestId("second-step");
  await expect(form.getByLabel(copy.codeLabel)).toBeFocused();
  await page.keyboard.type(GOOD);
  await page.keyboard.press("Enter");
  await expect(form.getByRole("alert")).toHaveText(copy.expired);
  await expect(form.getByRole("button")).toHaveCount(1);
  await expect(form.getByRole("button", { name: copy.back })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator('input[type="password"]').first()).toBeVisible();
  expect(await storedToken(page)).toBeNull();
});

test("a closed account is told so after the code, with the pass for its own data", async ({ page }) => {
  await open(page, "/login", "en", (call) =>
    call.path === "/auth/second-step" ? refuse("ACCOUNT_CLOSED", 403, { closedAccountToken: PASS }) : step(call));
  await signIn(page);
  await expect(page.getByTestId("second-step").getByLabel(auth("en").secondStep.codeLabel)).toBeFocused();
  await page.keyboard.type(GOOD);
  await page.keyboard.press("Enter");
  const panel = page.getByTestId("closed-account");
  await expect(panel).toContainText(auth("en").closed.body);
  await expect(panel.getByRole("button", { name: auth("en").closed.download })).toBeVisible();
  await expect(page.getByTestId("second-step")).toHaveCount(0);
  expect(await storedToken(page)).toBeNull();
});

test("sign-in through a provider asks on the callback page", async ({ page }, info) => {
  const copy = auth("en").secondStep;
  const calls = await open(page, "/auth/callback?code=synthetic-one-use-code", "en", (call) => (call.path === "/auth/oauth/exchange" ? ASKED : step(call)));
  await expect(page.getByTestId("second-step").getByLabel(copy.codeLabel)).toBeFocused();
  await expect(page).toHaveURL(`${UI}/auth/callback`);
  expect(await storedToken(page)).toBeNull();
  await shot(page, info, "callback");
  await page.keyboard.type(GOOD);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(`${UI}/dashboard`);
  expect(await storedToken(page)).toBe(LIVE);
  expect(calls.filter((call) => call.path === "/auth/oauth/exchange")).toHaveLength(1);
});

for (const { locale, width } of [{ locale: "en", width: 1280 }, { locale: "de", width: 320 }, { locale: "ar", width: 390 }]) {
  test(`on, new codes and off in the settings in ${locale} at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 800 });
    const copy = auth(locale).secondStep;
    const paper = Array.from({ length: 10 }, () => randomUUID().slice(0, 19).toUpperCase());
    let on = false;
    const appKey = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const calls = await open(page, "/settings", locale, ({ path, body }) => {
      if (path === "/auth/security") return { status: 200, body: { signOutEverywhere: false, secondStep: { on, recoveryCodesLeft: on ? 10 : 0, password: true, codeNeeded: on } } };
      if (path === "/users/me") return { status: 200, body: { ...SESSION.user, tenant: SESSION.tenant, createdAt: "2025-03-04T10:00:00.000Z" } };
      if (path === "/auth/second-step/setup") return { status: 200, body: { key: appKey, link: `otpauth://totp/Braavolabs:e2e%40example.invalid?secret=${appKey}&issuer=Braavolabs` } };
      if (body?.code && body.code !== GOOD) return refuse("SECOND_STEP_WRONG");
      if (path === "/auth/second-step/confirm" || path === "/auth/second-step/recovery-codes") { on = true; return { status: 200, body: { recoveryCodes: paper } }; }
      if (path === "/auth/second-step/off") { on = false; return { status: 200, body: {} }; }
    }, LIVE);
    const card = page.getByTestId("second-step-settings");
    const heading = card.getByRole("heading", { name: copy.title });
    const press = (name: string) => card.getByRole("button", { name, exact: true }).press("Enter");
    await expect(card.getByTestId("second-step-state")).toHaveText(copy.isOff);
    await press(copy.turnOn);
    await expect(card.getByLabel(copy.password)).toBeFocused();
    await page.keyboard.type(randomUUID());
    await page.keyboard.press("Enter");

    await expect(card.getByRole("img", { name: copy.qr })).toBeVisible();
    await expect(card.getByLabel(copy.firstCode)).toBeFocused();
    await shot(page, info, `key-${locale}`);
    await ready(card);
    await page.keyboard.type("111111");
    await page.keyboard.press("Enter");
    await expect(card.getByRole("alert")).toHaveText(copy.wrong);
    await expect(card.getByLabel(copy.firstCode)).toBeFocused();
    await ready(card);
    await page.keyboard.type(GOOD);
    await page.keyboard.press("Enter");

    const list = card.getByTestId("recovery-codes");
    await expect(list.getByRole("listitem")).toHaveText(paper);
    await expect(heading).toBeFocused();
    await shot(page, info, `codes-${locale}`);
    const download = page.waitForEvent("download");
    await press(copy.download);
    expect(readFileSync(await (await download).path(), "utf8")).toBe(`${paper.join("\n")}\n`);
    // Another tab of the settings does not lose what is shown once.
    const tabs = page.getByTestId("settings-nav").getByRole("button");
    // On a phone the focus follows to the panel's heading, a frame later: before that it can take the next key from its place.
    const openTab = async (index: number) => {
      await tabs.nth(index).press("Enter");
      if (width < 640) await expect(page.locator("h2:focus")).toHaveCount(1);
    };
    await openTab(1);
    await expect(card).toHaveCount(0);
    await openTab(0);
    await expect(list.getByRole("listitem")).toHaveText(paper);
    await press(copy.saved);
    await expect(list).toHaveCount(0);
    await expect(heading).toBeFocused();
    await expect(card.getByTestId("second-step-state")).toContainText("10");

    await press(copy.renew);
    await expect(card.getByLabel(copy.codeLabel)).toBeFocused();
    await ready(card);
    await page.keyboard.type(GOOD);
    await page.keyboard.press("Enter");
    await expect(list.getByRole("listitem")).toHaveCount(10);
    await press(copy.saved);
    await press(copy.turnOff);
    await expect(card.getByLabel(copy.codeLabel)).toBeFocused();
    await shot(page, info, `off-${locale}`);
    await press(copy.cancel);
    await expect(heading).toBeFocused();
    expect(on).toBe(true);
    await press(copy.turnOff);
    await ready(card);
    await page.keyboard.type(GOOD);
    await page.keyboard.press("Enter");
    await expect(card.getByTestId("second-step-state")).toHaveText(copy.isOff);
    await expect(heading).toBeFocused();
    // The profile form around the card was never sent.
    expect(calls.filter((call) => call.method === "PATCH")).toEqual([]);
  });
}

for (const renew of [false, true]) test(`a lost answer with the ${renew ? "new" : "first"} recovery codes says that they were not shown`, async ({ page }) => {
  const copy = auth("en").secondStep;
  let on = renew;
  await open(page, "/settings", "en", ({ path }) => {
    if (path === "/auth/security") return { status: 200, body: { signOutEverywhere: false, secondStep: { on, recoveryCodesLeft: on ? 10 : 0, password: false, codeNeeded: on } } };
    if (path === "/auth/second-step/setup") return { status: 200, body: { key: "ABCDEFGH", link: "otpauth://totp/Braavolabs:e2e" } };
    if (path === "/auth/second-step/confirm" || path === "/auth/second-step/recovery-codes") { on = true; return { status: 502, body: {} }; }
  }, LIVE);
  const card = page.getByTestId("second-step-settings");
  await card.getByRole("button", { name: renew ? copy.renew : copy.turnOn, exact: true }).press("Enter");
  await expect(card.getByLabel(renew ? copy.codeLabel : copy.firstCode)).toBeFocused();
  await ready(card);
  await page.keyboard.type(GOOD);
  await page.keyboard.press("Enter");
  await expect(card.getByRole("alert")).toHaveText(copy.codesUnseen);
  await expect(card.getByRole("button", { name: copy.renew, exact: true })).toBeVisible();
});

test("codes that arrive after a look at another tab are shown", async ({ page }) => {
  const copy = auth("en").secondStep;
  const paper = [randomUUID(), randomUUID()];
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await open(page, "/settings", "en", ({ path }) => {
    if (path === "/auth/security") return { status: 200, body: { signOutEverywhere: false, secondStep: { on: true, recoveryCodesLeft: 5, password: true, codeNeeded: true } } };
    if (path === "/auth/second-step/recovery-codes") return { status: 200, body: { recoveryCodes: paper } };
  }, LIVE);
  await page.route((url) => url.pathname.endsWith("/second-step/recovery-codes"), async (route) => {
    if (route.request().method() === "POST") await held;
    return route.fallback();
  });
  const card = page.getByTestId("second-step-settings");
  await card.getByRole("button", { name: copy.renew, exact: true }).press("Enter");
  await expect(card.getByLabel(copy.codeLabel)).toBeFocused();
  await page.keyboard.type(GOOD);
  const asked = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith("/recovery-codes"));
  await page.keyboard.press("Enter");
  await asked;
  const tabs = page.getByTestId("settings-nav").getByRole("button");
  await tabs.nth(1).press("Enter");
  await expect(card).toHaveCount(0);
  await tabs.nth(0).press("Enter");
  await expect(card.getByRole("button", { name: copy.renew, exact: true })).toBeVisible();
  release();
  await expect(card.getByTestId("recovery-codes").getByRole("listitem")).toHaveText(paper);
});

test("ten minutes after a recovery code the field for a code comes back", async ({ page }) => {
  const copy = auth("en").secondStep;
  let codeNeeded = false;
  await open(page, "/settings", "en", ({ path }) => {
    if (path === "/auth/security") return { status: 200, body: { signOutEverywhere: false, secondStep: { on: true, recoveryCodesLeft: 3, password: true, codeNeeded } } };
    if (path === "/auth/second-step/off") { codeNeeded = true; return refuse("SECOND_STEP_WRONG"); }
  }, LIVE);
  const card = page.getByTestId("second-step-settings");
  await card.getByRole("button", { name: copy.turnOff, exact: true }).press("Enter");
  await expect(card.getByLabel(copy.codeLabel)).toHaveCount(0);
  await card.getByRole("button", { name: copy.turnOff, exact: true }).press("Enter");
  await expect(card.getByLabel(copy.codeLabel)).toBeFocused();
});

test("nothing of it while the server does not offer it", async ({ page }) => {
  await open(page, "/settings", "en", ({ path }) => (path === "/auth/security" ? { status: 404, body: { error: "Not found" } } : undefined), LIVE);
  await expect(page.getByTestId("settings-panel")).toBeVisible();
  await expect(page.getByTestId("second-step-settings")).toHaveCount(0);
});
