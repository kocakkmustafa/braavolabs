import { mkdirSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Locator, type Page, type Route } from "@playwright/test";
import { UI, UI_LAB } from "./ports";
import { PICTURE, SOUND, VIDEO } from "./support/kept-media-files";

/**
 * The page of a run shows the kept picture and plays the kept sound and video; an approval and a draft show the picture they
 * would use. The API is answered in the browser, all data is invented; the files are real ones, so the page's own content
 * policy and the players are tried too. `KEPT_MEDIA_SCREEN_DIR` keeps the pictures.
 */
const SHOTS = process.env.KEPT_MEDIA_SCREEN_DIR;
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
const at = "2026-11-13T09:00:00.000Z";
const PAGES = [{ name: "run", url: `${UI}/runs/r1` }, { name: "company", url: `${UI}/companies/c1/runs/r1` }, { name: "workspace", url: `${UI_LAB}/runs/r1` }];
/** `once`: only the first request gets this answer. */
type File = { once?: File; status?: number; code?: string; details?: object; type?: string; body?: Buffer; wait?: Promise<void> };
const FILES: Record<string, File> = { pic1: { type: "image/jpeg", body: PICTURE }, snd1: { type: "audio/mpeg", body: SOUND }, vid1: { type: "video/mp4", body: VIDEO } };
const call = (toolName: string, mediaId: string, more: object = {}) => ({ id: `t-${mediaId}`, toolName, status: "COMPLETED", startedAt: at, output: { mediaId, expiresAt: "2026-12-13T09:00:00.000Z", ...more } });
const CALLS = [call("generate_image", "pic1"), call("text_to_speech", "snd1"), call("generate_video", "vid1", { expiresAt: undefined, taskId: "x" })];
const approval = { id: "a1", runId: "r1", type: "TOOL", status: "PENDING", description: "Post the news", amountUsd: null, createdAt: at, expiresAt: null, metadata: { toolName: "social_create_post" },
  run: { id: "r1", pipeline: { name: "Weekly notes", company: { name: "Studio" } } },
  artifact: { kind: "social_post", body: "Our news of the week.", source: "action", shows: ["text"], mediaId: "pic1" },
  details: { risk: "low", permissions: ["social_create_post"], dataTransfer: ["x"], reversible: true, dataTransferStructured: { kind: "input_fields", fields: ["platform", "text", "mediaId"] } } };
const draft = { id: "d1", companyId: "c1", title: "Draft with a picture", type: "SOCIAL_POST", status: "PENDING", content: { body: "Our news.", mediaId: "pic1" }, createdAt: at, updatedAt: at };

async function open(page: Page, url: string, { calls = CALLS, files = {}, theme = "light", step = "Write the note" }: { calls?: object[]; files?: Record<string, File>; theme?: string; step?: string } = {}) {
  const asked: string[] = [];
  const run = { id: "r1", pipelineId: "p1", status: "COMPLETED", state: "COMPLETED", resultStatus: null, bucket: "done", costUsd: 0.4, startedAt: at, createdAt: at, updatedAt: at, completedAt: at, error: null, approvals: [],
    pipeline: { id: "p1", name: "Weekly notes", company: { id: "c1", name: "Studio" } },
    steps: [{ id: "s1", stepIndex: 0, name: step, status: "COMPLETED", reasoning: "Done.", costUsd: 0.4, startedAt: at, completedAt: at, toolCalls: calls }] };
  await page.route(isApi, async (route: Route) => {
    const req = route.request();
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "authorization, content-type, x-requested-with, accept-language", "access-control-allow-methods": "*" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname.replace(/^\/api\/v1/, "");
    const id = /^\/media\/assets\/(.+)$/.exec(path)?.[1];
    if (id) {
      asked.push(`${id} ${req.headers().authorization}`);
      let file = files[id] ?? FILES[id] ?? { status: 404 };
      if (file.once) [file, files[id]] = [file.once, { ...file, once: undefined }];
      await file.wait;
      if (file.body) return route.fulfill({ status: 200, headers: { ...cors, "content-type": file.type! }, body: file.body });
      return route.fulfill({ status: file.status, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify({ error: "no", code: file.code, details: file.details }) });
    }
    const [status, body] = path === "/auth/refresh" ? [200, { token: "new-token", refreshToken: "r2", tenant: { id: "t1" } }] : path === "/runs/r1" ? [200, run] : path === "/runs/r1/handoffs" ? [200, { handoffs: [] }] : path === "/runs/r1/receipt" ? [404, { error: "none" }]
      : path === "/approvals" ? [200, [approval]] : path === "/drafts" ? [200, [draft]] : path === "/companies" ? [200, [{ id: "c1", name: "Studio", status: "ACTIVE" }]] : [200, []];
    return route.fulfill({ status, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(body) });
  });
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript((theme) => {
    localStorage.setItem("braavo-theme", theme);
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: "r1", tenantId: "t1", theme }, version: 0 }));
  }, theme);
  await page.goto(url);
  return asked;
}
const list = (page: Page) => page.getByTestId("kept-media");
const file = (page: Page, n = 0) => page.getByTestId("kept-media-file").nth(n);
const drawn = (picture: Locator) => expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(320);
const gate = () => { let go = () => {}; return { wait: new Promise<void>((done) => { go = done; }), go: () => go() }; };

