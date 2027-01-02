import { test, expect, type Locator, type Page, type Route } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { UI, UI_LAB } from "./ports";

/** SOH-06, SOH-07, SOH-08: the memory of a workspace on its page, and the question a run asks before it keeps something. The API is answered in the browser. */
const isApi = (url: URL) => url.pathname.startsWith("/api/v1/") && (url.hostname === "api.operator.example" || url.host === "localhost:8080");
const at = "2026-01-02T03:04:05.000Z";
type Entry = { id: string; type: string; content: string; updatedAt: string; status: string; parentId?: string; /** null: every agent role. */ roles?: string[] | null };
const entry = (id: string, content: string, more: Partial<Entry> = {}): Entry => ({ id, type: "SEMANTIC", content, updatedAt: at, status: "APPROVED", ...more });
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ALL = { read: true, review: true, edit: true, capture: true, recovery: true };

/** A small stand-in for modules/memory: it keeps the rows, checks what the real one checks about the person's yes, and writes down every change. */
function memoryServer(options: Partial<typeof ALL & { roles: boolean }> | null, rows: Entry[] = []) {
  const writes: Record<string, unknown>[] = [];
  const consents = new Map<string, { state: string; revision: string | null; expiresAtMs: number; candidate?: string }>();
  const state = { asks: [] as { origin: string; type: string }[], refuse: undefined as { status: number; code?: string } | undefined, unseen: 0, /** How long a review is good for. */ reviewMs: 300_000, /** The answer about the options waits for it. */ hold: undefined as Promise<void> | undefined };
  let count = 0;
  function answer(path: string, query: URLSearchParams, body: Record<string, any> | null): [number, unknown] {
    const missing: [number, unknown] = [404, { error: "x" }];
    if (!options) return missing;
    const show = ({ id, type, content, updatedAt }: Entry) => ({ id, type, content, updatedAt });
    if (path === "/memory/options") return [200, { version: "memory-options.v1", companyId: "c1", read: false, review: false, edit: false, capture: false, recovery: false, roles: false, ...options, asks: query.get("runId") ? state.asks : [] }];
    if (body) writes.push({ path, ...body });
    if (body && state.refuse && body.action !== "PREVIEW" && body.action !== "STATUS") { const { status, code } = state.refuse; state.refuse = undefined; return [status, { error: "x", code }]; }
    if (body?.action === "STATUS" && state.unseen > 0) { state.unseen--; return [500, { error: "x" }]; }
    if (path === "/memory/capture-consent") {
      const key = [body!.origin, body!.type, body!.runId].join();
      const before = consents.get(key) ?? { state: "NONE", revision: null, expiresAtMs: 0 };
      if (body!.action !== "STATUS") {
        if (body!.confirmed !== true || body!.revision !== before.revision) return [409, { error: "x" }];
        consents.set(key, { state: body!.action, revision: uuid(++count), expiresAtMs: body!.action === "ACCEPT" ? Date.now() + 300_000 : 0, candidate: body!.candidate?.content });
      }
      const { candidate: _hidden, ...now } = consents.get(key) ?? before;
      return [200, { version: "memory-capture.v1", ...now }];
    }
    if (path === "/memory" && body) {
      const yes = consents.get(["manual", body.type, undefined].join());
      if (yes?.state !== "ACCEPT" || yes.revision !== body.captureRevision || yes.candidate !== body.content) return [403, { error: "x" }];
      yes.state = "USED";
      rows.push(entry(`new${++count}`, body.content, { type: body.type, status: "CANDIDATE" }));
      return [201, { memoryId: `new${count}`, type: body.type, status: "CANDIDATE" }];
    }
    if (path === "/memory") return [200, rows.filter(row => row.status === "APPROVED").map(show)];
    if (path === "/memory/candidates/pending") return [200, { version: "memory-candidates.v1", items: rows.filter(row => row.status === "CANDIDATE" && !row.parentId).map(({ id }) => ({ id })).sort((a, b) => a.id < b.id ? -1 : 1), nextCursor: null }];
    if (path === "/memory/edits/pending") return [200, { version: "memory-edit.v1", items: rows.filter(row => row.status === "CANDIDATE" && row.parentId).map(row => ({ id: row.parentId, candidateId: row.id, status: "CANDIDATE" })), nextCursor: null }];
    const [, , id, part] = path.split("/");
    const row = rows.find(one => one.id === id);
    if (!row) return missing;
    if (part === "roles") {
      const now = row.roles ?? null, version = "memory-roles.v1";
      if (!body) return [200, { version, id, roles: now, companyRoles: ["analyst", "writer"] }];
      if (body.confirmed !== true || JSON.stringify(body.from) !== JSON.stringify(now)) return [409, { error: "x" }];
      row.roles = body.to;
      return [200, { version, id, roles: body.to }];
    }
    if (part === "edit" && !body) {
      const old = rows.find(one => one.status === "DEPRECATED" && one.id === "old");
      return old ? [200, { version: "memory-edit.v1", id, updatedAt: row.updatedAt, previous: { id: old.id, updatedAt: old.updatedAt, content: old.content } }] : missing;
    }
    if (part === "edit") {
      const change = (candidate: Entry) => ({ version: "memory-edit.v1", id, candidateId: candidate.id, status: candidate.status });
      if (body!.action === "UNDO") { const open = rows.find(one => one.id === body!.candidateId)!; open.status = "DEPRECATED"; return [200, change(open)]; }
      const content = body!.action === "RESTORE" ? rows.find(one => one.id === body!.previousId)!.content : body!.content;
      rows.push(entry(`edit${++count}`, content, { type: row.type, status: "CANDIDATE", parentId: id }));
      return [200, change(rows.at(-1)!)];
    }
    if (part === "consent") {
      const version = row.parentId ? "memory-replacement.v1" : "memory-consent.v1";
      if (body!.action === "PREVIEW") {
        const now = Date.now(), parent = rows.find(one => one.id === row.parentId);
        return [200, { version, serverNowMs: now, expiresAtMs: now + state.reviewMs, review: "a".repeat(64), item: { ...show(row), companyId: "c1", confidence: 0.5 }, ...(parent ? { replaces: { id: parent.id, updatedAt: parent.updatedAt } } : {}) }];
      }
      row.status = body!.action === "APPROVE" ? "APPROVED" : "DEPRECATED";
      if (row.parentId && row.status === "APPROVED") rows.find(one => one.id === row.parentId)!.status = "DEPRECATED";
      return [200, { version, id, status: row.status }];
    }
    return row.status === "APPROVED" ? [200, show(row)] : missing;
  }
  return { answer, writes, rows, consents, state };
}

