/** ILK-04, web: the warning before the first run and the summary after it. The screen runs in the controlled renderer of MAL-02. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { firstRunOffer, firstRunSummary } from "./first-run";
import { messagesOf, mountScreen, PIPELINE, quoteOf, refusal } from "./run-cost/harness";

const agent = (id: string, role: string, systemPrompt: unknown = "Write well.", name = `Agent ${id}`) => ({ id, name, role, systemPrompt });
const step = (agentRole: string, config = {}) => ({ name: agentRole, agentRole, order: 1, config });
const pipe = (over = {}) => ({ id: PIPELINE, name: "Weekly", enabled: true, pipelineType: "SEQUENTIAL", createdAt: "2026-12-02T00:00:00Z", steps: [step("writer")], ...over });
const company = (over = {}) => ({ id: "co-1", name: "Acme", status: "ACTIVE", agents: [agent("a1", "writer")], pipelines: [pipe()], ...over });
const unsaid = (over: object) => firstRunOffer(company(over))?.unsaid;

describe("what is offered before the first run", () => {
  it("is the oldest pipeline that can run without a computer", () => {
    expect(firstRunOffer(company())).toEqual({ workspace: "Acme", pipelineId: PIPELINE, pipeline: "Weekly", unsaid: [] });
    const older = (over: object) => pipe({ id: "old", createdAt: "2026-12-01T00:00:00Z", ...over });
    expect(firstRunOffer(company({ pipelines: [pipe(), older({})] }))?.pipelineId).toBe("old");
    for (const not of [{ enabled: false }, { steps: [] }, { steps: null }, { steps: [step("writer", { executionHost: "computer" })] }, { pipelineType: "HIERARCHICAL" }]) {
      expect(firstRunOffer(company({ pipelines: [pipe(), older(not)] }))?.pipelineId).toBe(PIPELINE);
    }
  });
  it("is nothing for a workspace that cannot run or be read", () => {
    for (const c of [null, [], "x", company({ status: "PAUSED" }), company({ pipelines: [] }), company({ pipelines: undefined }), company({ id: 7 })]) expect(firstRunOffer(c)).toBeNull();
  });
  it("names the agents of this run without an instruction, each once", () => {
    const agents = [agent("a1", "writer", " \n"), agent("a2", "editor", "")];
    expect(unsaid({ agents })).toEqual(["Agent a1"]);
    expect(unsaid({ agents, pipelines: [pipe({ steps: [step("writer"), step("editor"), step("writer")] })] })).toEqual(["Agent a1", "Agent a2"]);
  });
  it("takes the agent the server takes: an exact role or name first, in the order of the ids", () => {
    const loose = agent("a0", "ai", "", "ai");
    expect(unsaid({ agents: [loose, agent("a1", "ai_writer")], pipelines: [pipe({ steps: [step("ai_writer")] })] })).toEqual([]);
    expect(unsaid({ agents: [loose], pipelines: [pipe({ steps: [step("AI_Writer")] })] })).toEqual(["ai"]);
    expect(unsaid({ agents: [agent("a1", "x", "", "Writer"), agent("a0", "writer_two")] })).toEqual(["Writer"]);
    expect(unsaid({ agents: [agent("a1", "writer_two", "")] })).toEqual(["Agent a1"]);
    expect(unsaid({ agents: [agent("b", "writer", ""), agent("a", "writer")] })).toEqual([]);
  });
  it("names everybody when a manager hands out the work", () => {
    const agents = [agent("a1", "manager"), agent("a2", "helper", "")];
    expect(unsaid({ agents, pipelines: [pipe({ pipelineType: "HIERARCHICAL", managerAgentId: "a1", steps: [] })] })).toEqual(["Agent a2"]);
  });
  it("says nothing about an agent it cannot read or find", () => {
    for (const agents of [undefined, [agent("a1", "writer", undefined)].map(({ systemPrompt: _, ...a }) => a), [agent("a1", "seller", "")]]) expect(unsaid({ agents })).toEqual([]);
  });
});

const run = (over = {}) => ({ id: "run-1", status: "COMPLETED", costUsd: "0.0123", steps: [{ stepIndex: 0, status: "COMPLETED", costUsd: "0.0123" }], pipeline: { steps: [step("a"), step("b")] }, ...over });
const summary = (over = {}) => firstRunSummary(run(over), "run-1");

describe("the summary of the first run", () => {
  it("has the state, the finished steps of all, and the recorded cost", () => {
    expect(summary()).toEqual({ status: "COMPLETED", ended: true, steps: { done: 1, total: 2 }, costUsd: 0.0123, costPartial: false });
  });
  it("counts a step that was run again once, and only finished ones", () => {
    const steps = [{ stepIndex: 0, status: "FAILED" }, { stepIndex: 0, status: "COMPLETED" }, { stepIndex: 0, status: "COMPLETED" }, { stepIndex: 1, status: "RUNNING" }, { stepIndex: 2, status: "ROLLED_BACK" }];
    expect(summary({ steps })?.steps).toEqual({ done: 1, total: 3 });
    expect(summary({ steps: undefined })?.steps).toBeNull();
    expect(summary({ steps: [], pipeline: { steps: [] } })?.steps).toBeNull();
  });
  it("never turns an unknown cost into 0", () => {
    for (const costUsd of [0, "0", "0.000000", null, undefined, "", " ", "x", -1, Number.NaN, {}, []]) expect(summary({ costUsd })?.costUsd).toBeNull();
    for (const status of ["PENDING", "RUNNING", "PAUSED", "WAITING_APPROVAL", "NEW"]) expect(summary({ status })).toMatchObject({ ended: false, costUsd: null });
    for (const status of ["FAILED", "CANCELLED"]) expect(summary({ status })).toMatchObject({ ended: true, costUsd: 0.0123 });
  });
  it("calls the amount a lower bound when a step that ran has none of its own", () => {
    for (const costUsd of [0, "0", null, undefined])
      for (const status of ["COMPLETED", "FAILED"]) expect(summary({ steps: [{ stepIndex: 0, status: "COMPLETED", costUsd: "0.0123" }, { stepIndex: 1, status, costUsd }] })?.costPartial).toBe(true);
    expect(summary({ steps: [{ stepIndex: 0, status: "SKIPPED" }] })?.costPartial).toBe(false);
  });
  it("counts a step left running by an ended run as one that ran", () => {
    const steps = (costUsd: unknown) => [{ stepIndex: 0, status: "COMPLETED", costUsd: "0.0123" }, { stepIndex: 1, status: "RUNNING", costUsd }];
    for (const status of ["COMPLETED", "FAILED", "CANCELLED"]) {
      for (const costUsd of [0, "0", null, undefined]) expect(summary({ status, steps: steps(costUsd) })?.costPartial).toBe(true);
      expect(summary({ status, steps: steps("0.004") })?.costPartial).toBe(false);
    }
    // While the run goes on, that step is still at work.
    expect(summary({ status: "RUNNING", steps: steps(0) })?.costPartial).toBe(false);
  });
  it("adds nothing for a step that never ran", () => {
    for (const status of ["PENDING", "ROLLED_BACK"]) expect(summary({ steps: [{ stepIndex: 0, status }] })?.costPartial).toBe(false);
  });
  it("is nothing for an answer about something else", () => {
    for (const other of [null, [], {}, run({ id: "run-2" }), run({ status: 3 })]) expect(firstRunSummary(other, "run-1")).toBeNull();
  });
});

describe("the card", () => {
  afterEach(() => vi.unstubAllGlobals());
  const WARNING = "No instruction yet: Agent a1 and Agent a2. You can start anyway;";
  const silent = company({ agents: [agent("a1", "writer", ""), agent("a2", "editor", "")], pipelines: [pipe({ steps: [step("writer"), step("editor")] })] });
  const world = { runs: { runs: [] as unknown[], total: 0 } as unknown, company: company() as unknown, run: run() as unknown, list: [company({ id: "co-0", status: "PAUSED" }), company()] as unknown };
  const open = async (over: Partial<typeof world> = {}, props = {}, locale = "en") => {
    const now = { ...world, ...over };
    const h = mountScreen("components/start/FirstRun.tsx", { props, locale, get: ({ path }) => {
      if (path.startsWith("/dashboard/runs")) return typeof now.runs === "function" ? now.runs() : now.runs;
      if (path === "/companies") return now.list;
      if (path.startsWith("/companies/")) return now.company;
      if (path === "/runs/run-1") return now.run;
      throw new Error(`Unexpected ${path}`);
    } });
    await h.mount();
    return Object.assign(h, { now, reads: () => h.calls.filter((c) => c.path === "/runs/run-1").length });
  };

  it("warns of agents without an instruction, and the run can be started all the same", async () => {
    const h = await open({ company: silent });
    expect(h.text()).toContain("Start “Weekly” in Acme once");
    expect(h.text()).toContain(WARNING);
    expect(h.all((n) => n.type === "a")).toEqual([]);
    h.replies.push({ status: 201, body: { id: "run-1" } });
    await h.press("Start the first run", 2);
    expect(h.starts()).toEqual([{ method: "POST", path: `/pipelines/${PIPELINE}/run`, body: { input: {} } }]);
    expect(h.text()).toMatch(/Status\s+Completed\s+Steps\s+1 of 2 finished\s+Cost\s+\$0\.0123/);
    expect(h.text()).not.toContain("No instruction yet");
    expect(h.all((n) => n.type === "a")[0].props.href).toBe("/runs/run-1");
    expect((h.document.activeElement as any).node?.type).toBe("h2");
  });
  it("says at least for a run whose steps do not all have a cost", async () => {
    const h = await open({ runs: { runs: [{ id: "run-1" }], total: 1 }, run: run({ steps: [{ stepIndex: 0, status: "COMPLETED", costUsd: "0.0123" }, { stepIndex: 1, status: "COMPLETED", costUsd: "0" }] }) });
    expect(h.text()).toMatch(/Cost\s+at least \$0\.0123/);
  });
  it("does not warn when every agent of the run has an instruction", async () => {
    const h = await open();
    expect(h.text()).toContain("Start the first run");
    expect(h.text()).not.toContain("No instruction yet");
  });
  it("shows the only run there is, without offering another, and looks again until it has ended", async () => {
    const h = await open({ runs: { runs: [{ id: "run-1" }], total: 1 }, run: run({ status: "RUNNING" }) });
    expect(h.text()).toMatch(/Status\s+Running\s+Steps\s+1 of 2 finished\s+Cost\s+Unknown/);
    expect(h.text()).not.toContain("Start the first run");
    expect(h.document.activeElement).toBe(h.document.body);
    h.now.run = run({ costUsd: "0" });
    await h.tick(4_000);
    expect(h.text()).toMatch(/Status\s+Completed.*Cost\s+Unknown/s);
    expect(h.text()).not.toContain("$0");
    await h.tick(60_000);
    expect(h.reads()).toBe(2);
  });
  it("says when the run cannot be read, and keeps what it knew", async () => {
    const h = await open({ runs: { runs: [{ id: "run-1" }], total: 1 }, run: run({ status: "RUNNING" }) });
    h.now.run = {};
    await h.tick(4_000);
    expect(h.text()).toMatch(/Running.*The run could not be read just now\./s);
    await h.tick(60_000);
    expect(h.reads()).toBe(2); // not again by itself
    h.now.run = run();
    await h.press("Try again");
    expect(h.text()).toContain("$0.0123");
    expect(h.text()).not.toContain("could not be read");
  });
  it("is for the first run only, and silent when nothing can be read", async () => {
    for (const over of [{ runs: { runs: [{ id: "run-9" }], total: 2 } }, { runs: [] }, { runs: {} }, { list: [] }, { company: {} }]) expect((await open(over)).text()).toBe("");
  });
  it("offers the workspace that was made just now, and never the run of another one", async () => {
    const h = await open({}, { companyId: "co-7" });
    expect(h.calls.map((c) => c.path)).toContain("/companies/co-7");
    expect(h.calls.map((c) => c.path)).not.toContain("/companies");
    expect((await open()).calls.map((c) => c.path)).toContain("/companies/co-1"); // of the list, the first that is not paused
    expect((await open({ runs: { runs: [{ id: "run-1" }], total: 1 } }, { companyId: "co-7" })).text()).toBe("");
  });
  it("stays silent when the server cannot be reached", async () => {
    const lost: unknown[] = [];
    const note = (e: unknown) => { lost.push(e); };
    process.on("unhandledRejection", note);
    const h = await open({ runs: () => { throw new TypeError("fetch failed"); } });
    await new Promise((done) => setTimeout(done, 20));
    process.off("unhandledRejection", note);
    expect(h.text()).toBe("");
    expect(lost).toEqual([]);
  });
  it("takes a No to the cost question for a No, not for a failure", async () => {
    const h = await open();
    h.replies.push(refusal(quoteOf()));
    await h.press("Start the first run");
    await h.press("Cancel");
    expect(h.all((n) => n.props.role === "alert")).toEqual([]);
    expect(h.button("Start the first run").props.disabled).toBe(false);
    expect(h.starts()).toHaveLength(1);
  });
  it("says why a start was refused, and it can be tried again", async () => {
    const h = await open();
    h.replies.push({ status: 503, body: { error: "x" } }, { status: 201, body: { id: "run-1" } });
    await h.press("Start the first run");
    expect(h.all((n) => n.props.role === "alert")).toHaveLength(1);
    await h.press("Start the first run");
    expect(h.starts()).toHaveLength(2);
    expect(h.text()).toContain("$0.0123");
  });
  it.each(["ar", "de", "es", "es-419", "fr", "hi", "id", "it", "ja", "ko", "pl", "pt-BR", "tr", "zh-Hans"])("speaks %s", async (locale) => {
    const own = messagesOf(locale).app.firstRun;
    const english = messagesOf("en").app.firstRun;
    for (const key of Object.keys(english)) expect(own[key], key).not.toBe(english[key]);
    const h = await open({ company: silent }, {}, locale);
    for (const part of ["Weekly", "Acme", "Agent a1", "Agent a2", own.start]) expect(h.text()).toContain(part);
  });
});
