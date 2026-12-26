/**
 * multi-model unit tests (E2/T8 — plan §2.5).
 *
 *   • 3-candidate happy path — parallel allSettled, per-model answers in
 *     configured order, synthesizer (tenant default) consumes them,
 *     STRICT-JSON reply parsed into consensus/disagreements/finalAnswer.
 *   • one candidate fails → dropped (partial result), compare succeeds.
 *   • ALL candidates fail → meaningful error, synthesizer never dialed.
 *   • synthesis JSON parse resilience — fenced/prose-wrapped JSON and
 *     plain-text garbage both survive.
 *   • cost = REAL sum of candidates + synthesizer (rule #8 accounting);
 *     candidate phase reaching maxCostUsd skips the synthesis call.
 */
import { retiredModelMessage } from "../../lib/retired-models";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const listLinksMock = vi.hoisted(() => vi.fn());
vi.mock("../provider-chain", () => ({
  listTenantProviderLinks: (...a: unknown[]) => listLinksMock(...a),
}));

const runAgentLoopMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", () => ({
  runAgentLoop: (...a: unknown[]) => runAgentLoopMock(...a),
}));

import { compareAcrossModels, parseSynthesisReply, MAX_CANDIDATES } from "../multi-model";
import { summarizeCompareMetrics } from "../compare-metrics";
import { ScopeStopError } from "../../modules/pipeline/scope-stop-guard";
import { failedLoopSpend } from "../../modules/research/research-limits";

const TENANT = "tenant-mm";

function link(provider: string, model: string, apiKey = `key-${provider}`) {
  return { provider, source: "byok-fallback" as const, config: { provider, model, apiKey } };
}

interface LoopCall {
  reasoningEffort?: "low" | "medium" | "high";
  systemPrompt: string;
  userMessage: string;
  toolNames: string[];
  maxTurns?: number;
  maxTokens?: number;
  budgetUsd?: number;
  tenantId?: string;
  aiConfigOverride?: { provider: string; model: string; apiKey: string };
}

function loopResult(overrides: Record<string, unknown> = {}) {
  return {
    finalContent: "answer",
    turns: [],
    totalInputTokens: 100,
    totalOutputTokens: 50,
    totalCostUsd: 0.01,
    totalToolCalls: 0,
    ...overrides,
  };
}

const GOOD_SYNTH_JSON = JSON.stringify({
  synthesis: "Models broadly agree.",
  consensus: ["X is true"],
  disagreements: ["[1] disputes the date"],
  finalAnswer: "merged final answer",
});

/** Default dispatch: candidate calls (aiConfigOverride) echo their provider;
 * the synthesizer call (tenantId, no override) returns strict JSON. */
function installDefaultLoopMock(
  candidateCosts: Record<string, number> = {},
  synthCost = 0.04,
): void {
  runAgentLoopMock.mockImplementation(async (cfg: LoopCall) => {
    if (cfg.aiConfigOverride) {
      const p = cfg.aiConfigOverride.provider;
      return loopResult({
        provider: p,
        model: cfg.aiConfigOverride.model,
        finalContent: `answer-${p}`,
        totalCostUsd: candidateCosts[p] ?? 0.01,
      });
    }
    return loopResult({
      provider: "DEEPSEEK",
      model: "deepseek-chat",
      finalContent: GOOD_SYNTH_JSON,
      totalCostUsd: synthCost,
    });
  });
}

function threeLinks() {
  return [
    link("DEEPSEEK", "deepseek-chat"),
    link("GROQ", "llama-3.3-70b-versatile"),
    link("OPENAI", "gpt-4o"),
  ];
}

const candidateCalls = (): LoopCall[] =>
  runAgentLoopMock.mock.calls.map(([c]) => c as LoopCall).filter((c) => c.aiConfigOverride);
const synthCalls = (): LoopCall[] =>
  runAgentLoopMock.mock.calls.map(([c]) => c as LoopCall).filter((c) => !c.aiConfigOverride);

beforeEach(() => {
  vi.clearAllMocks();
  listLinksMock.mockResolvedValue(threeLinks());
  installDefaultLoopMock();
});

// ─── Happy path ───