async function open(page: Page, server: ReturnType<typeof memoryServer>, path: string, runDetail?: () => unknown, site = UI, theme = "light") {
  await page.setExtraHTTPHeaders({ "X-Forwarded-Proto": "https" });
  await page.addInitScript(theme => {
    localStorage.setItem("cookie_consent", "essential-only");
    localStorage.setItem("aicos-auth", JSON.stringify({ state: { token: "e2e-token", refreshToken: null, tenantId: "t1", theme }, version: 0 }));
  }, theme);
  await page.route(isApi, async (route: Route) => {
    const req = route.request(), url = new URL(req.url());
    const cors = { "access-control-allow-origin": req.headers().origin ?? UI, "access-control-allow-credentials": "true", "access-control-allow-headers": "authorization,content-type,x-requested-with,x-client-locale,accept-language", "access-control-allow-methods": "GET,POST" };
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    const json = (status: number, data: unknown) => route.fulfill({ status, headers: { ...cors, "content-type": "application/json" }, body: JSON.stringify(data) });
    const to = url.pathname.replace(/^\/api\/v1/, "");
    if (to === "/companies/c1") return json(200, { id: "c1", name: "Synthetic", status: "ACTIVE", agents: [], pipelines: [] });
    if (to === "/runs/r1" && runDetail) return json(200, runDetail());
    if (to === "/memory/options") await server.state.hold;
    if (to.startsWith("/memory")) return json(...server.answer(to, url.searchParams, req.method() === "POST" ? req.postDataJSON() as Record<string, unknown> : null));
    return json(200, req.method() === "GET" ? [] : {});
  });
  await page.goto(`${site}${path}`);
}
async function openMemory(page: Page, server: ReturnType<typeof memoryServer>) {
  await open(page, server, "/companies/c1");
  await page.getByRole("button", { name: "Memory", exact: true }).or(page.getByRole("tab", { name: "Memory", exact: true })).click();
}
const press = (page: Page, part: string, name: string | RegExp) => page.getByTestId(part).getByRole("button", { name, exact: true }).click();
const noSideways = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);

test("the page is as it was while the server offers nothing", async ({ page }) => {
  for (const options of [null, {}]) {
    const server = memoryServer(options);
    await openMemory(page, server);
    await expect(page.getByText("Workspace Memory")).toBeVisible();
    await expect(page.getByTestId("saved-memory")).toHaveCount(0);
    await expect(page.getByTestId("write-memory")).toHaveCount(0);
    expect(server.writes).toEqual([]);
    await page.unrouteAll();
  }
});

test("a correction is proposed, withdrawn, proposed again and takes the place of the entry, on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const server = memoryServer(ALL, [entry("m1", `Old text ${"x".repeat(200)}`)]);
  await openMemory(page, server);
  const saved = page.getByTestId("saved-memory");
  await saved.getByRole("button", { name: /Old text/ }).click();
  const field = saved.getByRole("textbox", { name: "New text" });
  await expect(saved.getByRole("button", { name: "Propose edit" })).toBeDisabled();
  await field.fill("New text");
  await noSideways(page);
  await press(page, "saved-memory", "Propose edit");
  expect(server.writes).toEqual([]);
  // The pressed button is gone; the keyboard is still in this part of the page.
  await expect(saved).toBeFocused();
  await press(page, "saved-memory", "Propose edit");
  await press(page, "saved-memory", "Withdraw pending proposal");
  await press(page, "saved-memory", "Withdraw pending proposal");
  await expect(saved.getByRole("status")).toHaveText("The proposal was withdrawn.");
  await expect(saved.getByRole("button", { name: /Old text/ })).toBeVisible();

  await saved.getByRole("button", { name: /Old text/ }).click();
  // What was written is still there.
  await expect(field).toHaveValue("New text");
  await press(page, "saved-memory", "Propose edit");
  await press(page, "saved-memory", "Propose edit");
  await press(page, "saved-memory", "Review replacement");
  await press(page, "saved-memory", "Replace saved version");
  expect(server.writes.filter(write => write.action === "APPROVE")).toEqual([]);
  await press(page, "saved-memory", "Replace saved version");
  await expect(saved.getByRole("status")).toHaveText("The saved version was replaced.");
  await expect(saved.getByRole("button", { name: /New text/ })).toBeVisible();
  await expect(saved.getByRole("button", { name: /Old text/ })).toHaveCount(0);
  expect(server.writes.map(write => write.action)).toEqual(["PROPOSE", "UNDO", "PROPOSE", "PREVIEW", "APPROVE"]);
});

test("the earlier version comes back by a proposal, and an open one is found again", async ({ page }) => {
  const server = memoryServer(ALL, [entry("m1", "Now"), entry("old", "Before", { status: "DEPRECATED" })]);
  await openMemory(page, server);
  const saved = page.getByTestId("saved-memory");
  await saved.getByRole("button", { name: /Now/ }).click();
  await press(page, "saved-memory", "Previous saved version");
  await expect(saved.getByTestId("memory-text").last()).toHaveText("Before");
  await press(page, "saved-memory", "Propose restoring this version");
  await expect(saved.getByRole("button", { name: "Review replacement" })).toBeVisible();
  expect(server.writes.at(-1)).toMatchObject({ action: "RESTORE", previousId: "old", previousUpdatedAt: at });
  expect(server.writes.at(-1)).not.toHaveProperty("content");
  await press(page, "saved-memory", "Back to the list");
  await press(page, "saved-memory", "My pending proposals");
  await press(page, "saved-memory", "Proposal 1");
  await press(page, "saved-memory", "Reject proposal");
  await press(page, "saved-memory", "Reject proposal");
  await expect(saved.getByRole("status")).toHaveText("The proposal was rejected.");
  await expect(saved.getByRole("button", { name: /Now/ })).toBeVisible();
});

test("a refusal says why and changes nothing", async ({ page }) => {
  const server = memoryServer({ ...ALL, capture: false }, [entry("m1", "Saved"), entry("w1", "Waiting", { status: "CANDIDATE" })]);
  await openMemory(page, server);
  const saved = page.getByTestId("saved-memory"), waiting = page.getByTestId("memory-candidates");
  await saved.getByRole("button", { name: /Saved/ }).click();
  await saved.getByRole("textbox").fill("Changed");
  await press(page, "saved-memory", "Propose edit");
  server.state.refuse = { status: 409, code: "MEMORY_EDIT_PENDING" };
  await press(page, "saved-memory", "Propose edit");
  await expect(saved.getByRole("alert")).toContainText("already has an open proposal");
  await expect(waiting.getByTestId("memory-text")).toHaveText("Waiting");
  await press(page, "memory-candidates", "Allow use in replies");
  server.state.refuse = { status: 409, code: "MEMORY_USE_REQUIRED" };
  await press(page, "memory-candidates", "Allow use in replies");
  await expect(waiting.getByRole("alert")).toContainText("only after finished runs");
  await expect(waiting.getByTestId("memory-text")).toHaveText("Waiting");
  expect(server.rows.map(row => row.status)).toEqual(["APPROVED", "CANDIDATE"]);
});

