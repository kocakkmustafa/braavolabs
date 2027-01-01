import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Page, type Route } from "@playwright/test";
import { UI } from "./ports";

/**
 * The end of onboarding: a warning for an agent without an instruction, the first run, and its summary. The API is answered
 * in the browser, all data is invented. `FIRST_RUN_SCREEN_DIR` keeps the pictures.
 */
const SHOTS = process.env.FIRST_RUN_SCREEN_DIR;
const words = (locale: string) => JSON.parse(readFileSync(join(process.cwd(), `packages/ui/messages/${locale}.json`), "utf8")).app;
const en = words("en");
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");

const agent = (id: string, name: string, systemPrompt: string) => ({ id, name, role: name.toLowerCase(), model: "demo-model", tools: [], systemPrompt });
const pipeline = { id: "p1", name: "Weekly digest", enabled: true, pipelineType: "SEQUENTIAL", createdAt: "2026-12-01T00:00:00Z",
  steps: [{ name: "find", agentRole: "scout", order: 1 }, { name: "write", agentRole: "writer", order: 2 }] };
const company = { id: "c1", name: "Example Co", slug: "example", status: "ACTIVE", createdAt: "2026-12-01T00:00:00Z",
  agents: [agent("a1", "Scout", ""), agent("a2", "Writer", "Write short.")], pipelines: [pipeline] };
const run = (status: string, costUsd: string | null, done: number) => ({ id: "r1", status, costUsd, pipeline: { ...pipeline, company: { id: "c1", name: "Example Co" } },
  steps: Array.from({ length: done }, (_, i) => ({ id: `s${i}`, stepIndex: i, status: "COMPLETED" })) });

async function serve(page: Page, { runs = [run("RUNNING", "0", 1)], had = 0, team = company, theme = "dark", locale = "en" }: { runs?: unknown[]; had?: number; team?: object; theme?: string; locale?: string } = {}) {
  const api = { starts: [] as unknown[], left: [...runs], looks: 0 };
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "authorization, content-type, x-requested-with, accept-language", "access-control-allow-methods": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    const say = (json: unknown, status = 200) => route.fulfill({ status, headers: cors, json });
    if (path === "/pipelines/p1/run") { api.starts.push(req.postDataJSON()); return say({ id: "r1", status: "PENDING" }, 201); }
    if (path === "/runs/r1") { api.looks++; return say(api.left.length > 1 ? api.left.shift() : api.left[0]); }
    if (path === "/dashboard/runs") return say({ runs: had ? [{ id: "r1" }] : [], total: had });
    if (path === "/companies/build") return say({ sessionId: "b1", status: "ready", turn: 1, companySpec: { name: "Example Co", description: "Invented.", primitives: [], agents: [], pipelines: [] } });
    if (path === "/companies/build/b1/confirm") return say({ sessionId: "b1", status: "created", turn: 1, companyId: "c1", companySpec: { name: "Example Co" } });
    if (path === "/companies/c1") return say(team);
    if (path === "/companies") return say([company]);
    if (path === "/onboarding/status") return say({ completed: false, progress: 0.5, steps: { accountCreated: true, heroCompanyCreated: true, firstPipelineRun: false, firstDraftCreated: false } });
    if (path === "/settings/ai-config") return say({ hasApiKey: true });
    if (path === "/starters") return say({ templates: [] });
    return say(req.method() === "GET" ? [] : {});
  });
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: UI }]);
  await page.addInitScript((t) => {
    localStorage.setItem("braavo-theme", t);
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1", theme: t }, version: 0 }));
  }, theme);
  return api;
}
const card = (page: Page) => page.getByTestId("first-run");
const value = (page: Page, label: string) => card(page).locator("dt", { hasText: label }).locator("xpath=following-sibling::dd[1]");