describe("compareAcrossModels — 3-candidate happy path", () => {
  it("runs ≤3 candidates in parallel on the tenant's OWN keys and synthesizes with the tenant default", async () => {
    installDefaultLoopMock({ DEEPSEEK: 0.01, GROQ: 0.02, OPENAI: 0.03 });

    const r = await compareAcrossModels(TENANT, "What is the capital of Australia?");

    // Per-model answers in configured order (default row first).
    expect(r.perModel.map((c) => [c.provider, c.answer])).toEqual([
      ["DEEPSEEK", "answer-DEEPSEEK"],
      ["GROQ", "answer-GROQ"],
      ["OPENAI", "answer-OPENAI"],
    ]);
    expect(r.failed).toEqual([]);
    expect(r.perModel[0]!.tokens).toEqual({ input: 100, output: 50 });
    expect(r.perModel[0]!.durationMs).toBeGreaterThanOrEqual(0);

    // Candidate contract: toolless, single turn, forced provider config
    // (T5 aiConfigOverride), per-candidate maxTokens cap.
    const cands = candidateCalls();
    expect(cands).toHaveLength(3);
    for (const c of cands) {
      expect(c.toolNames).toEqual([]);
      expect(c.maxTurns).toBe(1);
      expect(c.maxTokens).toBe(1024);
      // Budget: the whole-compare maxCostUsd ($1.00 default) is split evenly
      // across the 3 candidates so the fan-out can't spend N× the budget
      // (audit finding C-LOGIC-budget). Each candidate gets 1.00/3.
      expect(c.budgetUsd).toBeCloseTo(1.0 / 3, 6);
    }
    expect(cands.map((c) => c.aiConfigOverride!.apiKey)).toEqual([
      "key-DEEPSEEK",
      "key-GROQ",
      "key-OPENAI",
    ]);

    // Synthesizer: tenant-default resolution (tenantId, NO override), sees
    // every candidate answer with its 0-based index.
    const synths = synthCalls();
    expect(synths).toHaveLength(1);
    expect(synths[0]!.tenantId).toBe(TENANT);
    expect(synths[0]!.userMessage).toContain("[0] DEEPSEEK");
    expect(synths[0]!.userMessage).toContain("[2] OPENAI gpt-4o");
    expect(synths[0]!.userMessage).toContain("answer-GROQ");

    // STRICT-JSON distill parsed.
    expect(r.synthesis).toBe("Models broadly agree.");
    expect(r.consensus).toEqual(["X is true"]);
    expect(r.disagreements).toEqual(["[1] disputes the date"]);
    expect(r.finalAnswer).toBe("merged final answer");
    expect(r.synthesisParsed).toBe(true);
    expect(r.synthesizer).toMatchObject({ provider: "DEEPSEEK", costUsd: 0.04 });
    expect(r.budgetExceeded).toBe(false);
  });

  it("clamps candidates to MAX_CANDIDATES(3) — extra configured rows are not dialed", async () => {
    listLinksMock.mockResolvedValue([...threeLinks(), link("MISTRAL", "mistral-large-latest")]);

    const r = await compareAcrossModels(TENANT, "task under test here");

    expect(MAX_CANDIDATES).toBe(3);
    expect(r.perModel).toHaveLength(3);
    expect(candidateCalls().map((c) => c.aiConfigOverride!.provider)).toEqual([
      "DEEPSEEK",
      "GROQ",
      "OPENAI",
    ]);
  });

  it("respects opts.maxCandidates below the ceiling", async () => {
    const r = await compareAcrossModels(TENANT, "task under test here", { maxCandidates: 2 });
    expect(r.perModel).toHaveLength(2);
    expect(candidateCalls()).toHaveLength(2);
  });
});

// ─── Partial + total failure ───