test("a text is kept only after a yes to it, then waits, and is allowed or not", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const server = memoryServer(ALL);
  await openMemory(page, server);
  const write = page.getByTestId("write-memory"), waiting = page.getByTestId("memory-candidates");
  await expect(waiting).toContainText("Nothing is waiting.");
  await write.getByLabel("Kind").selectOption("PROCEDURAL");
  await write.getByLabel("Text", { exact: true }).fill("First line\n  second line");
  await press(page, "write-memory", "Check the text");
  await expect(write).toContainText("Kind: Way of working");
  await noSideways(page);
  expect(server.writes).toEqual([]);
  await press(page, "write-memory", "Cancel");
  await expect(write.getByLabel("Text", { exact: true })).toHaveValue("First line\n  second line");
  expect(server.writes).toEqual([]);
  await press(page, "write-memory", "Check the text");
  await press(page, "write-memory", "Keep this text");
  await expect(write.getByRole("status")).toContainText("waiting for a review");
  expect(server.writes.slice(0, 3)).toMatchObject([{ action: "STATUS" }, { action: "ACCEPT", confirmed: true, candidate: { content: "First line\n  second line" } }, { path: "/memory", content: "First line\n  second line" }]);
  await expect(waiting.getByTestId("memory-text")).toHaveText("First line\n  second line");
  await press(page, "memory-candidates", "Allow use in replies");
  await press(page, "memory-candidates", "Allow use in replies");
  await expect(waiting.getByRole("status")).toContainText("Allowed.");
  await expect(page.getByTestId("saved-memory").getByRole("button", { name: /First line/ })).toBeVisible();
});

test("a lost answer is told as not certain and is not sent again", async ({ page }) => {
  const server = memoryServer({ capture: true });
  await openMemory(page, server);
  const write = page.getByTestId("write-memory");
  await expect(page.getByTestId("saved-memory")).toHaveCount(0);
  await write.getByLabel("Text", { exact: true }).fill("Note");
  await press(page, "write-memory", "Check the text");
  server.state.refuse = { status: 500 };
  await press(page, "write-memory", "Keep this text");
  await expect(write.getByRole("alert")).toContainText("not certain");
  await expect(write.getByLabel("Text", { exact: true })).toHaveValue("Note");
  expect(server.writes).toHaveLength(2);
});

const run = (toolCalls: unknown[] = []) => ({ id: "r1", companyId: "c1", status: "RUNNING", costUsd: 0, error: null, createdAt: at, startedAt: at, completedAt: null, approvals: [],
  pipeline: { id: "p1", name: "Synthetic flow", company: { id: "c1", name: "Synthetic" } }, steps: [{ id: "s1", name: "Write", status: "RUNNING", stepIndex: 0, costUsd: 0, reasoning: "", input: {}, output: null, toolCalls }] });

// The page of a run, the one a workspace links to, and the new one of UI_LAB.
for (const [name, site, path] of [["run", UI, "/runs/r1"], ["workspace", UI, "/companies/c1/runs/r1"], ["job", UI_LAB, "/runs/r1"]] as const) {
  test(`a run asks before it keeps something, and the yes can be taken back (${name} page)`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    const server = memoryServer({ capture: true });
    server.state.asks = [{ origin: "store_memory", type: "SEMANTIC" }, { origin: "generate_icp", type: "SEMANTIC" }];
    await open(page, server, path, () => run([{ id: "t1", toolName: "store_memory", status: "FAILED", error: "Memory capture requires current consent" }]), site);
    if (name === "job") await expect(page.getByTestId("job-workspace")).toBeVisible();
    const ask = page.getByTestId("run-memory-ask");
    await expect(ask.getByTestId("memory-refused")).toBeVisible();
    const button = ask.getByRole("button", { name: "Allow once A fact" });
    await expect(button).toBeVisible();
    await expect(ask.getByTestId("memory-ask")).toHaveCount(2);
    await noSideways(page);
    expect(server.writes.every(write => write.action === "STATUS")).toBe(true);
    await expect(button).toBeEnabled();
    await button.focus();
    await page.keyboard.press("Enter");
    const back = ask.getByRole("button", { name: "Take back A fact" });
    await expect(back).toBeFocused();
    await expect(ask.getByRole("status").first()).toContainText("Allowed until");
    expect(server.writes.filter(write => write.action !== "STATUS")).toMatchObject([{ action: "ACCEPT", confirmed: true, origin: "store_memory", type: "SEMANTIC", runId: "r1", revision: null }]);
    await back.click();
    await expect(button).toBeVisible();
    expect(server.consents.get("store_memory,SEMANTIC,r1")?.state).toBe("REVOKE");
    expect(server.consents.has("generate_icp,SEMANTIC,r1")).toBe(false);
  });
}

test("a second text written while the first is on the screen is offered next; what is put off is not nothing", async ({ page }) => {
  const server = memoryServer({ ...ALL, capture: true });
  await openMemory(page, server);
  const waiting = page.getByTestId("memory-candidates");
  for (const text of ["First", "Second"]) {
    await page.getByTestId("write-memory").getByRole("textbox").fill(text);
    await press(page, "write-memory", "Check the text");
    await press(page, "write-memory", "Keep this text");
    await expect(page.getByTestId("write-memory").getByText("Kept.")).toBeVisible();
    await expect(waiting.getByTestId("memory-text")).toHaveText("First");
  }
  await press(page, "memory-candidates", "Do not allow use");
  await press(page, "memory-candidates", "Do not allow use");
  await expect(waiting.getByTestId("memory-text")).toHaveText("Second");
  await press(page, "memory-candidates", "Decide later");
  await expect(waiting).toContainText("Only entries you put off are waiting.");
  await press(page, "memory-candidates", "Show them");
  await expect(waiting.getByTestId("memory-text")).toHaveText("Second");
});

test("a look that failed is over with the next good one", async ({ page }) => {
  await page.clock.install();
  const server = memoryServer({ capture: true });
  server.state.asks = [{ origin: "store_memory", type: "SEMANTIC" }];
  await open(page, server, "/companies/c1/runs/r1", () => run());
  const ask = page.getByTestId("memory-ask");
  await ask.getByRole("button", { name: "Allow once A fact" }).click();
  await expect(ask).toContainText("Allowed until");
  server.state.unseen = 1;
  await page.clock.fastForward(302_000);
  await expect(ask.getByRole("alert")).toContainText("That didn't work. Check the current status and choose again.");
  server.consents.get("store_memory,SEMANTIC,r1")!.state = "USED";
  // It looks again by itself.
  await page.clock.fastForward(302_000);
  await expect(ask).toContainText("Used. One entry was saved.");
  await expect(ask.getByRole("alert")).toBeHidden();
});

test("an answer that was lost on its way is told as it stands", async ({ page }) => {
  const server = memoryServer({ capture: true });
  server.state.asks = [{ origin: "store_memory", type: "SEMANTIC" }];
  await open(page, server, "/companies/c1/runs/r1", () => run());
  const ask = page.getByTestId("memory-ask"), key = "store_memory,SEMANTIC,r1";
  const allow = ask.getByRole("button", { name: "Allow once A fact" });
  server.state.refuse = { status: 500 };
  await allow.click();
  await expect(ask.getByRole("alert")).toContainText("That didn't work. Check the current status and choose again.");
  // The yes is there, only its answer is not.
  server.state.refuse = { status: 500 };
  server.consents.set(key, { state: "ACCEPT", revision: uuid(90), expiresAtMs: Date.now() + 300_000 });
  await allow.click();
  await expect(ask).toContainText("Allowed until");
  await expect(ask.getByRole("alert")).toBeHidden();
  // Taken back too late: it was used before.
  server.state.refuse = { status: 409 };
  server.consents.set(key, { state: "USED", revision: uuid(91), expiresAtMs: 0 });
  await ask.getByRole("button", { name: "Take back A fact" }).click();
  await expect(ask).toContainText("Used. One entry was saved.");
  await expect(ask.getByRole("alert")).toContainText("That didn't work. Check the current status and choose again.");
});

