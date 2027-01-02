import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { UI } from "./ports";
import { asWideAsTheWindow } from "./webkit-scrollbars";

// Hosted harness only. Do not call registration helpers or touch its database:
// every auth endpoint is blocked unless a test provides a synthetic response.
const LOCALES = ["en", "tr", "es", "de", "fr", "ar"];
// A legacy `es` preference is served as the supported es-419 catalogue.
const canonicalLocale = (locale: string) => (locale === "es" ? "es-419" : locale);
// The page's own selector, not the root appearance bar's language/theme selects.
// The only language selector on auth pages is the root appearance bar's (theme is the other select there).
const pageLanguage = (page: Page) => page.locator("footer.bv-appearance-bar select").filter({ has: page.locator('option[value="ar"]') });
const messagesFor = (locale: string) => JSON.parse(readFileSync(
  join(process.cwd(), "packages/ui/messages", `${locale}.json`), "utf8",
));

test.beforeEach(async ({ context, page, browserName, isMobile }) => {
  await asWideAsTheWindow(page, browserName, isMobile);
  await context.route(/\/api\/v1\/auth\//, (route) => route.abort());
  // Consent fixture belongs only to the isolated browser context, not auth.
  await context.addInitScript(() => localStorage.setItem("cookie_consent", "essential-only"));
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.emulateMedia({ reducedMotion: "reduce" });
});

async function openLogin(page: Page) {
  await page.goto(`${UI}/login`);
  // AuthLayout replaces its server-rendered main on hydration. Interacting
  // with that first copy can lose both typed values and button presses.
  await expect(page.getByRole("main")).toHaveClass(/\bmin-h-screen\b/);
}

async function expectUnclipped(page: Page) {
  const documentGeometry = await page.evaluate(() => ({
    viewportWidth: innerWidth,
    document: { clientWidth: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth },
    body: { clientWidth: document.body.clientWidth, scrollWidth: document.body.scrollWidth },
  }));
  for (const element of [documentGeometry.document, documentGeometry.body]) {
    expect(element.scrollWidth, JSON.stringify(documentGeometry)).toBeLessThanOrEqual(documentGeometry.viewportWidth + 1);
  }
  const clipped = await page.locator("main input, main button, main select, main summary, main h1, main .bv-glass").evaluateAll((nodes) =>
    nodes.filter((node) => {
      const rect = node.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 &&
        (rect.left < -1 || rect.right > innerWidth + 1 || node.scrollWidth > node.clientWidth + 1);
    }).map((node) => {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const before = getComputedStyle(node, "::before");
      return {
        tag: node.tagName, text: node.textContent?.slice(0, 80),
        left: rect.left, right: rect.right, width: rect.width, height: rect.height,
        viewportWidth: innerWidth, clientWidth: node.clientWidth, scrollWidth: node.scrollWidth,
        direction: style.direction, opacity: style.opacity,
        before: { content: before.content, transform: before.transform, animation: before.animationName },
      };
    }),
  );
  expect(clipped).toEqual([]);
}

async function expectKeyboardSkipLink(page: Page, locale: string) {
  const skipLink = page.locator("a.skip-link");
  await expect(skipLink).toHaveCount(1);
  await expect(skipLink).toHaveAccessibleName(messagesFor(locale).static.common.skipToMainContent);
  // Start from a fresh navigation: this must be the first keyboard stop.
  await page.keyboard.press("Tab");
  await expect(skipLink).toBeFocused();
  await expect(skipLink).toBeVisible();
  await expect(skipLink).toHaveCSS("opacity", "1");
  await expect(skipLink).toHaveCSS("clip-path", "none");
  await expect(skipLink).toHaveCSS("overflow", "visible");
  const geometry = await skipLink.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, viewportWidth: innerWidth, viewportHeight: innerHeight };
  });
  expect(geometry.left, JSON.stringify(geometry)).toBeGreaterThanOrEqual(0);
  expect(geometry.right, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.viewportWidth);
  expect(geometry.top, JSON.stringify(geometry)).toBeGreaterThanOrEqual(0);
  expect(geometry.bottom, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.viewportHeight);
  await expect(skipLink).toHaveAttribute("href", "#main-content");
  const main = page.locator("main#main-content");
  await expect(main).toHaveCount(1);
  await expect(main).toHaveAttribute("tabindex", "-1");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#main-content$/);
  await expect(main).toBeFocused();
}