describe("compareAcrossModels — candidate failures (allSettled)", () => {
  const meteredFailure = (value: unknown) =>
    Object.defineProperty(new Error("internal provider detail"), "costSoFarUsd", { value });

  it("counts a failed candidate's metered spend once before synthesis", async () => {
    runAgentLoopMock.mockResolvedValueOnce(loopResult({ totalCostUsd: 0.04 }))
      .mockRejectedValueOnce(meteredFailure(0.06));
    const r = await compareAcrossModels(TENANT, "task", { maxCandidates: 2, maxCostUsd: 0.1 });
    expect(runAgentLoopMock).toHaveBeenCalledTimes(2);
    expect(r.synthesisStatus).toBe("budget_skipped");
    expect(r.totalCostUsd).toBeCloseTo(0.1, 10);
    const metrics = summarizeCompareMetrics(r);
    expect(metrics.candidates.find((c) => !c.ok)?.costUsd).toBe(0.06);
    expect(metrics.totals.candidateCostUsd).toBe(r.totalCostUsd);
    expect(metrics.totals.synthesizerCostUsd).toBe(0);
    expect(Object.keys(JSON.parse(JSON.stringify(r)).failed[0]).sort()).toEqual(["error", "model", "provider"]);
    expect(JSON.stringify(r)).not.toContain("internal provider detail");
  });

  it("names its company in every call: candidates, debate and synthesis (global Stop)", async () => {
    await compareAcrossModels(TENANT, "task", { debateRounds: 1, companyId: "co-1" });
    expect(runAgentLoopMock).toHaveBeenCalledTimes(7);
    for (const [config] of runAgentLoopMock.mock.calls) expect(config).toMatchObject({ tenantId: TENANT, companyId: "co-1" });
  });

  it("a refused call keeps the Stop as its reason, also when the loop stamped its cost on it", async () => {
    const stop = () => Object.defineProperty(new ScopeStopError("Global stop is engaged (company)"), "costSoFarUsd", { value: 0 });
    expect(failedLoopSpend(stop())).toBe(0);
    runAgentLoopMock.mockResolvedValueOnce(loopResult()).mockResolvedValueOnce(loopResult()).mockResolvedValueOnce(loopResult()).mockRejectedValueOnce(stop());
    expect(await compareAcrossModels(TENANT, "task")).toMatchObject({ synthesisStatus: "unavailable", synthesizerError: "Global stop is engaged (company)" });
    runAgentLoopMock.mockRejectedValue(stop());
    await expect(compareAcrossModels(TENANT, "task")).rejects.toThrow("Global stop is engaged (company)");
  });

  it("a model that is no longer offered is named, as a candidate and as the synthesizer", async () => {
    const ended = () => Object.assign(new Error(retiredModelMessage("OPENAI", "gpt-4o")), { name: "ProviderHttpError", provider: "OPENAI", model: "gpt-4o", costSoFarUsd: 0 });
    const error = ended().message;
    runAgentLoopMock.mockRejectedValueOnce(ended()).mockResolvedValueOnce(loopResult()).mockResolvedValueOnce(loopResult()).mockRejectedValueOnce(ended());
    expect(await compareAcrossModels(TENANT, "task")).toMatchObject({ failed: [{ error }], synthesisStatus: "unavailable", synthesizerError: error });
  });

  it("includes failed candidates before starting a debate round", async () => {
    runAgentLoopMock.mockResolvedValueOnce(loopResult({ totalCostUsd: 0.02 }))
      .mockRejectedValueOnce(meteredFailure(0.06)).mockResolvedValueOnce(loopResult({ totalCostUsd: 0.02 }));
    const r = await compareAcrossModels(TENANT, "task", { maxCostUsd: 0.1, debateRounds: 2 });
    expect(r.debateRoundsRun).toBe(0);
    expect(runAgentLoopMock).toHaveBeenCalledTimes(3);
    expect(r.totalCostUsd).toBeCloseTo(0.1, 10);
  });

  it("retains the previous answer but counts a failed debate turn before any further calls", async () => {
    runAgentLoopMock.mockResolvedValueOnce(loopResult({ finalContent: "original" })).mockResolvedValueOnce(loopResult())
      .mockRejectedValueOnce(meteredFailure(0.06)).mockResolvedValueOnce(loopResult({ totalCostUsd: 0.02 }));
    const r = await compareAcrossModels(TENANT, "task", { maxCandidates: 2, maxCostUsd: 0.1, debateRounds: 2 });
    expect(runAgentLoopMock).toHaveBeenCalledTimes(4);
    expect(r.debateRoundsRun).toBe(1);
    expect(r.perModel[0].answer).toBe("original");
    expect(r.totalCostUsd).toBeCloseTo(0.1, 10);
    expect(r.synthesisStatus).toBe("budget_skipped");
  });

  it("counts a failed synthesis once without exposing metered errors", async () => {
    runAgentLoopMock.mockResolvedValueOnce(loopResult()).mockRejectedValueOnce(meteredFailure(0.02))
      .mockRejectedValueOnce(meteredFailure(0.03));
    const r = await compareAcrossModels(TENANT, "task", { maxCandidates: 2, maxCostUsd: 0.1 });
    expect(synthCalls()[0].budgetUsd).toBeCloseTo(0.07, 10);
    expect(r.synthesisStatus).toBe("unavailable");
    expect(r.totalCostUsd).toBeCloseTo(0.06, 10);
    const { totals } = summarizeCompareMetrics(r);
    expect(totals.candidateCostUsd).toBeCloseTo(0.03, 10);
    expect(totals.synthesizerCostUsd).toBe(0.03);
    expect(totals.candidateCostUsd + totals.synthesizerCostUsd).toBe(totals.totalCostUsd);
    expect(JSON.stringify(r)).not.toContain("internal provider detail");
  });

  it("ignores invalid, inherited, enumerable or accessor spend on rejected calls", async () => {
    const getter = vi.fn(() => 0.1);
    for (const rejection of [
      meteredFailure("0.1"), meteredFailure(NaN), meteredFailure(-1), meteredFailure(Infinity),
      Object.create(meteredFailure(0.1)), Object.assign(new Error("wrong shape"), { costSoFarUsd: 0.1 }),
      Object.defineProperty(new Error("getter"), "costSoFarUsd", { get: getter }),
      Object.defineProperty({}, "costSoFarUsd", { value: 0.1 }),
    ]) {
      runAgentLoopMock.mockResolvedValueOnce(loopResult()).mockRejectedValueOnce(rejection);
      const r = await compareAcrossModels(TENANT, "task", { maxCandidates: 2, maxCostUsd: 0.1 });
      expect(r.totalCostUsd).toBeCloseTo(0.05, 10);
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it("one candidate fails → dropped into `failed`, compare still succeeds on the survivors", async () => {
    installDefaultLoopMock({ DEEPSEEK: 0.01, OPENAI: 0.03 });
    const base = runAgentLoopMock.getMockImplementation()!;
    runAgentLoopMock.mockImplementation(async (cfg: LoopCall) => {
      if (cfg.aiConfigOverride?.provider === "GROQ") {
        throw new Error("GROQ API error 401: invalid api key");
      }
      return base(cfg);
    });

    const r = await compareAcrossModels(TENANT, "task under test here");

    expect(r.perModel.map((c) => c.provider)).toEqual(["DEEPSEEK", "OPENAI"]);
    expect(r.failed).toEqual([
      {
        provider: "GROQ",
        model: "llama-3.3-70b-versatile",
        error: expect.stringContaining("401"),
      },
    ]);
    // Synthesis ran on the two survivors; cost excludes the failed dial.
    expect(synthCalls()).toHaveLength(1);
    expect(r.totalCostUsd).toBeCloseTo(0.01 + 0.03 + 0.04, 10);
    expect(r.finalAnswer).toBe("merged final answer");
  });

  it("ALL candidates fail → meaningful error naming each provider; synthesizer never dialed", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: LoopCall) => {
      throw new Error(`${cfg.aiConfigOverride?.provider} API error 401: bad key`);
    });

    await expect(compareAcrossModels(TENANT, "task under test here")).rejects.toThrow(
      /All 3 candidate provider\(s\) failed in multi-model compare: DEEPSEEK\/deepseek-chat/,
    );
    expect(synthCalls()).toHaveLength(0);
  });

  it("tenant with ZERO usable configured providers → meaningful error before any dial", async () => {
    listLinksMock.mockResolvedValue([]);

    await expect(compareAcrossModels(TENANT, "task under test here")).rejects.toThrow(
      /requires at least one configured AI provider/,
    );
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });
});

