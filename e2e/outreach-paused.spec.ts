import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Page, type Route } from "@playwright/test";
import { UI } from "./ports";

/**
 * The CRM tab of a company says which email sequences stand still and why, and starts one again. The API is answered in the
 * browser, all data is invented. `OUTREACH_SCREEN_DIR` keeps the pictures.
 */
const SHOTS = process.env.OUTREACH_SCREEN_DIR;
const words = (locale: string) => JSON.parse(readFileSync(join(process.cwd(), `packages/ui/messages/${locale}.json`), "utf8")).app;
const en = words("en").outreachPaused;
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
const REASONS = ["job_lost", "delivery_uncertain", "consent_not_recorded", "contact_without_email", "address_changed", "company_not_active", "steps_unreadable", "account_closed"];

type Row = { id: string; reason: string | null; [more: string]: unknown };
const row = (id: string, name: string | null, reason: string | null, more: object = {}): Row => ({
  id, sequence: "Spring news", contact: { name, email: `${id}@example.invalid` }, step: 2, reason, pausedAt: "2026-12-02T09:00:00.000Z", resumable: reason === "job_lost", ...more,
});
type Answer = { status: number; json?: unknown; wait?: Promise<void> };
type Api = {
  rows: Row[]; asked: string[]; available: boolean; canResume: boolean; pageSize: number;
  /** What the next readings and presses get instead of the usual answer; `cut` = the line is lost. */
  reads: Array<Answer | "cut">; presses: Array<Answer | "cut" | "cut-after">;
};

async function open(page: Page, rows: Row[], { theme = "dark", locale = "en", ...over }: Partial<Omit<Api, "rows" | "asked">> & { theme?: string; locale?: string } = {}) {
  const api: Api = { rows, asked: [], available: true, canResume: true, pageSize: 50, reads: [], presses: [], ...over };
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "authorization, content-type, x-requested-with, accept-language", "access-control-allow-methods": "*" };
    const say = async ({ status, json, wait }: Answer) => { await wait; await route.fulfill({ status, headers: cors, json: json ?? { error: "invented" } }); };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api\/v1/, "");
    const press = /^\/outreach\/enrollments\/([^/]+)\/resume$/.exec(path)?.[1];
    if (press) {
      api.asked.push(`${req.method()} ${press}`);
      const given = api.presses.shift();
      if (given === "cut") return route.abort();
      if (given && given !== "cut-after") return say(given);
      api.rows = api.rows.filter((r) => r.id !== press);
      return given ? route.abort() : say({ status: 200, json: { success: true } });
    }
    if (path === "/outreach/paused") {
      const after = url.searchParams.get("after");
      api.asked.push(`list ${url.searchParams.get("companyId")} ${after ?? "-"}`);
      const given = api.reads.shift();
      if (given === "cut" || given) return given === "cut" ? route.abort() : say(given);
      if (!api.available) return say({ status: 200, json: { available: false, canResume: false, enrollments: [], next: null } });
      const from = after ? api.rows.findIndex((r) => r.id === after) + 1 : 0;
      const part = api.rows.slice(from, from + api.pageSize);
      return say({ status: 200, json: { available: true, canResume: api.canResume, enrollments: part, next: from + api.pageSize < api.rows.length ? part.at(-1)!.id : null } });
    }
    const company = { id: "c1", name: "Studio", status: "ACTIVE", slug: "studio", agents: [], pipelines: [], createdAt: "2026-11-01T00:00:00Z" };
    return say({ status: 200, json: path === "/companies/c1" ? company : path === "/companies" ? [company] : [] });
  });
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: UI }]);
  await page.addInitScript((t) => {
    localStorage.setItem("braavo-theme", t);
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1", theme: t }, version: 0 }));
  }, theme);
  await page.goto(`${UI}/companies/c1`);
  await page.getByRole("button", { name: words(locale).companyDetail.tabCrm, exact: true }).click();
  await expect.poll(() => api.asked.length).toBeGreaterThan(0);
  return api;
}
const card = (page: Page) => page.getByTestId("outreach-paused");
const item = (page: Page, name: string) => page.getByTestId("outreach-paused-item").filter({ hasText: name });
const again = (page: Page, name: string) => page.getByRole("button", { name: `${en.resume} ${name}` });
const contacts = (page: Page) => page.getByText("No contacts yet.");