test("an entry that is too long to come to an agent by itself says so, in the list and in full", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const server = memoryServer({ read: true }, [entry("m1", "x".repeat(10_000)), entry("m2", "y".repeat(10_001))]);
  await openMemory(page, server);
  const saved = page.getByTestId("saved-memory"), note = saved.getByTestId("memory-too-long");
  await expect(saved.getByRole("button", { name: /yyy/ }).getByTestId("memory-too-long")).toContainText("10,000 characters");
  await expect(note).toHaveCount(1);
  await noSideways(page);
  await saved.getByRole("button", { name: /yyy/ }).click();
  await expect(saved.getByTestId("memory-text")).toBeVisible();
  await expect(note).toHaveCount(1);
});

test("an owner chooses which agent roles get an entry, saved or still waiting, on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const server = memoryServer({ read: true, review: true, roles: true }, [entry("m1", "Saved", { roles: ["gone", "writer"] }), entry("w1", "Waiting", { status: "CANDIDATE" })]);
  await openMemory(page, server);
  await page.getByTestId("saved-memory").getByRole("button", { name: /Saved/ }).click();
  const saved = page.getByTestId("saved-memory").getByTestId("entry-roles"), now = saved.getByTestId("entry-roles-now");
  await expect(now).toHaveText("Only: gone and writer");
  await saved.getByRole("button", { name: "Change", exact: true }).focus();
  await page.keyboard.press("Enter");
  // The pressed button is gone; the keyboard is still at this entry.
  await expect(saved).toBeFocused();
  const save = saved.getByRole("button", { name: "Save this choice" });
  await expect(save).toBeDisabled();
  await expect(saved.getByRole("checkbox", { name: "gone (no agent has this role now)" })).toBeChecked();
  await saved.getByRole("checkbox", { name: /gone/ }).uncheck();
  await saved.getByRole("checkbox", { name: "analyst" }).check();
  await noSideways(page);
  expect(server.writes).toEqual([{ path: "/memory/w1/consent", companyId: "c1", action: "PREVIEW" }]);
  await save.click();
  await expect(now).toHaveText("Only: analyst and writer");
  await expect(saved.getByRole("status")).toContainText("Saved, and it applies from now on.");
  expect(server.writes.at(-1)).toEqual({ path: "/memory/m1/roles", version: "memory-roles.v1", companyId: "c1", confirmed: true, from: ["gone", "writer"], to: ["analyst", "writer"] });

  // Somebody else was faster: nothing is written over, and their choice is shown.
  await saved.getByRole("button", { name: "Change", exact: true }).click();
  server.rows[0]!.roles = [];
  await saved.getByRole("radio", { name: "Every agent role" }).check();
  await save.click();
  await expect(saved.getByRole("alert")).toContainText("The entry has changed");
  await expect(now).toHaveText("No agent gets this entry.");

  const waiting = page.getByTestId("memory-candidates").getByTestId("entry-roles");
  await expect(waiting.getByTestId("entry-roles-now")).toHaveText("Every agent role");
  await waiting.getByRole("button", { name: "Change", exact: true }).click();
  await waiting.getByRole("radio", { name: "Only the roles I choose" }).check();
  await expect(waiting).toContainText("No agent gets this entry.");
  await waiting.getByRole("checkbox", { name: "writer" }).check();
  await waiting.getByRole("button", { name: "Save this choice" }).click();
  await expect(waiting.getByTestId("entry-roles-now")).toHaveText("Only: writer");
  // The review goes on where it was.
  await press(page, "memory-candidates", "Allow use in replies");
  await press(page, "memory-candidates", "Allow use in replies");
  await expect(page.getByTestId("memory-candidates")).toContainText("Allowed.");
  expect(server.rows[1]).toMatchObject({ status: "APPROVED", roles: ["writer"] });
});

test("an entry is not allowed while a choice of its roles is open, on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const server = memoryServer({ read: true, review: true, roles: true }, [entry("w1", "Waiting", { status: "CANDIDATE" })]);
  await openMemory(page, server);
  const box = page.getByTestId("memory-candidates"), allow = box.getByRole("button", { name: "Allow use in replies" });
  const change = box.getByRole("button", { name: "Change", exact: true }), first = box.getByTestId("roles-first");
  await expect(allow).toBeEnabled();
  await expect(first).toHaveCount(0);
  await change.click();
  await box.getByRole("radio", { name: "Only the roles I choose" }).check();
  await box.getByRole("checkbox", { name: "writer" }).check();
  await expect(allow).toBeDisabled();
  await expect(first).toContainText("Finish choosing the agent roles above first");
  await noSideways(page);
  // Not to allow it, or to leave it for later, stays possible.
  for (const name of ["Do not allow use", "Decide later"]) await expect(box.getByRole("button", { name, exact: true })).toBeEnabled();
  await box.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(first).toHaveCount(0);
  // Opened between the two presses of the yes.
  await allow.click();
  await expect(box).toContainText("Confirm this choice?");
  await change.click();
  await box.getByRole("radio", { name: "Only the roles I choose" }).check();
  await box.getByRole("checkbox", { name: "writer" }).check();
  await expect(allow).toBeDisabled();
  expect(server.rows[0]).toMatchObject({ status: "CANDIDATE" });
  await box.getByRole("button", { name: "Save this choice" }).click();
  await expect(box.getByTestId("entry-roles-now")).toHaveText("Only: writer");
  await allow.click();
  await expect(box).toContainText("Allowed.");
  expect(server.rows[0]).toMatchObject({ status: "APPROVED", roles: ["writer"] });
});

test("the roles are not there while the server does not offer them", async ({ page }) => {
  const server = memoryServer(ALL, [entry("m1", "Saved"), entry("w1", "Waiting", { status: "CANDIDATE" })]);
  await openMemory(page, server);
  await page.getByTestId("saved-memory").getByRole("button", { name: /Saved/ }).click();
  await expect(page.getByTestId("saved-memory").getByRole("button", { name: "Back to the list" })).toBeVisible();
  await expect(page.getByTestId("memory-candidates").getByTestId("memory-text")).toBeVisible();
  await expect(page.getByTestId("entry-roles")).toHaveCount(0);
});