// ─── Synthesis parse resilience ───

describe("compareAcrossModels — synthesis JSON parse resilience", () => {
  it("JSON wrapped in prose/code fences still parses (regex block extraction)", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: LoopCall) => {
      if (cfg.aiConfigOverride) {
        return loopResult({ provider: cfg.aiConfigOverride.provider, model: cfg.aiConfigOverride.model });
      }
      return loopResult({
        finalContent: "Here is my comparison:\n```json\n" + GOOD_SYNTH_JSON + "\n```",
        totalCostUsd: 0.02,
      });
    });

    const r = await compareAcrossModels(TENANT, "task under test here");

    expect(r.synthesisParsed).toBe(true);
    expect(r.finalAnswer).toBe("merged final answer");
    expect(r.consensus).toEqual(["X is true"]);
  });

  it("non-JSON synthesizer reply degrades to raw text — never throws", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: LoopCall) => {
      if (cfg.aiConfigOverride) {
        return loopResult({ provider: cfg.aiConfigOverride.provider, model: cfg.aiConfigOverride.model });
      }
      return loopResult({ finalContent: "I think the models mostly agree on 42.", totalCostUsd: 0.02 });
    });

    const r = await compareAcrossModels(TENANT, "task under test here");

    expect(r.synthesisParsed).toBe(false);
    expect(r.finalAnswer).toBe("I think the models mostly agree on 42.");
    expect(r.synthesis).toBe("I think the models mostly agree on 42.");
    expect(r.consensus).toEqual([]);
    expect(r.disagreements).toEqual([]);
  });

  it("synthesizer CALL failure degrades to candidates-only result (answers already paid for)", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: LoopCall) => {
      if (cfg.aiConfigOverride) {
        return loopResult({
          provider: cfg.aiConfigOverride.provider,
          model: cfg.aiConfigOverride.model,
          finalContent: `answer-${cfg.aiConfigOverride.provider}`,
          totalCostUsd: 0.01,
        });
      }
      throw new Error("No AI provider configured.");
    });

    const r = await compareAcrossModels(TENANT, "task under test here");

    expect(r.perModel).toHaveLength(3);
    expect(r.synthesizer).toBeNull();
    expect(r.synthesizerError).toContain("No AI provider configured");
    expect(r.finalAnswer).toBe("answer-DEEPSEEK"); // first candidate stands in
    expect(r.totalCostUsd).toBeCloseTo(0.03, 10);
  });

  it("parseSynthesisReply: incomplete structured data is invalid rather than repaired", () => {
    const parsed = parseSynthesisReply(JSON.stringify({ synthesis: "s", consensus: [1, "ok"] }));
    expect(parsed.parsed).toBe(false);
    expect(parsed.status).toBe("invalid_structured");
    expect(parsed.finalAnswer).toBe("");
    expect(parsed.consensus).toEqual([]);
  });
});

