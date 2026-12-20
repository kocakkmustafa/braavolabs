import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * BRA-213 — web_research_deep on the TOOL path:
 *  (a) the model's maxRounds/maxSources/maxCostUsd are clamped with the same
 *      bounds the HTTP route enforces,
 *  (b) cancelling the run that started a session stops the research,
 *  (c) no search key → the tool does not report success and a session that does
 *      get created ends FAILED with a clear message (never stuck RUNNING).
 */

const sessionMock = vi.hoisted(() => ({ create: vi.fn(), findUnique: vi.fn(), update: vi.fn() }));
const sourceCreateMock = vi.hoisted(() => vi.fn());
const runStepFindMock = vi.hoisted(() => vi.fn());
const companyFindMock = vi.hoisted(() => vi.fn());
const runAgentLoopMock = vi.hoisted(() => vi.fn());
const safeExternalFetchMock = vi.hoisted(() => vi.fn());
const loggerMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock("../../../lib/db", () => ({
  prisma: {
    webResearchSession: sessionMock,
    webResearchSource: { create: sourceCreateMock },
    runStep: { findFirst: runStepFindMock },
    company: { findUnique: companyFindMock },
  },
}));
vi.mock("../../../lib/logger", () => ({ logger: loggerMock }));
vi.mock("../../agent/claude", () => ({ runAgentLoop: (...a: unknown[]) => runAgentLoopMock(...a) }));
vi.mock("../../../services/multi-model", () => ({ compareAcrossModels: vi.fn(), validateModelSelections: vi.fn() }));
vi.mock("../../../lib/ssrf", () => ({
  assertSafeExternalUrl: vi.fn().mockResolvedValue(undefined),
  safeExternalFetch: (...a: unknown[]) => safeExternalFetchMock(...a),
  SsrfError: class SsrfError extends Error {},
}));

import { startResearch, setSearchProviderForTests, TavilyProvider } from "../research.service";
import { compareAcrossModels } from "../../../services/multi-model";
import { RESEARCH_LIMITS, clampResearchLimits } from "../research-limits";
import { getTool } from "../../agent/registry";
import { runWithToolCallContext } from "../../../lib/tool-call-context";

const saved = { p: process.env.WEB_RESEARCH_PROVIDER, k: process.env.TAVILY_API_KEY };

function persisted(over: Record<string, unknown> = {}) {
  return {
    id: "sess-1", tenantId: "tenant-1", companyId: "company-1", query: "tool path research query",
    maxRounds: 2, maxSources: 5, maxCostUsd: 1, status: "PENDING", initiatedByRunStepId: null, ...over,
  };
}
const runOf = (status: string, state: string | null = null) => ({ run: { status, state } });
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
const text = (body: string, type: string) => new Response(body, { status: 200, headers: { "content-type": type } });

function stubSearch() {
  vi.stubGlobal("fetch", vi.fn(async () => json({ results: [{ url: "https://public.example/a", title: "A", content: "snippet" }] })));
  safeExternalFetchMock
    .mockResolvedValue(text("<html><title>A</title><body>page content</body></html>", "text/html; charset=utf-8"))
    .mockResolvedValueOnce(text("User-agent: *\nDisallow:", "text/plain"));
}
const terminalUpdate = (status: string) =>
  expect.objectContaining({ data: expect.objectContaining({ status }) });
async function settled(status: string) {
  await vi.waitFor(() => expect(sessionMock.update).toHaveBeenCalledWith(terminalUpdate(status)));
}

beforeEach(() => {
  vi.clearAllMocks();
  safeExternalFetchMock.mockReset();
  process.env.WEB_RESEARCH_PROVIDER = "tavily";
  process.env.TAVILY_API_KEY = "test-placeholder";
  // MAL-01: platform search keys are OFF; tests drive the loop through the test-only seam.
  setSearchProviderForTests(new TavilyProvider("test-placeholder"));
  sessionMock.create.mockResolvedValue({ id: "sess-1" });
  sessionMock.findUnique.mockResolvedValue(persisted());
  sessionMock.update.mockImplementation(async ({ data }: { data: unknown }) => data);
  sourceCreateMock.mockResolvedValue({ id: "src-1", url: "https://public.example/a", title: "A", content: "page content" });
  companyFindMock.mockResolvedValue({ id: "company-1", tenantId: "tenant-1" });
  runStepFindMock.mockResolvedValue(null);
  runAgentLoopMock.mockResolvedValue({ finalContent: '{"done":true,"findings":{"summary":"ok","claims":[]}}', totalCostUsd: 0, turns: [] });
});

