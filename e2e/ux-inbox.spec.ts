import { expect, test, type Page } from "@playwright/test";
import { UI, UI_INBOX } from "./ports";

// BRA-240: both instances serve the same build. Only UI_INBOX enables NEXT_PUBLIC_UX_INBOX.
test.use({ locale: "tr-TR", timezoneId: "UTC", serviceWorkers: "block" });

const countPath = "/inbox/waiting-count";
const none = "Sizi bekleyen bir şey yok.";
const unavailable = "Sizi bekleyenler kontrol edilemedi.";
const counts = (approvals: number, stuck: number) => ({ approvals, stuck, stuckWindowHours: 24 });

async function prepare(page: Page) {
  const calls: string[] = [];
  const mock: { counts: ReturnType<typeof counts> | null } = { counts: counts(3, 2) };
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript(() => {
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", tenantId: "t1" }, version: 0 }));
  });
  await page.route("**/*", async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (!url.pathname.startsWith("/api/v1/")) {
      return url.origin === UI || url.origin === UI_INBOX ? route.continue() : route.abort();
    }
    if (url.hostname !== "api.operator.example" && url.host !== "localhost:8080") return route.abort();
    const headers = {
      "access-control-allow-origin": req.headers().origin ?? UI_INBOX,
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "*",
    };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const path = url.pathname.slice("/api/v1".length);
    calls.push(path);
    if (req.method() !== "GET") return route.fulfill({ status: 405, headers });
    if (path === countPath) return route.fulfill({ status: mock.counts ? 200 : 503, headers, json: mock.counts ?? { error: "unavailable" } });
    if (path === "/runs") return route.fulfill({ headers, json: { runs: [], nextCursor: null } });
    if (path === "/approvals" && url.searchParams.get("groupBy") === "run") {
      return route.fulfill({ headers, json: { groups: [], nextCursor: null } });
    }
    return route.fulfill({ headers, json: [] });
  });
  return { mock, requests: (path: string) => calls.filter(call => call === path).length };
}

test("one poll supplies the bell, sidebar and strip, including capped badges and exact totals", async ({ page }) => {
  await page.clock.install();
  const { mock, requests } = await prepare(page);
  await page.goto(UI_INBOX + "/inbox");
  const strip = page.getByTestId("waiting-strip");
  const bell = page.getByRole("button", { name: /^Bildirimler/ });
  const inbox = page.getByRole("link", { name: /^Gelen kutusu,/ });
  await expect(strip.getByTestId("waiting-approvals")).toHaveText("Bekleyen onaylar: 3");
  await expect(strip.getByTestId("waiting-stuck")).toHaveText("Son 24 saatte takılan veya başarısız işler: 2");
  await expect(bell).toHaveAccessibleName("Bildirimler, Sizi bekleyenler: 5");
  await expect(bell.getByText("5", { exact: true })).toBeVisible();
  await expect(inbox.getByTestId("inbox-badge")).toBeVisible();
  await expect(inbox.getByTestId("inbox-badge")).toHaveText("5");
  await expect(page.locator('a[href="/approvals"]')).toHaveCount(0);
  expect(requests(countPath)).toBe(1);

  mock.counts = counts(11, 3);
  await page.clock.fastForward(31_000);
  await expect(bell).toHaveAccessibleName("Bildirimler, Sizi bekleyenler: 14");
  await expect(bell.getByText("9+", { exact: true })).toBeVisible();
  await expect(inbox).toHaveAccessibleName("Gelen kutusu, Sizi bekleyenler: 14");
  await expect(inbox.getByTestId("inbox-badge")).toHaveText("9+");
  await expect(strip.getByTestId("waiting-approvals")).toHaveText("Bekleyen onaylar: 11");
  await bell.click();
  const panel = page.getByRole("region", { name: "Bildirimler" });
  await expect(panel.getByRole("link", { name: "Bekleyen onaylar: 11" })).toHaveAttribute("href", "/inbox?bucket=needs_approval");
  await expect(panel.getByRole("link", { name: "Son 24 saatte takılan veya başarısız işler: 3" })).toHaveAttribute("href", "/inbox?bucket=stuck");
  expect(requests(countPath)).toBe(2);
});