// ─── Cost accounting (rule #8) ───

describe("compareAcrossModels — cost = real sum of candidates + synthesizer", () => {
  it("totalCostUsd sums every successful candidate plus the synthesizer", async () => {
    installDefaultLoopMock({ DEEPSEEK: 0.011, GROQ: 0.022, OPENAI: 0.033 }, 0.044);

    const r = await compareAcrossModels(TENANT, "task under test here");

    expect(r.perModel.map((c) => c.costUsd)).toEqual([0.011, 0.022, 0.033]);
    expect(r.synthesizer!.costUsd).toBeCloseTo(0.044, 10);
    expect(r.totalCostUsd).toBeCloseTo(0.011 + 0.022 + 0.033 + 0.044, 10);
  });

  it.each([0, 2])("skips debate and synthesis on floating point residue (requested rounds %i)", async debateRounds => {
    installDefaultLoopMock({ DEEPSEEK: 0.09, GROQ: 0.01 });
    const r = await compareAcrossModels(TENANT, "task under test here", { maxCandidates: 2, maxCostUsd: 0.1, debateRounds });
    expect(runAgentLoopMock).toHaveBeenCalledTimes(2);
    expect(r.debateRoundsRun).toBe(0);
    expect(r.synthesisStatus).toBe("budget_skipped");
    expect(r.totalCostUsd).toBe(0.09 + 0.01);
  });

  it("passes the actual sub-cent balance to synthesis", async () => {
    installDefaultLoopMock({ DEEPSEEK: 0.097 }, 0.002);
    const r = await compareAcrossModels(TENANT, "task under test here", { maxCandidates: 1, maxCostUsd: 0.1 });
    expect(runAgentLoopMock).toHaveBeenLastCalledWith(expect.objectContaining({ budgetUsd: 0.003 }));
    expect(r.totalCostUsd).toBeCloseTo(0.099, 10);
  });

  it("candidate phase reaching maxCostUsd SKIPS the synthesis call (budgetExceeded)", async () => {
    installDefaultLoopMock({ DEEPSEEK: 0.03, GROQ: 0.04, OPENAI: 0.05 });

    const r = await compareAcrossModels(TENANT, "task under test here", { maxCostUsd: 0.1 });

    expect(r.budgetExceeded).toBe(true);
    expect(synthCalls()).toHaveLength(0); // never dug deeper
    expect(r.synthesizer).toBeNull();
    expect(r.totalCostUsd).toBeCloseTo(0.12, 10);
    expect(r.finalAnswer).toBe("answer-DEEPSEEK"); // first candidate stands in
  });
});

