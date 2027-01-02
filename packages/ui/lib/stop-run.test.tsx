import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createTranslator } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mountScreen } from "./run-cost/harness";

const UI = join(__dirname, "..");
const read = (locale: string) => JSON.parse(readFileSync(join(UI, "messages", `${locale}.json`), "utf8"));
const LOCALES = readdirSync(join(UI, "messages")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
const en = read("en");
const STOP = en.app.runDetail.hardStop;

afterEach(() => vi.unstubAllGlobals());

const PAGES: { name: string; file: string; params: Record<string, string> }[] = [
  { name: "/runs/[id]", file: "components/runs/RunDetailLegacy.tsx", params: { id: "r1" } },
  { name: "the company run page", file: "app/companies/[id]/runs/[runId]/page.tsx", params: { id: "c1", runId: "r1" } },
];

const runOf = (status: string) => ({
  id: "r1", status, costUsd: 0, error: null, createdAt: "2026-12-23T11:00:00.000Z", completedAt: null, steps: [], approvals: [],
  pipeline: { id: "p1", name: "Synthetic", company: { name: "Synthetic" } },
});

describe.each(PAGES)("Stop on $name", ({ file, params }) => {
  const open = async (status: string) => {
    let run = runOf(status);
    const h = mountScreen(file, { params, get: (call) => call.path === "/runs/r1" ? run : {} });
    await h.mount();
    // The harness answers every call but a start with 200, so the answer to the press is given here.
    const served = globalThis.fetch;
    let reply: () => Response = () => new Response("{}", { status: 200 });
    const posted: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      if (init?.method !== "POST") return served(url, init);
      posted.push(url.slice(url.indexOf("/runs/")));
      return reply();
    });
    const stops = () => h.all((n) => n.type === "button" && h.textOf(n).trim() === STOP);
    const alerts = () => h.all((n) => n.props.role === "alert").map((n) => h.textOf(n));
    const notes = () => h.all((n) => n.props.role === "status" && n.type === "p").map((n) => h.textOf(n));
    /** One press; `after` is what the next read of the run finds. */
    const press = async (status: number, body: object, after: string, times = 1) => {
      run = runOf(after);
      reply = () => new Response(JSON.stringify(body), { status });
      await h.press(STOP, times);
    };
    const lose = async (after: string) => {
      run = runOf(after);
      reply = () => { throw new TypeError("connection lost"); };
      await h.press(STOP);
    };
    return Object.assign(h, { stops, alerts, notes, stop: press, lose, posted });
  };

  it.each(["RUNNING", "PAUSED", "WAITING_APPROVAL"])("a %s run has the button, and one press stops it", async (status) => {
    const h = await open(status);
    expect(h.stops()).toHaveLength(1);
    await h.stop(200, { success: true, status: "CANCELLED" }, "CANCELLED", 2);
    expect(h.posted).toEqual(["/runs/r1/stop"]);
    expect(h.stops()).toHaveLength(0);
    expect(h.alerts()).toEqual([]);
    expect(h.notes()).toEqual([]);
    // The button left with the focus: the keyboard goes on at the title.
    expect(h.document.activeElement).toBe(h.all((n) => n.type === "h1")[0].el);
  });

  it.each(["COMPLETED", "FAILED", "CANCELLED"])("a %s run has none", async (status) => {
    const h = await open(status);
    expect(h.stops()).toHaveLength(0);
  });

  it("a finished run keeps no room for the button", async () => {
    const h = await open("COMPLETED");
    expect(h.all((n) => n.type === "div" && n.props.style?.justifyItems === "start")).toHaveLength(0);
  });

  it("a refusal is said, the run stays as it was and the button works again", async () => {
    const h = await open("PAUSED");
    await h.stop(400, { error: "Run is not in a stoppable state" }, "PAUSED");
    expect(h.stops()).toHaveLength(1);
    expect(h.stops()[0].props["aria-disabled"]).toBe(false);
    expect(h.alerts()).toEqual([en.app.inbox.actionRejected]);
    await h.stop(200, { success: true }, "CANCELLED");
    expect(h.posted).toHaveLength(2);
    expect(h.stops()).toHaveLength(0);
    expect(h.alerts()).toEqual([]);
  });

  it("the page shows what the next read finds, not what the button meant", async () => {
    const h = await open("RUNNING");
    await h.stop(200, { success: true }, "RUNNING");
    expect(h.stops()).toHaveLength(1);
  });

  it("a lost answer is said and never shown as stopped", async () => {
    const h = await open("RUNNING");
    await h.lose("RUNNING");
    expect(h.stops()).toHaveLength(1);
    expect(h.alerts()).toEqual([en.app.inbox.actionFailed]);
  });

  it("a lost answer to a stop that arrived leaves no complaint", async () => {
    const h = await open("RUNNING");
    await h.lose("CANCELLED");
    expect(h.stops()).toHaveLength(0);
    expect(h.alerts()).toEqual([]);
  });

  it("an approved action that had already left is said after the stop", async () => {
    const h = await open("WAITING_APPROVAL");
    await h.stop(200, { success: true, alreadySent: [{ approvalId: "a1", action: "PAUSE", targetId: "42" }] }, "CANCELLED");
    expect(h.stops()).toHaveLength(0);
    expect(h.notes()).toEqual([en.app.inbox.stopAlreadySent]);
  });
});