async function expectPaintedAuthSubmit(page: Page) {
  const submit = page.locator('form:has(input[type="password"]) button[type="submit"]');
  await expect(submit).toBeVisible();
  // Playwright visibility/clickability alone accepts opacity:0. Check the
  // actual button and every ancestor before treating a PNG as paint evidence.
  await expect(submit).toHaveCSS("opacity", "1");
  await expect.poll(() => submit.evaluate((node) => {
    const hidden = [];
    for (let current: Element | null = node; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.opacity !== "1" || style.visibility !== "visible" || style.display === "none") {
        hidden.push({ tag: current.tagName, opacity: style.opacity, visibility: style.visibility, display: style.display });
      }
    }
    return hidden;
  })).toEqual([]);
  const geometry = await submit.evaluate((node) => {
    const box = node.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(node);
    const text = range.getBoundingClientRect();
    return {
      box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom },
      text: { left: text.left, right: text.right, top: text.top, bottom: text.bottom, width: text.width, height: text.height },
      color: getComputedStyle(node).color,
    };
  });
  expect(geometry.color).not.toMatch(/transparent|rgba\([^)]*,\s*0\s*\)/);
  expect(geometry.text.width, JSON.stringify(geometry)).toBeGreaterThan(0);
  expect(geometry.text.height, JSON.stringify(geometry)).toBeGreaterThan(0);
  expect(geometry.text.left, JSON.stringify(geometry)).toBeGreaterThanOrEqual(geometry.box.left - 1);
  expect(geometry.text.right, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.box.right + 1);
  expect(geometry.text.top, JSON.stringify(geometry)).toBeGreaterThanOrEqual(geometry.box.top - 1);
  expect(geometry.text.bottom, JSON.stringify(geometry)).toBeLessThanOrEqual(geometry.box.bottom + 1);
}