// ─── Debate rounds (opt-in) ───
describe("compareAcrossModels — debate rounds", () => {
  // Distinguish a debate call (systemPrompt refines, userMessage carries the
  // others' answers) from an initial candidate call, so revisions are visible.
  function installDebateMock(candidateCost = 0.01): void {
    runAgentLoopMock.mockImplementation(async (cfg: LoopCall & { userMessage: string }) => {
      if (cfg.aiConfigOverride) {
        const p = cfg.aiConfigOverride.provider;
        const isDebate = typeof cfg.userMessage === "string" && cfg.userMessage.includes("Other models' answers");
        return loopResult({ provider: p, model: cfg.aiConfigOverride.model, finalContent: `${isDebate ? "revised" : "answer"}-${p}`, totalCostUsd: candidateCost });
      }
      return loopResult({ provider: "DEEPSEEK", model: "deepseek-chat", finalContent: GOOD_SYNTH_JSON, totalCostUsd: 0.04 });
    });
  }
  const debateCalls = (): LoopCall[] =>
    runAgentLoopMock.mock.calls
      .map(([c]) => c as LoopCall & { userMessage?: string })
      .filter((c) => c.aiConfigOverride && typeof c.userMessage === "string" && c.userMessage.includes("Other models' answers"));

  it("default (no debateRounds) runs zero debate calls and keeps the initial answers", async () => {
    installDebateMock();
    const r = await compareAcrossModels(TENANT, "capital of Australia?");
    expect(r.debateRoundsRun).toBe(0);
    expect(debateCalls()).toHaveLength(0);
    expect(r.perModel.map((c) => c.answer)).toEqual(["answer-DEEPSEEK", "answer-GROQ", "answer-OPENAI"]);
  });

  it("debateRounds:1 makes each surviving candidate revise (once) and reports the round", async () => {
    installDebateMock();
    const r = await compareAcrossModels(TENANT, "capital of Australia?", { debateRounds: 1, maxCostUsd: 10 });
    expect(r.debateRoundsRun).toBe(1);
    // 3 candidates × 1 round = 3 debate calls, each on its own provider config.
    expect(debateCalls()).toHaveLength(3);
    expect(r.perModel.map((c) => c.answer)).toEqual(["revised-DEEPSEEK", "revised-GROQ", "revised-OPENAI"]);
    // Cost accumulates: initial (3×0.01) + debate (3×0.01) + synth (0.04).
    expect(r.totalCostUsd).toBeCloseTo(0.1, 10);
  });

  it("is budget-gated: no debate round runs when the candidate phase already reached the budget", async () => {
    installDebateMock(0.01); // candidates spend 3×0.01 = 0.03
    const r = await compareAcrossModels(TENANT, "capital of Australia?", { debateRounds: 2, maxCostUsd: 0.03 });
    expect(r.debateRoundsRun).toBe(0); // remaining budget 0 → never debates
    expect(debateCalls()).toHaveLength(0);
    expect(r.perModel.map((c) => c.answer)).toEqual(["answer-DEEPSEEK", "answer-GROQ", "answer-OPENAI"]);
  });
});