afterEach(() => {
  setSearchProviderForTests(null);
  vi.unstubAllGlobals();
  if (saved.p === undefined) delete process.env.WEB_RESEARCH_PROVIDER; else process.env.WEB_RESEARCH_PROVIDER = saved.p;
  if (saved.k === undefined) delete process.env.TAVILY_API_KEY; else process.env.TAVILY_API_KEY = saved.k;
});

describe("clampResearchLimits (shared bounds)", () => {
  it("cuts larger values down to the HTTP route's maximums", () => {
    expect(clampResearchLimits({ maxRounds: 99, maxSources: 100000, maxCostUsd: 1e6 })).toEqual({
      maxRounds: RESEARCH_LIMITS.maxRounds.max, maxSources: RESEARCH_LIMITS.maxSources.max, maxCostUsd: RESEARCH_LIMITS.maxCostUsd.max,
    });
    expect([RESEARCH_LIMITS.maxRounds.max, RESEARCH_LIMITS.maxSources.max, RESEARCH_LIMITS.maxCostUsd.max]).toEqual([6, 40, 10]);
  });
  it("raises smaller values to the minimums and truncates fractions of the integer knobs", () => {
    expect(clampResearchLimits({ maxRounds: 0, maxSources: -3, maxCostUsd: 0 })).toEqual({ maxRounds: 1, maxSources: 5, maxCostUsd: 0.1 });
    expect(clampResearchLimits({ maxRounds: 2.9, maxSources: 12.7 })).toMatchObject({ maxRounds: 2, maxSources: 12 });
  });
  it("leaves missing, non-numeric and non-finite values undefined (default applies)", () => {
    expect(clampResearchLimits({ maxRounds: "9", maxSources: NaN, maxCostUsd: Infinity })).toEqual({
      maxRounds: undefined, maxSources: undefined, maxCostUsd: undefined,
    });
    expect(clampResearchLimits({})).toEqual({ maxRounds: undefined, maxSources: undefined, maxCostUsd: undefined });
  });
  it("passes in-range values through unchanged", () => {
    expect(clampResearchLimits({ maxRounds: 4, maxSources: 25, maxCostUsd: 2.5 })).toEqual({ maxRounds: 4, maxSources: 25, maxCostUsd: 2.5 });
  });
});

describe("(a) tool handler clamps the model's limits", () => {
  const call = (input: Record<string, unknown>) =>
    getTool("web_research_deep")!.handler({ companyId: "company-1", query: "a research question", ...input });

  it("stores clamped values when the model asks for far more", async () => {
    sessionMock.findUnique.mockResolvedValue(null); // keep the background loop inert
    await call({ maxRounds: 50, maxSources: 5000, maxCostUsd: 9999 });
    expect(sessionMock.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ maxRounds: 6, maxSources: 40, maxCostUsd: 10 }),
    });
  });
  it("applies the defaults when the model gives junk", async () => {
    sessionMock.findUnique.mockResolvedValue(null);
    await call({ maxRounds: "lots", maxSources: null });
    expect(sessionMock.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ maxRounds: 3, maxSources: 20, maxCostUsd: 1 }),
    });
  });
  it("raises too-small model values to the minimums", async () => {
    sessionMock.findUnique.mockResolvedValue(null);
    await call({ maxRounds: 0, maxSources: 1, maxCostUsd: 0.001 });
    expect(sessionMock.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ maxRounds: 1, maxSources: 5, maxCostUsd: 0.1 }),
    });
  });
});

