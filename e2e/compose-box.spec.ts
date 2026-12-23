import { join } from "node:path";
import { test, expect, type Page, type Route } from "@playwright/test";
import { UI } from "./ports";

/**
 * "Compose with AI" on the company page, in real browser sizes: the box is measured from the screen, not from the page wrapper
 * (a transform left by the entrance animation put its title and X above the edge), and a lost answer to Create is told in
 * the page's language. The API is answered in the browser by `page.route`. `COMPOSE_BOX_SCREEN_DIR` saves pictures.
 */
const SHOTS = process.env.COMPOSE_BOX_SCREEN_DIR;
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
const DRAFT = { name: "Posta özeti", role: "mail_digest", systemPrompt: "Okunmamış postaları her sabah özetle.\n".repeat(60), tools: ["web_search"] };
// Long enough that the page itself scrolls behind the box.
const AGENTS = Array.from({ length: 12 }, (_, i) => ({ id: `a${i}`, name: `Ajan ${i}`, role: "helper", model: "m", autonomy: "BALANCED", tools: [] }));

async function serve(page: Page, saves: boolean, theme = "dark") {
  const confirms: any[] = [];
  let summaries = 0;
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript((theme) => {
    localStorage.setItem("braavo-theme", theme);
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1", theme }, version: 0 }));
  }, theme);
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true",
      "access-control-allow-headers": "authorization,content-type,x-requested-with,accept-language", "access-control-allow-methods": "GET,POST,PATCH,DELETE" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    const json = (data: unknown) => route.fulfill({ status: 200, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(data) });
    if (path === "/companies/c1") return json({ id: "c1", name: "Atölye", status: "ACTIVE", agents: saves && confirms.length ? [...AGENTS, { ...AGENTS[0], id: "new", name: DRAFT.name }] : AGENTS, pipelines: [] });
    if (path === "/companies/c1/summary") summaries++;
    if (path === "/companies/c1/agents/compose/draft") return json({ draft: DRAFT, droppedTools: [], provider: "p", model: "m", tokens: { input: 1, output: 1 } });
    if (path === "/companies/c1/agents/compose/confirm") {
      confirms.push(req.postDataJSON());
      return saves ? json({ agent: { id: "new", ...DRAFT }, droppedTools: [] }) : route.abort("connectionreset");
    }
    return json(req.method() === "GET" ? [] : {});
  });
  return { confirms, summaries: () => summaries };
}

async function open(page: Page, saves = false, theme = "dark") {
  const served = await serve(page, saves, theme);
  await page.goto(`${UI}/companies/c1`);
  const openButton = page.getByRole("button", { name: "AI ile oluştur" });
  await openButton.click();
  const heading = page.getByRole("heading", { name: "AI ile Ajan Oluştur" });
  await expect(heading).toBeVisible();
  await page.getByRole("textbox").last().fill("Her sabah postaları özetleyen bir ajan");
  await page.getByRole("button", { name: /Taslak$/ }).click();
  await expect(page.getByTestId("agent-draft-preview")).toContainText("Posta özeti");
  return { ...served, heading };
}

test.use({ locale: "tr-TR", timezoneId: "UTC" });

for (const size of [{ width: 1024, height: 768 }, { width: 1280, height: 800 }, { width: 390, height: 844 }, { width: 800, height: 420 }]) {
  test(`${size.width} x ${size.height}: title and X are on the screen, a long draft scrolls inside the box`, async ({ page }) => {
    await page.setViewportSize(size);
    const { heading } = await open(page);
    await page.waitForTimeout(700); // entrance animations are over
    const box = heading.locator("xpath=ancestor::div[contains(@class,'bv-rise')]");
    const close = box.getByRole("button", { name: "Kapat" }).first();
    await box.evaluate((el) => { el.scrollTop = 0; });
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `box-${size.width}x${size.height}.png`) });
    for (const part of [box, heading, close]) await expect(part).toBeInViewport({ ratio: 1 });
    expect(await box.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    // The dark layer covers the whole screen.
    expect(await box.evaluate((el) => { const r = el.parentElement!.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; }))
      .toEqual([0, 0, await page.evaluate(() => document.documentElement.clientWidth), size.height]);
    const create = box.getByRole("button", { name: "Oluştur", exact: true });
    await create.scrollIntoViewIfNeeded();
    await expect(create).toBeInViewport({ ratio: 1 });
    await box.evaluate((el) => { el.scrollTop = 0; });
    await close.click();
    await expect(heading).toBeHidden();
  });
}

test("a lost answer to Create: translated reason, no 'not saved yet', the key travels with the draft", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { confirms, heading } = await open(page);
  const box = heading.locator("xpath=ancestor::div[contains(@class,'bv-rise')]");
  await expect(box).toContainText("henüz kaydedilmedi");
  await box.getByRole("button", { name: "Oluştur", exact: true }).click();
  await expect(box).toContainText("ajan zaten kaydedilmiş olabilir");
  await expect(box).not.toContainText("Failed to fetch");
  await expect(box).not.toContainText(/yeniden dene/i); // one instruction: look at the list
  await expect(box).not.toContainText("henüz kaydedilmedi");
  if (SHOTS) await page.screenshot({ path: join(SHOTS, "lost-answer.png") });
  expect(new Set(confirms.map((c) => c.idempotencyKey)).size).toBe(1); // the browser may repeat it, always with the same key
  expect(confirms[0]).toEqual({ confirmed: true, draft: DRAFT, idempotencyKey: expect.stringMatching(/^.{8,128}$/) });
});

test("light theme: the box and its text field are light", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { heading } = await open(page, false, "light");
  await page.waitForTimeout(700);
  const box = heading.locator("xpath=ancestor::div[contains(@class,'bv-rise')]");
  await box.evaluate((el) => { el.scrollTop = 0; });
  if (SHOTS) await page.screenshot({ path: join(SHOTS, "box-light.png") });
  for (const part of [box, box.getByRole("textbox")]) {
    const rgb = await part.evaluate((el) => getComputedStyle(el).backgroundColor.match(/[\d.]+/g)!.map(Number));
    expect(Math.min(...rgb.slice(0, 3))).toBeGreaterThan(230);
    expect(rgb[3] ?? 1).toBe(1);
  }
});

test("after Create the summary card is loaded again", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { confirms, summaries, heading } = await open(page, true);
  await page.waitForTimeout(700);
  const before = summaries();
  expect(before).toBeGreaterThan(0);
  await heading.locator("xpath=ancestor::div[contains(@class,'bv-rise')]").getByRole("button", { name: "Oluştur", exact: true }).click();
  await expect.poll(summaries).toBeGreaterThan(before);
  expect(confirms).toHaveLength(1);
});

test("the Connections box stays reachable on a short screen", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 420 });
  await serve(page, false);
  await page.goto(`${UI}/connections`);
  await page.getByRole("button", { name: /Bağla$/ }).first().click();
  const heading = page.getByRole("heading", { name: "Bir otomasyon bağla" });
  await page.waitForTimeout(700);
  const box = heading.locator("xpath=ancestor::div[contains(@class,'bv-rise')]");
  if (SHOTS) await page.screenshot({ path: join(SHOTS, "connections-800x420.png") });
  for (const part of [box, heading]) await expect(part).toBeInViewport({ ratio: 1 });
  const last = box.getByRole("button").last();
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
});