test("a correction is not decided while a choice of the roles of its entry is open, on a narrow screen", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const server = memoryServer({ ...ALL, roles: true }, [entry("m1", "Saved"), entry("e1", "Corrected", { status: "CANDIDATE", parentId: "m1" })]);
  await openMemory(page, server);
  await press(page, "saved-memory", "My pending proposals");
  await press(page, "saved-memory", "Proposal 1");
  const box = page.getByTestId("saved-memory"), first = box.getByTestId("roles-first");
  const replace = box.getByRole("button", { name: "Replace saved version" }), change = box.getByRole("button", { name: "Change", exact: true });
  const decisions = ["Replace saved version", "Reject proposal", "Withdraw pending proposal"];
  const chooseWriter = async () => {
    await change.click();
    await box.getByRole("radio", { name: "Only the roles I choose" }).check();
    await box.getByRole("checkbox", { name: "writer" }).check();
  };
  await expect(replace).toBeEnabled();
  await expect(first).toHaveCount(0);
  await chooseWriter();
  // Each of them closes the entry, and the choice with it.
  for (const name of decisions) await expect(box.getByRole("button", { name })).toBeDisabled();
  await expect(first).toContainText("still open");
  await noSideways(page);
  await box.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(first).toHaveCount(0);
  // Opened between the two presses of each decision.
  for (const name of decisions) {
    const decide = box.getByRole("button", { name });
    await decide.click();
    await expect(box).toContainText("Confirm this choice?");
    await chooseWriter();
    await expect(decide).toBeDisabled();
    await expect(first).toBeVisible();
    await box.getByTestId("entry-roles").getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(decide).toBeEnabled();
    await box.getByRole("button", { name: "Cancel", exact: true }).click();
  }
  await replace.click();
  await chooseWriter();
  // A choice that was sent and is not known to be kept holds the yes as well.
  server.state.refuse = { status: 500 };
  await box.getByRole("button", { name: "Save this choice" }).click();
  await expect(box.getByRole("alert")).toContainText("That didn't work. Check the current status and choose again.");
  await expect(replace).toBeEnabled();
  await chooseWriter();
  await box.getByRole("button", { name: "Save this choice" }).click();
  await expect(box.getByTestId("entry-roles-now")).toHaveText("Only: writer");
  expect(server.rows.map(row => row.status)).toEqual(["APPROVED", "CANDIDATE"]);
  await replace.click();
  await expect(box.getByRole("status").first()).toHaveText("The saved version was replaced.");
  expect(server.rows).toMatchObject([{ status: "DEPRECATED", roles: ["writer"] }, { status: "APPROVED" }]);
});

test("a correction can be proposed beside an open choice of roles, and is not taken back before the choice is made", async ({ page }) => {
  const server = memoryServer({ ...ALL, roles: true }, [entry("m1", "Saved")]);
  await openMemory(page, server);
  const box = page.getByTestId("saved-memory"), first = box.getByTestId("roles-first");
  await box.getByRole("button", { name: /Saved/ }).click();
  await box.getByRole("button", { name: "Change", exact: true }).click();
  await box.getByRole("radio", { name: "Only the roles I choose" }).check();
  await box.getByRole("textbox").fill("Corrected");
  await press(page, "saved-memory", "Propose edit");
  await expect(first).toHaveCount(0);
  await press(page, "saved-memory", "Propose edit");
  // The proposal leaves the entry open, and the choice with it.
  await expect(box.getByRole("button", { name: "Withdraw pending proposal" })).toBeDisabled();
  await expect(box.getByRole("button", { name: "Review replacement" })).toBeEnabled();
  await expect(first).toBeVisible();
  await expect(box.getByRole("radio", { name: "Only the roles I choose" })).toBeChecked();
});

/** Opens the choice beside an entry and picks one role, without saving it. */
async function pickWriter(box: Locator) {
  await box.getByRole("button", { name: "Change", exact: true }).click();
  await box.getByRole("radio", { name: "Only the roles I choose" }).check();
  await box.getByRole("checkbox", { name: "writer" }).check();
}

for (const pressed of [false, true]) {
  test(`an open choice of roles stays when the time of a review runs out (${pressed ? "second" : "first"} press)`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    const server = memoryServer({ ...ALL, roles: true }, [entry("m1", "Saved"), entry("e1", "Corrected", { status: "CANDIDATE", parentId: "m1" })]);
    await openMemory(page, server);
    await press(page, "saved-memory", "My pending proposals");
    server.state.reviewMs = 4_000;
    await press(page, "saved-memory", "Proposal 1");
    const box = page.getByTestId("saved-memory"), ended = box.getByTestId("edit-ended"), writer = box.getByRole("checkbox", { name: "writer" });
    if (pressed) await press(page, "saved-memory", "Replace saved version");
    await pickWriter(box);
    await expect(ended.getByRole("alert")).toContainText("too much time has passed");
    await expect(ended.getByRole("status").last()).toContainText("still open");
    await expect(writer).toBeChecked();
    await expect(writer).toBeFocused();
    await noSideways(page);
    // Nothing is decided here any more, and nothing was.
    for (const name of ["Replace saved version", "Reject proposal", "Withdraw pending proposal", "Propose edit"]) await expect(box.getByRole("button", { name })).toHaveCount(0);
    expect(server.writes.filter(write => write.action !== "PREVIEW")).toEqual([]);
    await box.getByRole("button", { name: "Save this choice" }).click();
    await expect(box.getByTestId("entry-roles-now")).toHaveText("Only: writer");
    await expect(box).not.toContainText("still open");
    expect(server.rows.map(row => row.status)).toEqual(["APPROVED", "CANDIDATE"]);
    // Read again, the correction can be decided.
    server.state.reviewMs = 300_000;
    await press(page, "saved-memory", "Back to the list");
    await press(page, "saved-memory", "My pending proposals");
    await press(page, "saved-memory", "Proposal 1");
    await press(page, "saved-memory", "Replace saved version");
    await press(page, "saved-memory", "Replace saved version");
    await expect(box.getByRole("status").first()).toHaveText("The saved version was replaced.");
    expect(server.rows).toMatchObject([{ status: "DEPRECATED", roles: ["writer"] }, { status: "APPROVED" }]);
  });
}

test("an open choice of roles stays when a proposal or its review is refused", async ({ page }) => {
  const server = memoryServer({ ...ALL, roles: true }, [entry("m1", "Saved")]);
  await openMemory(page, server);
  const box = page.getByTestId("saved-memory"), ended = box.getByTestId("edit-ended"), writer = box.getByRole("checkbox", { name: "writer" });
  const propose = async () => {
    await box.getByRole("button", { name: /Saved/ }).click();
    await pickWriter(box);
    if (await box.getByRole("textbox").inputValue() !== "Corrected") await box.getByRole("textbox").fill("Corrected");
    await press(page, "saved-memory", "Propose edit");
  };
  await propose();
  server.state.refuse = { status: 409, code: "MEMORY_EDIT_PENDING" };
  await press(page, "saved-memory", "Propose edit");
  await expect(ended.getByRole("alert")).toContainText("already has an open proposal");
  await expect(writer).toBeChecked();
  await box.getByTestId("entry-roles").getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(ended).not.toContainText("still open");
  // What was written is still there.
  await press(page, "saved-memory", "Back to the list");
  await propose();
  await press(page, "saved-memory", "Propose edit");
  await page.route(url => url.pathname.endsWith("/consent"), route => route.abort());
  await press(page, "saved-memory", "Review replacement");
  await expect(ended.getByRole("alert")).toContainText("It is not certain");
  await expect(writer).toBeChecked();
  expect(server.rows.map(row => row.status)).toEqual(["APPROVED", "CANDIDATE"]);
});