describe("one action of a run at a time", () => {
  const [legacy, company] = PAGES;
  const RESUME = en.app.runDetail.resume;
  const PAUSE = en.app.runDetail.pause;
  const open = async (page: (typeof PAGES)[number], first: object) => {
    let run: object = { ...runOf("PAUSED"), ...first };
    const h = mountScreen(page.file, { params: page.params, get: (call) => call.path === "/runs/r1" ? run : {} });
    await h.mount();
    const served = globalThis.fetch;
    const posted: string[] = [];
    let answer = () => {};
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      if (init?.method !== "POST") return served(url, init);
      posted.push(url.slice(url.indexOf("/runs/")));
      return new Promise<Response>((done) => { answer = () => done(new Response("{}", { status: 200 })); });
    });
    const button = (label: string) => h.all((n) => n.type === "button" && h.textOf(n).trim() === label)[0];
    const off = (label: string) => !!(button(label).props.disabled || button(label).props["aria-disabled"]);
    /** A press as the browser delivers it: a `disabled` button gets none, an `aria-disabled` one does. */
    const push = async (label: string) => { if (!button(label).props.disabled) await h.fire(button(label), "onClick"); };
    const done = async (next: object) => { run = { ...run, ...next }; answer(); await h.settle(); };
    return { posted, off, push, done };
  };

  const waits = { waitingFor: { kind: "milestone", name: "design" } };
  it.each([
    { page: company, status: "RUNNING", first: {}, other: PAUSE, path: "/runs/r1/pause" },
    { page: company, status: "PAUSED", first: {}, other: RESUME, path: "/runs/r1/resume" },
    { page: legacy, status: "PAUSED", first: waits, other: RESUME, path: "/runs/r1/resume" },
  ])("$page.name, $status: Stop and $other wait for each other", async ({ page, status, first, other, path }) => {
    const stopped = await open(page, { ...first, status });
    await stopped.push(STOP);
    expect(stopped.off(other)).toBe(true);
    await stopped.push(other);
    expect(stopped.posted).toEqual(["/runs/r1/stop"]);
    await stopped.done({});
    expect(stopped.off(other)).toBe(false);
    expect(stopped.off(STOP)).toBe(false);

    const busy = await open(page, { ...first, status });
    await busy.push(other);
    expect(busy.off(STOP)).toBe(true);
    await busy.push(STOP);
    expect(busy.posted).toEqual([path]);
    await busy.done({});
    expect(busy.off(STOP)).toBe(false);
  });
});

it("the button and its sentences are in every language", () => {
  for (const locale of LOCALES) {
    const t = createTranslator({ locale, messages: read(locale), onError: (e) => { throw e; } });
    for (const key of ["app.runDetail.hardStop", "app.inbox.actionRejected", "app.inbox.actionFailed", "app.inbox.actionForbidden", "app.inbox.stopAlreadySent"]) {
      expect(t(key as never), `${locale} ${key}`).toBeTruthy();
    }
  }
});
