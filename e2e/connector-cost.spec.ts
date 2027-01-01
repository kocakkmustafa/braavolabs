import { readFileSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Page } from "@playwright/test";
import { UI } from "./ports";

/** The card of connector costs in the web settings. Every API call is answered in the browser. */
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/");
const copyOf = (locale: string) => JSON.parse(readFileSync(join(process.cwd(), "packages/ui/messages", `${locale}.json`), "utf8")).app.connectorCost as Record<string, string>;
const says = (text: string, name: string) => text.replace("{name}", name);

type Row = { id: string; name: string; profile: string; accountRevision: string; state: string; limitUsd: number | null; closed: boolean };
const rows = (): Row[] => [
  { id: "c1", name: "A-connector-with-a-very-long-name-that-does-not-fit-on-one-line", profile: "default", accountRevision: "r1", state: "unmarked", limitUsd: null, closed: true },
  { id: "c2", name: "Mail", profile: "team", accountRevision: "r2", state: "free", limitUsd: null, closed: false },
  { id: "c3", name: "Images", profile: "default", accountRevision: "r3", state: "limited", limitUsd: 1250.5, closed: false },
  { id: "c4", name: "Search", profile: "default", accountRevision: "r4", state: "billed", limitUsd: null, closed: true },
];

/** `status`: of the list. `refuse`: the code a change is refused with. */
async function open(page: Page, locale: string, { status = 200, refuse = null as string | null, connectors = rows() } = {}) {
  const changes: string[] = [];
  const list = { status };
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: UI }]);
  await page.addInitScript(() => {
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1" }, version: 0 }));
  });
  await page.route(isApi, async (route) => {
    const request = route.request();
    const headers = {
      "access-control-allow-origin": UI, "access-control-allow-credentials": "true",
      "access-control-allow-headers": "Content-Type, Authorization, X-Requested-With", "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const path = new URL(request.url()).pathname.replace("/api/v1", "");
    if (path.startsWith("/marketplace/free-marks")) {
      if (request.method() === "GET") return route.fulfill({ status: list.status, headers, json: list.status === 200 ? { asked: true, connectors } : { error: "synthetic" } });
      const { markedFree, accountRevision } = request.postDataJSON();
      const row = connectors.find(c => path.endsWith(`/${c.id}`))!;
      changes.push(`${row.id} ${markedFree} ${accountRevision}`);
      if (refuse) return route.fulfill({ status: 409, headers, json: { error: "synthetic", code: refuse } });
      Object.assign(row, { state: markedFree ? "free" : "unmarked", closed: !markedFree, accountRevision: `${accountRevision}+` });
      return route.fulfill({ status: 200, headers, json: { success: true } });
    }
    if (path === "/users/me") return route.fulfill({ status: 200, headers, json: { id: "u1", email: "e2e@example.invalid", name: "E2E", tenant: { id: "t1", name: "E2E", slug: "e2e", plan: "INDIVIDUAL" }, createdAt: "2025-03-04T10:00:00.000Z" } });
    return route.fulfill({ status: 200, headers, json: request.method() === "GET" ? [] : {} });
  });
  await page.goto(`${UI}/settings?tab=integrations`);
  return { changes, list, card: page.getByTestId("connector-cost-card") };
}

for (const { locale, width } of [{ locale: "en", width: 1280 }, { locale: "de", width: 320 }, { locale: "ar", width: 390 }, { locale: "tr", width: 390 }]) {
  test(`a connector is marked as free at the second press and the mark is taken away, in ${locale} at ${width}px, keyboard only`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 800 });
    const copy = copyOf(locale);
    const { changes, card } = await open(page, locale);
    const long = rows()[0]!.name;
    const row = card.getByRole("listitem").filter({ hasText: long });
    await expect(card.getByRole("heading", { name: copy.title })).toBeVisible();
    await expect(card.getByText(copy.askedOn!)).toBeVisible();
    await expect(row).toContainText(copy.closed!);
    await expect(card.getByRole("button")).toHaveCount(2);

    await row.getByRole("button", { name: `${copy.mark}: ${long}` }).press("Enter");
    const yes = row.getByRole("button", { name: `${copy.confirm}: ${long}` });
    await expect(yes).toBeFocused();
    await expect(yes).toHaveAccessibleDescription(copy.sure!);
    await info.attach(`sure-${locale}`, { body: await card.screenshot(), contentType: "image/png" });
    await row.getByRole("button", { name: copy.cancel, exact: true }).press("Enter");
    await expect(row.getByRole("button", { name: `${copy.mark}: ${long}` })).toBeFocused();
    expect(changes).toEqual([]);

    await page.keyboard.press("Enter");
    await yes.press("Enter");
    const gone = row.getByRole("button", { name: `${copy.unmark}: ${long}` });
    await expect(gone).toBeFocused();
    await expect(card.getByRole("status")).toHaveText(says(copy.marked!, long));
    await expect(row).not.toContainText(copy.closed!);
    await expect(gone).toHaveAttribute("aria-disabled", "false");
    await gone.press("Enter");
    await expect(row).toContainText(copy.unmarked!);
    expect(changes).toEqual(["c1 true r1", "c1 false r1+"]);

    const { scroll, view } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, view: innerWidth }));
    expect(scroll, "no sideways scroll").toBeLessThanOrEqual(view + 1);
    const { violations } = await new AxeBuilder({ page }).include('[data-testid="connector-cost-card"]').analyze();
    expect(violations.map(v => `${v.id}: ${v.nodes.map(n => n.target).join()}`)).toEqual([]);
  });
}

for (const [code, key] of [["CONNECTOR_CHANGED", "errChanged"], ["CONNECTOR_COSTS_MONEY", "errCosts"]] as const) {
  test(`a refused mark is said (${code}) and the list is read again`, async ({ page }) => {
    const copy = copyOf("en");
    const { card } = await open(page, "en", { refuse: code });
    const row = card.getByRole("listitem").first();
    await row.getByRole("button").click();
    await row.getByRole("button").first().click();
    await expect(card.getByRole("alert")).toHaveText(copy[key]!);
    await expect(row).toContainText(copy.unmarked!);
  });
}

test("nothing is shown while it is switched off, for a member, and without a connector", async ({ page }) => {
  for (const how of [{ status: 404 }, { status: 403 }, { connectors: [] }]) {
    const answered = page.waitForResponse(r => r.url().endsWith("/marketplace/free-marks") && r.request().method() === "GET");
    const { card } = await open(page, "en", how);
    await answered;
    await expect(page.getByTestId("settings-panel")).toBeVisible();
    await expect(card).toHaveCount(0);
    await expect(page.getByText(copyOf("en").loadFailed!)).toHaveCount(0);
    await page.unrouteAll();
  }
});

test("a list that could not be read is said, and can be tried again", async ({ page }) => {
  const copy = copyOf("en");
  const { list, card } = await open(page, "en", { status: 500 });
  await expect(page.getByText(copy.loadFailed!)).toBeVisible();
  list.status = 200;
  await page.getByRole("button", { name: copy.retry }).last().click();
  await expect(card.getByRole("listitem")).toHaveCount(4);
});