describe("(b) cancelling the run stops the research", () => {
  it("the tool ties the session to the calling step", async () => {
    sessionMock.findUnique.mockResolvedValue(null);
    await runWithToolCallContext({ runId: "run-1", runStepId: "step-1", tenantId: "tenant-1", companyId: "company-1" }, () =>
      getTool("web_research_deep")!.handler({ companyId: "company-1", query: "a research question" }));
    expect(sessionMock.create).toHaveBeenCalledWith({ data: expect.objectContaining({ initiatedByRunStepId: "step-1" }) });
  });

  it("a cancelled run (legacy status) ends the session CANCELLED before any search or LLM call", async () => {
    stubSearch();
    sessionMock.findUnique.mockResolvedValue(persisted({ initiatedByRunStepId: "step-1" }));
    runStepFindMock.mockResolvedValue(runOf("CANCELLED"));
    await startResearch({ tenantId: "tenant-1", companyId: "company-1", query: "q", initiatedByRunStepId: "step-1" });
    await settled("CANCELLED");
    // BRA-213a: the lookup is bound to the session's own verified tenant (persisted().tenantId)
    expect(runStepFindMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "step-1", run: { pipeline: { company: { tenantId: "tenant-1" } } } } }),
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(runAgentLoopMock).not.toHaveBeenCalled();
    expect(sessionMock.update).not.toHaveBeenCalledWith(terminalUpdate("COMPLETED"));
  });

  it("a cancelled job state (status still RUNNING) stops it too", async () => {
    stubSearch();
    sessionMock.findUnique.mockResolvedValue(persisted({ initiatedByRunStepId: "step-1" }));
    runStepFindMock.mockResolvedValue(runOf("RUNNING", "CANCELLED"));
    await startResearch({ tenantId: "tenant-1", companyId: "company-1", query: "q", initiatedByRunStepId: "step-1" });
    await settled("CANCELLED");
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });

  it("a cancel that lands during search/fetch stops before the LLM call", async () => {
    stubSearch();
    sessionMock.findUnique.mockResolvedValue(persisted({ initiatedByRunStepId: "step-1" }));
    runStepFindMock
      .mockResolvedValueOnce(runOf("RUNNING")) // round start
      .mockResolvedValue(runOf("CANCELLED")); // before spending LLM money
    await startResearch({ tenantId: "tenant-1", companyId: "company-1", query: "q", initiatedByRunStepId: "step-1" });
    await settled("CANCELLED");
    expect(fetch).toHaveBeenCalled(); // the search did run
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });

  it("a cancel that lands during the last distill stops before the final synthesis call", async () => {
    stubSearch();
    sessionMock.findUnique.mockResolvedValue(persisted({ initiatedByRunStepId: "step-1", maxRounds: 1 }));
    runAgentLoopMock.mockResolvedValue({ finalContent: '{"done":false,"followUps":["more"]}', totalCostUsd: 0.01, turns: [] });
    runStepFindMock
      .mockResolvedValueOnce(runOf("RUNNING")) // round start
      .mockResolvedValueOnce(runOf("RUNNING")) // before distill
      .mockResolvedValue(runOf("CANCELLED")); // before the final synthesis
    await startResearch({ tenantId: "tenant-1", companyId: "company-1", query: "q", initiatedByRunStepId: "step-1" });
    await settled("CANCELLED");
    expect(runAgentLoopMock).toHaveBeenCalledTimes(1); // the distill only, no synthesis
  });

  it("a running run lets the research complete", async () => {
    stubSearch();
    sessionMock.findUnique.mockResolvedValue(persisted({ initiatedByRunStepId: "step-1" }));
    runStepFindMock.mockResolvedValue(runOf("RUNNING"));
    await startResearch({ tenantId: "tenant-1", companyId: "company-1", query: "q", initiatedByRunStepId: "step-1" });
    await settled("COMPLETED");
    expect(runAgentLoopMock).toHaveBeenCalled();
  });

  it("a failing cancel lookup never stops the research", async () => {
    stubSearch();
    sessionMock.findUnique.mockResolvedValue(persisted({ initiatedByRunStepId: "step-1" }));
    runStepFindMock.mockRejectedValue(new Error("db hiccup"));
    await startResearch({ tenantId: "tenant-1", companyId: "company-1", query: "q", initiatedByRunStepId: "step-1" });
    await settled("COMPLETED");
  });

  it("ad-hoc sessions (no originating step) never query a run", async () => {
    stubSearch();
    await startResearch({ tenantId: "tenant-1", companyId: "company-1", query: "q" });
    await settled("COMPLETED");
    expect(runStepFindMock).not.toHaveBeenCalled();
  });
});