test("approvals redirect selects its tab, the strip changes buckets and classic stays available", async ({ page }) => {
  await prepare(page);
  await page.goto(UI_INBOX + "/approvals");
  await expect(page).toHaveURL(UI_INBOX + "/inbox?bucket=needs_approval");
  await expect(page.getByRole("tab", { name: "Onay bekliyor", selected: true })).toBeVisible();
  await expect(page.getByText("Bekleyen onay yok.", { exact: true })).toBeVisible();
  await page.getByTestId("waiting-stuck").click();
  await expect(page).toHaveURL(UI_INBOX + "/inbox?bucket=stuck");
  await expect(page.getByRole("tab", { name: "Takıldı", selected: true })).toBeVisible();
  await page.getByTestId("waiting-approvals").click();
  await expect(page).toHaveURL(UI_INBOX + "/inbox?bucket=needs_approval");
  await page.goto(UI_INBOX + "/approvals?view=classic");
  await expect(page.getByRole("heading", { level: 1, name: "Bekleyen Onaylar" })).toBeVisible();
  await expect(page).toHaveURL(UI_INBOX + "/approvals?view=classic");
});

test("failed counts never look empty and a successful retry can confirm zero", async ({ page }) => {
  const { mock, requests } = await prepare(page);
  mock.counts = null;
  await page.goto(UI_INBOX + "/inbox");
  const strip = page.getByTestId("waiting-strip");
  await expect(strip.getByRole("alert")).toContainText(unavailable);
  const bell = page.getByRole("button", { name: "Bildirimler", exact: true });
  await bell.click();
  const panel = page.getByRole("region", { name: "Bildirimler" });
  await expect(panel.getByRole("alert")).toContainText(unavailable);
  await expect(page.getByText(none)).toHaveCount(0);
  mock.counts = counts(0, 0);
  await panel.getByRole("button", { name: "Yeniden dene" }).click();
  await expect(panel.getByText(none)).toBeVisible();
  await expect(strip.getByText(none)).toBeVisible();
  await expect(page.getByText(unavailable)).toHaveCount(0);
  await expect(page.getByTestId("inbox-badge")).toHaveCount(0);
  await expect(bell).toHaveAccessibleName("Bildirimler");
  await expect(bell.getByText(/^\d+\+?$/)).toHaveCount(0);
  expect(requests(countPath)).toBe(2);
});

test("flag off preserves both destinations and adds no waiting-count request through a polling interval", async ({ page }) => {
  await page.clock.install();
  const { requests } = await prepare(page);
  await page.goto(UI + "/inbox");
  await expect(page.getByText("Şu an çalışan bir iş yok.")).toBeVisible();
  await expect(page.getByTestId("waiting-strip")).toHaveCount(0);
  await expect(page.getByTestId("inbox-badge")).toHaveCount(0);
  await expect(page.locator('a[href="/approvals"]')).toBeVisible();
  await expect.poll(() => requests("/approvals")).toBeGreaterThan(0);
  const before = requests("/approvals");
  await page.clock.fastForward(31_000);
  await expect.poll(() => requests("/approvals")).toBeGreaterThan(before);
  expect(requests(countPath)).toBe(0);

  const afterTick = requests("/approvals");
  await page.goto(UI + "/approvals");
  await expect(page.getByRole("heading", { level: 1, name: "Bekleyen Onaylar" })).toBeVisible();
  await expect(page).toHaveURL(UI + "/approvals");
  await expect.poll(() => requests("/approvals")).toBeGreaterThan(afterTick);
  expect(requests(countPath)).toBe(0);
});
