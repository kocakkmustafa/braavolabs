import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { registerViaApi } from "./helpers";
import { UI } from "./ports";
import { proxyBrowserApiToRealApi } from "./support/journey";
import { msg, snap } from "./support/web-journeys";

/** Journey J16: a person downloads their own data on the settings screen. */
test("export: the downloaded file is the signed-in person's data and nobody else's", async ({ request, context, page }, info) => {
  const other = await registerViaApi(request);
  const mine = await registerViaApi(request);
  await proxyBrowserApiToRealApi(context, page, request, mine.token);
  // The screen checks the file against the signed-in workspace, so the stored sign-in carries the real id.
  const { tenantId } = JSON.parse(Buffer.from(mine.token.split(".")[1]!, "base64url").toString("utf8")) as { tenantId: string };
  await context.addInitScript(([token, tenant]) => {
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token, refreshToken: null, tenantId: tenant, theme: "dark" }, version: 0 }));
  }, [mine.token, tenantId] as const);
  await page.goto(`${UI}/settings`);

  const button = page.getByRole("button", { name: msg("app.settings.exportMyData"), exact: true });
  await expect(button).toBeEnabled();
  const downloading = page.waitForEvent("download");
  await button.click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/^braavolabs-data-export-.*\.json$/);
  const text = await readFile(await download.path(), "utf8");
  const data = JSON.parse(text) as { profile: { email: string }; tenant: { id: string } };
  expect(data.profile.email).toBe(mine.email);
  expect(data.tenant.id).toBe(tenantId);
  expect(text).not.toContain(other.email);
  await snap(page, info, "1-downloaded");
});
