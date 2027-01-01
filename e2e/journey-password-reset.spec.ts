import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { API, registerViaApi } from "./helpers";
import { UI } from "./ports";
import { clearRateLimits, msg, proxyVisitorToRealApi, snap, sql } from "./support/web-journeys";

/**
 * Journey J03: a person asks for a new password on the sign-in screen, opens the link and signs in with it.
 * No mail leaves the machine: the link is planted by replacing the stored hash with that of a known token,
 * after the screen's own request has stored one.
 */
test("forgotten password: asked on screen, set through the link, signed in with the new one", async ({ request, context, page }, info) => {
  const account = await registerViaApi(request);
  const nextPassword = "An0ther-Passw0rd-2026!";
  const storedHash = () => sql(`SELECT coalesce("reset_token_hash", '') FROM users WHERE email = '${account.email}'`);

  await clearRateLimits();
  await proxyVisitorToRealApi(context, page, request);
  await page.goto(`${UI}/login`);
  expect(storedHash()).toBe("");

  await page.getByRole("button", { name: msg("auth.forgot.link"), exact: true }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.locator("input[type=email]").fill(account.email);
  await dialog.locator("button[type=submit]").click();
  await expect(dialog.locator("#forgot-success")).toBeVisible();
  await expect.poll(storedHash).not.toBe("");
  await snap(page, info, "1-link-asked");

  const token = randomBytes(32).toString("hex");
  sql(`UPDATE users SET "reset_token_hash" = '${createHash("sha256").update(token).digest("hex")}' WHERE email = '${account.email}'`);
  await page.goto(`${UI}/reset-password?token=${token}`);
  const fields = page.locator("form input[type=password]");
  await fields.nth(0).fill(nextPassword);
  await fields.nth(1).fill(nextPassword);
  // TEMPORARY probe: what does the press reach?
  page.on("console", (m) => { if (m.type() !== "debug") console.log(`probe console ${m.type()} ${m.text().slice(0, 200)}`); });
  page.on("request", (r) => { if (/reset-password/.test(r.url())) console.log(`probe request ${r.method()} ${r.url().replace(/token=.*/, "token=…")}`); });
  await page.evaluate(() => {
    const where = (e: Event) => {
      const t = e.target as HTMLElement, m = e as MouseEvent;
      const r = document.querySelector("form button[type=submit]")?.getBoundingClientRect();
      return `${t.tagName}.${String(t.className).slice(0, 60)} at ${Math.round(m.clientX)},${Math.round(m.clientY)} button y ${r ? `${r.top.toFixed(1)}..${r.bottom.toFixed(1)} x ${r.left.toFixed(1)}..${r.right.toFixed(1)}` : "gone"} scroll ${scrollY} font ${document.fonts.status}`;
    };
    for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "submit"]) addEventListener(t, (e) => console.log(`probe ${t} ${where(e)}`), true);
  });
  await page.locator("form button[type=submit]").click();
  await expect.poll(storedHash).toBe("");
  await snap(page, info, "2-password-set");

  // The old password is refused; the new one signs in on the screen.
  await clearRateLimits();
  const old = await request.post(`${API}/auth/login`, { data: { email: account.email, password: account.password }, failOnStatusCode: false });
  expect(old.status()).toBe(401);

  await expect(page).toHaveURL(/\/login/);
  await page.locator("form input[type=email]").first().fill(account.email);
  await page.locator("form input[type=password]").first().fill(nextPassword);
  await page.locator("form button[type=submit]").first().click();
  await expect(page).not.toHaveURL(/\/login/);
  await snap(page, info, "3-signed-in");
});