for (const { name, url } of PAGES) {
  test.describe(`the page of a run (${name})`, () => {
    test("shows the picture by itself and plays the sound and the video on a press", async ({ page }) => {
      const asked = await open(page, url);
      await expect(list(page).getByRole("heading", { level: 2, name: "Pictures, sounds and videos" })).toBeVisible();
      await drawn(file(page).getByRole("img", { name: "Picture · Write the note" }));
      await expect(file(page)).toContainText("Kept until");
      // Nothing that costs traffic or makes a noise comes by itself.
      expect(asked).toEqual(["pic1 Bearer e2e-token"]);
      for (const [n, words, tag] of [[1, "Listen", "audio"], [2, "Watch", "video"]] as const) {
        await file(page, n).getByRole("button", { name: words }).click();
        const player = file(page, n).locator(tag);
        await expect(player).toBeFocused();
        await expect.poll(() => player.evaluate((el: HTMLMediaElement) => el.currentTime), { message: `${tag} plays` }).toBeGreaterThan(0.2);
        expect(await player.evaluate((el: HTMLMediaElement) => el.duration)).toBeGreaterThan(2.5);
      }
      expect(asked.length).toBe(3);
      const [saved] = await Promise.all([page.waitForEvent("download"), file(page, 1).getByRole("link", { name: "Save" }).click()]);
      expect(saved.suggestedFilename()).toBe("braavolabs-snd1.mp3");
    });

    test("a run that made no file has no such part", async ({ page }) => {
      const asked = await open(page, url, { calls: [call("web_search", "pic1"), { ...call("generate_image", "pic1"), status: "FAILED" }] });
      await expect(page.getByText("Weekly notes").first()).toBeVisible();
      await page.waitForTimeout(500);
      await expect(list(page)).toHaveCount(0);
      expect(asked).toEqual([]);
    });

    test("stands below every button of the page, on a phone too", async ({ page }) => {
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        if (width === 1280) await open(page, url);
        await expect(list(page)).toBeVisible();
        const under = await list(page).evaluate((box) => {
          const top = box.getBoundingClientRect().top;
          return [...document.querySelectorAll("main button")].filter((b) => !box.contains(b) && b.getClientRects().length && getComputedStyle(b).position !== "fixed" && b.getBoundingClientRect().bottom > top).map((b) => b.textContent);
        });
        expect(under, `${width}`).toEqual([]);
      }
    });

    for (const theme of ["light", "dark"]) {
      test(`on a phone, long names, ${theme}: nothing runs over the edge and every word can be read`, async ({ page }) => {
        await page.setViewportSize({ width: 320, height: 844 });
        await open(page, url, { theme, step: "Step".repeat(60), calls: [...CALLS, call("generate_video", "vid2"), call("generate_image", "pic2")], files: { vid2: { status: 409, code: "MEDIA_NOT_READY" } } });
        await file(page, 3).getByRole("button").click();
        await expect(file(page, 3)).toContainText("still being made");
        await expect(file(page, 3).getByRole("button", { name: "Check again" })).toBeVisible();
        await expect(file(page, 4)).toContainText("This file is no longer kept here.");
        const over = await list(page).evaluate((box) => {
          const edge = box.getBoundingClientRect();
          return { wide: edge.right > document.documentElement.clientWidth + 1, out: [...box.querySelectorAll("*")].filter((e) => { const r = e.getBoundingClientRect(); return r.right > edge.right + 1 || r.left < edge.left - 1; }).length };
        });
        expect(over).toEqual({ wide: false, out: 0 });
        const seen = await new AxeBuilder({ page }).include("[data-testid=kept-media]").analyze();
        expect(seen.violations.map((v) => [v.id, v.nodes.map((n) => n.html)])).toEqual([]);
        expect(seen.passes.find((p) => p.id === "color-contrast")?.nodes.length ?? 0).toBeGreaterThan(10);
        if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await list(page).screenshot({ path: join(SHOTS, `${name}-phone-${theme}.png`) }); }
      });
    }
  });
}

