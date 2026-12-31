import { readFileSync } from "node:fs";
import { test, expect, type Page, type Route } from "@playwright/test";
import { UI } from "./ports";

/** EKP-10: the owner downloads the data of a workspace on the export page. The API is answered in the browser. */
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
const company = { id: "c1", name: "Atölye" };
const answer = (page: number, list: string, items: unknown[], nextCursor: string | null) => ({ exportedAt: "2026-01-02T03:04:05.000Z", company, page, list, items, nextCursor,
  ...(page === 1 ? { workflows: { teamFile: "synthetic" } } : {}) });

async function open(page: Page, server: { offered: number; pages?: Record<string, unknown> }) {
  const asked: string[] = [];
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript(() => {
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1", theme: "light" }, version: 0 }));
  });
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "authorization,content-type,x-requested-with,x-client-locale,accept-language", "access-control-allow-methods": "GET,POST" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const json = (status: number, data: unknown) => route.fulfill({ status, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(data) });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    if (path === "/export/c1/data" && req.method() === "GET") return json(server.offered, server.offered === 200 ? { available: true } : { error: "x" });
    if (path.startsWith("/export/c1/data")) {
      const { cursor = "start" } = req.postDataJSON() as { cursor?: string };
      asked.push(cursor);
      const page = server.pages?.[cursor];
      return page ? json(200, page) : json(500, { error: "x" });
    }
    if (path === "/export/c1/bundle") return json(200, { claudeMd: "# Synthetic", skills: [], hooks: [], company: { name: "Atölye", slug: "atolye" } });
    return json(200, req.method() === "GET" ? [] : {});
  });
  await page.goto(`${UI}/companies/c1/export`);
  await expect(page.getByText("# Synthetic")).toBeVisible();
  return asked;
}
const button = (page: Page) => page.getByTestId("company-data-export").getByRole("button");

test("the owner gets one file with every page, from the keyboard, also on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const asked = await open(page, { offered: 200, pages: { start: answer(1, "runs", [{ id: "r1" }], "b"), b: answer(2, "memory", [{ id: "m1" }], "c"), c: answer(3, "contacts", [], null) } });
  await expect(button(page)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await button(page).focus();
  const [file] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Enter")]);
  expect(file.suggestedFilename()).toBe("braavolabs-company-data-2026-01-02T03-04-05-000Z-part-1.json");
  expect(JSON.parse(readFileSync(await file.path(), "utf8"))).toMatchObject({ format: "braavo.company-data.v1", company, lastPart: true, runs: [{ id: "r1" }], memory: [{ id: "m1" }], contacts: [], workflows: { teamFile: "synthetic" } });
  expect(asked).toEqual(["start", "b", "c"]);
  await expect(page.getByTestId("company-data-export").getByRole("status")).not.toBeEmpty();
  await expect(button(page)).toBeFocused();
});

test("an export that breaks off says so and saves nothing", async ({ page }) => {
  let saved = 0;
  page.on("download", () => { saved++; });
  await open(page, { offered: 200, pages: { start: answer(1, "runs", [{ id: "r1" }], "b") } });
  await button(page).click();
  await expect(page.getByTestId("company-data-export").getByRole("alert")).not.toBeEmpty();
  await expect(button(page)).toHaveAttribute("aria-disabled", "false");
  expect(saved).toBe(0);
});

for (const [who, offered] of [["somebody who is no owner", 403], ["a server that does not offer it", 404]] as const) {
  test(`there is no button for ${who}`, async ({ page }) => {
    await open(page, { offered });
    await expect(page.getByTestId("company-data-export")).toHaveCount(0);
  });
}
