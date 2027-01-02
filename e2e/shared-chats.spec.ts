import { mkdirSync } from "node:fs";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { test, expect, type Page } from "@playwright/test";
import en from "../packages/ui/messages/en.json";
import ar from "../packages/ui/messages/ar.json";
import de from "../packages/ui/messages/de.json";
import { UI } from "./ports";
import { startSecondUi } from "./support/second-ui";

/**
 * SOH-03: the same chats on the web, while another place writes too. The API is answered in the browser by one small server that every page
 * of a test shares, so "the phone" and a second tab are real second writers. Invented data. `SHARED_CHATS_SCREEN_DIR` keeps pictures.
 */
const t = en.app.sharedChats;
const SHOTS = process.env.SHARED_CHATS_SCREEN_DIR;
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
let on: Awaited<ReturnType<typeof startSecondUi>>;
test.beforeAll(async () => { on = await startSecondUi({ SHARED_CHATS: "true" }); });
test.afterAll(async () => { await on?.stop(); });

type Lose = "" | "before" | "after";
function server() {
  const clock = Date.now() - 60_000;
  let tick = 0, seq = 0;
  const now = () => new Date(clock + ++tick * 1000).toISOString();
  const s = {
    events: [] as object[], written: [] as { seq: number; at: string; text: string; commandId?: string }[], calls: [] as string[], sent: [] as { path: string; body: any }[],
    canWrite: true, busy: false, stops: 0, lose: "" as Lose, chat: [] as any[],
    say: (type: string, more: object) => { s.events.push({ seq: ++seq, ts: now(), type, ...more }); },
    answer: (text: string) => { s.say("status", { state: "running" }); s.say("output", { textB64: Buffer.from(text).toString("base64") }); s.say("agent-turn", { summary: text }); s.say("status", { state: "idle" }); },
    write: (text: string, commandId?: string) => { s.written.push({ seq: s.written.length + 1, at: now(), text, ...(commandId ? { commandId } : {}) }); },
    line: (content: string, mine: boolean, role = "USER", clientId?: string) => { const m = { id: `m${s.chat.length + 1}`, role, content, mine, revision: 1, createdAt: now(), clientId }; s.chat.push(m); return m; },
    handle(method: string, url: URL, body: any): [number, unknown] {
      const path = url.pathname.replace(/^\/api\/v1/, "");
      s.calls.push(`${method} ${path}`);
      if (method !== "GET" && !path.startsWith("/collaboration/")) s.sent.push({ path, body });
      if (path === "/relay/sessions") return [200, { sessions: [{ sessionId: "sess_1", surface: "cli", label: "Braavo chat · example-host", status: "active", createdAt: now() }, { sessionId: "sess_2", surface: "cli", status: "active", createdAt: now(), sealed: true }] }];
      if (path === "/relay/sessions/sess_1/events/poll") {
        const after = Number(url.searchParams.get("after"));
        return [200, { events: s.events.filter((e: any) => e.seq > after), lastSeq: seq, ended: false }];
      }
      if (path === "/relay/sessions/sess_1/messages") return [200, { messages: s.written, canWrite: s.canWrite }];
      if (path === "/relay/sessions/sess_1/commands") {
        if (body.type === "kill") { s.stops++; s.say("agent-turn", { summary: "Stopped here." }); s.say("status", { state: "idle" }); return [202, { success: true }]; }
        const duplicate = s.written.some((m) => m.commandId === body.commandId);
        if (!duplicate) { s.write(body.message, body.commandId); s.say("command-receipt", { commandId: body.commandId, outcome: s.busy ? "refused_busy" : "written" }); if (!s.busy) s.answer(`Answer to: ${body.message}`); }
        return [202, { success: true, commandId: body.commandId, duplicate }];
      }
      if (path === "/runs/r1/chat" && method === "GET") return [200, { messages: [...s.chat].reverse(), nextCursor: null }];
      if (path === "/runs/r1/chat") {
        const before = s.chat.find((m) => m.clientId === body.clientId);
        return [201, { message: before ?? s.line(body.content, true, "USER", body.clientId), queued: true, ...(before ? { duplicate: true } : {}) }];
      }
      const edit = /^\/runs\/r1\/chat\/(\w+)$/.exec(path);
      if (edit) {
        const m = s.chat.find((x) => x.id === edit[1]);
        if (m.revision !== body.revision) return [409, { error: "changed", code: "chat_conflict" }];
        Object.assign(m, { content: body.content, revision: m.revision + 1 });
        return [200, { messageId: m.id, revision: m.revision }];
      }
      if (path === "/runs/r1") return [200, { id: "r1", status: "COMPLETED", steps: [], approvals: [], costUsd: 0, pipeline: { id: "p1", name: "Weekly report", company: { id: "c1", name: "Workshop" } } }];
      return path.startsWith("/runs/") ? [404, {}] : [200, []];
    },
  };
  return s;
}