describe("explicit tenant provider/model selection", () => {
  it("retains non-default effort through a preceding failure and all ordered debate calls, leaving synthesis at tenant default", async () => {
    const cerebras = link("CEREBRAS", "gpt-oss-120b");
    listLinksMock.mockResolvedValue([link("DEEPSEEK", "deepseek-chat"), link("GROQ", "llama-3.3-70b-versatile"), cerebras, link("OPENAI", "gpt-4o")]);
    const selections = [{provider: "OPENAI", model: "gpt-4o"}, {provider: "CEREBRAS", model: "gpt-oss-120b", reasoningEffort: "high" as const}, {provider: "GROQ", model: "llama-3.3-70b-versatile"}];
    runAgentLoopMock.mockImplementation(async (cfg: LoopCall) => {
      if (cfg.aiConfigOverride?.provider === "OPENAI") throw new Error("synthetic failure");
      return loopResult({finalContent: cfg.tenantId ? GOOD_SYNTH_JSON : cfg.aiConfigOverride?.model});
    });
    const result = await compareAcrossModels(TENANT, "question", {selections, debateRounds: 2, maxCostUsd: 10});
    expect(result.perModel.map(c => [c.provider, c.model, (c as any).reasoningEffort])).toEqual([
      ["CEREBRAS", "gpt-oss-120b", "high"], ["GROQ", "llama-3.3-70b-versatile", undefined]]);
    expect(candidateCalls().map(c => [c.aiConfigOverride?.provider, c.reasoningEffort])).toEqual([
      ["OPENAI", undefined], ["CEREBRAS", "high"], ["GROQ", undefined],
      ["CEREBRAS", "high"], ["GROQ", undefined], ["CEREBRAS", "high"], ["GROQ", undefined]]);
    expect(result.debateRoundsRun).toBe(2);
    expect(synthCalls()[0]).toMatchObject({tenantId: TENANT});
    expect(synthCalls()[0]).not.toHaveProperty("reasoningEffort");
    expect(cerebras.config).not.toHaveProperty("reasoningEffort");
    expect(selections[2]).not.toHaveProperty("reasoningEffort");
  });
  it.each([
    {provider: "OPENAI", model: "gpt-4o", reasoningEffort: "high"},
    {provider: "CEREBRAS", model: "gpt-oss-120b", reasoningEffort: "none"},
    {provider: "CEREBRAS", model: "gpt-oss-120b", reasoningEffort: null},
  ])("validates every effort before starting any candidate: %j", async unsupported => {
    listLinksMock.mockResolvedValue([link("GROQ", "llama-3.3-70b-versatile"), link("CEREBRAS", "gpt-oss-120b"), link("OPENAI", "gpt-4o")]);
    await expect(compareAcrossModels(TENANT, "question", {selections: [{provider: "GROQ", model: "llama-3.3-70b-versatile"}, unsupported] as any})).rejects.toThrow();
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });
  it("rejects a tenant proxy profile with zero inference", async () => {
    listLinksMock.mockResolvedValue([{...link("CEREBRAS", "gpt-oss-120b"), config: {...link("CEREBRAS", "gpt-oss-120b").config, baseUrl: "https://proxy.example.invalid/v1"}}]);
    await expect(compareAcrossModels(TENANT, "question", {selections: [{provider: "CEREBRAS", model: "gpt-oss-120b", reasoningEffort: "high"}] as any})).rejects.toThrow();
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });
  it("keeps pair identity independent of effort when rejecting duplicates", async () => {
    listLinksMock.mockResolvedValue([link("CEREBRAS", "gpt-oss-120b")]);
    await expect(compareAcrossModels(TENANT, "question", {selections: ["low", "high"].map(reasoningEffort => ({provider: "CEREBRAS", model: "gpt-oss-120b", reasoningEffort})) as any})).rejects.toThrow("Duplicate");
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });
  it("selects the non-default exact model and keeps requested debate order", async () => {
    const r = await compareAcrossModels(TENANT, "question", {
      selections: [{provider: "OPENAI", model: "gpt-4o"}, {provider: "GROQ", model: "llama-3.3-70b-versatile"}],
      debateRounds: 1,
    });
    expect(r.perModel.map(c => c.provider)).toEqual(["OPENAI", "GROQ"]);
    expect(candidateCalls().map(c => c.aiConfigOverride?.model)).toEqual([
      "gpt-4o", "llama-3.3-70b-versatile", "gpt-4o", "llama-3.3-70b-versatile",
    ]);
    expect(synthCalls()[0]?.tenantId).toBe(TENANT);
  });
  it.each([[], [{provider: "OPENAI", model: "missing"}],
    Array(4).fill({provider: "OPENAI", model: "gpt-4o"}),
    Array(2).fill({provider: "OPENAI", model: "gpt-4o"}),
  ].map(selections => ({selections})))("rejects invalid selections before any inference: %j", async ({selections}) => {
    await expect(compareAcrossModels(TENANT, "question", {selections})).rejects.toThrow();
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });
  it("rejects ambiguous tenant links before inference", async () => {
    listLinksMock.mockResolvedValue([link("OPENAI", "gpt-4o"), link("OPENAI", "gpt-4o")]);
    await expect(compareAcrossModels(TENANT, "question", {selections: [{provider: "OPENAI", model: "gpt-4o"}]})).rejects.toThrow();
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });
});
