import { test, expect, type Page, type Route } from "@playwright/test";
import { UI } from "./ports";

/**
 * Layout of the pipeline editor (`/pipelines/[id]`): the buttons of the header keep their words
 * whole, nothing lies over the steps, and the page never scrolls sideways.
 * The API is answered in the browser (`page.route`); no Postgres or API is needed.
 */
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");

const PIPELINE = {
  id: "p1", name: "Weekly customer report", description: "Writes the report.", trigger: "SCHEDULED", schedule: "0 9 * * 1",
  enabled: true, pipelineType: "SEQUENTIAL", company: { id: "c1", name: "Workshop" }, runs: [],
  steps: [
    { name: "Collect the sources", agentRole: "researcher", order: 0 },
    { name: "Write the draft", agentRole: "writer", order: 1 },
  ],
};

async function open(page: Page, locale: string) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: UI }]);
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript(() => {
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1", theme: "light" }, version: 0 }));
  });
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const headers = {
      "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true",
      "access-control-allow-headers": "authorization, content-type, *", "access-control-allow-methods": "*", "content-type": "application/json",
    };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    const answer = (status: number, data: unknown) => route.fulfill({ status, headers, body: JSON.stringify(data) });
    if (path === "/pipelines/p1") return answer(200, PIPELINE);
    if (path.includes("estimate")) return answer(200, { lowUsd: 0.12, highUsd: 0.48, model: "model-a", isFree: false, unknownModel: false, configured: true });
    if (req.method() === "POST") return answer(500, {});
    if (path.includes("computer")) return answer(404, {});
    return answer(200, []);
  });
  await page.goto(`${UI}/pipelines/p1`);
  await expect(page.getByText("Collect the sources").first()).toBeVisible();
  // The widest part of the header comes with a request of its own.
  await expect(page.locator(".bv-builder-toolbar").getByText(/model-a/)).toBeVisible();
}

for (const width of [1280, 768, 390]) {
  for (const locale of ["en", "ar"]) {
    test(`pipeline editor at ${width} px, ${locale}: whole words, no sideways page`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await open(page, locale);
      const seen = await page.evaluate(() => {
        const toolbar = document.querySelector(".bv-builder-toolbar")!;
        const step = [...document.querySelectorAll(".bv-builder-canvas *")].find((e) => e.childElementCount === 0 && e.textContent === "Collect the sources")!;
        const canvas = document.querySelector(".bv-builder-canvas")!.getBoundingClientRect();
        return {
          canvas: { left: canvas.left, right: canvas.right },
          sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          buttons: [...toolbar.querySelectorAll(".bv-btn")].map((b) => { const r = b.getBoundingClientRect(); return { left: r.left, right: r.right, height: r.height }; }),
          gap: step.getBoundingClientRect().top - toolbar.getBoundingClientRect().bottom,
        };
      });
      expect(seen.sideways).toBeLessThanOrEqual(0);
      expect(seen.buttons).toHaveLength(3);
      for (const b of seen.buttons) {
        expect(b.height, "one line of text").toBeLessThan(48);
        expect(b.left).toBeGreaterThanOrEqual(Math.max(0, seen.canvas.left));
        expect(b.right, "not cut off at the next column").toBeLessThanOrEqual(Math.min(width, seen.canvas.right));
      }
      expect(seen.gap, "the header does not lie over the steps").toBeGreaterThanOrEqual(0);
    });
  }
}

test("pipeline editor at 390 px: a failed run and the settings form are where the person looks", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await open(page, "en");
  const toolbar = page.locator(".bv-builder-toolbar");
  await toolbar.locator(".bv-btn-primary").click();
  await expect(page.locator(".bv-builder-canvas").getByRole("alert")).toBeInViewport();
  await toolbar.getByRole("button", { name: /edit/i }).first().click();
  await expect(page.locator(".bv-builder-inspector input").first()).toBeFocused();
  await expect(page.locator(".bv-builder-inspector input").first()).toBeInViewport();
});