async function open(page: Page, url: string, from: ReturnType<typeof server>, { locale = "en", theme = "dark" } = {}) {
  await page.context().addCookies([{ name: "NEXT_LOCALE", value: locale, url: new URL(url).origin }]);
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript((theme) => {
    localStorage.setItem("braavo-theme", theme);
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1", theme }, version: 0 }));
  }, theme);
  await page.route(isApi, async (route) => {
    const req = route.request();
    const headers = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "authorization, content-type, x-requested-with, accept-language, *", "access-control-allow-methods": "*", "content-type": "application/json" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const post = req.method() !== "GET", lose = post && /\/(commands|chat)$/.test(new URL(req.url()).pathname) ? from.lose : "";
    if (lose) from.lose = "";
    if (lose === "before") return route.abort("connectionreset");
    const [status, body] = from.handle(req.method(), new URL(req.url()), post && req.postData() ? JSON.parse(req.postData()!) : null);
    if (lose === "after") return route.abort("connectionreset");
    return route.fulfill({ status, headers, body: JSON.stringify(body) });
  });
  await page.goto(url);
}
const field = (page: Page) => page.getByLabel(t.field);
const said = (page: Page) => page.getByTestId("chat-message");
const chat = () => `${on.origin}/chats/sess_1`;
const write = async (page: Page, text: string) => { await field(page).fill(text); await page.getByRole("button", { name: t.send }).click(); };

test("while the switch is off there is no page, no link and no request", async ({ page }) => {
  const s = server();
  await open(page, `${UI}/runs/r1`, s);
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
  await expect(page.getByTestId("run-chat")).toHaveCount(0);
  await page.goto(`${UI}/runs`);
  await expect(page.getByRole("link", { name: t.openChats })).toHaveCount(0);
  for (const path of ["/chats", "/chats/sess_1"]) expect((await page.goto(`${UI}${path}`))?.status()).toBe(404);
  expect(s.calls.filter((c) => /relay|chat/.test(c))).toEqual([]);
});

test("the way from the runs to the chat, and both places see the words of the other", async ({ page }) => {
  const s = server();
  s.write("from the phone");
  s.answer("Hello from the computer");
  await open(page, `${on.origin}/runs`, s);
  await page.getByRole("link", { name: t.openChats }).click();
  await expect(page.getByText(t.sealed)).toBeVisible();
  await page.getByRole("link", { name: t.chatWith.replace("{host}", "example-host") }).click();
  await expect(said(page)).toHaveText([/from the phone/, /Hello from the computer/]);
  await write(page, "from the web");
  await expect(said(page)).toHaveText([/from the phone/, /Hello from the computer/, /from the web/, /Answer to: from the web/]);
  await expect(field(page)).toHaveValue("");
  s.write("the phone again");
  await expect(said(page).last()).toHaveText(/the phone again/);
  expect(s.sent[0]!.body).toEqual({ type: "steer", message: "from the web", commandId: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/) });
});

test("a message whose answer was lost is there once; one that did not leave is sent again under its id", async ({ page }) => {
  const s = server();
  await open(page, chat(), s);
  s.lose = "after";
  await write(page, "only once");
  // It is seen in the chat, so the field lets go of it by itself.
  await expect(field(page)).toHaveValue("");
  await expect(said(page).filter({ hasText: /^You(?!r computer).*only once/ })).toHaveCount(1);
  s.lose = "before";
  await write(page, "not gone");
  await expect(page.getByText(t.unsure)).toBeVisible();
  await expect(field(page)).toHaveValue("not gone");
  await page.getByRole("button", { name: t.send }).click();
  await expect(field(page)).toHaveValue("");
  expect(s.written.map((m) => m.text)).toEqual(["only once", "not gone"]);
});

test("two tabs write: the one the computer refuses gets its words back", async ({ page, context }) => {
  const s = server(), other = await context.newPage();
  await open(page, chat(), s);
  await open(other, chat(), s);
  s.busy = true;
  await write(other, "at the same time");
  await expect(field(other)).toHaveValue("at the same time");
  await expect(other.getByTestId("draft-note")).toHaveText(`${t.notTaken} ${t.why.busy}`);
  // Also seen in the first tab, as not taken; its own field stays as it is.
  await page.bringToFront();
  await expect(said(page).filter({ hasText: "at the same time" })).toContainText(t.notTaken);
  await expect(field(page)).toHaveValue("");
  s.busy = false;
  await other.bringToFront();
  await other.getByRole("button", { name: t.send }).click();
  await expect(said(other).last()).toHaveText(/Answer to: at the same time/);
  expect(new Set(s.written.map((m) => m.commandId)).size).toBe(2);
});