for (const [index, locale] of LOCALES.entries()) {
  const messages = messagesFor(locale);
  for (const width of [390, 768, 1110, 1440]) {
    test(`anonymous auth ${locale} ${width}px: login/register copy, labels and layout`, async ({ context, page }, testInfo) => {
      await context.addCookies([{ name: "NEXT_LOCALE", value: locale, url: UI }]);
      await page.setViewportSize({ width, height: 718 });
      for (const mode of ["login", "register"]) {
        const url = `${UI}/login${mode === "register" ? "?tab=register" : ""}`;
        await page.goto(url);
        await expectKeyboardSkipLink(page, locale);
        // Keep anonymous screenshots free of the focus/fragment check above.
        await page.goto(url);
        // Removing only a fragment can be a same-document navigation.
        await page.reload();
        await expect(page.locator("html")).toHaveAttribute("lang", canonicalLocale(locale));
        await expect(page.locator("html")).toHaveAttribute("dir", locale === "ar" ? "rtl" : "ltr");
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(messages.auth[mode].welcome);
        await expect(page.getByLabel(messages.auth.fields.email, { exact: true })).toBeVisible();
        await expect(page.getByLabel(messages.auth.fields.password, { exact: true })).toBeVisible();
        await expect(pageLanguage(page)).toHaveValue(canonicalLocale(locale));
        const ssoSummary = page.locator("main details summary");
        await expect(ssoSummary).toHaveCount(1);
        await expect(ssoSummary).toHaveText(messages.auth.oauth.ssoToggle);
        await expect(ssoSummary).toBeVisible();
        await expect(page.getByText(mode === "login" ? messages.auth.login.newHere : messages.auth.register.hasAccount, { exact: false })).toBeVisible();
        await expect(page.locator("main")).not.toContainText(/3 free runs|Run fully|Remember me|Command the agents you already/);
        await expect(page.locator('input[type="checkbox"]')).toHaveCount(0);
        if (width >= 1024) await expect(page.getByText(messages.auth.hero.title, { exact: true })).toBeVisible();
        await expectPaintedAuthSubmit(page);
        await expect(page.locator(".bv-auth-entry .bv-rise")).toHaveCSS("animation-name", "none");
        const submit = page.locator('form:has(input[type="password"]) button[type="submit"]');
        await expect(submit).toHaveCSS("animation-name", "none");
        expect(await submit.evaluate((node) => getComputedStyle(node, "::before").content)).toBe("none");
        await expectUnclipped(page);
        // Successful anonymous screens are release QA evidence, not synthetic
        // credential/error fixtures. Keep the matrix bounded to 24 PNGs.
        if (width === 390 || width === 1110) {
          const name = `auth-entry-${locale}-${width}-${mode}`;
          const png = await page.screenshot({ fullPage: true, animations: "disabled" });
          expect(png.toString("ascii", 12, 16)).toBe("IHDR");
          expect(png.readUInt32BE(16), `${name}: full-page PNG must fit its viewport`).toBe(width);
          await testInfo.attach(`${name}.png`, {
            body: png,
            contentType: "image/png",
          });
          const sourcePaths = [
            "packages/ui/app/login/page.tsx", "packages/ui/app/login/layout.tsx",
            "packages/ui/app/AuthLayout.tsx",
            "packages/ui/app/layout.tsx", "packages/ui/components/SkipLink.tsx",
            "packages/ui/app/globals.css", "packages/ui/lib/api.ts",
            "packages/ui/lib/auth-errors.ts", `packages/ui/messages/${locale}.json`,
          ];
          await testInfo.attach(`${name}-identity.json`, {
            body: Buffer.from(JSON.stringify({
              sourceRevision: process.env.GITHUB_SHA ?? "local-uncommitted",
              buildId: readFileSync(join(process.cwd(), "packages/ui/.next/BUILD_ID"), "utf8").trim(),
              sources: Object.fromEntries(sourcePaths.map((path) => [path,
                createHash("sha256").update(readFileSync(join(process.cwd(), path))).digest("hex"),
              ])),
              url: page.url(), locale, mode, viewport: page.viewportSize(),
              htmlLang: await page.locator("html").getAttribute("lang"),
              htmlDir: await page.locator("html").getAttribute("dir"),
              browser: page.context().browser()?.version(),
              credentialSubmission: false,
            }, null, 2)),
            contentType: "application/json",
          });
        }
        await page.getByText(messages.auth.oauth.ssoToggle, { exact: true }).click();
        await expectUnclipped(page);
        // Default motion must not make the submit transparent either. Keep
        // screenshots in reduced motion; do not change the evidence matrix.
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await expectPaintedAuthSubmit(page);
        await page.emulateMedia({ reducedMotion: "reduce" });
      }
      await expect(page.locator('meta[name="description"]')).toHaveAttribute("content", messages.auth.login.subtitle);
      await expect(page).toHaveTitle(new RegExp(messages.auth.login.tabSignIn));
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
    });
  }

  for (const [status, key] of [[401, "invalidCredentials"], [429, "rateLimited"], [503, "unavailable"]] as const) {
    test(`anonymous login ${locale}: HTTP ${status} is localized`, async ({ context, page }) => {
      await context.addCookies([{ name: "NEXT_LOCALE", value: locale, url: UI }]);
      let requests = 0;
      await page.route(/\/api\/v1\/auth\/login$/, async (route) => {
        const headers = {
          "Access-Control-Allow-Origin": UI,
          "Access-Control-Allow-Credentials": "true",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Requested-With",
        };
        if (route.request().method() === "OPTIONS") {
          await route.fulfill({ status: 204, headers });
          return;
        }
        requests++;
        expect(route.request().method()).toBe("POST");
        await route.fulfill({ status, headers, contentType: "application/json", body: JSON.stringify({ message: "Raw English backend detail" }) });
      });
      await openLogin(page);
      await page.getByLabel(messages.auth.fields.email, { exact: true }).fill("synthetic-auth@example.test");
      await page.getByLabel(messages.auth.fields.password, { exact: true }).fill("Synthetic-Only-123!");
      await page.locator("form").filter({ has: page.locator('input[type="password"]') }).getByRole("button", { name: messages.auth.submit.signIn, exact: true }).click();
      await expect(page.getByRole("main").getByRole("alert")).toHaveText(messages.auth.errors[key]);
      expect(requests).toBe(1);
      await expect(page).toHaveURL(`${UI}/login`);
    });
  }

  test(`anonymous auth ${locale}: reset labels and language selection work`, async ({ context, page }) => {
    await context.addCookies([{ name: "NEXT_LOCALE", value: locale, url: UI }]);
    await openLogin(page);
    await page.getByRole("button", { name: messages.auth.forgot.link, exact: true }).click();
    const reset = page.getByRole("dialog", { name: messages.auth.forgot.modalTitle, exact: true });
    await expect(reset.getByRole("heading", { name: messages.auth.forgot.modalTitle, exact: true })).toBeVisible();
    await expect(reset.getByRole("textbox", { name: messages.auth.fields.email, exact: true })).toBeVisible();
    await reset.getByRole("button", { name: messages.auth.forgot.backToLogin, exact: true }).click();
    await expect(reset).toHaveCount(0);
    const nextLocale = locale === "tr" ? "ar" : LOCALES[(index + 1) % LOCALES.length];
    // The selector writes the cookie and runs an RSC router.refresh() (no new
    // document, so client drafts survive). Wait on the re-rendered locale itself;
    // a test-driven reload would mask a stale label.
    await pageLanguage(page).selectOption(nextLocale);
    await expect(page.locator("html")).toHaveAttribute("lang", nextLocale);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(messagesFor(nextLocale).auth.login.welcome);
    expect((await context.cookies()).find((cookie) => cookie.name === "NEXT_LOCALE")?.value).toBe(nextLocale);
    // The skip-link contract is about a fresh document; only now load one, in the saved locale.
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", nextLocale);
    await expectKeyboardSkipLink(page, nextLocale);
  });
}

