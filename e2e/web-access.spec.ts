import { test, expect, type Locator, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { UI, UI_LAB } from "./ports";

/**
 * Keyboard reach, names, dialogs, focus and contrast of the web app. Headless Chromium, API stubbed in the browser
 * (page.route; no real API, invented data). Screen reader use is not covered here.
 */
const en = JSON.parse(readFileSync(join(process.cwd(), "packages/ui/messages/en.json"), "utf8"));
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");

const agent = { id: "a1", name: "Scout", role: "Research", model: "demo-model", tools: ["web_search"], systemPrompt: "Find facts.", autonomy: "SUPERVISED" };
const company = { id: "c1", name: "Example Co", status: "ACTIVE", slug: "example", description: "Invented.", agents: [agent], pipelines: [], budgetUsd: null, createdAt: "2026-01-01T00:00:00Z" };
const run = (id: string, status: string) => ({ id, status, pipelineName: "Weekly digest", companyName: "Example Co", pipeline: { name: "Weekly digest", companyName: "Example Co" }, stepsCompleted: 1, stepsTotal: 3, costUsd: 0.12, createdAt: "2026-01-01T00:00:00Z", startedAt: "2026-01-01T00:00:00Z" });
const approval = (id: string) => ({ id, runId: "r1", type: "SPEND", status: "PENDING", description: `Invented request ${id}`, action: "spend", amountUsd: "5", createdAt: "2026-01-01T00:00:00Z", metadata: null });
const pipeline = { id: "p1", name: "Weekly digest", companyId: "c1", company: { name: "Example Co" }, steps: [], status: "ACTIVE", runs: [], createdAt: "2026-01-01T00:00:00Z" };
const bundle = { claudeMd: Array.from({ length: 80 }, (_, i) => `# line ${i}`).join("\n"), skills: [], hooks: [], n8n: {}, generic: {} };

function answers(waiting: { items: unknown[] }): Record<string, unknown> {
  return {
    "/users/me": { id: "u1", email: "e2e@example.invalid", name: "E2E", role: "OWNER", tenant: { id: "t1", name: "E2E Workspace", slug: "e2e", plan: "INDIVIDUAL" }, createdAt: "2026-01-01T00:00:00Z" },
    "/auth/me": { id: "u1", email: "e2e@example.invalid", name: "E2E", tenantId: "t1" },
    "/billing/usage": { plan: "INDIVIDUAL", period: { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }, meters: [], live: { runs: 0, toolCalls: 0 } },
    "/companies": [company],
    "/companies/c1": company,
    "/companies/c1/agents": [agent],
    "/starters": { templates: [{ id: "s1", name: "Invented studio", tagline: "Writes notes.", emoji: "📝", description: "Writes invented notes.", outcome: "A note a day", trialCost: 1, primitives: ["research"], agentCount: 1, pipelineCount: 1, pipelineSteps: 2 }] },
    "/companies/c1/models": { models: [] },
    "/research/compare/options": { companyId: "c1", maxCandidates: 3, selections: [{ provider: "ANTHROPIC", model: "demo-model-2", reasoningEfforts: [] }] },
    "/pipelines": [pipeline],
    "/dashboard/runs": { runs: [run("run-aaaaaaaaaaaa1", "COMPLETED"), run("run-aaaaaaaaaaaa2", "RUNNING")], total: 2 },
    "/approvals": waiting.items,
    "/dashboard/risk-events": [],
    "/billing/forecast": { periodStart: "2026-01-01T00:00:00Z", periodEnd: "2026-02-01T00:00:00Z", currentSpendUsd: 1, dailyAverageUsd: 0.1, projectedMonthEndUsd: 3, daysElapsed: 10, daysRemaining: 21, budgetUsd: 10, status: "under_budget", sparkline: [{ date: "2026-01-01", costUsd: 1 }], topToolsByCost: [] },
    "/dashboard/health": { status: "ok", checks: {} },
    "/dashboard/usage": { totalRuns: 2, totalCostUsd: 0.24, totalTokens: 10, byDay: [] },
    "/dashboard/finance": { totalSpendUsd: 0.24, budgetUsd: 10, byCompany: [] },
    "/ab-tests": [],
    "/export/c1/bundle": bundle,
    "/settings/ai-config": {},
  };
}

async function open(page: Page, url: string, theme: "light" | "dark" = "dark", waiting = { items: [approval("ap1")] as unknown[] }, runs: "some" | "none" | "loading" | "failed" = "some", longName?: string, refused: string[] = [], more: Record<string, unknown> = {}) {
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript((t) => {
    try {
      localStorage.setItem("cookie_consent", "essential-only");
      localStorage.setItem("braavo-theme", t);
      localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1", theme: t }, version: 0 }));
    } catch { /* storage unavailable */ }
  }, theme);
  const data = { ...answers(waiting), ...more };
  if (longName) {
    const rows = [{ ...run("run-aaaaaaaaaaaa1", "COMPLETED"), pipelineName: longName, pipeline: { name: longName, companyName: longName }, companyName: longName }];
    data["/dashboard/runs"] = { runs: rows, total: 1 };
    data["/companies/c1"] = { ...company, agents: [{ ...agent, name: longName, role: longName }] };
  }
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    if (req.method() === "POST" && /^\/approvals\/[^/]+\/decide$/.test(path)) {
      waiting.items = waiting.items.filter((a: any) => !path.includes(`/${a.id}/`));
      data["/approvals"] = waiting.items;
      return route.fulfill({ status: 200, headers: cors, json: { success: true, decision: "APPROVED" } });
    }
    // as a server without the opening of a card: the answer goes straight through
    if (/^\/approvals\/[^/]+\/open$/.test(path)) return route.fulfill({ status: 404, headers: cors, json: { error: "not found" } });
    if (refused.includes(`${req.method()} ${path}`)) return route.fulfill({ status: 500, headers: cors, json: { error: "invented" } });
    if (path === "/dashboard/runs" && runs === "loading") return; // never answered
    if (path === "/dashboard/runs" && runs === "failed") return route.fulfill({ status: 500, headers: cors, json: { error: "invented" } });
    if (path === "/dashboard/runs" && runs === "none") return route.fulfill({ status: 200, headers: cors, json: { runs: [], total: 0 } });
    const json = path in data ? data[path] : req.method() === "GET" ? [] : {};
    return route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(json) });
  });
  await page.goto(url.startsWith("http") ? url : `${UI}${url}`);
}