test("without an open choice of roles a refused proposal leads back to the list", async ({ page }) => {
  const server = memoryServer({ ...ALL, roles: true }, [entry("m1", "Saved")]);
  await openMemory(page, server);
  const box = page.getByTestId("saved-memory");
  for (const open of [false, true]) {
    await box.getByRole("button", { name: /Saved/ }).click();
    if (open) {
      await pickWriter(box);
      await box.getByTestId("entry-roles").getByRole("button", { name: "Cancel", exact: true }).click();
    } else await box.getByRole("textbox").fill("Corrected");
    await press(page, "saved-memory", "Propose edit");
    server.state.refuse = { status: 409, code: "MEMORY_EDIT_PENDING" };
    await press(page, "saved-memory", "Propose edit");
    await expect(box.getByRole("alert")).toContainText("already has an open proposal");
    await expect(box.getByTestId("entry-roles")).toHaveCount(0);
  }
});

test("a choice that was left open on one entry does not hold the next one", async ({ page }) => {
  const server = memoryServer({ ...ALL, roles: true }, [entry("m1", "Saved"), entry("m2", "Other"), entry("e2", "Corrected", { status: "CANDIDATE", parentId: "m2" })]);
  await openMemory(page, server);
  const box = page.getByTestId("saved-memory");
  await box.getByRole("button", { name: /Saved/ }).click();
  await pickWriter(box);
  await press(page, "saved-memory", "Back to the list");
  await press(page, "saved-memory", "My pending proposals");
  // Refused before anything of the entry is drawn.
  await page.evaluate(() => {
    const ask = window.fetch;
    window.fetch = (input, init) => String(input instanceof Request ? input.url : input).endsWith("/consent") ? Promise.reject(new TypeError("away")) : ask(input, init);
  });
  await press(page, "saved-memory", "Proposal 1");
  await expect(box.getByRole("alert").first()).toContainText("It is not certain");
  await expect(box.getByRole("button", { name: /Other/ })).toBeVisible();
  await expect(box.getByTestId("entry-roles")).toHaveCount(0);
});

test("a waiting entry that is read again keeps the open choice of its roles", async ({ page }) => {
  const server = memoryServer({ read: true, review: true, roles: true }, ["Put off", "Waiting", "Next"].map((text, n) => entry(`w${n}`, text, { status: "CANDIDATE" })));
  server.state.reviewMs = 1_500;
  await openMemory(page, server);
  const box = page.getByTestId("memory-candidates"), writer = box.getByRole("checkbox", { name: "writer" });
  await press(page, "memory-candidates", "Decide later");
  await expect(box.getByTestId("memory-text")).toHaveText("Waiting");
  await pickWriter(box);
  // Its time is over.
  await page.waitForTimeout(1_600);
  server.state.reviewMs = 300_000;
  await press(page, "memory-candidates", "Do not allow use");
  await expect(box.getByRole("alert").first()).toContainText("too much time has passed");
  await expect(writer).toBeChecked();
  await expect(box.getByRole("button", { name: "Allow use in replies" })).toBeDisabled();
  // A refused answer, and then no answer to the new look.
  await press(page, "memory-candidates", "Do not allow use");
  let away = true;
  await page.route(url => url.pathname.endsWith("/memory/w1/consent"), route => away ? route.abort() : route.fallback());
  await press(page, "memory-candidates", "Do not allow use");
  await expect(box).toContainText("This could not be loaded.");
  await expect(writer).toBeChecked();
  away = false;
  await press(page, "memory-candidates", "Try again");
  await expect(box.getByRole("button", { name: "Allow use in replies" })).toBeDisabled();
  await expect(writer).toBeChecked();
  expect(server.rows[1]).toMatchObject({ status: "CANDIDATE" });
  await box.getByRole("button", { name: "Save this choice" }).click();
  await expect(box.getByTestId("entry-roles-now")).toHaveText("Only: writer");
  // The next entry has a choice of its own.
  await pickWriter(box);
  await press(page, "memory-candidates", "Do not allow use");
  await press(page, "memory-candidates", "Do not allow use");
  await expect(box.getByTestId("memory-text")).toHaveText("Next");
  await expect(box.getByTestId("entry-roles-now")).toHaveText("Every agent role");
  await expect(box.getByRole("button", { name: "Allow use in replies" })).toBeEnabled();
  // Without an open choice nothing stays of an entry that cannot be read.
  await page.route(url => url.pathname.endsWith("/memory/w2/consent"), route => route.abort());
  await press(page, "memory-candidates", "Do not allow use");
  await press(page, "memory-candidates", "Do not allow use");
  await expect(box).toContainText("This could not be loaded.");
  await expect(box.getByTestId("memory-text")).toHaveCount(0);
});

for (const way of ["Do not allow use", "Decide later"]) {
  test(`an entry that does not wait any more goes with its open choice, also when the next cannot be read (${way})`, async ({ page }) => {
    const server = memoryServer({ read: true, review: true, roles: true }, ["First", "Second"].map((text, n) => entry(`w${n}`, text, { status: "CANDIDATE" })));
    await openMemory(page, server);
    const box = page.getByTestId("memory-candidates");
    await expect(box.getByTestId("memory-text")).toHaveText("First");
    await pickWriter(box);
    let fail = () => {}, away = true;
    const held = new Promise<void>(resolve => { fail = resolve; });
    await page.route(url => url.pathname.endsWith("/memory/w1/consent"), async route => { if (!away) return route.fallback(); await held; await route.abort(); });
    const said = way === "Decide later" ? "" : "Not allowed.";
    await press(page, "memory-candidates", way);
    if (said) {
      let go = () => {};
      const answer = new Promise<void>(resolve => { go = resolve; });
      await page.route(url => url.pathname.endsWith("/memory/w0/consent"), async route => { await answer; await route.fallback(); });
      await press(page, "memory-candidates", way);
      // The answer is on its way: the choice still stands there, out of reach.
      await expect(box).toContainText("Loading");
      const save = box.getByText("Save this choice");
      await expect(save).toBeVisible();
      await save.click({ force: true });
      await save.evaluate(button => button.focus());
      await expect(save).not.toBeFocused();
      go();
    }
    const gone = async () => { for (const part of ["memory-text", "entry-roles"]) await expect(box.getByTestId(part)).toHaveCount(0); };
    await expect(box).toContainText("Loading");
    await gone();
    fail();
    await expect(box).toContainText("This could not be loaded.");
    await expect(box).toContainText(said);
    await gone();
    away = false;
    await press(page, "memory-candidates", "Try again");
    await expect(box.getByTestId("memory-text")).toHaveText("Second");
    await expect(box).toContainText(said);
    await expect(box.getByTestId("entry-roles-now")).toHaveText("Every agent role");
    expect(server.writes.filter(write => String(write.path).endsWith("/roles"))).toEqual([]);
  });
}