test("password reset: keyboard focus stays in the Turkish dialog and returns on dismissal", async ({ context, page }) => {
  const { fields, forgot } = messagesFor("tr").auth;
  await context.addCookies([{ name: "NEXT_LOCALE", value: "tr", url: UI }]);
  await openLogin(page);
  await expect(pageLanguage(page)).toHaveValue("tr");
  const trigger = page.getByRole("button", { name: forgot.link, exact: true });
  const dialog = page.getByRole("dialog", { name: forgot.modalTitle });
  const email = dialog.getByRole("textbox", { name: fields.email });
  const close = dialog.getByRole("button", { name: forgot.backToLogin });
  await trigger.press("Enter");
  await expect(dialog).toHaveAccessibleDescription(forgot.modalDesc);
  await expect(email).toBeFocused();
  await expect(dialog.getByRole("button", { name: forgot.submit })).toBeDisabled();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(email).toBeFocused();
  await email.fill("reset@example.test");
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: forgot.submit })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Space");
  await expect(email).toBeFocused();
  await expect(email).toHaveValue("");
  await close.click();
  await expect(trigger).toBeFocused();
});

async function mockReset(page: Page, respond: () => Promise<number>, answer: object = {}) {
  await page.route(/\/api\/v1\/auth\/forgot-password$/, async (route) => {
    const headers = {
      "Access-Control-Allow-Origin": UI,
      "Access-Control-Allow-Credentials": "true",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Requested-With",
    };
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({ email: "reset@example.test" });
    const status = await respond();
    await route.fulfill({ status, headers, json: { message: "Private server detail", ...answer } });
  });
}

