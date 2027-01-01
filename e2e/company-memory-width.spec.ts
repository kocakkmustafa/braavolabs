import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, expect, type Page, type Route } from "@playwright/test";
import { UI } from "./ports";

/**
 * The Memory tab of a company page fits the window at phone width. The API is answered in the browser, all data is
 * invented. `MEMORY_WIDTH_SCREEN_DIR` keeps the pictures.
 */
const SHOTS = process.env.MEMORY_WIDTH_SCREEN_DIR;
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
const at = "2026-01-02T03:04:05.000Z";
const text = `An invented entry ${"x".repeat(200)}`;

/** `lists` is absent: the server offers no memory parts and the page shows its board. */
async function openMemory(page: Page, lists?: "empty" | "filled") {
  const rows = lists === "filled" ? [1, 2, 3].map(n => ({ id: `m${n}`, type: "SEMANTIC", content: `${n} ${text}`, updatedAt: at })) : [];
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    const json = (data: unknown, status = 200) => route.fulfill({ status, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(data) });
    if (path === "/companies/c1") return json({ id: "c1", name: "Synthetic", status: "ACTIVE", agents: [], pipelines: [] });
    if (path === "/memory/options") return lists
      ? json({ version: "memory-options.v1", companyId: "c1", read: true, review: true, edit: true, capture: true, recovery: true, asks: [] })
      : json({ error: "x" }, 404);
    if (path === "/memory") return json(rows);
    if (path === "/memory/candidates/pending") return json({ version: "memory-candidates.v1", items: rows.map(({ id }) => ({ id })), nextCursor: null });
    if (path === "/memory/edits/pending") return json({ version: "memory-edit.v1", items: [], nextCursor: null });
    const waiting = rows.find(one => path === `/memory/${one.id}/consent`);
    if (waiting) {
      const now = Date.now();
      return json({ version: "memory-consent.v1", serverNowMs: now, expiresAtMs: now + 300_000, review: "a".repeat(64), item: { ...waiting, companyId: "c1", confidence: 0.5 } });
    }
    const row = rows.find(one => path === `/memory/${one.id}`);
    return row ? json(row) : json([]);
  });
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript(() => {
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1" }, version: 0 }));
  });
  await page.goto(`${UI}/companies/c1`);
  await page.getByRole("button", { name: "Memory", exact: true }).or(page.getByRole("tab", { name: "Memory", exact: true })).click();
}

async function fits(page: Page, name: string) {
  await page.waitForTimeout(500);
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: join(SHOTS, `${name}.png`), fullPage: true }); }
  expect(over).toBeLessThanOrEqual(0);
}

const columns = (page: Page) => page.getByTestId("memory-board").locator(":scope > *").evaluateAll(all => all.map(one => one.getBoundingClientRect()).map(box => ({ x: Math.round(box.x), y: Math.round(box.y) })));

for (const width of [320, 390]) {
  test.describe(`company memory at ${width} px`, () => {
    test.use({ viewport: { width, height: 844 } });

    test("the board stands in one column inside the window", async ({ page }) => {
      await openMemory(page);
      await expect(page.getByText("Workspace Memory")).toBeVisible();
      await fits(page, `board-${width}`);
      const boxes = await columns(page);
      expect(boxes).toHaveLength(3);
      expect(new Set(boxes.map(box => box.x)).size).toBe(1);
    });

    for (const lists of ["empty", "filled"] as const) {
      test(`the memory parts with ${lists} lists stay inside the window`, async ({ page }) => {
        await openMemory(page, lists);
        await expect(page.getByTestId("saved-memory")).toBeVisible();
        await expect(page.getByTestId("write-memory")).toBeVisible();
        if (lists === "filled") await expect(page.getByTestId("saved-memory").getByRole("button", { name: /1 An invented entry/ })).toBeVisible();
        // The entry that waits for a yes is on the screen with its whole text, not a note that it could not be loaded.
        if (lists === "filled") await expect(page.getByTestId("memory-candidates").getByTestId("memory-text")).toHaveText(`1 ${text}`);
        await fits(page, `${lists}-${width}`);
      });
    }
  });
}

test("on a desktop the board keeps its three columns", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openMemory(page);
  await expect(page.getByText("Workspace Memory")).toBeVisible();
  await fits(page, "board-1440");
  const boxes = await columns(page);
  expect(new Set(boxes.map(box => box.x)).size).toBe(3);
  expect(new Set(boxes.map(box => box.y)).size).toBe(1);
});