test("no choice of roles is opened while a decision about the entry is on its way", async ({ page }) => {
  const server = memoryServer({ ...ALL, roles: true }, [entry("m1", "Saved"), entry("e1", "Corrected", { status: "CANDIDATE", parentId: "m1" })]);
  await openMemory(page, server);
  await press(page, "saved-memory", "My pending proposals");
  await press(page, "saved-memory", "Proposal 1");
  const box = page.getByTestId("saved-memory"), change = box.getByRole("button", { name: "Change", exact: true });
  await expect(change).toBeEnabled();
  await press(page, "saved-memory", "Replace saved version");
  let go = () => {};
  const held = new Promise<void>(resolve => { go = resolve; });
  await page.route(url => url.pathname.endsWith("/memory/e1/consent"), async route => { await held; await route.fallback(); });
  await press(page, "saved-memory", "Replace saved version");
  await expect(change).toBeDisabled();
  go();
  await expect(box.getByRole("status").first()).toHaveText("The saved version was replaced.");
});

const KEY = "store_memory,SEMANTIC,r1";
/** The middle of the one button in a part: where a pointer rests between two presses. */
const center = async (part: Locator): Promise<[number, number]> => {
  // Not at the edge: the message to a run lies over the end of the window there.
  await part.evaluate(one => one.scrollIntoView({ block: "center", behavior: "instant" }));
  const at = (await part.getByRole("button").boundingBox())!;
  return [at.x + at.width / 2, at.y + at.height / 2];
};
const answers = (server: ReturnType<typeof memoryServer>) => server.writes.filter(write => write.action !== "STATUS").map(write => write.action);

test("two quick presses and a held key are one answer", async ({ page }) => {
  const server = memoryServer({ capture: true });
  server.state.asks = [{ origin: "store_memory", type: "SEMANTIC" }];
  await open(page, server, "/companies/c1/runs/r1", () => run());
  const ask = page.getByTestId("memory-ask");
  const allow = ask.getByRole("button", { name: "Allow once A fact" }), back = ask.getByRole("button", { name: "Take back A fact" });
  await expect(allow).toBeEnabled();
  await page.mouse.click(...await center(ask));
  await expect(back).toBeVisible();
  await page.mouse.click(...await center(ask));
  await expect(back).toBeEnabled();
  expect(answers(server)).toEqual(["ACCEPT"]);
  // And the other way round: a yes is not given again by taking it back.
  await page.mouse.click(...await center(ask));
  await expect(allow).toBeVisible();
  await page.mouse.click(...await center(ask));
  await expect(allow).toBeEnabled();
  expect(answers(server)).toEqual(["ACCEPT", "REVOKE"]);
  // A held Enter presses again and again.
  await expect(allow).toBeEnabled();
  await allow.focus();
  for (const until = Date.now() + 2_500; Date.now() < until; await page.waitForTimeout(40)) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(back).toBeEnabled();
  expect(answers(server)).toEqual(["ACCEPT", "REVOKE", "ACCEPT"]);
  await expect(back).toBeFocused();
  // A new press is an answer again.
  await page.keyboard.press("Enter");
  await expect(allow).toBeVisible();
  expect(server.consents.get(KEY)?.state).toBe("REVOKE");
});

test("looking again is not a yes, however quickly it is pressed twice", async ({ page }) => {
  const server = memoryServer({ capture: true });
  server.state.asks = [{ origin: "store_memory", type: "SEMANTIC" }];
  server.state.unseen = 1;
  await open(page, server, "/companies/c1/runs/r1", () => run());
  const ask = page.getByTestId("memory-ask"), allow = ask.getByRole("button", { name: "Allow once A fact" });
  await ask.getByRole("button", { name: "Try again A fact" }).click();
  await expect(allow).toBeVisible();
  await page.mouse.click(...await center(ask));
  await expect(allow).toBeEnabled();
  expect(answers(server)).toEqual([]);
});

/** A run whose page is told to read it again by `again`; the answer about its questions waits for `release`. */
async function openLiveRun(page: Page, site: string, path: string, asks = [{ origin: "store_memory", type: "SEMANTIC" }, { origin: "generate_icp", type: "SEMANTIC" }]) {
  const server = memoryServer({ capture: true });
  server.state.asks = asks;
  const state = { status: "RUNNING", calls: [{ id: "t1", toolName: "store_memory", status: "RUNNING" }] as unknown[], steps: 1 };
  await page.clock.install();
  await page.addInitScript(() => {
    const real = window.fetch;
    window.fetch = (to, init) => {
      if (!String(to instanceof Request ? to.url : to).endsWith("/stream")) return real(to, init);
      const body = new ReadableStream({ start(out) { (window as any).runChanged = () => out.enqueue(new TextEncoder().encode("data: {}\n\n")); } });
      return Promise.resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }));
    };
  });
  const answer = () => ({ ...run(state.calls), status: state.status, steps: Array.from({ length: state.steps }, (_, n) => ({ ...run(n ? [] : state.calls).steps[0], id: `s${n}`, name: `Step number ${n}`, stepIndex: n })) });
  let release = () => {};
  const hold = () => { server.state.hold = new Promise(resolve => { release = resolve; }); };
  hold();
  await open(page, server, path, answer, site);
  const again = async () => {
    const read = page.waitForResponse(response => response.url().endsWith("/runs/r1") && response.request().method() === "GET");
    // The job page asks every ten seconds, the others hear of it.
    if (path === "/runs/r1" && site === UI_LAB) await page.clock.fastForward(10_000); else await page.evaluate(() => (window as any).runChanged());
    await (await read).finished();
  };
  return { server, state, again, hold, release: () => release() };
}
/** Where everything stands that can be pressed, in the window, outside the question and the sign that leads to it. */
const places = (page: Page) => page.evaluate(() => [...document.querySelector(".bv-dash, [data-testid=job-workspace]")!.querySelectorAll<HTMLElement>("a, button, input, select, textarea")]
  .filter(one => !one.closest("[data-testid=run-memory-ask]") && one.dataset.testid !== "run-memory-sign" && one.offsetParent)
  .map(one => { const { left, top, width, height } = one.getBoundingClientRect(); return [(one.textContent || one.getAttribute("aria-label") || one.tagName).trim(), ...[left, top, width, height].map(Math.round)].join(" | "); }));
const toTheEnd = (page: Page) => page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" }));

