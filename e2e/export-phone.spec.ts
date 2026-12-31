import { expect, test, type Route } from "@playwright/test";
import { UI } from "./ports";

/**
 * The export page of a workspace at phone width (headless Chromium, API stubbed in the browser, invented data):
 * the bundle and its summary stand under each other, each as wide as the page, and nothing runs off the side.
 */
test.use({ viewport: { width: 390, height: 844 }, locale: "en-US" });

const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
const bundle = {
  company: { name: "Example Workspace", slug: "example-workspace" },
  claudeMd: "# Example Workspace\n\nInvented instructions for a screen test.",
  skills: [{ name: "Weekly research summary", fileName: "weekly-research-summary.md", content: "Invented skill." }],
  hooks: [{ event: "cron", description: "Send the weekly summary every Monday morning", fileName: "weekly.sh", content: "echo invented" }],
};

test("export page: bundle and summary fit a phone", async ({ page }, info) => {
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript(() => {
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1" }, version: 0 }));
  });
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const headers = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    const json = (data: unknown) => route.fulfill({ status: 200, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(data) });
    if (path.includes("/export")) return json(bundle);
    return json(req.method() === "GET" ? [] : {});
  });

  await page.goto(`${UI}/companies/c1/export`);
  await expect(page.getByText(bundle.skills[0]!.name)).toBeVisible();
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => undefined))));
  await info.attach("export-phone", { body: await page.screenshot({ fullPage: true }), contentType: "image/png" });
  if (process.env.E2E_SHOT_DIR) await page.screenshot({ fullPage: true, path: `${process.env.E2E_SHOT_DIR}/export-phone.png` });

  const main = (await page.locator(".bv-twocol-main").boundingBox())!;
  const side = (await page.locator(".bv-twocol-side").boundingBox())!;
  expect(side.y).toBeGreaterThanOrEqual(main.y + main.height);
  for (const box of [main, side]) expect(box.width).toBeGreaterThanOrEqual(300);
  // The summary follows the bundle and stays inside its own place, so it covers nothing below it.
  const panel = (await page.locator(".bv-twocol-side > .bv-glass").boundingBox())!;
  expect(panel.y + panel.height).toBeLessThanOrEqual(side.y + side.height + 1);
  // The words of a hook and of a skill keep a line of their own width, not one letter each.
  for (const words of [bundle.skills[0]!.name, bundle.hooks[0]!.description]) {
    expect((await page.getByText(words).boundingBox())!.width).toBeGreaterThanOrEqual(90);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
