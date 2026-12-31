import { mkdirSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Page, type Route } from "@playwright/test";
import { UI, UI_LAB } from "./ports";

/**
 * BIL-08: every page of a run lists what its steps asked for on a computer. The API is answered in the browser, all data is
 * invented. `COMPUTER_STEPS_SCREEN_DIR` keeps the pictures.
 */
const SHOTS = process.env.COMPUTER_STEPS_SCREEN_DIR;
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
const at = "2026-11-13T09:00:00.000Z";
const line = (n: number, kind: string, result: string, more: object = {}) => ({ id: `pca_${n}`, step: "Write the note", kind, app: "com.example.Notes", at, endedAt: at, result, ...more });
const STEPS = [line(1, "open", "opened"), line(2, "look", "looked"), line(3, "click", "done"), line(4, "type", "sent", { characters: 1234 }), line(5, "key", "declined"),
  line(6, "scroll", "unknown"), line(7, "type", "waiting", { characters: 8, endedAt: null })];
const PAGES = [{ name: "run", url: `${UI}/runs/r1` }, { name: "company", url: `${UI}/companies/c1/runs/r1` }, { name: "workspace", url: `${UI_LAB}/runs/r1` }];

async function open(page: Page, url: string, computerSteps?: object, theme = "light") {
  const run = { id: "r1", pipelineId: "p1", status: "COMPLETED", state: "COMPLETED", resultStatus: null, bucket: "done", costUsd: 0.4, startedAt: at, createdAt: at, updatedAt: at, completedAt: at, error: null, approvals: [],
    pipeline: { id: "p1", name: "Weekly notes", company: { id: "c1", name: "Studio" } },
    steps: [{ id: "s1", stepIndex: 0, name: "Write the note", status: "COMPLETED", reasoning: "Done.", costUsd: 0.4, startedAt: at, completedAt: at, toolCalls: [] }], ...(computerSteps ? { computerSteps } : {}) };
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    const [status, body] = path === "/runs/r1" ? [200, run] : path === "/runs/r1/handoffs" ? [200, { handoffs: [] }] : path === "/runs/r1/receipt" ? [404, { error: "none" }] : [200, []];
    return route.fulfill({ status, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(body) });
  });
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript((theme) => {
    localStorage.setItem("braavo-theme", theme);
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1", theme }, version: 0 }));
  }, theme);
  await page.goto(url);
  await expect(page.getByText("Weekly notes").first()).toBeVisible();
}
const list = (page: Page) => page.getByTestId("computer-steps");

for (const { name, url } of PAGES) {
  test.describe(`the page of a run (${name})`, () => {
    test("lists kind, app, length of a text and the end of each step", async ({ page }) => {
      await open(page, url, { steps: STEPS });
      await expect(list(page).getByRole("heading", { level: 2, name: "On the computer" })).toBeVisible();
      const rows = list(page).getByRole("listitem");
      await expect(rows).toHaveCount(STEPS.length);
      for (const [n, words] of [["Open the app", "Opened as a trial."], ["Look at the app", "It is not shown here."], ["Click", "Done."], ["Text (length: 1,234)", "Whether it had any effect was not checked."],
        ["Keys", "Refused. Nothing was done."], ["Scroll", "It is not known whether this happened."], ["Text (length: 8)", "Waiting for a yes or for the computer."]].entries()) {
        for (const part of [...words, "com.example.Notes", "Step: Write the note"]) await expect(rows.nth(n)).toContainText(part);
      }
      await expect(list(page).locator("img, a, button")).toHaveCount(0);
      await expect(list(page).getByText(/Only the newest/)).toHaveCount(0);
    });

    test("a run without computer steps has no such list", async ({ page }) => {
      await open(page, url);
      await page.waitForTimeout(500);
      await expect(list(page)).toHaveCount(0);
    });

    for (const theme of ["light", "dark"]) {
      test(`on a phone, long names, ${theme}: nothing runs over the edge and every word can be read`, async ({ page }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await open(page, url, { cut: true, steps: [...STEPS, line(8, "key", "sent", { app: "com.example.".padEnd(200, "Verylong"), step: "Step".repeat(50) })] }, theme);
        await expect(list(page).getByText("Only the newest 8 are listed.")).toBeVisible();
        const over = await list(page).evaluate((box) => {
          const edge = box.getBoundingClientRect();
          return { wide: edge.right > document.documentElement.clientWidth + 1, out: [...box.querySelectorAll("*")].filter((e) => { const r = e.getBoundingClientRect(); return r.right > edge.right + 1 || r.left < edge.left - 1; }).length };
        });
        expect(over).toEqual({ wide: false, out: 0 });
        const seen = await new AxeBuilder({ page }).include("[data-testid=computer-steps]").analyze();
        expect(seen.violations.map((v) => [v.id, v.nodes.map((n) => n.html)])).toEqual([]);
        expect(seen.passes.find((p) => p.id === "color-contrast")?.nodes.length ?? 0).toBeGreaterThan(20);
        if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await list(page).screenshot({ path: join(SHOTS, `${name}-phone-${theme}.png`) }); }
      });
    }
  });
}

test.describe("Arabic", () => {
  test.use({ locale: "ar" });
  test("reads from the right, the name of the app from the left", async ({ page }) => {
    await open(page, PAGES[0].url, { steps: STEPS });
    await expect(list(page).getByRole("heading", { name: "على الحاسوب" })).toBeVisible();
    const row = list(page).getByRole("listitem").nth(2);
    const [kind, app] = await Promise.all([row.locator("strong").boundingBox(), row.locator("bdi", { hasText: "com.example.Notes" }).boundingBox()]);
    expect(kind!.x).toBeGreaterThan(app!.x + app!.width);
    await expect(row.locator("bdi", { hasText: "com.example.Notes" })).toHaveCSS("direction", "ltr");
    // The name of the step and the time stay two pieces, each in its own direction.
    const [step, time] = await Promise.all([row.locator("bdi", { hasText: "Write the note" }).boundingBox(), row.locator("bdi:has(time)").boundingBox()]);
    expect(step!.x).toBeGreaterThan(time!.x + time!.width);
    if (SHOTS) await list(page).screenshot({ path: join(SHOTS, "run-arabic.png") });
  });
});