const focusedInside = (page: Page, selector: string) => page.evaluate((s) => !!document.activeElement?.closest(s), selector);

test.describe("keyboard reach", () => {
  test("an agent card opens and closes from the keyboard", async ({ page }) => {
    await open(page, "/companies/c1");
    const card = page.getByRole("button", { name: /scout/i });
    await card.focus();
    await expect(card).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("Enter");
    await expect(card).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText("Find facts.")).toBeVisible();
    await page.keyboard.press("Space");
    await expect(card).toHaveAttribute("aria-expanded", "false");
    await card.click();
    await expect(card).toHaveAttribute("aria-expanded", "true");
  });

  test("a webhook template opens from the keyboard", async ({ page }) => {
    await open(page, "/webhooks");
    const row = page.getByRole("button", { name: new RegExp(en.dataCopy.webhooks.shopify_order_created.name) });
    await row.focus();
    await page.keyboard.press("Enter");
    await expect(row).toHaveAttribute("aria-expanded", "true");
  });

  test("the scrolling export box takes the keyboard", async ({ page }) => {
    await open(page, "/companies/c1/export");
    const box = page.getByRole("region", { name: "CLAUDE.md" });
    await box.focus();
    await expect(box).toBeFocused();
  });
});

test.describe("dialogs", () => {
  for (const d of [
    { name: "compose with AI", url: "/companies/c1", opener: en.app.companyDetail.composeWithAi, title: en.app.companyDetail.composerTitle },
    { name: "new A/B test", url: "/ab-tests", opener: en.app.abTests.newTest, title: en.app.abTests.modalTitle },
  ]) {
    test(`${d.name}: named, holds the keyboard, closes with Escape and gives the focus back`, async ({ page }) => {
      await open(page, d.url);
      const opener = page.getByRole("button", { name: d.opener }).first();
      await opener.focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: d.title });
      await expect(dialog).toHaveAttribute("aria-modal", "true");
      await expect.poll(() => focusedInside(page, '[role="dialog"]')).toBe(true);
      for (let i = 0; i < 20; i++) {
        await page.keyboard.press(i % 7 === 6 ? "Shift+Tab" : "Tab");
        expect(await focusedInside(page, '[role="dialog"]'), `after ${i + 1} steps`).toBe(true);
      }
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(opener).toBeFocused();
    });
  }

  test("every field of the new A/B test has a name", async ({ page }) => {
    await open(page, "/ab-tests");
    await page.getByRole("button", { name: en.app.abTests.newTest }).first().click();
    const dialog = page.getByRole("dialog");
    for (const key of ["fieldName", "fieldDescription", "fieldCompany", "fieldAgent"]) await expect(dialog.getByLabel(en.app.abTests[key], { exact: true }).first(), key).toBeVisible();
    const fields = dialog.locator("input, select, textarea");
    for (let i = 0; i < (await fields.count()); i++) await expect(fields.nth(i), `field ${i}`).toHaveAccessibleName(/\S/);
  });
});