test("password reset: Enter submits once, announces a localized error and lets the user retry", async ({ context, page }) => {
  const { fields, forgot, errors, validation } = messagesFor("en").auth;
  await context.addCookies([{ name: "NEXT_LOCALE", value: "en", url: UI }]);
  let attempts = 0;
  const pending = Promise.withResolvers<void>();
  await mockReset(page, async () => {
    const status = ++attempts === 1 ? 429 : 200;
    await pending.promise;
    return status;
  });

  await openLogin(page);
  await expect(pageLanguage(page)).toHaveValue("en");
  const trigger = page.getByRole("button", { name: forgot.link, exact: true });
  await trigger.press("Enter");
  const dialog = page.getByRole("dialog", { name: forgot.modalTitle });
  const email = dialog.getByRole("textbox", { name: fields.email });
  await email.fill("invalid");
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toHaveText(validation.emailInvalid);
  await expect(email).toHaveAttribute("aria-invalid", "true");
  await expect(email).toBeFocused();
  expect(attempts).toBe(0);
  await email.fill("reset@example.test");
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("button", { name: forgot.loading })).toBeDisabled();
  await expect(email).toBeFocused();
  await expect(email).not.toBeEditable();
  await page.keyboard.press("Enter");
  pending.resolve();
  await expect(dialog.getByRole("alert")).toHaveText(errors.rateLimited);
  await expect(email).toBeFocused();
  await expect(email).toBeEditable();
  expect(attempts).toBe(1);
  await page.keyboard.press("Enter");
  const back = dialog.getByText(forgot.backToLogin, { exact: true });
  await expect(back).toBeFocused();
  await expect(back).toHaveAccessibleDescription(`${forgot.successTitle} ${forgot.successDesc} ${forgot.noMail.replace("{email}", "support@yulalab.com")}`);
  await expect(dialog).not.toContainText("Private server detail");
  await page.keyboard.press("Enter");
  await expect(trigger).toBeFocused();
  expect(attempts).toBe(2);
});

test("password reset: says that mail cannot be sent at the moment instead of promising a link", async ({ context, page }, testInfo) => {
  const { fields, forgot } = messagesFor("tr").auth;
  await context.addCookies([{ name: "NEXT_LOCALE", value: "tr", url: UI }]);
  await mockReset(page, async () => 200, { mailDown: true });
  await openLogin(page);
  await expect(pageLanguage(page)).toHaveValue("tr");
  await page.getByRole("button", { name: forgot.link, exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: forgot.modalTitle });
  await dialog.getByRole("textbox", { name: fields.email }).fill("reset@example.test");
  await page.keyboard.press("Enter");
  await expect(dialog.getByText(forgot.backToLogin, { exact: true })).toHaveAccessibleDescription(`${forgot.downTitle} ${forgot.down.replace("{email}", "support@yulalab.com")}`);
  await expect(dialog).not.toContainText(forgot.successTitle);
  await expect(dialog).not.toContainText(forgot.successDesc);
  await testInfo.attach("mail-down", { body: await page.screenshot(), contentType: "image/png" });
});

test("password reset: dismissing a pending request protects the next draft from a late reply", async ({ context, page }) => {
  const { fields, forgot } = messagesFor("ar").auth;
  await context.addCookies([{ name: "NEXT_LOCALE", value: "ar", url: UI }]);
  const pending = Promise.withResolvers<number>();
  await mockReset(page, () => pending.promise);
  await openLogin(page);
  await expect(pageLanguage(page)).toHaveValue("ar");
  const trigger = page.getByRole("button", { name: forgot.link, exact: true });
  await trigger.press("Enter");
  const dialog = page.getByRole("dialog", { name: forgot.modalTitle });
  const email = dialog.getByRole("textbox", { name: fields.email });
  await email.fill("reset@example.test");
  const request = page.waitForRequest((req) => req.method() === "POST" && req.url().endsWith("/auth/forgot-password"));
  await dialog.getByRole("button", { name: forgot.submit }).click();
  const sent = await request;
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(email).toHaveValue("");
  await email.fill("another");
  pending.resolve(200);
  const response = await sent.response();
  expect(response?.status()).toBe(200);
  await response!.finished();
  await page.keyboard.type("@example.test");
  await expect(email).toHaveValue("another@example.test");
  await expect(email).toBeFocused();
});