/** What the page went through, for the message of a red test: a card that is gone says nothing about why. */
let trail: string[] = [];
test.beforeEach(async ({ page }) => {
  const from = Date.now();
  trail = [];
  const note = (what: string) => trail.push(`${Date.now() - from} ms ${what}`.slice(0, 400));
  page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) note(`address ${frame.url()}`); });
  page.on("request", (req) => { if (req.isNavigationRequest()) note(`document asked for: ${req.method()} ${req.url()}`); });
  page.on("load", () => note("loaded"));
  page.on("crash", () => note("crashed"));
  page.on("pageerror", (err) => note(`error ${err.stack ?? err.message}`));
  page.on("requestfailed", (req) => note(`lost ${req.url()} ${req.failure()?.errorText}`));
  page.on("response", (res) => { if (res.status() >= 400) note(`${res.status()} ${res.url()}`); });
  page.on("console", (line) => { if (line.type() !== "log") note(`console ${line.type()}: ${line.text()}`); });
  await page.addInitScript(() => addEventListener("click", (e) => {
    const on = e.target as Element;
    console.debug(`click on ${on.tagName} "${on.textContent?.slice(0, 40)}"`);
  }, true));
});
test.afterEach(async ({ page }, info) => {
  if (info.status === info.expectedStatus) return;
  const now = await page.evaluate(() => `${location.href} (${performance.getEntriesByType("navigation").map((n) => (n as PerformanceNavigationTiming).type)}, ${Math.round(performance.now())} ms old)\n${document.body.innerText.slice(0, 1500)}`)
    .catch((err) => `no answer from the page: ${err}`);
  console.log(`[${info.title}] went red. The page now: ${now}\nBefore:\n${trail.join("\n")}`);
});

test("says why each one stands still and offers to start again only what can be", async ({ page }) => {
  await open(page, [...REASONS.map((r) => row(`x-${r}`, `Lead ${r}`, r)), row("silent", "Lead silent", null, { step: null, pausedAt: null }), row("nameless", null, "delivery_uncertain")]);
  await expect(card(page).getByRole("heading", { name: en.title })).toBeVisible();
  for (const r of REASONS) await expect(item(page, `Lead ${r}`).getByTestId("outreach-paused-reason")).toHaveText(en.reason[r]);
  await expect(item(page, "Lead silent").getByTestId("outreach-paused-reason")).toHaveText(en.reason.unknown);
  // Neither a step nor a time is made up.
  await expect(item(page, "Lead silent")).not.toContainText("·");
  await expect(item(page, "Lead job_lost")).toContainText("Spring news · Step 2 · stopped Dec 2, 2026");
  await expect(item(page, "Lead job_lost")).toContainText("x-job_lost@example.invalid");
  await expect(item(page, "nameless@example.invalid")).toHaveCount(1);
  await expect(card(page).getByRole("button")).toHaveCount(1);
  await expect(again(page, "Lead job_lost")).toBeVisible();
  await expect(item(page, "Lead job_lost")).toContainText(en.resumeHelp);
});

test("starts one again: asked once, said, gone from the list, the keyboard stays in the card", async ({ page }) => {
  let go = () => {};
  const wait = new Promise<void>((done) => { go = done; });
  const api = await open(page, [row("b", "Bo", "job_lost"), row("a", "Ada", "job_lost")], { presses: [{ status: 200, json: { success: true }, wait }] });
  await again(page, "Bo").focus();
  await page.keyboard.press("Enter");
  const busy = page.getByRole("button", { name: `${en.starting} Bo` });
  await expect(busy).toHaveAttribute("aria-busy", "true");
  await expect(again(page, "Ada")).toBeDisabled();
  // Not a forced click: the side menu may lie open over the button, and a press by place would then follow its link.
  await busy.dispatchEvent("click");
  go();
  await expect(card(page).getByRole("status")).toHaveText("The sequence for Bo was started again.");
  await expect(item(page, "Bo")).toHaveCount(0);
  await expect(card(page)).toBeFocused();
  await expect(again(page, "Ada")).toBeEnabled();
  expect(api.asked).toEqual(["list c1 -", "POST b"]);
  // The last one: what happened is still said.
  api.rows = [];
  await again(page, "Ada").click();
  await expect(card(page).getByRole("status")).toHaveText("The sequence for Ada was started again.");
  await expect(page.getByTestId("outreach-paused-item")).toHaveCount(0);
});

