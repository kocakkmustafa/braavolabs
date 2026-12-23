/**
 * Bench provider forcing (E2/T5 — D-010) — mocked runAgentLoop, zero network.
 *
 * Before this fix `runBenchSuite` called the tenant-less runAgentLoop,
 * which ALWAYS landed on system Anthropic while the BenchRun row claimed
 * `opts.provider`. Covered here:
 *   • candidate + judge calls carry aiConfigOverride (provider really forced),
 *   • env key resolution order: BENCH_<PROVIDER>_KEY > system key,
 *   • GOZ-10 spending policy: a cloud candidate or judge (platform/env key)
 *     → SKIP before any call, audit row PLATFORM_SPEND_OFF,
 *   • local providers run keyless (never key-skipped),
 *   • BenchRun row records the ACTUALLY-used model + per-task toolUseMode.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ── Module mocks (declared before importing the SUT) ──

const envMock = vi.hoisted(() => ({
  ANTHROPIC_API_KEY: "sk-ant-system-key" as string | undefined,
  GROQ_API_KEY: undefined as string | undefined,
  CLAUDE_MODEL: "claude-sonnet-4-5-20250929",
  OFFLINE_MODE: false,
  NATIVE_TOOLUSE_PROVIDERS: undefined as string | undefined,
}));
vi.mock("../../../config/env", () => ({ env: envMock }));

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const benchSuiteFindUnique = vi.hoisted(() => vi.fn());
const benchRunCreate = vi.hoisted(() => vi.fn());
const benchRunFindFirst = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({
  prisma: {
    benchSuite: {
      findUnique: (...a: unknown[]) => benchSuiteFindUnique(...a),
      upsert: vi.fn(),
    },
    benchRun: {
      create: (...a: unknown[]) => benchRunCreate(...a),
      findFirst: (...a: unknown[]) => benchRunFindFirst(...a),
      findMany: async () => [],
    },
  },
}));

const runAgentLoopMock = vi.hoisted(() => vi.fn());
vi.mock("../../agent/claude", () => ({
  runAgentLoop: (...a: unknown[]) => runAgentLoopMock(...a),
}));

import { runBenchSuite, resolveBenchProviderConfig, BENCH_NONCOMPLETED_DEDUP_WINDOW_MS } from "../bench.service";

// Env hygiene: every BENCH_* var this file touches is snapshotted and restored.
const TOUCHED_ENV = [
  "BENCH_GROQ_KEY",
  "BENCH_ANTHROPIC_KEY",
  "BENCH_DEEPSEEK_KEY",
  "BENCH_OLLAMA_BASE_URL",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
] as const;
const saved: Record<string, string | undefined> = {};

const SUITE = {
  id: "suite-1",
  slug: "agent-reasoning",
  maxScorePerTask: 10,
  tasks: [
    { id: "t1", prompt: "What is 2+2?", rubric: "Says 4." },
    { id: "t2", prompt: "Capital of France?", rubric: "Says Paris." },
  ],
};

function loopResult(partial: Record<string, unknown> = {}) {
  return {
    finalContent: "answer",
    turns: [],
    totalInputTokens: 10,
    totalOutputTokens: 5,
    totalCostUsd: 0.01,
    totalToolCalls: 0,
    toolUseMode: "native",
    provider: "OLLAMA",
    model: "qwen2.5:7b",
    ...partial,
  };
}

function judgeResult(partial: Record<string, unknown> = {}) {
  return loopResult({
    finalContent: '{"score": 8, "notes": "solid"}',
    totalCostUsd: 0.002,
    provider: "LMSTUDIO",
    model: "judge-local",
    ...partial,
  });
}

// GOZ-10: local candidate + local judge — the only route the spending policy admits.
const LOCAL = {
  suiteSlug: "agent-reasoning",
  provider: "OLLAMA" as const,
  model: "qwen2.5:7b",
  judge: { provider: "LMSTUDIO" as const, model: "judge-local" },
};

beforeEach(() => {
  vi.clearAllMocks();
  for (const k of TOUCHED_ENV) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  envMock.ANTHROPIC_API_KEY = "sk-ant-system-key";
  envMock.GROQ_API_KEY = undefined;
  benchSuiteFindUnique.mockResolvedValue(SUITE);
  benchRunCreate.mockResolvedValue({ id: "run-1" });
  benchRunFindFirst.mockResolvedValue(null);
  // Default: candidate answer (OLLAMA), then judge verdict (LMSTUDIO) — alternating per task.
  runAgentLoopMock.mockImplementation(async (cfg: { aiConfigOverride?: { provider: string } }) =>
    cfg.aiConfigOverride?.provider === "LMSTUDIO"
      ? judgeResult()
      : loopResult(),
  );
});

afterEach(() => {
  for (const k of TOUCHED_ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

// ── Key resolution (env-based — bench is tenant-less, plan §2.5/A3) ──

describe("resolveBenchProviderConfig — env key resolution", () => {
  it("prefers BENCH_<PROVIDER>_KEY over the system key", () => {
    process.env.BENCH_GROQ_KEY = "gsk-bench";
    envMock.GROQ_API_KEY = "gsk-system";
    expect(resolveBenchProviderConfig("GROQ", "llama-3.3-70b-versatile")).toMatchObject({
      provider: "GROQ",
      model: "llama-3.3-70b-versatile",
      apiKey: "gsk-bench",
    });
  });

  it("falls back to the system key (GROQ_API_KEY / ANTHROPIC_API_KEY / generic <PROVIDER>_API_KEY)", () => {
    envMock.GROQ_API_KEY = "gsk-system";
    expect(resolveBenchProviderConfig("GROQ", "m")?.apiKey).toBe("gsk-system");
    expect(resolveBenchProviderConfig("ANTHROPIC", "m")?.apiKey).toBe("sk-ant-system-key");
    process.env.DEEPSEEK_API_KEY = "ds-system";
    expect(resolveBenchProviderConfig("DEEPSEEK", "m")?.apiKey).toBe("ds-system");
  });

  it("returns null for a cloud provider without any key", () => {
    expect(resolveBenchProviderConfig("GROQ", "m")).toBeNull();
    expect(resolveBenchProviderConfig("DEEPSEEK", "m")).toBeNull();
  });

  it("local providers run keyless and honour BENCH_<PROVIDER>_BASE_URL", () => {
    expect(resolveBenchProviderConfig("OLLAMA", "qwen2.5:7b")).toMatchObject({
      provider: "OLLAMA",
      apiKey: "",
    });
    process.env.BENCH_OLLAMA_BASE_URL = "http://10.0.0.5:11434/v1";
    expect(resolveBenchProviderConfig("OLLAMA", "qwen2.5:7b")?.baseUrl).toBe(
      "http://10.0.0.5:11434/v1",
    );
  });
});

// ── GOZ-10 spending policy: cloud routes refused before any call ──

describe("runBenchSuite — platform spend OFF (founder policy 2026-12-20)", () => {
  it("refuses a cloud candidate even with a key present: no call, SKIPPED audit row", async () => {
    process.env.BENCH_GROQ_KEY = "gsk-bench";
    const result = await runBenchSuite({ suiteSlug: "agent-reasoning", provider: "GROQ", model: "llama-3.3-70b-versatile" });
    expect(result).toEqual({
      skipped: true, provider: "GROQ", model: "llama-3.3-70b-versatile",
      reason: expect.stringContaining("platform keys"), errorCode: "PLATFORM_SPEND_OFF",
    });
    expect(runAgentLoopMock).not.toHaveBeenCalled();
    expect(benchRunCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        suiteId: "suite-1", provider: "GROQ", scoresByTask: [], scoreNormalised: 0,
        costUsd: 0, status: "SKIPPED", errorCode: "PLATFORM_SPEND_OFF", durationMs: expect.any(Number),
      }),
    });
  });

  it("refuses a local candidate judged by a cloud judge BEFORE burning candidate tokens", async () => {
    const result = await runBenchSuite({ ...LOCAL, judge: { provider: "ANTHROPIC", model: "claude-sonnet-5-5" } });
    expect(result).toMatchObject({ skipped: true });
    expect(runAgentLoopMock).not.toHaveBeenCalled();
    expect(benchRunCreate.mock.calls[0][0].data).toMatchObject({ status: "SKIPPED", errorCode: "PLATFORM_SPEND_OFF" });
  });

  it("refuses an explicit effort the exact endpoint cannot apply, before any call", async () => {
    const result = await runBenchSuite({ ...LOCAL, reasoningEffort: "high" });
    expect(result).toMatchObject({ skipped: true, reason: expect.stringContaining("reasoning effort") });
    expect(runAgentLoopMock).not.toHaveBeenCalled();
    expect(benchRunCreate.mock.calls[0][0].data).toMatchObject({ status: "SKIPPED", errorCode: "UNSUPPORTED_EFFORT" });
  });

  it("rejects an out-of-range cost cap before anything runs", async () => {
    await expect(runBenchSuite({ ...LOCAL, maxCostUsd: 2 })).rejects.toThrow("cost cap");
    await expect(runBenchSuite({ ...LOCAL, maxCostUsd: Number.NaN })).rejects.toThrow("cost cap");
    expect(runAgentLoopMock).not.toHaveBeenCalled();
    expect(benchRunCreate).not.toHaveBeenCalled();
  });
});

// ── Forced provider: aiConfigOverride really reaches the loop ──

describe("runBenchSuite — provider×model genuinely forced (D-010)", () => {
  it("passes aiConfigOverride to candidate and judge calls", async () => {
    const result = await runBenchSuite(LOCAL);

    // 2 tasks × (candidate + judge) = 4 loop calls
    expect(runAgentLoopMock).toHaveBeenCalledTimes(4);
    const candidateCall = runAgentLoopMock.mock.calls[0][0];
    expect(candidateCall.aiConfigOverride).toEqual({ provider: "OLLAMA", model: "qwen2.5:7b", apiKey: "" });
    expect(candidateCall.model).toBe("qwen2.5:7b");
    expect(candidateCall).not.toHaveProperty("reasoningEffort");
    const judgeCall = runAgentLoopMock.mock.calls[1][0];
    expect(judgeCall.aiConfigOverride).toEqual({ provider: "LMSTUDIO", model: "judge-local", apiKey: "" });
    expect(judgeCall.model).toBe("judge-local");

    expect(result.skipped).toBe(false);
    if (!result.skipped) {
      expect(result.runId).toBe("run-1");
      expect(result.score).toBeCloseTo(8 / 10, 9);
      expect(result.cost).toBeCloseTo(2 * (0.01 + 0.002), 9);
    }
  });

  it("defaults the judge to the candidate's own local endpoint and model", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: { systemPrompt: string }) =>
      cfg.systemPrompt.startsWith("You are an impartial grader") ? judgeResult({ provider: "OLLAMA", model: "qwen2.5:7b" }) : loopResult(),
    );
    await runBenchSuite({ suiteSlug: "agent-reasoning", provider: "OLLAMA", model: "qwen2.5:7b" });
    expect(runAgentLoopMock.mock.calls[1][0].aiConfigOverride).toEqual({ provider: "OLLAMA", model: "qwen2.5:7b", apiKey: "" });
    expect(benchRunCreate.mock.calls[0][0].data.scoresByTask[0]).toMatchObject({ judgeProvider: "OLLAMA", judgeModel: "qwen2.5:7b" });
  });

  it("persists the ACTUALLY-used provider/model and per-task toolUseMode on the BenchRun row", async () => {
    runAgentLoopMock.mockImplementation(async (cfg: { aiConfigOverride?: { provider: string } }) =>
      cfg.aiConfigOverride?.provider === "LMSTUDIO"
        ? judgeResult({ finalContent: '{"score": 6, "notes": "ok"}' })
        : loopResult({ model: "qwen2.5:7b-actual", toolUseMode: "prompt-fallback" }),
    );
    await runBenchSuite(LOCAL);
    expect(benchRunCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        provider: "OLLAMA",
        model: "qwen2.5:7b-actual",
        scoresByTask: [
          expect.objectContaining({ taskId: "t1", score: 6, toolUseMode: "prompt-fallback", model: "qwen2.5:7b-actual" }),
          expect.objectContaining({ taskId: "t2", score: 6, toolUseMode: "prompt-fallback", model: "qwen2.5:7b-actual" }),
        ],
      }),
    });
  });
});

// ── BRA-P1-05-N2: failure audit row ──

describe("runBenchSuite — FAILED audit row", () => {
  it("writes a FAILED row (constant code, no raw error) and rethrows the original error", async () => {
    runAgentLoopMock.mockRejectedValue(new Error("boom sk-secret-123 stack"));
    await expect(runBenchSuite({ ...LOCAL, notes: "n" })).rejects.toThrow("boom");
    expect(benchRunCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        suiteId: "suite-1", provider: "OLLAMA", model: "qwen2.5:7b", scoresByTask: [], scoreNormalised: 0,
        costUsd: 0, status: "FAILED", errorCode: "RUN_ERROR", notes: "n",
        durationMs: expect.any(Number),
      }),
    });
    expect(JSON.stringify(benchRunCreate.mock.calls[0][0])).not.toContain("sk-secret");
  });

  it("FAILED row carries the cost spent before the failure", async () => {
    let n = 0;
    runAgentLoopMock.mockImplementation(async (cfg: { aiConfigOverride?: { provider: string } }) => {
      if (++n > 2) throw new Error("boom");
      return cfg.aiConfigOverride?.provider === "LMSTUDIO" ? judgeResult() : loopResult();
    });
    await expect(runBenchSuite(LOCAL)).rejects.toThrow("boom");
    const row = benchRunCreate.mock.calls[0][0].data;
    expect(row.status).toBe("FAILED");
    expect(row.costUsd).toBeCloseTo(0.012, 9);
  });

  it("a failing audit-row write never masks the original error", async () => {
    runAgentLoopMock.mockRejectedValue(new Error("boom"));
    benchRunCreate.mockRejectedValue(new Error("db down"));
    await expect(runBenchSuite(LOCAL)).rejects.toThrow("boom");
  });

  it("writes no row when the suite is unknown", async () => {
    benchSuiteFindUnique.mockResolvedValue(null);
    await expect(runBenchSuite({ ...LOCAL, suiteSlug: "nope" })).rejects.toThrow("not found");
    expect(benchRunCreate).not.toHaveBeenCalled();
  });
});

// ── BRA-ADAY-3: repeated identical non-completed outcome is audited once ──

const NOW = Date.parse("2026-11-18T12:00:00Z");
describe("runBenchSuite — non-completed dedup", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not write a second SKIPPED row when the same outcome exists within the window", async () => {
    benchRunFindFirst.mockResolvedValue({ id: "existing" });
    const result = await runBenchSuite({ suiteSlug: "agent-reasoning", provider: "GROQ", model: "m" });
    expect(result).toMatchObject({ skipped: true });
    expect(benchRunFindFirst).toHaveBeenCalledExactlyOnceWith({
      where: {
        suiteId: "suite-1", provider: "GROQ", model: "m", status: "SKIPPED",
        errorCode: "PLATFORM_SPEND_OFF",
        ranAt: { gte: new Date(NOW - BENCH_NONCOMPLETED_DEDUP_WINDOW_MS) },
      },
      select: { id: true },
    });
    expect(benchRunCreate).not.toHaveBeenCalled();
  });

  it("does not write a second costless FAILED row but still rethrows the original error", async () => {
    runAgentLoopMock.mockRejectedValue(new Error("boom"));
    benchRunFindFirst.mockResolvedValue({ id: "existing" });
    await expect(runBenchSuite(LOCAL)).rejects.toThrow("boom");
    expect(benchRunFindFirst).toHaveBeenCalledExactlyOnceWith({
      where: {
        suiteId: "suite-1", provider: "OLLAMA", model: "qwen2.5:7b", status: "FAILED",
        errorCode: "RUN_ERROR",
        ranAt: { gte: new Date(NOW - BENCH_NONCOMPLETED_DEDUP_WINDOW_MS) },
      },
      select: { id: true },
    });
    expect(benchRunCreate).not.toHaveBeenCalled();
  });

  it("a FAILED run that spent money is never deduplicated", async () => {
    let n = 0;
    runAgentLoopMock.mockImplementation(async (cfg: { aiConfigOverride?: { provider: string } }) => {
      if (++n > 2) throw new Error("boom");
      return cfg.aiConfigOverride?.provider === "LMSTUDIO" ? judgeResult() : loopResult();
    });
    benchRunFindFirst.mockResolvedValue({ id: "existing" });
    await expect(runBenchSuite(LOCAL)).rejects.toThrow("boom");
    expect(benchRunFindFirst).not.toHaveBeenCalled();
    expect(benchRunCreate).toHaveBeenCalledTimes(1);
    expect(benchRunCreate.mock.calls[0][0].data.costUsd).toBeGreaterThan(0);
  });

  it("window is one hour", () => {
    expect(BENCH_NONCOMPLETED_DEDUP_WINDOW_MS).toBe(3_600_000);
  });

  it("fails open: a dedup lookup error still writes the row", async () => {
    benchRunFindFirst.mockRejectedValue(new Error("db down"));
    await runBenchSuite({ suiteSlug: "agent-reasoning", provider: "GROQ", model: "m" });
    expect(benchRunCreate).toHaveBeenCalledTimes(1);
  });
});
