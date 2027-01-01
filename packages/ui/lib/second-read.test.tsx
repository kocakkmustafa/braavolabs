/** KOD-10: the verdict of a second model beside its step, and choosing that model, on the real pages up to what they send. Not a browser (run-cost/harness.ts). */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReaderFields } from "../components/pipelines/SecondReader";
import { waitsForCheck } from "../components/runs/ResumeWaiting";
import { SecondReadNote, SecondReadRun } from "../components/runs/SecondRead";
import { messagesOf, mountScreen, PIPELINE } from "./run-cost/harness";
import { readerFailureKey, readerIn, readingOf, runReadingOf, setReader } from "./second-read";

afterEach(() => vi.unstubAllGlobals());
const all = messagesOf("en").app;
const words = all.secondRead;
const CODES = ["no_room", "price_unknown", "not_allowed", "no_model", "same_model", "stays_local", "no_text", "too_long", "run_stopped", "no_answer", "unreadable", "interrupted", "delegated"];
const MODELS = { models: [{ model: "reader-a", provider: "ANTHROPIC", priced: true }, { model: "reader-b", provider: "CUSTOM", priced: false }] };
const risky = { state: "risky", model: "reader-a", reason: "The total is wrong.", costUsd: 0.01 };
const refusing = (status: number, body: object) => {
  const send = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const done = await send(url, init);
    return init?.method === "PATCH" ? new Response(JSON.stringify(body), { status }) : done;
  });
};

describe("beside the step", () => {
  const steps = [{ id: "s1", stepIndex: 0, agentRole: "writer", status: "COMPLETED", secondRead: risky, toolCalls: [] },
    { id: "s2", stepIndex: 1, agentRole: "writer", status: "COMPLETED", secondRead: { state: "not_read", model: "reader-a", code: "no_room" }, toolCalls: [] },
    { id: "s3", stepIndex: 2, agentRole: "writer", status: "COMPLETED", toolCalls: [] }];
  const page = async (file: string, more: object) => {
    const h = mountScreen(file, { params: { id: file.includes("companies") ? "c1" : "r1", runId: "r1" }, get: (call) => call.path === "/runs/r1" ? { id: "r1", status: "COMPLETED", pipeline: { id: "p1", name: "Weekly", company: { id: "c1", name: "W" } }, steps, approvals: [], ...more } : {} });
    await h.mount();
    return h;
  };
  for (const file of ["components/runs/RunDetailLegacy.tsx", "app/companies/[id]/runs/[runId]/page.tsx"]) {
    it(`${file}: the verdict with its reason, "not read" with its cause, and the mark of the run`, async () => {
      const h = await page(file, { secondRead: { ok: 0, risky: 1, notRead: 1, waits: false } });
      const notes = h.all((n) => n.props["data-testid"] === "second-read");
      expect(notes.map((n) => n.props["data-state"])).toEqual(["risky", "not_read"]);
      for (const said of [words.risky, "The total is wrong.", words.opinion, words.notRead, words.why.no_room, words.run.risky.replace("{count}", "1")]) expect(h.text()).toContain(said);
      expect(h.text()).not.toContain(words.run.waits);
      // Nobody read the second one, so it does not say "Read by".
      expect(h.text().split(words.by.split("{")[0])).toHaveLength(2);
    });
    it(`${file}: without the field the page says nothing about it`, async () => {
      const h = await page(file, { steps: steps.map(({ secondRead: _none, ...step }) => step) });
      expect(h.all((n) => String(n.props["data-testid"] ?? "").startsWith("second-read"))).toHaveLength(0);
    });
  }

  it("a run that waits says so and has its button; the button goes when the run goes on", async () => {
    const waiting = { status: "PAUSED", secondRead: { ok: 0, risky: 1, notRead: 0, waits: true } };
    const h = await page("components/runs/RunDetailLegacy.tsx", waiting);
    expect(h.text()).toContain(words.run.waits);
    expect(h.all((n) => n.props["data-testid"] === "run-resume")).toHaveLength(1);
    expect(waitsForCheck(waiting)).toBe(true);
    for (const other of [{ ...waiting, status: "RUNNING" }, { ...waiting, secondRead: { ...waiting.secondRead, waits: false } }, { status: "PAUSED", secondRead: "x" }]) expect(waitsForCheck(other)).toBe(false);
  });

  it("a run that somebody paused by hand keeps its mark and does not say that it waits for this", async () => {
    const h = await page("components/runs/RunDetailLegacy.tsx", { status: "PAUSED", secondRead: { ok: 0, risky: 1, notRead: 0, waits: false } });
    expect(h.text()).toContain(words.run.risky.replace("{count}", "1"));
    expect(h.text()).not.toContain(words.run.waits);
    expect(h.all((n) => n.props["data-testid"] === "run-resume")).toHaveLength(0);
  });

  it("the page of a job has the mark of the run as well", async () => {
    const h = await page("components/job/JobWorkspace.tsx", { status: "PAUSED", secondRead: { ok: 0, risky: 1, notRead: 0, waits: true } });
    expect(h.text()).toContain(words.run.waits);
  });

  it("the words of the model stand there as text", () => {
    const html = renderToStaticMarkup(<NextIntlClientProvider locale="en" messages={messagesOf("en")} timeZone="UTC"><SecondReadNote value={{ ...risky, model: "<b>m</b>", reason: "<img src=x onerror=alert(1)> {model}" }} /></NextIntlClientProvider>);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; {model}");
    expect(html).toContain("&lt;b&gt;m&lt;/b&gt;");
    expect(html).not.toContain("<img");
  });

  it("something this page does not know is not shown as a verdict", () => {
    for (const odd of [undefined, null, "ok", [], {}, { state: "ok" }, { state: "approved", model: "m", reason: "r" }, { state: "ok", model: "m" }]) expect(readingOf(odd)).toBeNull();
    expect(readingOf({ state: "not_read", model: "m", code: "later" })).toEqual({ state: "not_read", model: "m", code: "other" });
    for (const odd of [undefined, null, {}, { risky: "1" }]) expect(runReadingOf(odd)).toBeNull();
  });
});