test.describe("focus", () => {
  test("after an answer the keyboard stays on the approvals page", async ({ page }) => {
    await open(page, "/approvals", "dark", { items: [approval("ap1"), approval("ap2")] });
    const approve = page.getByRole("button", { name: en.app.approvals.approve }).first();
    await approve.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: en.app.approvals.approve })).toHaveCount(1);
    await expect.poll(() => page.evaluate(() => document.activeElement !== null && document.activeElement !== document.body)).toBe(true);
  });

  test("closing the command palette gives the focus back", async ({ page }) => {
    await open(page, "/approvals");
    const from = page.getByRole("button", { name: en.app.approvals.approve }).first();
    await from.focus();
    await page.keyboard.press("Control+k");
    await expect(page.getByRole("combobox", { name: en.app.cmdk.searchPlaceholder })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(from).toBeFocused();
  });

  test("a permalink on a legal page shows itself when it has the focus", async ({ page }) => {
    for (const path of ["/terms", "/privacy", "/privacy/integrations", "/cookies", "/gdpr", "/kvkk", "/support", "/legal/account-deletion"]) {
      await open(page, path);
      const link = page.locator("h2 a", { hasText: "¶" }).first();
      // reached by the keyboard, so that :focus-visible applies
      await link.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(link, path).toBeFocused();
      await expect.poll(() => link.evaluate((el) => getComputedStyle(el).opacity), { message: path }).toBe("1");
    }
  });
});

test.describe("names", () => {
  test("switches and lists say what they are", async ({ page }) => {
    await open(page, "/settings?tab=notifications");
    const switches = page.getByTestId("settings-panel").locator("button.bv-switch");
    await expect(switches.first()).toBeVisible();
    for (let i = 0; i < (await switches.count()); i++) await expect(switches.nth(i), `switch ${i}`).toHaveAccessibleName(/\S/);
    await open(page, "/settings?tab=integrations");
    await expect(page.getByTestId("settings-panel").locator("select").first()).toHaveAccessibleName(/\S/);
    await open(page, "/pipelines");
    await expect(page.locator("select").first()).toHaveAccessibleName(/\S/);
  });

  test("the bell says how many wait", async ({ page }) => {
    await open(page, "/approvals");
    await expect(page.getByRole("button", { name: new RegExp(`^${en.app.notifications.title}, .*1`) })).toBeVisible();
  });
});

// Only the rules this spec is about; landmarks, headings and page titles are not checked here.
const RULES = ["button-name", "select-name", "label", "aria-required-children", "aria-required-parent", "aria-allowed-role", "color-contrast", "label-content-name-mismatch", "scrollable-region-focusable", "link-in-text-block"];