test("refused: says so and reads the list again", async ({ page }) => {
  const api = await open(page, [row("a", "Ada", "job_lost")], { presses: [{ status: 409, json: { error: "x", code: "ENROLLMENT_NOT_RESUMABLE" } }, { status: 403, json: { error: "x", code: "SEAT_REQUIRED" } }] });
  api.rows = [row("a", "Ada", "delivery_uncertain")];
  await again(page, "Ada").click();
  await expect(card(page).getByRole("alert")).toHaveText(en.failed);
  await expect(item(page, "Ada").getByTestId("outreach-paused-reason")).toHaveText(en.reason.delivery_uncertain);
  await expect(card(page).getByRole("button")).toHaveCount(0);
  expect(api.asked).toEqual(["list c1 -", "POST a", "list c1 -"]);
});

test("a lost answer: the list says how it stands", async ({ page }) => {
  await open(page, [row("b", "Bo", "job_lost"), row("a", "Ada", "job_lost")], { presses: ["cut-after", "cut"] });
  await again(page, "Bo").click();
  await expect(card(page).getByRole("status")).toHaveText("The sequence for Bo is no longer stopped.");
  await expect(card(page).getByRole("alert")).toHaveCount(0);
  await again(page, "Ada").click();
  await expect(card(page).getByRole("alert")).not.toHaveText("");
  await expect(card(page).getByRole("status")).toHaveCount(0);
  await expect(again(page, "Ada")).toBeEnabled();
});

test("a lost answer and no list: nothing is claimed, the list stays", async ({ page }) => {
  const api = await open(page, [row("a", "Ada", "job_lost")], { presses: ["cut"] });
  api.reads = ["cut"];
  await again(page, "Ada").click();
  await expect(card(page).getByRole("alert")).not.toHaveText("");
  await expect(again(page, "Ada")).toBeEnabled();
});

test("while mails cannot be sent it says so and offers nothing", async ({ page }) => {
  await open(page, [row("a", "Ada", "job_lost")], { canResume: false });
  await expect(item(page, "Ada")).toContainText(en.notNow);
  await expect(card(page).getByRole("button")).toHaveCount(0);
});

for (const [name, over] of [
  ["nothing stands still", {}], ["sequences are switched off", { available: false }], ["the server has no such list", { reads: [{ status: 404 }] }],
] as const) {
  test(`no card when ${name}`, async ({ page }) => {
    await open(page, name === "nothing stands still" ? [] : [row("a", "Ada", "job_lost")], over as never);
    await expect(contacts(page)).toBeVisible();
    await page.waitForTimeout(300);
    await expect(card(page)).toHaveCount(0);
  });
}

test("a list that cannot be loaded is said, and tried again on a press", async ({ page }) => {
  const api = await open(page, [row("a", "Ada", "job_lost")], { reads: [{ status: 500 }, { status: 500 }] });
  await expect(card(page).getByRole("alert")).toHaveText(en.loadFailed);
  await page.getByRole("button", { name: en.retry }).click();
  await expect.poll(() => api.asked.length).toBe(2);
  await expect(card(page).getByRole("alert")).toHaveText(en.loadFailed);
  await page.getByRole("button", { name: en.retry }).click();
  await expect(item(page, "Ada")).toBeVisible();
});