describe("the workflow page", () => {
  async function editor(config: unknown, more: { offered?: boolean; models?: unknown } = {}) {
    const pipeline = { id: PIPELINE, name: "Weekly", enabled: true, runs: [], company: { id: "c1", name: "W" }, ...(more.offered === false ? {} : { secondRead: true }),
      steps: [{ name: "draft", agentRole: "dev", order: 0 }, { name: "send", agentRole: "dev", order: 1, config }] };
    const h = mountScreen("app/pipelines/[id]/page.tsx", { params: { id: PIPELINE },
      get: (call) => (call.path === `/pipelines/${PIPELINE}` ? pipeline : call.path.endsWith("/second-readers") ? more.models ?? MODELS : []) });
    await h.mount();
    const list = h.text();
    await h.press(all.pipelineDetail.editSteps);
    await h.settle();
    const selects = () => h.all((n) => n.type === "select" && n.props["aria-label"] === words.choice.label);
    const pick = (row: number, value: string) => h.fire(selects()[row]!, "onChange", { target: { value } });
    const wait = (checked: boolean) => h.fire(h.all((n) => n.type === "input" && n.props.type === "checkbox")[0]!, "onChange", { target: { checked } });
    const saved = async () => { await h.press(all.pipelineDetail.saveSteps); return h.calls.find((c) => c.method === "PATCH")!.body.steps.map((s: any) => s.config); };
    return { h, list, selects, pick, wait, saved };
  }

  it("names a model for one step, with 'wait for me', and keeps the other settings", async () => {
    const { h, pick, wait, saved } = await editor({ approveBefore: true });
    expect(h.text()).toContain("reader-b (price unknown)");
    await pick(1, "reader-b");
    await wait(true);
    expect(await saved()).toEqual([undefined, { approveBefore: true, reviewModel: "reader-b", reviewWait: true }]);
  });
  it("takes it away, and a model that is not offered any more stays until then", async () => {
    const { h, list, selects, pick, saved } = await editor({ reviewModel: "gone-model", reviewWait: true });
    expect(list).toContain(words.choice.pill.replace("{model}", "gone-model"));
    expect(selects()[1]!.props.value).toBe("gone-model");
    expect(h.all((n) => n.type === "option" && n.props.value === "gone-model")).toHaveLength(1);
    await pick(1, "");
    expect(await saved()).toEqual([undefined, undefined]);
  });
  it("without the server's offer nothing is drawn or asked, and what is stored goes back", async () => {
    const { h, list, selects, saved } = await editor({ reviewModel: "reader-a" }, { offered: false });
    expect(selects()).toHaveLength(0);
    expect(list).not.toContain("reader-a");
    expect(h.calls.some((c) => c.path.endsWith("/second-readers"))).toBe(false);
    expect(await saved()).toEqual([undefined, { reviewModel: "reader-a" }]);
  });
  it("says in its own words why the server refused the choice", async () => {
    const { h, pick, saved } = await editor({});
    await pick(1, "reader-a");
    refusing(422, { error: "server words", code: "review_model_same" });
    await saved();
    expect(h.text()).toContain(words.error.same);
    expect(h.text()).not.toContain("server words");
  });
});

