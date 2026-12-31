import { expect, test, type Page, type Route } from "@playwright/test";
import { readdirSync } from "node:fs";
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

async function open(page: Page) {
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
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => undefined))));
}

test("export page: bundle and summary fit a phone", async ({ page }, info) => {
  await open(page);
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

/**
 * In every language, at the narrowest phones: no word of the page's two columns is cut in the middle, each small button keeps its
 * words on one line, and nothing runs off the side. Chinese, Japanese and Korean may break between any two letters.
 */
// Every language the app serves: the old `es` file is answered with `es-419`.
const locales = readdirSync("packages/ui/messages").map((file) => file.replace(/\.json$/, "")).filter((locale) => locale !== "es");
for (const width of [320, 360]) {
  for (const locale of locales) {
    test(`export page: words stay whole (${locale}, ${width})`, async ({ context, page }) => {
      await page.setViewportSize({ width, height: 800 });
      await context.addCookies([{ name: "NEXT_LOCALE", value: locale, url: UI }]);
      await open(page);
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      const faults = await page.evaluate((anyBreak) => {
        const out: string[] = [];
        const lines = (range: Range) => new Set([...range.getClientRects()].filter((r) => r.width > 0).map((r) => Math.round(r.top))).size;
        for (const column of document.querySelectorAll(".bv-twocol-main, .bv-twocol-side")) {
          const walker = document.createTreeWalker(column, NodeFilter.SHOW_TEXT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const holder = node.parentElement!;
            // File names and the file's own text may break anywhere; icons are not words.
            if (holder.closest(".bv-mono, .material-symbols-outlined, pre")) continue;
            const button = holder.closest(".bv-btn-sm");
            const text = node.textContent!;
            const range = document.createRange();
            if (button) {
              range.selectNodeContents(node);
              if (lines(range) > 1) out.push(`button on two lines: ${text}`);
            } else if (!anyBreak) {
              for (const word of text.matchAll(/[^\s\-\u2010/]+/g)) {
                range.setStart(node, word.index);
                range.setEnd(node, word.index + word[0].length);
                if (lines(range) > 1) out.push(`word cut: ${word[0]}`);
              }
            }
          }
          for (const element of column.querySelectorAll("button, .bv-pill, .bv-title")) {
            const box = element.getBoundingClientRect();
            if (box.left < -1 || box.right > innerWidth + 1) out.push(`off the side: ${element.textContent}`);
          }
        }
        if (document.documentElement.scrollWidth > innerWidth) out.push("the page scrolls sideways");
        return out;
      }, /^(ja|ko|zh)/.test(locale));
      if (faults.length) await page.screenshot({ fullPage: true, path: `/tmp/shots/bad-${locale}-${width}.png` });
      if (faults.length) console.log(await page.evaluate(() => [...document.querySelectorAll("body *")].filter((e) => e.getBoundingClientRect().right > innerWidth + 1).slice(0, 8).map((e) => `${e.tagName}.${e.className} ${Math.round(e.getBoundingClientRect().right)}`).join("\n")));
      expect(faults).toEqual([]);
      if (process.env.E2E_SHOT_DIR) await page.screenshot({ fullPage: true, path: `${process.env.E2E_SHOT_DIR}/export-${locale}-${width}.png` });
    });
  }
}