test("more than one page: goes on behind the last one; a refused press brings back as many", async ({ page }) => {
  const rows = ["e", "d", "c", "b", "a"].map((id) => row(id, `Lead ${id}`, "job_lost"));
  const api = await open(page, rows, { pageSize: 2, presses: [{ status: 503 }] });
  await expect(page.getByTestId("outreach-paused-item")).toHaveCount(2);
  api.reads = [{ status: 500 }];
  await page.getByRole("button", { name: en.more }).click();
  await expect(card(page).getByRole("alert")).toHaveText(en.loadFailed);
  await expect(page.getByTestId("outreach-paused-item")).toHaveCount(2);
  await page.getByRole("button", { name: en.more }).click();
  await expect(page.getByTestId("outreach-paused-item")).toHaveCount(4);
  await expect(card(page).getByRole("alert")).toHaveCount(0);
  await again(page, "Lead b").click();
  await expect(card(page).getByRole("alert")).toHaveText(en.failed);
  await expect(page.getByTestId("outreach-paused-item")).toHaveCount(4);
  await page.getByRole("button", { name: en.more }).click();
  await expect(page.getByTestId("outreach-paused-item")).toHaveCount(5);
  await expect(page.getByRole("button", { name: en.more })).toHaveCount(0);
  expect(api.asked).toEqual(["list c1 -", "list c1 d", "list c1 d", "POST b", "list c1 -", "list c1 d", "list c1 b"]);
});

test("refused while newer ones came in front: nobody says that it is no longer stopped", async ({ page }) => {
  const api = await open(page, ["d", "c", "a"].map((id) => row(id, `Lead ${id}`, "job_lost")), { pageSize: 2, presses: [{ status: 503 }, { status: 503 }] });
  api.rows = [row("e", "Lead e", "job_lost"), ...api.rows];
  await again(page, "Lead c").click();
  await expect(card(page).getByRole("alert")).toHaveText(en.failed);
  await expect(card(page).getByRole("status")).toHaveCount(0);
  await expect(item(page, "Lead c")).toHaveCount(0);
  await page.getByRole("button", { name: en.more }).click();
  await expect(item(page, "Lead c")).toBeVisible();
  // Started by somebody else meanwhile, with more behind it: that is known.
  api.rows = api.rows.filter((r) => r.id !== "d");
  await again(page, "Lead d").click();
  await expect(card(page).getByRole("status")).toHaveText("The sequence for Lead d is no longer stopped.");
});

for (const [theme, locale, width] of [["dark", "en", 1280], ["light", "de", 320], ["light", "ar", 390], ["dark", "tr", 390]] as const) {
  test(`nothing is cut off and everything can be read: ${theme}, ${locale}, ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const t = words(locale).outreachPaused;
    await open(page, [row("a", "Ada", "job_lost"), row("b", "B".repeat(120), "delivery_uncertain", { sequence: "S".repeat(120) })], { theme, locale, presses: [{ status: 500 }] });
    await expect(card(page).getByRole("heading", { name: t.title })).toBeVisible();
    await card(page).getByRole("button").click();
    await expect(card(page).getByRole("alert")).toHaveText(t.failed);
    await page.addStyleTag({ content: "*, *::before, *::after { animation: none !important; transition: none !important; }" });
    if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await card(page).screenshot({ path: join(SHOTS, `paused-${theme}-${locale}.png`) }); }
    const wide = await card(page).evaluate((el) => [el, ...el.querySelectorAll("*")].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== "inline").map((e) => e.outerHTML.slice(0, 80)));
    expect(wide).toEqual([]);
    const { right, left } = (await card(page).evaluate((el) => { const { right, left } = el.getBoundingClientRect(); return { right, left }; }));
    expect(left).toBeGreaterThanOrEqual(0);
    expect(right).toBeLessThanOrEqual(width);
    // The edge of a glass panel lies over its texts and hides them from the scan.
    await page.addStyleTag({ content: ".bv-glass::before, .bv-glass::after { display: none !important; }" });
    const found = await new AxeBuilder({ page }).include('[data-testid="outreach-paused"]').analyze();
    expect(found.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" "))}`)).toEqual([]);
    expect(found.passes.find((p) => p.id === "color-contrast")?.nodes.length ?? 0).toBeGreaterThan(5);
  });
}