describe("BRA-340 — stop paid work at the session budget", () => {
  const followUp = (totalCostUsd: number) => ({
    finalContent: '{"done":false,"followUps":["more"]}', totalCostUsd, turns: [],
  });
  const start = (multiModel = false) =>
    startResearch({ tenantId: "tenant-1", companyId: "company-1", query: "q", multiModel });

  it.each(["distill", "final"])("records metered %s failure once, without storing provider details", async phase => {
    stubSearch();
    sessionMock.findUnique.mockResolvedValue(persisted({ maxRounds: 1 }));
    if (phase === "final") runAgentLoopMock.mockResolvedValueOnce(followUp(0.04));
    const failure = Object.defineProperty(new Error("internal provider detail"), "costSoFarUsd", { value: 0.06 });
    runAgentLoopMock.mockRejectedValueOnce(failure);
    await start();
    await settled("FAILED");
    expect(sessionMock.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ costUsd: expect.closeTo(phase === "final" ? 0.1 : 0.06, 10) }),
    }));
    expect(JSON.stringify(sessionMock.update.mock.calls)).not.toContain("internal provider detail");
  });

  it.each([
    { maxRounds: 1, spent: 0.1 },
    { maxRounds: 2, spent: 0.16 },
  ])("skips further search and synthesis after spending $spent USD", async ({ maxRounds, spent }) => {
    stubSearch();
    sessionMock.findUnique.mockResolvedValue(persisted({ maxRounds, maxCostUsd: 0.1 }));
    runAgentLoopMock.mockResolvedValueOnce(followUp(spent));
    await start(true);
    await settled("COMPLETED");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
    expect(compareAcrossModels).not.toHaveBeenCalled();
    expect(sessionMock.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ costUsd: spent, findings: { summary: expect.stringMatching(/budget/i), claims: [] } }),
    }));
  });

  it("passes only the remaining balance to each call and skips compare after synthesis exhausts it", async () => {
    stubSearch();
    sessionMock.findUnique.mockResolvedValue(persisted({ maxRounds: 2, maxCostUsd: 0.1 }));
    const findings = { summary: "done", claims: [] };
    runAgentLoopMock.mockResolvedValueOnce(followUp(0.04)).mockResolvedValueOnce(followUp(0.05))
      .mockResolvedValueOnce({ finalContent: JSON.stringify(findings), totalCostUsd: 0.01, turns: [] });
    await start(true);
    await settled("COMPLETED");
    expect(runAgentLoopMock.mock.calls.map(([config]) => config.budgetUsd))
      .toEqual([0.1, expect.closeTo(0.06, 10), expect.closeTo(0.01, 10)]);
    expect(compareAcrossModels).not.toHaveBeenCalled();
    expect(sessionMock.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ costUsd: expect.closeTo(0.1, 10), findings }),
    }));
  });

  it("does not raise the existing per-loop budget for a larger session", async () => {
    stubSearch();
    sessionMock.findUnique.mockResolvedValue(persisted({ maxRounds: 1, maxCostUsd: 10 }));
    runAgentLoopMock.mockResolvedValueOnce(followUp(0.1));
    await start();
    await settled("COMPLETED");
    expect(runAgentLoopMock.mock.calls.map(([config]) => config.budgetUsd)).toEqual([1, 1]);
  });

  it("does not turn floating point residue into another round", async () => {
    stubSearch();
    sessionMock.findUnique.mockResolvedValue(persisted({ maxRounds: 3, maxCostUsd: 0.1 }));
    runAgentLoopMock.mockResolvedValueOnce(followUp(0.09)).mockResolvedValueOnce(followUp(0.01));
    await start();
    await settled("COMPLETED");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(runAgentLoopMock).toHaveBeenCalledTimes(2);
  });

  it("keeps completed findings when the distill call overshoots and skips optional comparison", async () => {
    stubSearch();
    sessionMock.findUnique.mockResolvedValue(persisted({ maxCostUsd: 0.1 }));
    const findings = { summary: "base", claims: [] };
    runAgentLoopMock.mockResolvedValueOnce({ finalContent: JSON.stringify({ done: true, findings }), totalCostUsd: 0.2 });
    await start(true);
    await settled("COMPLETED");
    expect(compareAcrossModels).not.toHaveBeenCalled();
    expect(sessionMock.update).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ costUsd: 0.2, findings }),
    }));
  });

  it("honours cancellation before returning a budget stop", async () => {
    stubSearch();
    sessionMock.findUnique.mockResolvedValue(persisted({ initiatedByRunStepId: "step-1", maxRounds: 1, maxCostUsd: 0.1 }));
    runStepFindMock.mockResolvedValueOnce(runOf("RUNNING")).mockResolvedValueOnce(runOf("RUNNING"))
      .mockResolvedValue(runOf("CANCELLED"));
    runAgentLoopMock.mockResolvedValueOnce(followUp(0.1));
    await start();
    await settled("CANCELLED");
    expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
    expect(sessionMock.update).not.toHaveBeenCalledWith(terminalUpdate("COMPLETED"));
  });
});

describe("(c) web search on platform keys is OFF (MAL-01, founder 2026-12-20)", () => {
  // A platform search key in the environment must not be used: no seam, key present.
  beforeEach(() => { setSearchProviderForTests(null); process.env.TAVILY_API_KEY = "platform-key-present"; });

  it("the tool call fails with a clear error and starts no session", async () => {
    await expect(
      getTool("web_research_deep")!.handler({ companyId: "company-1", query: "a research question" }),
    ).rejects.toThrow(/Web search on platform keys is off/);
    expect(sessionMock.create).not.toHaveBeenCalled();
  });

  it("a session that is created anyway ends FAILED with that message before any search or LLM call", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await startResearch({ tenantId: "tenant-1", companyId: "company-1", query: "q" });
    await settled("FAILED");
    expect(sessionMock.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", error: expect.stringMatching(/Web search on platform keys is off/) }),
    }));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(runAgentLoopMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("the test seam is refused outside NODE_ENV=test", () => {
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      expect(() => setSearchProviderForTests(new TavilyProvider("x"))).toThrow(/test-only/);
    } finally { process.env.NODE_ENV = env; }
  });
});