// The page of a run, the one a workspace links to, and the new one of UI_LAB.
for (const [name, site, path, own] of [["run", UI, "/runs/r1", "Export trail"], ["workspace", UI, "/companies/c1/runs/r1", "Hard Stop"], ["job", UI_LAB, "/runs/r1", "Stop"]] as const) {
  for (const width of [360, 1280]) {
    test(`the question comes, changes and ends, and no button of the run moves (${name} page, ${width})`, async ({ page }) => {
      await page.setViewportSize({ width, height: 480 });
      const { server, state, again, hold, release } = await openLiveRun(page, site, path);
      const ask = page.getByTestId("run-memory-ask"), sign = page.getByTestId("run-memory-sign");
      await expect(page.getByRole("button", { name: own })).toBeVisible();
      await expect(ask).toHaveCount(0);
      await expect(sign).toHaveCount(0);
      // The page comes in with a movement of its own.
      await page.waitForTimeout(1_200);
      const before = await places(page);
      expect(before.some(one => one.includes(own))).toBe(true);
      release();
      await expect(ask.getByTestId("memory-ask")).toHaveCount(2);
      expect(await places(page)).toEqual(before);
      await expect(sign).toBeVisible();
      await noSideways(page);

      // The sign is in the free edge of the page, over nothing, and leads to the question.
      const at = (await sign.boundingBox())!;
      expect(at.height).toBeGreaterThanOrEqual(24);
      expect(before.filter(one => { const [x, y, w, h] = one.split(" | ").slice(1).map(Number); return x! < at.x + at.width && at.x < x! + w! && y! < at.y + at.height - 1 && at.y + 1 < y! + h! && h! > 0; })).toEqual([]);
      await sign.click();
      await expect(ask).toBeFocused();
      await expect(ask).toBeInViewport();

      await toTheEnd(page);
      await ask.getByRole("button", { name: "Allow once A fact" }).click();
      await expect(ask).toContainText("Allowed until");
      state.calls = [{ id: "t1", toolName: "store_memory", status: "FAILED", error: "Memory capture requires current consent" }];
      await again();
      await expect(ask.getByTestId("memory-refused")).toBeVisible();
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
      // A panel under the pointer lifts a little.
      await page.mouse.move(0, 0);
      await page.waitForTimeout(500);
      if (name !== "run") expect(await places(page)).toEqual(before);

      // The run is over, and with it the question. The page changes with the run; the end of the question changes nothing more.
      hold();
      state.status = "COMPLETED";
      server.state.asks = [];
      await again();
      await expect(page.getByRole("button", { name: "Hard Stop" }).or(page.getByRole("button", { name: "Stop", exact: true }))).toHaveCount(0);
      await toTheEnd(page);
      await page.waitForTimeout(300);
      const last = await places(page);
      release();
      await expect(ask.getByRole("status")).toHaveText("There's nothing else to decide for this run.");
      await expect(ask.getByRole("button")).toHaveCount(0);
      await expect(sign).toHaveCount(0);
      expect(await places(page)).toEqual(last);
    });
  }
}

test("a press just after the run has grown above the question is no answer", async ({ page }) => {
  // One column: a new step makes the page longer.
  await page.setViewportSize({ width: 360, height: 780 });
  const { server, state, again, release } = await openLiveRun(page, UI, "/companies/c1/runs/r1", [{ origin: "store_memory", type: "SEMANTIC" }]);
  release();
  const ask = page.getByTestId("memory-ask"), allow = ask.getByRole("button", { name: "Allow once A fact" });
  await expect(allow).toBeEnabled();
  state.steps = 2;
  await again();
  await expect(page.getByText("Step number 1")).toBeVisible();
  await expect(allow).toBeDisabled();
  await page.mouse.click(...await center(ask));
  await expect(allow).toBeEnabled();
  // Before the window has even been drawn again.
  await page.evaluate(() => {
    const box = document.querySelector("#run-memory")!, more = document.createElement("div");
    more.style.height = "200px";
    box.before(more);
    box.querySelector("button")!.click();
  });
  await expect(allow).toBeDisabled();
  await expect(allow).toBeEnabled();
  expect(answers(server)).toEqual([]);
  await page.mouse.click(...await center(ask));
  await expect(ask).toContainText("Allowed until");
});

test("a look at the questions that fails ends none, and is made again", async ({ page }) => {
  const { server, state, again, release } = await openLiveRun(page, UI, "/companies/c1/runs/r1");
  release();
  const ask = page.getByTestId("run-memory-ask");
  await expect(ask.getByTestId("memory-ask")).toHaveCount(2);
  let down = true;
  await page.route(url => url.pathname.endsWith("/memory/options"), route => down ? route.abort() : route.fallback());
  server.state.asks = [];
  state.status = "PAUSED";
  const failed = page.waitForEvent("requestfailed", request => request.url().includes("/memory/options"));
  await again();
  await failed;
  await expect(page.getByRole("button", { name: "Resume" })).toBeVisible();
  await expect(ask.getByTestId("memory-ask")).toHaveCount(2);
  down = false;
  await page.clock.fastForward(16_000);
  await expect(ask).toContainText("There's nothing else to decide for this run.");
});

for (const theme of ["dark", "light"]) {
  test(`names, contrast and order hold, ${theme}`, async ({ page }) => {
    // Only the parts of this file: the pages around them have their own scan (web-access.spec.ts).
    const scan = async (...parts: string[]) => {
      await page.addStyleTag({ content: "*, *::before, *::after { animation: none !important; transition: none !important; }"
        // The glass of a panel lies over its text, and under a cover no contrast is measured.
        + ".bv-glass::before, .bv-glass::after { display: none !important; }" });
      const all = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]);
      for (const part of parts) all.include(`[data-testid="${part}"]`);
      const { violations, passes } = await all.analyze();
      // It was measured: a scan that skips every text would find nothing either.
      expect(violations.concat(passes).some(({ id }) => id === "color-contrast")).toBe(true);
      return violations.flatMap(one => one.nodes.map(node => `${one.id}: ${node.target.join(" ")}`));
    };
    const server = memoryServer({ ...ALL, roles: true }, [entry("m1", "Saved", { roles: ["gone", "writer"] }), entry("m2", "z".repeat(10_001)), entry("w1", "Waiting", { status: "CANDIDATE" })]);
    server.state.asks = [{ origin: "store_memory", type: "SEMANTIC" }];
    await open(page, server, "/companies/c1", undefined, UI, theme);
    await page.getByRole("button", { name: "Memory", exact: true }).or(page.getByRole("tab", { name: "Memory", exact: true })).click();
    await expect(page.getByTestId("memory-candidates").getByTestId("memory-text")).toBeVisible();
    await page.getByTestId("write-memory").getByRole("textbox").fill("A text");
    expect(await scan("saved-memory", "memory-candidates", "write-memory")).toEqual([]);
    await page.getByTestId("saved-memory").getByRole("button", { name: /Saved/ }).click();
    await page.getByTestId("saved-memory").getByRole("textbox").fill("Changed");
    await page.getByTestId("saved-memory").getByRole("button", { name: "Change", exact: true }).click();
    await expect(page.getByRole("checkbox", { name: "analyst" })).toBeVisible();
    await press(page, "write-memory", "Check the text");
    await press(page, "memory-candidates", "Allow use in replies");
    expect(await scan("saved-memory", "memory-candidates", "write-memory")).toEqual([]);
    await page.unrouteAll();
    await open(page, server, "/companies/c1/runs/r1", () => run(), UI, theme);
    await page.getByRole("button", { name: "Allow once A fact" }).click();
    await expect(page.getByTestId("memory-ask")).toContainText("Allowed until");
    expect(await scan("run-memory-ask", "run-memory-sign")).toEqual([]);
  });
}

test("a run has no question when the server names none", async ({ page }) => {
  const server = memoryServer({ capture: true });
  const answered = page.waitForResponse(response => response.url().includes("/memory/options") && response.request().method() === "GET");
  await open(page, server, "/companies/c1/runs/r1", () => run());
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await (await answered).finished();
  await expect(page.getByTestId("run-memory-ask")).toHaveCount(0);
});