test("while the computer answers somebody, this place waits and can stop it", async ({ page }) => {
  const s = server();
  s.write("a long question");
  s.say("status", { state: "running" });
  s.say("output", { textB64: Buffer.from("Half an ans").toString("base64") });
  await open(page, chat(), s);
  await expect(page.getByText(t.busyHint)).toBeVisible();
  await field(page).fill("my own");
  await field(page).press("Control+Enter");
  await expect(page.getByRole("button", { name: t.send })).toHaveAttribute("aria-disabled", "true");
  expect(s.sent).toEqual([]);
  await page.getByRole("button", { name: t.stop }).click();
  await expect(page.getByRole("button", { name: t.send })).toHaveAttribute("aria-disabled", "false");
  await expect(page.getByText(t.busyHint)).toHaveCount(0);
  expect(s.stops).toBe(1);
  await expect(field(page)).toHaveValue("my own");
  await field(page).press("Control+Enter");
  await expect(said(page).last()).toHaveText(/Answer to: my own/);
});

test("without receipts on the server the web only reads", async ({ page }) => {
  const s = server();
  s.canWrite = false;
  s.write("from the phone");
  await open(page, chat(), s);
  await expect(page.getByText(t.readOnly)).toBeVisible();
  await expect(field(page)).toHaveCount(0);
});

test("the chat of a run: written in two tabs, a lost answer is no second message, an edit never overwrites unseen", async ({ page, context }) => {
  const s = server(), other = await context.newPage();
  s.line("I am on step two.", false, "ASSISTANT");
  await open(page, `${on.origin}/runs/r1`, s);
  await open(other, `${on.origin}/runs/r1`, s);
  s.lose = "after";
  await write(other, "use the short title");
  await expect(other.getByText(t.unsure)).toBeVisible();
  await other.getByRole("button", { name: t.send }).click();
  await expect(other.getByText(t.queued)).toBeVisible();
  await expect(said(other)).toHaveText([/I am on step two/, /use the short title/]);
  expect(s.chat).toHaveLength(2);

  await page.bringToFront();
  await expect(said(page)).toHaveCount(2);
  await page.getByRole("button", { name: t.edit, exact: true }).click();
  await page.getByLabel(t.editNote).fill("use the long title");
  Object.assign(s.chat[1], { content: "use no title", revision: 2 });
  await page.getByRole("button", { name: t.save }).click();
  await expect(page.getByText(t.conflict)).toBeVisible();
  await expect(said(page).last()).toContainText("use no title");
  await expect(page.getByLabel(t.editNote)).toHaveValue("use the long title");
  expect(s.chat[1].content).toBe("use no title");
  await page.getByRole("button", { name: t.save }).click();
  await expect(said(page).last()).toContainText("use the long title");
  expect(s.chat[1]).toMatchObject({ content: "use the long title", revision: 3 });
});

for (const [name, size, locale, theme, words] of [["desktop-en-dark", { width: 1280, height: 900 }, "en", "dark", t], ["phone-de-light", { width: 360, height: 780 }, "de", "light", de.app.sharedChats], ["phone-ar-dark", { width: 360, height: 780 }, "ar", "dark", ar.app.sharedChats]] as const) {
  test(`fits and can be used by everybody: ${name}`, async ({ page }) => {
    await page.setViewportSize(size);
    const s = server(), long = `https://example.com/${"path".repeat(40)}`;
    s.write(`Please look at ${long}`, "phone-0001");
    s.answer(`I did.\n\n${"A longer answer. ".repeat(12)}`);
    s.write("And this?", "phone-0002");
    s.say("command-receipt", { commandId: "phone-0002", outcome: "refused_busy" });
    s.line(`Please look at ${long}`, true);
    s.line("I did.", false, "ASSISTANT");
    for (const [path, ready] of [["/chats", "computer-chats"], ["/chats/sess_1", "computer-chat"], ["/runs/r1", "run-chat"]] as const) {
      if (path === "/chats") await open(page, `${on.origin}${path}`, s, { locale, theme }); else await page.goto(`${on.origin}${path}`);
      const part = page.getByTestId(ready);
      await expect(part).toBeVisible();
      await expect(part.getByText(path === "/chats" ? words.sealed : path === "/runs/r1" ? words.runNote : words.partly)).toBeVisible();
      if (path !== "/chats") await expect(part.getByTestId("chat-message").first()).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      const found = await new AxeBuilder({ page }).include(`[data-testid="${ready}"]`).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
      expect(found.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(" ")}`)).toEqual([]);
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); await part.scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, `${name}-${ready}.png`), fullPage: true }); }
    }
  });
}
