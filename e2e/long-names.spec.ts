import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, expect, type Locator, type Page, type Route } from "@playwright/test";
import { UI, UI_LAB } from "./ports";

/**
 * A name of 200 letters without a space wraps or is cut: no page scrolls sideways.
 * The API is stood in by `page.route`, all data is invented. `LONG_NAME_SCREEN_DIR` keeps the pictures.
 */
const SHOTS = process.env.LONG_NAME_SCREEN_DIR;
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
const long = (seed: string) => seed.repeat(200).slice(0, 200);
const T = "2026-11-13T09:00:00.000Z";

async function open(page: Page, url: string, names: (seed: string, short: string) => string) {
  const person = names("Ayşegül", "Deniz");
  const companyName = names("Kuzeyyakası", "Atölye");
  const pipeline = names("Bültenakışı", "Bülten");
  const agent = names("Satışözetçisi", "Yazar");
  const contact = names("Alıcıkişi", "Ece");
  const company = {
    id: "c1", name: companyName, status: "ACTIVE", description: names("Açıklama", "Kısa açıklama"), primitives: [names("Parça", "crm")],
    agents: [{ id: "a1", name: agent, role: names("sales", "sales_agent"), tools: [names("tool", "web")], autonomy: "BALANCED", model: "m", provider: "p" }],
    pipelines: [{ id: "p1", name: pipeline, trigger: "manual", steps: [{}] }],
    _count: { agents: 1, pipelines: 1 },
  };
  const run = {
    id: "r1abcdefabcdef", pipelineId: "p1", pipelineName: pipeline, companyName, status: "COMPLETED", bucket: "done", createdAt: T, updatedAt: T,
    startedAt: T, completedAt: T, costUsd: 1.25, stepsCompleted: 1, stepsTotal: 1, approvals: [],
    steps: [{ id: "s1", name: names("Adım", "Özet"), status: "COMPLETED", type: "AGENT", order: 0, createdAt: T, toolCalls: [] }],
    pipeline: { id: "p1", name: pipeline, companyName, company: { id: "c1", name: companyName } },
  };
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    const json = (data: unknown) => route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(data) });
    if (path === "/users/me" || path === "/auth/me") return json({ id: "u1", email: "kisi@probe.test", name: person, emailVerifiedAt: T });
    if (path === "/billing/forecast") return json({ periodStart: T, periodEnd: T, currentSpendUsd: 1, dailyAverageUsd: 0.1, projectedMonthEndUsd: 3, daysElapsed: 10, daysRemaining: 21, budgetUsd: 10, status: "under_budget", sparkline: [{ date: "2026-11-13", costUsd: 1 }], topToolsByCost: [{ toolName: names("harcama", "web"), costUsd: 1, callCount: 1 }] });
    if (path === "/dashboard/health") return json({ status: "ok", activeCompanies: 1, activeRuns: 1, pendingApprovals: 1 });
    if (path === "/dashboard/usage") return json({ totalRuns: 1, completedRuns: 1, failedRuns: 0, successRate: 1 });
    if (path === "/dashboard/finance") return json({ totalCostUsd: 1.25, runCount: 1, avgCostPerRun: 1.25 });
    if (path === "/pipelines") return json(company.pipelines.map((p) => ({ ...p, company: { id: "c1", name: companyName } })));
    if (path === "/dashboard/runs") return json({ runs: [run], total: 1 });
    if (path === "/runs") return json({ runs: [run], nextCursor: null, counts: { working: 0, stuck: 0, needs_approval: 0, done: 1 } });
    if (path === "/dashboard/risk-events") return json([{ id: "k1", severity: "high", message: names("Risk", "Bütçe"), reason: names("Neden", "Sınır"), createdAt: T }]);
    if (path === "/approvals") return json([{ id: "o1", type: "SPEND", description: names("Onaylanacak", "Reklam"), amountUsd: 5, createdAt: T }]);
    if (path === "/companies") return json([company]);
    if (path === "/companies/c1") return json(company);
    if (path === `/runs/${run.id}`) return json(run);
    if (path === "/crm/companies/c1/deals") return json([{ id: "d1", title: names("Fırsat", "Yıllık"), stage: "LEAD", valueUsd: 10 }]);
    if (path === "/crm/companies/c1/contacts") return json([{ id: "n1", name: contact, email: `${names("posta", "ece")}@probe.test` }]);
    return req.method() === "GET" ? json([]) : json({});
  });
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript(() => {
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1" }, version: 0 }));
  });
  await page.goto(url);
  return { person, companyName, pipeline, agent, contact };
}

/** Nothing the reader can scroll sideways, and nothing drawn past the edge of the window outside a row that scrolls by design. */
async function pushedSideways(page: Page) {
  await page.waitForTimeout(1500);
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const found: string[] = [];
    if (document.documentElement.scrollWidth > width) found.push(`page ${document.documentElement.scrollWidth}`);
    for (const el of Array.from(document.querySelectorAll<HTMLElement>("body *"))) {
      const box = el.getBoundingClientRect();
      if (!box.width || !box.height || box.right <= width + 1) continue;
      let cut = false;
      for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
        const style = getComputedStyle(up);
        if (style.overflowX !== "visible" && up.getBoundingClientRect().right <= width + 1) { cut = true; break; }
      }
      if (!cut && getComputedStyle(el).position !== "fixed") found.push(`${el.tagName}.${String(el.className).slice(0, 30)} ${Math.round(box.right)} ${(el.textContent ?? "").slice(0, 20)}`);
    }
    return found.slice(0, 6);
  });
}

