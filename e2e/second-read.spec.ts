import { test, expect, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { UI } from "./ports";

/** KOD-10: the opinion of a second model beside a finished step, and choosing that model for a step and an agent. The API is answered in the browser. */
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
const long = `The total in the third line does not match the sum of the rows above it. ${"x".repeat(160)}`;
const step = (id: string, stepIndex: number, secondRead?: object) => ({ id, stepIndex, agentRole: "writer", name: id, status: "COMPLETED", reasoning: "Wrote the draft.", costUsd: 0.02, toolCalls: [], ...(secondRead ? { secondRead } : {}) });

function server(on = true) {
  const sent: { method: string; path: string; body: any }[] = [];
  const run: Record<string, unknown> = {
    id: "r1", status: "PAUSED", companyId: "c1", approvals: [], costUsd: 0.06, pipeline: { id: "p1", name: "Weekly report", company: { id: "c1", name: "Workshop" } },
    steps: [step("s1", 0, on ? { state: "risky", model: "reader-with-a-long-name-4.5", reason: long, costUsd: 0.01 } : undefined), step("s2", 1, on ? { state: "ok", model: "reader-b", reason: "Does what was asked.", costUsd: 0.01 } : undefined),
      step("s3", 2, on ? { state: "not_read", model: "reader-b", code: "no_room" } : undefined)],
    ...(on ? { secondRead: { ok: 1, risky: 1, notRead: 1, waits: true } } : {}),
  };
  const offered = on ? { secondRead: true } : {};
  const pipeline = { id: "p1", name: "Weekly report", trigger: "MANUAL", enabled: true, pipelineType: "SEQUENTIAL", company: { id: "c1", name: "Workshop" }, runs: [], ...offered, steps: [{ name: "Write the draft", agentRole: "writer", order: 0 }] as any[] };
  const company = { id: "c1", name: "Workshop", status: "ACTIVE", pipelines: [], ...offered, agents: [{ id: "a1", name: "Ada", role: "writer", tools: [], modelModeConfig: null as unknown }] };
  const answer = (method: string, path: string, body: any): [number, unknown] => {
    if (method !== "GET" && !path.startsWith("/collaboration/")) sent.push({ method, path, body });
    if (path === "/runs/r1/resume") { run.status = "RUNNING"; run.secondRead = { ok: 1, risky: 1, notRead: 1, waits: false }; return [200, { success: true }]; }
    if (path === "/runs/r1") return [200, run];
    if (path.startsWith("/runs/")) return [404, {}];
    if (path === "/pipelines/p1") { if (method === "PATCH") pipeline.steps = body.steps; return [200, pipeline]; }
    if (path.includes("estimate")) return [200, { lowUsd: 0.1, highUsd: 0.2, model: "model-a", isFree: false, unknownModel: false, configured: true }];
    if (path === "/companies/c1/second-readers") return on ? [200, { models: [{ model: "reader-b", provider: "OPENAI", priced: true }, { model: "own-reader", provider: "CUSTOM", priced: false }] }] : [404, {}];
    if (path === "/companies/c1/agents/a1") { company.agents[0]!.modelModeConfig = body.modelModeConfig; return [200, company.agents[0]]; }
    if (path === "/companies/c1/agents") return [200, company.agents];
    if (path === "/companies/c1") return [200, company];
    return path.includes("computer") || path.includes("options") ? [404, {}] : [200, []];
  };
  return { sent, answer };
}

async function open(page: Page, path: string, from: ReturnType<typeof server>, { locale = "en", theme = "light" } = {}) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: UI }]);
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript((theme) => {
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1", theme }, version: 0 }));
  }, theme);
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const headers = {
      "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true",
      "access-control-allow-headers": "authorization, content-type, *", "access-control-allow-methods": "*", "content-type": "application/json",
    };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const [status, body] = from.answer(req.method(), new URL(req.url()).pathname.replace(/^\/api\/v1/, ""), req.postData() ? req.postDataJSON() : null);
    return route.fulfill({ status, headers, body: JSON.stringify(body) });
  });
  await page.goto(`${UI}${path}`);
}
const noSideways = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
const scan = async (page: Page, part: string) => expect((await new AxeBuilder({ page }).include(part).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()).violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join()}`)).toEqual([]);

for (const theme of ["light", "dark"]) {
  test(`the opinion stands beside its step and the run goes on by its button, ${theme}, narrow`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    const from = server();
    await open(page, "/runs/r1", from, { theme });
    const notes = page.getByTestId("second-read");
    await expect(notes).toHaveCount(3);
    await expect(notes.nth(0)).toContainText("Second model: risky");
    await expect(notes.nth(0)).toContainText("The total in the third line");
    await expect(notes.nth(0)).toContainText("It proves nothing and approves nothing.");
    await expect(notes.nth(2)).toContainText("The limit of the run leaves no room for this call.");
    await noSideways(page);
    await scan(page, "[data-testid=second-read]");
    await scan(page, "[data-testid=second-read-run]");
    const mark = page.getByTestId("second-read-run");
    await expect(mark.getByRole("status")).toContainText("Paused: a second model called a finished step risky.");
    await page.getByTestId("run-resume").click();
    await expect(page.getByTestId("run-resume")).toHaveCount(0);
    await expect(mark.getByRole("status")).toHaveCount(0);
    await expect(mark).toContainText("Finished steps it called risky: 1");
    expect(from.sent.map((one) => one.path)).toEqual(["/runs/r1/resume"]);
  });
}

test("the run page of the company, in Arabic: from the right, a Latin reason from the left", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await open(page, "/companies/c1/runs/r1", server(), { locale: "ar" });
  const note = page.getByTestId("second-read").first();
  await expect(note).toBeVisible();
  expect(await note.evaluate((e) => getComputedStyle(e).direction)).toBe("rtl");
  expect(await note.getByText("The total in the third line").evaluate((e) => getComputedStyle(e).direction)).toBe("ltr");
  await noSideways(page);
});

test("a step gets its second model, and it stands in the list after that", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const from = server();
  await open(page, "/pipelines/p1", from);
  await page.getByRole("button", { name: "Edit steps" }).click();
  const choice = page.getByRole("combobox", { name: "Second model that reads the result" });
  await expect(choice.getByRole("option")).toHaveText(["As set for the agent", "reader-b", "own-reader (price unknown)"]);
  await choice.selectOption("reader-b");
  await page.getByRole("checkbox", { name: /the run waits for me/ }).check();
  await noSideways(page);
  await scan(page, "fieldset:has(> legend)");
  await page.getByRole("button", { name: "Save steps" }).click();
  await expect(page.getByText("Second model: reader-b")).toBeVisible();
  expect(from.sent.at(-1)!.body.steps[0].config).toEqual({ reviewModel: "reader-b", reviewWait: true });
});

test("an agent gets its second model by the keyboard, and only the button saves", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const from = server();
  await open(page, "/companies/c1", from);
  await page.getByRole("button", { name: /ada/i }).first().click();
  const part = page.getByTestId("agent-reader");
  await expect(part.getByRole("option", { name: "reader-b" })).toBeAttached();
  await part.getByRole("combobox").focus();
  await page.keyboard.press("r");
  await expect(part.getByRole("combobox")).toHaveValue("reader-b");
  expect(from.sent).toEqual([]);
  await scan(page, "[data-testid=agent-reader]");
  await noSideways(page);
  await part.getByRole("button", { name: "Save" }).click();
  await expect(part.getByRole("status")).toHaveText("The second model is saved.");
  expect(from.sent).toEqual([{ method: "PATCH", path: "/companies/c1/agents/a1", body: { modelModeConfig: { reviewModel: "reader-b", reviewWait: false } } }]);
});

test("while the server offers nothing, the three pages say nothing about it", async ({ page }) => {
  const from = server(false);
  await open(page, "/runs/r1", from);
  await expect(page.getByText("Wrote the draft.").first()).toBeVisible();
  await expect(page.getByText(/second model/i)).toHaveCount(0);
  await expect(page.getByTestId("run-resume")).toHaveCount(0);
  await page.goto(`${UI}/pipelines/p1`);
  await page.getByRole("button", { name: "Edit steps" }).click();
  await expect(page.getByPlaceholder(/./).first()).toBeVisible();
  await expect(page.getByText(/second model/i)).toHaveCount(0);
  await page.goto(`${UI}/companies/c1`);
  await page.getByRole("button", { name: /ada/i }).first().click();
  await expect(page.getByText("Autonomy", { exact: false }).first()).toBeVisible();
  await expect(page.getByText(/second model/i)).toHaveCount(0);
});
