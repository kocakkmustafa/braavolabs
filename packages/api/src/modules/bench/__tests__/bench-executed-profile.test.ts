/**
 * GOZ-10 (BRA-395): executed profile writer, evaluation cost cap and history
 * comparison in runBenchSuite — mocked runAgentLoop and prisma, zero network,
 * local candidate and judge only (spending policy).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../config/env", () => ({
  env: { ANTHROPIC_API_KEY: undefined, GROQ_API_KEY: undefined, OFFLINE_MODE: false },
}));
vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = vi.hoisted(() => ({
  suite: vi.fn(),
  create: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({
  prisma: {
    benchSuite: { findUnique: (...a: unknown[]) => db.suite(...a), upsert: vi.fn() },
    benchRun: {
      create: (...a: unknown[]) => db.create(...a),
      findFirst: (...a: unknown[]) => db.findFirst(...a),
      findMany: (...a: unknown[]) => db.findMany(...a),
    },
  },
}));

const loop = vi.hoisted(() => vi.fn());
vi.mock("../../agent/claude", () => ({ runAgentLoop: (...a: unknown[]) => loop(...a) }));

const effort = vi.hoisted(() => ({ supported: false }));
vi.mock("../../../services/reasoning-effort", async (orig) => {
  const real = await orig<typeof import("../../../services/reasoning-effort")>();
  return {
    ...real,
    assertReasoningEffortSupported: (cfg: unknown, e: unknown) => {
      if (e !== undefined && !effort.supported) throw new real.UnsupportedReasoningEffortError("unsupported");
    },
  };
});

import { runBenchSuite, BenchCostCapError } from "../bench.service";
import { rubricHash } from "../bench-rubric";

const SUITE = {
  id: "suite-1",
  slug: "agent-reasoning",
  maxScorePerTask: 10,
  tasks: [
    { id: "t1", prompt: "What is 2+2?", rubric: "Says 4." },
    { id: "t2", prompt: "Capital of France?", rubric: "Says Paris." },
  ],
};
const LOCAL = {
  suiteSlug: "agent-reasoning",
  provider: "OLLAMA" as const,
  model: "qwen2.5:7b",
  judge: { provider: "LMSTUDIO" as const, model: "judge-local" },
};

function result(partial: Record<string, unknown>) {
  return {
    finalContent: "answer", turns: [], totalInputTokens: 1, totalOutputTokens: 1,
    totalCostUsd: 0, totalToolCalls: 0, toolUseMode: "native", ...partial,
  };
}
const isJudge = (cfg: { aiConfigOverride?: { provider: string } }) => cfg.aiConfigOverride?.provider === "LMSTUDIO";

beforeEach(() => {
  vi.clearAllMocks();
  effort.supported = false;
  db.suite.mockResolvedValue(SUITE);
  db.create.mockResolvedValue({ id: "run-new" });
  db.findFirst.mockResolvedValue(null);
  db.findMany.mockResolvedValue([]);
  loop.mockImplementation(async (cfg: { aiConfigOverride?: { provider: string } }) =>
    isJudge(cfg)
      ? result({ finalContent: '{"score": 7, "notes": "ok"}', provider: "LMSTUDIO", model: "judge-local" })
      : result({ provider: "OLLAMA", model: "qwen2.5:7b" }),
  );
});

describe("executed profile writer", () => {
  it("records role, served provider/model and judge per task; the role is stated to the candidate", async () => {
    await runBenchSuite({ ...LOCAL, role: "researcher" });
    expect(loop.mock.calls[0][0].systemPrompt).toContain('"researcher" agent role');
    expect(loop.mock.calls[1][0].systemPrompt).not.toContain("researcher");
    const rows = db.create.mock.calls[0][0].data.scoresByTask;
    expect(rows).toEqual([
      expect.objectContaining({ taskId: "t1", provider: "OLLAMA", model: "qwen2.5:7b", role: "researcher", judgeProvider: "LMSTUDIO", judgeModel: "judge-local" }),
      expect.objectContaining({ taskId: "t2", provider: "OLLAMA", model: "qwen2.5:7b", role: "researcher", judgeProvider: "LMSTUDIO", judgeModel: "judge-local" }),
    ]);
    // No explicit effort: nothing sent, nothing recorded (provider default stays unknown).
    expect(loop.mock.calls[0][0]).not.toHaveProperty("reasoningEffort");
    expect(rows[0]).not.toHaveProperty("reasoningEffort");
  });

  it("keeps the judge's notes in a form the database takes, wherever they are cut", async () => {
    const said = "a\0".repeat(3) + "b".repeat(393) + "😀 and more";
    loop.mockImplementation(async (cfg: { aiConfigOverride?: { provider: string } }) => isJudge(cfg)
      ? result({ finalContent: JSON.stringify({ score: 7, notes: said }), provider: "LMSTUDIO", model: "judge-local" })
      : result({ provider: "OLLAMA", model: "qwen2.5:7b" }));
    await runBenchSuite(LOCAL);
    expect(db.create.mock.calls[0][0].data.scoresByTask[0].judgeNotes).toBe("aaa" + "b".repeat(393));
  });

  it("records no role when none was executed", async () => {
    await runBenchSuite(LOCAL);
    expect(loop.mock.calls[0][0].systemPrompt).not.toContain("agent role");
    expect(db.create.mock.calls[0][0].data.scoresByTask[0]).not.toHaveProperty("role");
  });

  it("sends a supported explicit effort to the candidate only and records it as executed", async () => {
    effort.supported = true;
    await runBenchSuite({ ...LOCAL, reasoningEffort: "medium" });
    expect(loop.mock.calls[0][0].reasoningEffort).toBe("medium");
    expect(loop.mock.calls[1][0]).not.toHaveProperty("reasoningEffort");
    expect(db.create.mock.calls[0][0].data.scoresByTask.map((t: any) => t.reasoningEffort)).toEqual(["medium", "medium"]);
  });

  it("refuses a platform key or a public host behind a local provider label", async () => {
    process.env.BENCH_OLLAMA_KEY = "synthetic-not-a-key";
    process.env.OLLAMA_API_KEY = "synthetic-not-a-key";
    try {
      await runBenchSuite(LOCAL);
      expect(loop.mock.calls[0][0].aiConfigOverride.apiKey).toBe("");
      loop.mockClear();
      for (const url of ["https://ollama.com/v1", "http://203.0.113.9:11434/v1", "http://evil.example/v1", "ftp://127.0.0.1/"]) {
        process.env.BENCH_OLLAMA_BASE_URL = url;
        await expect(runBenchSuite(LOCAL)).resolves.toMatchObject({ skipped: true, reason: expect.stringContaining("private network") });
      }
      expect(loop).not.toHaveBeenCalled();
      for (const url of ["http://127.0.0.1:11434/v1", "http://192.168.1.5:11434/v1", "http://[::1]:11434/v1", "http://localhost:1234/v1"]) {
        process.env.BENCH_OLLAMA_BASE_URL = url;
        await expect(runBenchSuite(LOCAL)).resolves.toMatchObject({ skipped: false });
      }
    } finally {
      delete process.env.BENCH_OLLAMA_KEY;
      delete process.env.OLLAMA_API_KEY;
      delete process.env.BENCH_OLLAMA_BASE_URL;
    }
  });

  it("a COST_CAP row records the served model, not only the requested one", async () => {
    loop.mockImplementation(async () => result({ model: "qwen2.5:7b-served", totalCostUsd: 1 }));
    await expect(runBenchSuite(LOCAL)).rejects.toBeInstanceOf(BenchCostCapError);
    expect(db.create.mock.calls[0][0].data).toMatchObject({ errorCode: "COST_CAP", model: "qwen2.5:7b-served" });
  });

  it("keeps an unreported served provider/model as null, never the requested value", async () => {
    loop.mockImplementation(async (cfg: { aiConfigOverride?: { provider: string } }) =>
      isJudge(cfg) ? result({ finalContent: '{"score": 7}' }) : result({}),
    );
    await runBenchSuite(LOCAL);
    expect(db.create.mock.calls[0][0].data.scoresByTask[0]).toMatchObject({
      provider: null, model: null, judgeProvider: null, judgeModel: null,
    });
  });
});

describe("evaluation cost cap", () => {
  it("stops at the call that passes the cap, writes FAILED COST_CAP with the spent cost", async () => {
    loop.mockImplementation(async (cfg: { aiConfigOverride?: { provider: string } }) =>
      isJudge(cfg)
        ? result({ finalContent: '{"score": 7}', totalCostUsd: 0.01 })
        : result({ totalCostUsd: 0.02 }),
    );
    await expect(runBenchSuite({ ...LOCAL, maxCostUsd: 0.05 })).rejects.toBeInstanceOf(BenchCostCapError);
    // task1 candidate .02 + judge .01, task2 candidate .02 → .05 (not over), judge .01 → .06 over.
    expect(loop).toHaveBeenCalledTimes(4);
    expect(db.create.mock.calls[0][0].data).toMatchObject({ status: "FAILED", errorCode: "COST_CAP" });
    expect(db.create.mock.calls[0][0].data.costUsd).toBeCloseTo(0.06, 9);
  });

  it("treats a missing or invalid reported cost as over the cap (no unknown spend is accepted)", async () => {
    loop.mockImplementation(async () => result({ totalCostUsd: undefined }));
    await expect(runBenchSuite(LOCAL)).rejects.toBeInstanceOf(BenchCostCapError);
    expect(loop).toHaveBeenCalledTimes(1);
    expect(db.create.mock.calls[0][0].data).toMatchObject({ status: "FAILED", errorCode: "COST_CAP", costUsd: 0 });
  });

  it("a zero cap admits only zero-cost calls", async () => {
    await expect(runBenchSuite({ ...LOCAL, maxCostUsd: 0 })).resolves.toMatchObject({ skipped: false });
    loop.mockImplementation(async () => result({ totalCostUsd: 0.0001 }));
    await expect(runBenchSuite({ ...LOCAL, maxCostUsd: 0 })).rejects.toBeInstanceOf(BenchCostCapError);
  });
});

describe("history comparison in the run result", () => {
  const prior = (id: string, score: number, judgeModel = "judge-local", role?: string) => ({
    id, provider: "OLLAMA", model: "qwen2.5:7b", scoreNormalised: score, costUsd: "0.0000", durationMs: 10,
    rubricHash: rubricHash(SUITE.tasks, SUITE.maxScorePerTask) as string | null,
    ranAt: new Date("2026-12-19T10:00:00Z"),
    scoresByTask: SUITE.tasks.map((t) => ({
      taskId: t.id, score: 5, provider: "OLLAMA", model: "qwen2.5:7b", judgeProvider: "LMSTUDIO", judgeModel,
      ...(role ? { role } : {}),
    })),
  });

  it("compares with the latest earlier run of the same profile and judge", async () => {
    db.findMany.mockResolvedValue([
      { ...prior("run-new", 0.7), ranAt: new Date() },
      prior("other-judge", 0.9, "judge-2"),
      prior("other-role", 0.9, "judge-local", "writer"),
      { ...prior("other-rubric", 0.9), rubricHash: "0".repeat(64) },
      { ...prior("unknown-rubric", 0.9), rubricHash: null },
      prior("run-old", 0.5),
    ]);
    const out = await runBenchSuite(LOCAL);
    expect(db.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { suiteId: "suite-1", provider: "OLLAMA", model: "qwen2.5:7b", status: "COMPLETED" },
    }));
    expect(out).toMatchObject({
      skipped: false,
      history: { previousRunId: "run-old", comparableRuns: 1, costDeltaUsd: 0 },
    });
    if (!out.skipped) expect(out.history?.scoreDelta).toBeCloseTo(0.7 - 0.5, 9);
  });

  it("returns null history when nothing comparable exists, and survives a history read failure", async () => {
    await expect(runBenchSuite(LOCAL)).resolves.toMatchObject({ history: null });
    db.findMany.mockRejectedValue(new Error("db down"));
    await expect(runBenchSuite(LOCAL)).resolves.toMatchObject({ skipped: false, runId: "run-new", history: null });
  });
});