// Contrast is not measured where something lies over a text or a gradient lies under it: the edge of a glass panel
// over its texts, the drifting light of the page under them. The scan takes both away and paints the page with the
// strongest of that light, so a text is measured against the hardest place it can stand on.
async function uncover(page: Page) {
  await page.addStyleTag({ content: "*, *::before, *::after { animation: none !important; transition: none !important; } .bv-glass::before, .bv-glass::after { display: none !important; }" });
  await page.evaluate(() => {
    const root = getComputedStyle(document.documentElement);
    const base = root.getPropertyValue("--color-background").trim().match(/^#(..)(..)(..)$/)!.slice(1).map((h) => parseInt(h, 16));
    // computed on an element, so that the colours read as rgba() whatever form the build wrote them in
    const probe = document.body.appendChild(document.createElement("div"));
    probe.style.backgroundImage = "var(--bv-mesh-bg)";
    const stops = [...getComputedStyle(probe).backgroundImage.matchAll(/rgba\((\d+), (\d+), (\d+), ([\d.]+)\)/g)].map((m) => m.slice(1).map(Number)).filter((s) => s[3] > 0);
    probe.remove();
    const [r, g, b, a] = stops.sort((x, y) => y[3] - x[3])[0];
    const flat = [r, g, b].map((c, i) => Math.round(c * a + base[i] * (1 - a)));
    const style = document.createElement("style");
    style.textContent = `.bv-mesh, .bv-dash-shell { background-image: none !important; background-color: rgb(${flat}) !important; }`;
    document.head.append(style);
  });
}

async function scan(page: Page): Promise<string[]> {
  // entrance animations would be measured half faded
  await uncover(page);
  await page.waitForTimeout(300);
  const result = await new AxeBuilder({ page }).withRules(RULES).analyze();
  return result.violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.target.join(" ")} ${n.any[0]?.data?.fgColor ? `${n.any[0].data.fgColor} on ${n.any[0].data.bgColor} = ${n.any[0].data.contrastRatio}` : ""}`));
}

const PAGES = [
  "/companies/c1", "/webhooks", "/ab-tests", "/settings?tab=notifications", "/settings?tab=integrations", "/settings/identity",
  "/dashboard", "/runs", "/approvals", "/pipelines", "/companies/c1/export", "/companies/new", "/blog", "/docs", "/kvkk", "/terms",
];
// pages of the switched-on layouts, on the server that has them on
const LAB_PAGES = ["/inbox", "/start", "/agents"];

for (const theme of ["dark", "light"] as const) {
  test.describe(`scan, ${theme}`, () => {
    for (const path of PAGES) {
      test(path, async ({ page }) => {
        await open(page, path, theme);
        await page.waitForLoadState("networkidle");
        // the panel itself, not its error screen
        if (path === "/dashboard" || path === "/runs") await expect(page.locator(".bv-runs-link")).toHaveCount(2);
        expect(await scan(page)).toEqual([]);
      });
    }
    for (const path of LAB_PAGES) {
      test(`switched on ${path}`, async ({ page }) => {
        await open(page, `${UI_LAB}${path}`, theme);
        await page.waitForLoadState("networkidle");
        expect(await scan(page)).toEqual([]);
      });
    }
    test("the two dialogs", async ({ page }) => {
      await open(page, "/ab-tests", theme);
      await page.getByRole("button", { name: en.app.abTests.newTest }).first().click();
      expect(await scan(page)).toEqual([]);
      await open(page, "/companies/c1", theme);
      await page.getByRole("button", { name: en.app.companyDetail.composeWithAi }).click();
      expect(await scan(page)).toEqual([]);
    });
  });
}

// The scan has to see under what lies over and under a text: a faint word put there fails it.
for (const theme of ["dark", "light"] as const) {
  const faint = theme === "dark" ? "#555b66" : "#a9adb5";
  for (const { where, url, into } of [
    { where: "in a glass panel", url: "/dashboard", into: ".bv-glass.bv-panel" },
    { where: "on the drifting light of a page", url: "/terms", into: ".bv-mesh footer" },
  ]) {
    test(`the scan finds a faint word ${where}, ${theme}`, async ({ page }) => {
      await open(page, url, theme);
      await page.waitForLoadState("networkidle");
      await page.locator(into).first().evaluate((el, color) => {
        const word = el.appendChild(document.createElement("span"));
        word.id = "faint-word";
        word.textContent = "Faint invented word";
        word.style.cssText = `position: relative; z-index: 1; color: ${color}; font-size: 12px;`;
      }, faint);
      const found = (await scan(page)).filter((line) => line.includes("#faint-word"));
      expect(found).toHaveLength(1);
      // measured against the page with its light on it, not against the bare colour under it
      const bare = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--color-background").trim().toLowerCase());
      if (url === "/terms") expect(found[0]).not.toContain(`on ${bare}`);
    });
  }
}

// the notes of the model picker in its two failed states
for (const theme of ["dark", "light"] as const) {
  test(`scan, ${theme}: the model choices cannot be loaded`, async ({ page }) => {
    await open(page, `${UI_LAB}/settings/models`, theme, undefined, "some", undefined, ["GET /research/compare/options"]);
    await expect(page.getByTestId("model-picker-load-error")).toHaveText(en.app.models.pickerLoadError);
    await page.waitForLoadState("networkidle");
    expect(await scan(page)).toEqual([]);
  });

  test(`scan, ${theme}: the chosen model cannot be saved`, async ({ page }) => {
    await open(page, `${UI_LAB}/settings/models`, theme, undefined, "some", undefined, ["PATCH /companies/c1/agents/a1"]);
    await page.getByTestId("model-picker-apply").click();
    await expect(page.getByTestId("model-picker-status")).toHaveText(en.app.models.pickerError);
    await page.waitForLoadState("networkidle");
    expect(await scan(page)).toEqual([]);
  });
}

// what a page says when something failed or a field is not right yet
const abTest = { id: "t1", name: "Tone", status: "DRAFT", variantCount: 2, totalRuns: 0, companyName: "Example Co", agentName: "Scout", variants: [] };
const SAID: Array<{ name: string; url: string; refused?: string[]; more?: Record<string, unknown>; say: (page: Page) => Promise<Locator> }> = [
  { name: "the models cannot be loaded", url: `${UI_LAB}/settings/models`, refused: ["GET /companies/c1/models"], say: async (page) => page.getByTestId("models-error") },
  { name: "the state of a company cannot be loaded", url: `${UI_LAB}/companies/c1/status`, refused: ["GET /companies/c1"], say: async (page) => page.getByTestId("company-error") },
  { name: "an A/B test without a name", url: "/ab-tests", say: async (page) => {
    await page.getByRole("button", { name: en.app.abTests.newTest }).first().click();
    await page.getByRole("button", { name: en.app.abTests.createTest }).click();
    return page.getByText(en.app.abTests.errNameRequired);
  } },
  { name: "an A/B test cannot be started", url: "/ab-tests", refused: ["PATCH /ab-tests/t1/start"], more: { "/ab-tests": [abTest] }, say: async (page) => {
    await page.getByRole("button", { name: en.app.abTests.expand }).first().click();
    await page.getByRole("button", { name: en.app.abTests.startTest }).first().click();
    return page.getByText(en.surface.error.generic);
  } },
  { name: "a company without a description", url: "/companies/new", say: async (page) => {
    await page.getByRole("button", { name: en.app.companyNew.continueBtn }).click();
    return page.getByText(en.app.companyNew.enterDesc);
  } },
  { name: "a description that is too short", url: "/companies/new", say: async (page) => {
    await page.getByPlaceholder(en.app.companyNew.descPlaceholder).fill("Short");
    return page.getByText(/at least 10 characters \(5 more needed\)/);
  } },
  { name: "a company cannot be planned", url: "/companies/new", refused: ["POST /companies/build"], say: async (page) => {
    await page.getByPlaceholder(en.app.companyNew.descPlaceholder).fill("An invented bakery");
    await page.getByRole("button", { name: en.app.companyNew.continueBtn }).click();
    return page.getByText(en.app.companyNew.failStart);
  } },
  { name: "the sign-in of a team cannot be loaded", url: "/settings/identity", refused: ["GET /sso/oidc"], say: async (page) => page.getByRole("alert").filter({ hasText: en.surface.error.generic }) },
  { name: "a reset link cannot be sent", url: "/reset-password", refused: ["POST /auth/forgot-password"], say: async (page) => {
    await page.locator('input[type="email"]').fill("e2e@example.invalid");
    await page.locator('button[type="submit"]').click();
    return page.getByText(en.auth.errors.generic);
  } },
  { name: "a new password that breaks the rules", url: "/reset-password?token=invented", say: async (page) => {
    await page.locator('input[type="password"]').first().fill("abc");
    await page.locator('button[type="submit"]').click();
    return page.getByText(en.auth.validation.rules.intro);
  } },
  { name: "two new passwords that differ", url: "/reset-password?token=invented", say: async (page) => {
    await page.locator('input[type="password"]').first().fill("Invented12345");
    await page.locator('input[type="password"]').nth(1).fill("Invented12346");
    await page.locator('button[type="submit"]').click();
    return page.getByText(en.auth.validation.passwordsMismatch);
  } },
];
for (const theme of ["dark", "light"] as const) {
  for (const { name, url, refused, more, say } of SAID) {
    test(`scan, ${theme}: ${name}`, async ({ page }) => {
      await open(page, url, theme, undefined, "some", undefined, refused, more);
      const said = await say(page);
      await expect(said).toBeVisible();
      // the theme's own colour for an error, not one that suits only the other theme
      expect(await said.evaluate((el) => getComputedStyle(el).color)).toBe(theme === "dark" ? "rgb(255, 138, 138)" : "rgb(186, 26, 26)");
      await page.waitForLoadState("networkidle");
      expect(await scan(page)).toEqual([]);
    });
  }
}

// a list without rows must not be half a table
for (const path of ["/runs", "/dashboard"]) {
  for (const state of ["none", "loading", "failed"] as const) {
    test(`scan ${path}, runs ${state}`, async ({ page }) => {
      await open(page, path, "dark", undefined, state);
      // what says that the page has settled into this state; the panel of the dashboard drops the list when it cannot load it
      const sign = state !== "failed" ? page.locator(".bv-runs-head") : path === "/runs" ? page.getByTestId("runs-load-error") : page.getByText(en.surface.loadFailed).first();
      await expect(sign).toBeVisible();
      if (state !== "loading") await page.waitForLoadState("networkidle");
      expect(await scan(page)).toEqual([]);
    });
  }
}

// long names at phone width: nothing may be pushed off the screen
const LONG = "Quarterly-customer-research-digest-and-follow-up-pipeline-for-the-whole-sales-organisation";
for (const theme of ["dark", "light"] as const) {
  for (const width of [320, 360, 390]) {
    for (const path of ["/runs", "/dashboard", "/companies/c1"]) {
      test(`long names, ${theme} ${width} ${path}`, async ({ page }) => {
        await page.setViewportSize({ width, height: 800 });
        await open(page, path, theme, undefined, "some", LONG);
        const items = page.locator(path === "/companies/c1" ? 'button[aria-expanded] >> xpath=..' : ".bv-runs-row:not(.bv-runs-head)");
        await expect(items.filter({ hasText: new RegExp(LONG, "i") }).first()).toBeVisible();
        // every shown part of a row or card ends inside it, and it ends inside the screen
        const outside = await items.evaluateAll((nodes, w) => nodes.flatMap((node) => {
          const box = node.getBoundingClientRect();
          const bad = Array.from(node.children).filter((c) => c.getClientRects().length > 0 && c.getBoundingClientRect().right > box.right + 1).map((c) => c.textContent?.slice(0, 40));
          return box.right > w + 1 ? [...bad, "the box itself"] : bad;
        }), width);
        expect(outside).toEqual([]);
      });
    }
  }
}

// where a screen reader finds its way: one main, every text in a part of the page, headings in order, and a tab that says where it is
const STRUCTURE = ["region", "landmark-one-main", "landmark-no-duplicate-contentinfo", "landmark-unique", "landmark-main-is-top-level", "landmark-no-duplicate-main", "page-has-heading-one", "heading-order", "image-redundant-alt", "document-title"];
async function outline(page: Page, settled = false): Promise<string[]> {
  // a page that keeps asking (a run does) is read once what the test waits for stands on it
  if (!settled) await page.waitForLoadState("networkidle");
  const result = await new AxeBuilder({ page }).withRules(STRUCTURE).analyze();
  return result.violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.target.join(" ")}`));
}