const SIZES = [{ vp: "phone", size: { width: 390, height: 844 } }, { vp: "desktop", size: { width: 1440, height: 900 } }];
const PAGES: { id: string; shows?: "person" | "companyName" | "pipeline" | "contact"; url: string; tab?: RegExp; lab?: boolean }[] = [
  { id: "home", shows: "person", url: "/dashboard" },
  { id: "companies", shows: "companyName", url: "/companies" },
  { id: "company", shows: "companyName", url: "/companies/c1" },
  { id: "company-pipelines", shows: "pipeline", url: "/companies/c1", tab: /^Pipelines|^İş akışları/i },
  { id: "company-runs", shows: "pipeline", url: "/companies/c1", tab: /^Runs|^Çalışt/i },
  { id: "company-crm", shows: "contact", url: "/companies/c1", tab: /CRM/i },
  { id: "runs", shows: "pipeline", url: "/runs" },
  { id: "pipelines", shows: "pipeline", url: "/pipelines" },
  { id: "drafts", url: "/drafts" },
  { id: "approvals", url: "/approvals" },
  { id: "company-export", url: "/companies/c1/export" },
  { id: "company-status", shows: "companyName", url: "/companies/c1/status", lab: true },
  { id: "run", shows: "pipeline", url: "/companies/c1/runs/r1abcdefabcdef" },
];

for (const { vp, size } of SIZES) {
  test.describe(`long names (${vp})`, () => {
    test.use({ viewport: size });
    for (const p of PAGES) {
      test(`${p.id}: a 200 letter name does not push the page sideways`, async ({ page }) => {
        const names = await open(page, `${p.lab ? UI_LAB : UI}${p.url}`, long);
        if (p.tab) await page.getByRole("button", { name: p.tab }).first().click();
        if (p.shows) await expect(page.getByText(names[p.shows]).first()).toBeVisible();
        // A board that scrolls by design: its long title is cut, so one card does not stretch the whole column.
        if (p.id === "company-crm") expect((await page.getByText(/^(Fırsat)+/).boundingBox())!.width).toBeLessThanOrEqual(320);
        const found = await pushedSideways(page);
        if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: join(SHOTS, `${p.id}-${vp}.png`), fullPage: true }); }
        expect(found).toEqual([]);
      });
    }
  });
}

/** Lines the text of an element is drawn on. */
const lines = (el: Locator) => el.evaluate((node) => {
  const range = document.createRange();
  range.selectNodeContents(node);
  return new Set(Array.from(range.getClientRects()).map((box) => Math.round(box.top))).size;
});

/** ONE long value beside short ones: the short ones keep their own line. */
for (const { vp, size } of [{ vp: "narrow", size: { width: 320, height: 700 } }, ...SIZES]) {
  test.describe(`one long value beside short ones (${vp})`, () => {
    test.use({ viewport: size });
    const only = (which: string) => (seed: string, short: string) => (seed === which ? long(seed) : short);

    test("contact: a long name leaves the short address on one line", async ({ page }) => {
      await open(page, `${UI}/companies/c1`, only("Alıcıkişi"));
      await page.getByRole("button", { name: /CRM/i }).first().click();
      await expect(page.getByText("ece@probe.test")).toBeVisible();
      expect(await lines(page.getByText("ece@probe.test"))).toBe(1);
      expect(await pushedSideways(page)).toEqual([]);
    });
    test("contact: a long address leaves the short name on one line", async ({ page }) => {
      await open(page, `${UI}/companies/c1`, only("posta"));
      await page.getByRole("button", { name: /CRM/i }).first().click();
      const name = page.getByText("Ece", { exact: true });
      await expect(name).toBeVisible();
      expect(await lines(name)).toBe(1);
      expect(await pushedSideways(page)).toEqual([]);
    });
    test("run row: a long pipeline name leaves the date on one line", async ({ page }) => {
      await open(page, `${UI}/companies/c1`, only("Bültenakışı"));
      await page.getByRole("button", { name: /^Runs/i }).first().click();
      const date = page.getByRole("link").filter({ hasText: "Bültenakışı" }).locator(".bv-caption").last();
      await expect(date).toBeVisible();
      // The date itself may take two lines on a phone, as it does beside a short name; not one word each.
      expect(await lines(date)).toBeLessThanOrEqual(size.width < 640 ? 2 : 1);
      expect(await pushedSideways(page)).toEqual([]);
    });
    test("run facts: a long pipeline name leaves the labels on one line", async ({ page }) => {
      await open(page, `${UI}/companies/c1/runs/r1abcdefabcdef`, only("Bültenakışı"));
      const label = page.getByText("Run ID", { exact: true });
      await expect(label).toBeVisible();
      expect(await lines(label)).toBe(1);
      expect(await lines(page.getByText("r1abcdefabcdef", { exact: true }).last())).toBe(1);
      // The long value does not run into its label.
      const name = page.getByText(/^(Bültenakışı)+/).last();
      const pipelineLabel = page.getByText("Pipeline", { exact: true });
      expect((await name.boundingBox())!.x - ((await pipelineLabel.boundingBox())!.x + (await pipelineLabel.boundingBox())!.width)).toBeGreaterThanOrEqual(8);
    });
    test("home: a long tool name and a long activity line leave the amount and the icon whole", async ({ page }) => {
      await open(page, `${UI}/dashboard`, (seed, short) => (seed === "harcama" || seed === "Bültenakışı" ? long(seed) : short));
      const icon = page.getByText("check_circle", { exact: true });
      await expect(icon).toBeVisible();
      expect((await icon.boundingBox())!.width).toBeGreaterThanOrEqual(14);
      // The spend card is not drawn on every width.
      const amount = page.getByText(/· 1$/);
      if (await amount.isVisible()) expect(await lines(amount)).toBe(1);
    });
  });
}
