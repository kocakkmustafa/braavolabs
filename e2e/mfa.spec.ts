import { test, expect, type Page } from "@playwright/test";
import { registerViaApi, UI } from "./helpers";
import { verifyEmailDirect } from "./support/journey";
import { API_ORIGIN } from "./ports";
import { hotp, totpStep } from "../packages/api/src/lib/totp";

/**
 * BRA-182: web second factor. Register, turn it on in Settings, sign out, then sign in with the
 * second step (right code passes, wrong code refused, a recovery code works once).
 * The authenticator code is computed from the secret the UI shows (RFC 6238, same helper as the API).
 */
const codeAt = (secret: string, stepOffset = 0) => hotp(secret, totpStep(Date.now()) + stepOffset);

test.beforeEach(async ({ context, page }) => {
  await context.addInitScript(() => localStorage.setItem("cookie_consent", "essential-only"));
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  // The UI build calls the synthetic HTTPS API authority; translate it to the real loopback API at the transport
  // boundary (responses still come from the real API), as the other real-form specs do. Without this the sign-in
  // request never reaches the API and the page never leaves /login.
  await context.route("https://api.operator.example/api/v1/**", async (route) => {
    const original = new URL(route.request().url());
    await route.fulfill({ response: await route.fetch({ url: `${API_ORIGIN}${original.pathname}${original.search}` }) });
  });
});

async function signIn(page: Page, email: string, password: string) {
  await page.goto(`${UI}/login`);
  await page.getByLabel("Email", { exact: true }).fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.locator("form").filter({ has: page.locator('input[type="password"]') }).first().locator('button[type="submit"]').click();
}
const signOut = (page: Page) => page.evaluate(() => localStorage.clear());

test("enable, sign in with the second step, recovery code works once", async ({ page, request }) => {
  const { email, password } = await registerViaApi(request);
  verifyEmailDirect(email);

  await signIn(page, email, password);
  await page.waitForURL(/\/(dashboard|onboarding)/);
  await page.goto(`${UI}/settings?tab=security`);
  await expect(page.getByTestId("mfa-status")).toHaveText("Off.");
  await page.getByTestId("mfa-password").fill(password);
  await page.getByTestId("mfa-enable").click();
  const secret = (await page.getByTestId("mfa-secret").innerText()).trim();
  await page.getByTestId("mfa-settings-code").fill(codeAt(secret));
  await page.getByTestId("mfa-confirm").click();
  // allInnerTexts() does not auto-wait: wait for the codes to render first.
  const codeItems = page.getByTestId("mfa-recovery-codes").locator("li");
  await expect(codeItems).toHaveCount(10);
  const codes = await codeItems.allInnerTexts();
  expect(codes).toHaveLength(10);
  await page.getByTestId("mfa-codes-done").click();
  await expect(page.getByTestId("mfa-status")).toContainText("On.");

  // Second step: wrong code refused; the next step's code passes (the set-up code is spent).
  await signOut(page);
  await signIn(page, email, password);
  await expect(page.getByTestId("mfa-challenge")).toBeVisible();
  await page.getByLabel("Authenticator code").fill("000000");
  await page.getByTestId("mfa-submit").click();
  await expect(page.getByTestId("mfa-error")).toBeVisible();
  await page.getByLabel("Authenticator code").fill(codeAt(secret, 1));
  await page.getByTestId("mfa-submit").click();
  await page.waitForURL(/\/dashboard/);

  // A recovery code passes once, then is refused.
  await signOut(page);
  await signIn(page, email, password);
  await page.getByTestId("mfa-toggle").click();
  await page.getByLabel("Recovery code").fill(codes[0]!);
  await page.getByTestId("mfa-submit").click();
  await page.waitForURL(/\/dashboard/);
  await signOut(page);
  await signIn(page, email, password);
  await page.getByTestId("mfa-toggle").click();
  await page.getByLabel("Recovery code").fill(codes[0]!);
  await page.getByTestId("mfa-submit").click();
  await expect(page.getByTestId("mfa-error")).toBeVisible();
});