describe("the agent on the company page", () => {
  async function card(modelModeConfig: unknown, secondRead = true, models: unknown = MODELS) {
    const company = { id: "c1", name: "W", status: "ACTIVE", pipelines: [], agents: [{ id: "a1", name: "Ada", role: "writer", tools: [], modelModeConfig }], ...(secondRead ? { secondRead } : {}) };
    const h = mountScreen("app/companies/[id]/page.tsx", { params: { id: "c1" }, get: (call) => call.path === "/companies/c1" ? company : call.path.endsWith("/second-readers") ? models : call.path.endsWith("/agents/a1") ? call.body : {} });
    await h.mount();
    await h.fire(h.all((n) => n.type === "button" && n.props["aria-expanded"] === false)[0]!, "onClick");
    await h.settle();
    const part = () => h.all((n) => n.props["data-testid"] === "agent-reader")[0];
    const save = () => h.all((n) => n.type === "button", part()!.children)[0];
    const pick = (value: string) => h.fire(h.all((n) => n.type === "select", part()!.children)[0]!, "onChange", { target: { value } });
    const sent = () => h.calls.filter((c) => c.method === "PATCH").map((c) => c.body);
    return { h, part, save, pick, sent };
  }
  it("saves by its button only, with the agent's other model settings", async () => {
    const { h, save, pick, sent } = await card({ budgetUsdCap: 2 });
    expect(save()).toBeUndefined();
    await pick("reader-a");
    expect(sent()).toEqual([]);
    await h.fire(save()!, "onClick");
    await h.settle();
    expect(sent()).toEqual([{ modelModeConfig: { budgetUsdCap: 2, reviewModel: "reader-a", reviewWait: false } }]);
  });
  it("takes it away in the form the server asks for", async () => {
    const { h, save, pick, sent } = await card({ reviewModel: "reader-a", reviewWait: true });
    await pick("");
    await h.fire(save()!, "onClick");
    expect(sent()).toEqual([{ modelModeConfig: { reviewModel: null } }]);
  });
  it("a refusal keeps the choice and says what to do", async () => {
    const { h, save, pick } = await card(null);
    await pick("reader-a");
    refusing(403, { error: "server words", code: "MODEL_CHANGE_FORBIDDEN" });
    await h.fire(save()!, "onClick");
    await h.settle();
    expect(h.text()).toContain(words.error.forbidden);
    expect(h.all((n) => n.type === "select", h.all((n) => n.props["data-testid"] === "agent-reader")[0]!.children)[0]!.props.value).toBe("reader-a");
  });
  it("without the server's offer it is not there", async () => {
    const { h, part } = await card({ reviewModel: "reader-a" }, false);
    expect(part()).toBeUndefined();
    expect(h.calls.some((c) => c.path.endsWith("/second-readers"))).toBe(false);
  });
});

it("reads and writes the setting as the server does", () => {
  const row = { name: "x", agentRole: "d", parallel: false };
  for (const none of [undefined, null, [], {}, { reviewModel: 5, reviewWait: true }]) expect(readerIn(none)).toEqual({ model: "", wait: false });
  expect(setReader([{ ...row, config: { reviewModel: "a", reviewWait: true } }], 0, { model: "b", wait: false })).toEqual([{ ...row, config: { reviewModel: "b" } }]);
  expect(readerFailureKey({ code: "constructor" })).toBeNull();
  expect(readerFailureKey(null)).toBeNull();
});

it("every verdict, every cause, every refusal and the choice have a text in every language", () => {
  const locales = readdirSync(join(__dirname, "../messages")).map((f) => f.replace(".json", ""));
  expect(locales).toHaveLength(15);
  for (const locale of locales) {
    const own = messagesOf(locale).app.secondRead;
    const html = (node: React.ReactNode) => renderToStaticMarkup(<NextIntlClientProvider locale={locale} messages={messagesOf(locale)} timeZone="UTC" onError={(e) => { throw e; }}>{node}</NextIntlClientProvider>);
    expect(html(<SecondReadNote value={risky} />), locale).toContain(own.risky);
    expect(html(<SecondReadNote value={{ ...risky, state: "ok" }} />), locale).toContain(own.ok);
    for (const code of [...CODES, "later"]) expect(html(<SecondReadNote value={{ state: "not_read", model: "m", code }} />), `${locale} ${code}`).toContain(own.why[code === "later" ? "other" : code]);
    expect(html(<SecondReadRun status="PAUSED" value={{ ok: 0, risky: 2, notRead: 0, waits: true }} />), locale).toContain(own.run.waits);
    for (const models of [MODELS.models, [], null, undefined]) expect(html(<ReaderFields value={{ model: "reader-a", wait: true }} models={models} none={own.choice.none} onChange={() => {}} />), locale).toContain(own.choice.note.slice(0, 12));
    for (const code of ["same", "not_served", "invalid", "step", "not_allowed"]) expect(own.error[readerFailureKey({ code: `review_model_${code}` })!], `${locale} ${code}`).toBeTruthy();
    expect(own.error.forbidden).toBeTruthy();
  }
});