/** The card lies inside the screen, and nothing on it is painted over or cut. */
async function whole(page: Page) {
  const box = await card(page).evaluate((node) => {
    const b = node.getBoundingClientRect();
    const cut = [...node.querySelectorAll("p, dd, a, button")].some((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== "inline");
    return { left: b.left, right: b.right, cut, width: window.innerWidth, sideways: (document.scrollingElement?.scrollWidth ?? 0) - window.innerWidth };
  });
  expect(box.left).toBeGreaterThanOrEqual(0);
  expect(box.right).toBeLessThanOrEqual(box.width);
  expect(box.cut).toBe(false);
  expect(box.sideways).toBeLessThanOrEqual(0);
}
async function readable(page: Page, name: string) {
  if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await card(page).scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, `${name}.png`) }); }
  // The glass edge lies over every text and the page is a colour mesh: without them the contrast can be measured.
  await page.addStyleTag({ content: ".bv-glass::before,.bv-glass::after,.bv-mesh::before,.bv-mesh::after{display:none!important} .bv-mesh{background:var(--color-background)!important} .bv-glass{background:var(--color-surface-container-low)!important} *{animation:none!important}" });
  const found = await new AxeBuilder({ page }).include('[data-testid="first-run"]').analyze();
  expect(found.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(" ")}`)).toEqual([]);
  // The scan measures Latin letters only; the Arabic screen has the colours of the other dark one.
  if (!name.endsWith("-ar")) expect(found.passes.find((p) => p.id === "color-contrast")?.nodes.length ?? 0).toBeGreaterThan(2);
}

test("warns of an agent without an instruction, starts all the same, and sums the first run up", async ({ page }) => {
  const api = await serve(page, { runs: [run("RUNNING", "0", 1), run("COMPLETED", "0.0123", 2)] });
  await page.goto(`${UI}/onboarding`);
  await expect(page.getByTestId("first-run-warning")).toContainText("No instruction yet: Scout.");
  await expect(card(page)).not.toContainText("Writer");
  await expect(card(page).getByRole("link", { name: en.firstRun.writeInstruction })).toHaveAttribute("href", "/companies/c1");
  await card(page).getByRole("button", { name: en.firstRun.start }).focus();
  await page.keyboard.press("Enter");
  await expect(value(page, "Status")).toHaveText("Running");
  await expect(card(page).getByRole("heading")).toBeFocused();
  await expect(value(page, "Steps")).toHaveText("1 of 2 finished");
  await expect(value(page, "Cost")).toHaveText("Unknown");
  await expect(page.getByTestId("first-run-warning")).toHaveCount(0);
  await expect(value(page, "Status")).toHaveText("Completed", { timeout: 10_000 });
  await expect(value(page, "Steps")).toHaveText("2 of 2 finished");
  await expect(value(page, "Cost")).toHaveText("$0.0123");
  await expect(card(page).getByRole("link", { name: en.inbox.openRun })).toHaveAttribute("href", "/runs/r1");
  expect(api.starts).toEqual([{ input: {} }]);
  expect(api.looks).toBe(2);
});

test("a run without a known cost says Unknown, never 0", async ({ page }) => {
  await serve(page, { runs: [run("COMPLETED", "0", 2)], had: 1 });
  await page.goto(`${UI}/onboarding`);
  await expect(value(page, "Status")).toHaveText("Completed");
  await expect(value(page, "Cost")).toHaveText("Unknown");
  await expect(card(page)).not.toContainText("$");
  await expect(card(page).getByRole("button")).toHaveCount(0);
});

test("no warning when every agent has an instruction, and no card after more runs", async ({ page, context }) => {
  await serve(page, { team: { ...company, agents: company.agents.map((a) => ({ ...a, systemPrompt: "Be brief." })) } });
  await page.goto(`${UI}/onboarding`);
  await expect(card(page).getByRole("button", { name: en.firstRun.start })).toBeVisible();
  await expect(page.getByTestId("first-run-warning")).toHaveCount(0);
  const later = await context.newPage();
  await serve(later, { had: 2 });
  const asked = later.waitForResponse((r) => r.url().includes("/dashboard/runs"));
  await later.goto(`${UI}/onboarding`);
  await asked;
  await expect(later.getByRole("link", { name: en.onboarding.viewCompanies })).toBeVisible();
  await expect(card(later)).toHaveCount(0);
});

test("stands at the end of the company wizard too", async ({ page }) => {
  const api = await serve(page);
  await page.goto(`${UI}/companies/new?desc=An%20invented%20studio%20for%20weekly%20digests`);
  await page.getByRole("button", { name: en.companyNew.continueBtn }).first().click();
  await page.getByRole("button", { name: en.companyNew.createCompany }).click();
  await expect(page.getByTestId("first-run-warning")).toContainText("Scout");
  await whole(page);
  await card(page).getByRole("button", { name: en.firstRun.start }).click();
  await expect(value(page, "Status")).toHaveText("Running");
  expect(api.starts).toHaveLength(1);
});

for (const [width, theme, locale] of [[1280, "dark", "en"], [390, "light", "de"], [320, "light", "pl"], [390, "dark", "ar"]] as const) {
  test(`before and after, ${width} ${theme} ${locale}: whole and readable`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const t = words(locale);
    await serve(page, { runs: [run("COMPLETED", "1234.5", 2)], theme, locale, team: { ...company, agents: [agent("a1", "Scout", ""), agent("a2", "Writer", "")],
      pipelines: [{ ...pipeline, name: "Weekly digest of everything that happened in the market" }] } });
    await page.goto(`${UI}/onboarding`);
    await expect(page.getByTestId("first-run-warning")).toBeVisible();
    await whole(page);
    await readable(page, `first-run-before-${width}-${theme}-${locale}`);
    await card(page).getByRole("button", { name: t.firstRun.start }).click();
    await expect(value(page, t.runsList.colSteps)).toBeVisible();
    await whole(page);
    await readable(page, `first-run-after-${width}-${theme}-${locale}`);
  });
}