test("a file that does not come says why, and keeps its room", async ({ page }) => {
  const broken = gate();
  const files: Record<string, File> = { a: { status: 410, code: "MEDIA_FAILED" }, b: { status: 404 }, c: { status: 500 }, d: { type: "text/html", body: Buffer.from("<b>x</b>") }, e: { type: "image/jpeg", body: Buffer.from("no picture") }, f: { type: "audio/mpeg", body: SOUND }, g: { ...FILES.pic1, wait: broken.wait }, h: { status: 410, code: "MEDIA_FAILED", details: { reason: "TOO_LARGE" } } };
  await open(page, PAGES[0].url, { calls: ["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => call("generate_image", id)), files });
  await expect(file(page, 6)).toHaveAttribute("data-state", "loading");
  for (const [n, words] of ["This video couldn't be made or downloaded.", "This file is no longer kept here.", "The file couldn't be loaded.", "The file couldn't be loaded.", "The file couldn't be loaded.", "The file couldn't be loaded."].entries()) await expect(file(page, n)).toContainText(words);
  await expect(file(page, 7)).toContainText("too large to be kept here (16 MB at most)");
  await expect(file(page, 7).getByRole("button")).toHaveCount(0);
  await expect(list(page).locator("img, b")).toHaveCount(0);
  // What is over has no press; what may come on a second try has one.
  for (const [n, presses] of [0, 0, 1, 1, 1, 1].entries()) await expect(file(page, n).getByRole("button")).toHaveCount(presses);
  const heights = () => page.getByTestId("kept-media-file").evaluateAll((all) => all.map((e) => Math.round(e.getBoundingClientRect().height)));
  const before = await heights();
  files.c = FILES.pic1;
  await file(page, 2).getByRole("button", { name: "Try again" }).click();
  broken.go();
  await drawn(file(page, 2).locator("img"));
  await drawn(file(page, 6).locator("img"));
  expect(await heights()).toEqual(before);
  expect(new Set(before).size).toBe(1);
});

test("a session that has run out is renewed and the file asked for once more, not twice", async ({ page }) => {
  const asked = await open(page, PAGES[1].url, { files: { pic1: { ...FILES.pic1, once: { status: 401 } } } });
  await drawn(file(page).locator("img"));
  await page.waitForTimeout(300);
  expect(asked).toEqual(["pic1 Bearer e2e-token", "pic1 Bearer new-token"]);
});

const CARDS = [
  { name: "approval", url: `${UI}/approvals`, start: async () => {} },
  { name: "approval center", url: `${UI_LAB}/approvals`, start: async (page: Page) => { await page.getByTestId("approval-row-a1").click(); } },
  { name: "draft", url: `${UI}/drafts`, start: async (page: Page) => { await page.getByRole("button", { name: "Show the whole text" }).click(); } },
];
for (const { name, url, start } of CARDS) for (const end of ["comes", "does not come"]) {
  test(`${name}: the picture that goes with it ${end}, and the button that approves stays where it is`, async ({ page }) => {
    const slow = gate();
    await page.setViewportSize({ width: 320, height: 844 });
    await open(page, url, { files: { pic1: { ...(end === "comes" ? FILES.pic1 : { status: 500 }), wait: slow.wait } } });
    await start(page);
    await expect(file(page)).toHaveAttribute("data-state", "loading");
    const yes = page.getByRole("button", { name: /Approve$/ }).last(); // an icon's name can stand before the word
    await expect(yes).toBeVisible();
    await page.waitForTimeout(400); // the sheet slides in
    const place = () => yes.evaluate((b) => { const r = b.getBoundingClientRect(); return [r.left, r.top + (b.closest("[role=dialog]")?.scrollTop ?? window.scrollY)].map(Math.round); });
    const before = await place();
    slow.go();
    if (end === "comes") await drawn(file(page).getByRole("img", { name: "Picture" }));
    else await expect(file(page).getByRole("button", { name: "Try again" })).toBeVisible();
    expect(await place()).toEqual(before);
    await expect(file(page).locator("figcaption")).toHaveText("Attached picture or video"); // the same line, so the same height
    if (name !== "draft") await expect(page.getByTestId("approval-hidden")).not.toContainText("mediaId");
    if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await page.screenshot({ path: join(SHOTS, `${name}-${end}.png`), fullPage: true }); }
  });
}

test.describe("Arabic", () => {
  test.use({ locale: "ar" });
  test("reads from the right", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page, PAGES[0].url);
    await expect(list(page).getByRole("heading", { name: "الصور والأصوات ومقاطع الفيديو" })).toBeVisible();
    await drawn(file(page).locator("img"));
    const [until, save] = await Promise.all([file(page).locator("span bdi").last().boundingBox(), file(page).getByRole("link", { name: "حفظ" }).boundingBox()]);
    expect(until!.x).toBeGreaterThan(save!.x + save!.width);
    if (SHOTS) await list(page).screenshot({ path: join(SHOTS, "run-arabic.png") });
  });
});