const PUBLIC_PAGES = ["/", "/about", "/blog", "/blog/five-risk-stops-explained", "/changelog", "/compare", "/contact", "/docs", "/docs/getting-started", "/gdpr", "/kvkk", "/legal/account-deletion", "/status", "/support", "/terms", "/no-such-page"];
const step = { id: "st1", order: 0, name: "Draft", status: "COMPLETED", agentId: "a1", agent: { name: "Scout", role: "Research" }, toolCalls: [], reasoning: "Invented reasoning.", output: "Invented.", costUsd: 0.1, createdAt: "2026-01-01T00:00:00Z" };
const wholeRun = { id: "r1", status: "COMPLETED", pipelineId: "p1", pipeline: { id: "p1", name: "Weekly digest", steps: [], company: { id: "c1", name: "Example Co" } }, steps: [step], approvals: [], costUsd: 0.2, startedAt: "2026-01-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z" };

test.describe("structure", () => {
  for (const path of [...PUBLIC_PAGES, "/bench", "/start", "/settings", "/settings/identity", "/companies/c1"]) {
    test(path, async ({ page }) => {
      await open(page, path);
      expect(await outline(page)).toEqual([]);
    });
  }
  test("the heading of the about page is named by its own words", async ({ page }) => {
    await open(page, "/about");
    const words = ["mf6caaee885a1", "md7f19caf7275", "m1bcc79112898"].map((id) => en.uiCopy[id].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    await expect(page.getByRole("heading", { level: 1 })).toHaveAccessibleName(new RegExp(words.join("\\s*")));
  });
  test("the switched-on start page has one main", async ({ page }) => {
    await open(page, `${UI_LAB}/start`);
    await expect(page.getByTestId("start-intent")).toBeVisible();
    expect(await outline(page)).toEqual([]);
  });
  test("the memory of a company and the people of a company", async ({ page }) => {
    await open(page, "/companies/c1");
    for (const tab of [en.app.companyDetail.tabCrm, en.app.companyDetail.tabMemory]) {
      await page.locator("button").filter({ hasText: tab }).last().click();
      expect(await outline(page), tab).toEqual([]);
    }
  });
  test("the dialog of a new A/B test", async ({ page }) => {
    await open(page, "/ab-tests");
    await page.getByRole("button", { name: en.app.abTests.newTest }).first().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(await outline(page)).toEqual([]);
  });
  test("a run with an opened step", async ({ page }) => {
    await open(page, "/companies/c1/runs/r1", "dark", undefined, "some", undefined, [], { "/runs/r1": wholeRun });
    await page.getByRole("button", { name: /Draft/ }).first().click();
    await expect(page.getByText(en.app.runDetail.reasoning, { exact: true })).toBeVisible();
    expect(await outline(page, true)).toEqual([]);
  });
  // a page whose content is not there, or that broke, still says what it is
  for (const { url, refused, more } of [
    { url: "/runs/r9", refused: ["GET /runs/r9"] },
    { url: "/companies/c1/runs/r9", refused: ["GET /runs/r9"] },
    { url: "/pipelines/p9", refused: ["GET /pipelines/p9"] },
    { url: "/ab-tests/t9", refused: ["GET /ab-tests/t9"] },
    { url: "/ab-tests/t8", more: { "/ab-tests/t8": {}, "/ab-tests/t8/results": {} } },
  ]) {
    test(`a heading without the content ${url}`, async ({ page }) => {
      await open(page, url, "dark", undefined, "some", undefined, refused ?? [], more ?? {});
      await expect(page.locator("h1")).toHaveCount(1);
    });
  }
  test("the cookie question lies in a part of the page", async ({ page }) => {
    await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
    await page.goto(`${UI}/terms`);
    await expect(page.getByRole("button", { name: en.static.cookieConsent.acceptAll })).toBeVisible();
    expect(await outline(page)).toEqual([]);
  });
  for (const path of ["/login", "/register"]) {
    test(`${path} signed out says the name once`, async ({ page }) => {
      await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
      await page.goto(`${UI}${path}`);
      await expect(page.locator('img[src="/braavolabs-logo.png"]').first()).toBeAttached();
      expect(await outline(page)).toEqual([]);
    });
  }
});

const TITLES: Array<[string, string]> = [
  ["/dashboard", en.nav.commandCenter], ["/runs", en.app.runsList.title], ["/runs/r1", en.app.runDetail.title], ["/companies", en.nav.workspaces],
  ["/companies/new", en.nav.newWorkspace], ["/companies/c1/export", en.app.exportBundle.title], ["/companies/c1/status", en.app.companyStatus.title],
  ["/companies/c1/runs/r1", en.app.runDetail.title], ["/approvals", en.nav.approvals], ["/inbox", en.nav.inbox], ["/start", en.nav.start],
  ["/agents", en.app.agents.title], ["/drafts", en.nav.drafts], ["/analytics", en.nav.analytics], ["/risks", en.nav.risks], ["/pipelines", en.nav.workflows],
  ["/integrations", en.nav.integrations], ["/integrations/import", en.app.importAutomation.title], ["/connections", en.nav.connections],
  ["/ab-tests", en.nav.abTests], ["/webhooks", en.nav.webhooks], ["/billing", en.nav.billing], ["/settings", en.nav.settings],
  ["/settings/identity", en.app.settings.identity.title], ["/settings/models", en.app.models.title], ["/onboarding", en.nav.quickStart],
  ["/ordered-reviews", en.app.orderedReviews.title], ["/auth/verified", en.auth.login.tabSignIn], ["/no-such-page", en.uiCopy.mb10483661821],
];
test("every signed-in page names itself in the tab", async ({ page }) => {
  test.setTimeout(180_000);
  await open(page, `${UI_LAB}/dashboard`);
  for (const [path, title] of TITLES) {
    await page.goto(`${UI_LAB}${path}`);
    await expect.soft(page, path).toHaveTitle(`${title} | Braavolabs`);
  }
});
