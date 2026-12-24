/** Restoring an old version on the real workflow page. Not a browser (run-cost/harness.ts). */
import { readdirSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { messagesOf, mountScreen, PIPELINE } from "./run-cost/harness";

const LOCALES = readdirSync("messages").filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
const pipeline = { id: PIPELINE, name: "Weekly", enabled: true, steps: [], runs: [] };
const revisions = [{ id: "rev-1", actor: null, createdAt: "2026-12-20T10:00:00.000Z", steps: [{ name: "a", agentRole: "dev", order: 0 }] }];
type Reply = { status: number; body?: unknown };
afterEach(() => vi.unstubAllGlobals());

async function open(restore: () => Reply, { locale = "en", read = () => ({ status: 200, body: pipeline }) as Reply } = {}) {
  vi.stubGlobal("window", { confirm: () => true });
  const h = mountScreen("app/pipelines/[id]/page.tsx", { params: { id: PIPELINE }, locale });
  vi.stubGlobal("fetch", async (url: string, init: { method?: string }) => {
    const path = String(url);
    const { status, body } = path.endsWith("/revisions/restore") && init.method === "POST" ? restore()
      : path.endsWith("/revisions") ? { status: 200, body: { revisions } }
      : path.endsWith(`/pipelines/${PIPELINE}`) ? read() : { status: 200, body: [] };
    return new Response(JSON.stringify(body ?? {}), { status });
  });
  await h.mount();
  const copy = messagesOf(locale).app.revisions;
  await h.press(copy.history);
  const alert = () => h.all((n) => n.props.role === "alert").map(h.textOf);
  // The last button with the word: "history" and the title stand above the list.
  const again = async () => h.fire(h.all((n) => n.type === "button" && h.textOf(n).includes(copy.restore)).at(-1)!, "onClick");
  return Object.assign(h, { alert, again, copy });
}
const refuse = (status: number, code?: string) => () => ({ status, body: { error: "server words", ...(code ? { code } : {}) } });

it.each([
  ["a playbook", 409, "playbook_frozen", (m: any) => m.app.revisions.restoreFrozen],
  ["a version that is gone", 404, undefined, (m: any) => m.app.revisions.restoreGone],
  ["a version that is not valid", 422, undefined, (m: any) => m.app.revisions.restoreInvalid],
  ["no seat", 403, "SEAT_REQUIRED", (m: any) => m.surface.error.seat],
  ["no permission", 403, undefined, (m: any) => m.surface.error.forbidden],
  ["anything else", 500, undefined, (m: any) => m.app.revisions.restoreFailed],
] as const)("%s: the reason is shown once and announced, in the page's words", async (_name, status, code, text) => {
  const h = await open(refuse(status, code));
  expect(h.alert()).toEqual([]);
  await h.again();
  expect(h.alert()).toEqual([text(messagesOf("en"))]);
  expect(h.text()).not.toContain("server words");
  expect(h.text()).toContain(h.copy.title); // the window stays open
});

it("the reason goes with the next try and when the window is opened again", async () => {
  let answer: () => Reply = refuse(422);
  const h = await open(() => answer());
  await h.again();
  expect(h.alert()).toHaveLength(1);
  answer = () => ({ status: 200, body: pipeline });
  await h.again();
  expect(h.alert()).toEqual([]);
  answer = refuse(422);
  await h.again();
  await h.press(h.copy.history);
  expect(h.alert()).toEqual([]);
});

it("a version that was restored is not called refused when only the page cannot be read again", async () => {
  let reads = 0;
  const h = await open(() => ({ status: 200, body: pipeline }), { read: () => (reads++ ? { status: 500 } : { status: 200, body: pipeline }) });
  await h.again();
  expect(h.alert()).toEqual([messagesOf("en").app.pipelineDetail.loadFailed]);
});

it("all 15 languages are read", () => expect(LOCALES.length).toBeGreaterThanOrEqual(15));

// One test for each language: together they mount the page 15 times, which is too long for one test on a busy machine.
it.each(LOCALES)("%s has every text", async (locale) => {
  const en = messagesOf("en").app.revisions;
  const h = await open(refuse(404), { locale });
  await h.again();
  expect(h.alert()).toEqual([h.copy.restoreGone]);
  for (const key of ["restoreFailed", "restoreFrozen", "restoreGone", "restoreInvalid"]) {
    expect(h.copy[key], key).toBeTruthy();
    if (locale !== "en") expect(h.copy[key], key).not.toBe(en[key]);
  }
});
