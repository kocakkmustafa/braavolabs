/**
 * GOZ-10 (BRA-395): the rubric fingerprint in the history key and the true
 * skip reason in the accuracy record. Synthetic data, no provider, no database.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/db", () => ({ prisma: {} }));
vi.mock("../bench.service", () => ({ runBenchSuite: vi.fn() }));
vi.mock("../../../services/multi-model", () => ({ MAX_CANDIDATES: 3 }));

import { runAccuracyBench } from "../bench-accuracy";
import { compareRuns, historySeries, type BenchHistoryRun } from "../bench-history";
import { parseVerdict, rubricHash } from "../bench-rubric";
import { BENCH_ERROR_CODE } from "../bench-run-status";
import { BUILTIN_SUITES } from "../suites";

const tasks = [{ id: "a", prompt: "p1", rubric: "r1" }, { id: "b", prompt: "p2", rubric: "r2" }];

describe("rubricHash", () => {
  const base = rubricHash(tasks, 10);
  it("fits the column's check and is stable, also for another task order", () => {
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(rubricHash([...tasks].reverse(), 10)).toBe(base);
    for (const s of BUILTIN_SUITES) expect(rubricHash(s.tasks, s.maxScorePerTask)).toMatch(/^[0-9a-f]{64}$/);
  });
  it("changes with a question, a rubric, a task or the maximum", () => {
    const others = [
      rubricHash([{ ...tasks[0], prompt: "other" }, tasks[1]], 10), rubricHash([{ ...tasks[0], rubric: "other" }, tasks[1]], 10),
      rubricHash([tasks[0]], 10), rubricHash(tasks, 5),
    ];
    expect(new Set([base, ...others]).size).toBe(5);
  });
  it("is null for unreadable stored tasks", () => {
    for (const bad of [null, "x", [], [{ id: "a" }], [null]]) expect(rubricHash(bad, 10)).toBeNull();
  });
});

describe("history compares only runs with the same rubric", () => {
  const run = (id: string, rubric: string | null | undefined, hour: number): BenchHistoryRun => ({
    id, provider: "OLLAMA", model: "m", scoreNormalised: 0.5, costUsd: 0, durationMs: 1, ranAt: new Date(Date.UTC(2026, 11, 20, hour)),
    scoresByTask: [{ taskId: "a", score: 5, provider: "OLLAMA", model: "m", judgeProvider: "LMSTUDIO", judgeModel: "j" }],
    ...(rubric === undefined ? {} : { rubricHash: rubric }),
  });
  it("skips a run with another or an unknown rubric", () => {
    const now = run("now", "h1", 12);
    expect(compareRuns(now, [run("x", "h2", 11), run("y", null, 10)], 10)).toBeNull();
    expect(compareRuns(now, [run("x", "h2", 11), run("same", "h1", 9)], 10)).toMatchObject({ previousRunId: "same", comparableRuns: 1 });
  });
  it("still compares older rows without a fingerprint with each other", () => {
    expect(historySeries([run("n2", null, 12), run("n1", undefined, 11)], 10)[0].previous?.runId).toBe("n1");
  });
});

describe("accuracy record names the real skip reason", () => {
  const skipped = async (errorCode?: (typeof BENCH_ERROR_CODE)[keyof typeof BENCH_ERROR_CODE]) =>
    (await runAccuracyBench({ suiteSlug: "s", candidates: [{ provider: "GROQ", model: "m" }],
      runner: async () => ({ skipped: true, provider: "GROQ", model: "m", reason: "set BENCH_GROQ_KEY", ...(errorCode ? { errorCode } : {}) }) })).records[0];
  it.each([
    [BENCH_ERROR_CODE.PLATFORM_SPEND_OFF, "refused: paid runs on platform keys are off"],
    [BENCH_ERROR_CODE.UNSUPPORTED_EFFORT, "reasoning effort not supported for this model"],
    [BENCH_ERROR_CODE.NO_JUDGE_KEY, "judge provider not configured"],
    [BENCH_ERROR_CODE.NO_CANDIDATE_KEY, "provider not configured"],
  ])("%s", async (code, text) => {
    expect(await skipped(code)).toMatchObject({ status: "skipped", error: text, costUsd: 0 });
  });
});

describe("parseVerdict", () => {
  it("reads plain and wrapped JSON, else null", () => {
    expect(parseVerdict(' {"score":7,"notes":"n"} ')).toEqual({ score: 7, notes: "n" });
    expect(parseVerdict('Here: {"score":7} ok')).toEqual({ score: 7 });
    expect(parseVerdict("no verdict")).toBeNull();
    expect(parseVerdict("{broken}")).toBeNull();
  });
});
