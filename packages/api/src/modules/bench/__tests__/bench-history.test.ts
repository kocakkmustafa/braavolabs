/**
 * GOZ-10 (BRA-395): history comparison per recorded profile and judge — pure
 * functions plus the public GET /bench/:slug/history and the POST /run body.
 * Mocked prisma/redis, synthetic data only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

const m = vi.hoisted(() => ({ suite: vi.fn(), runs: vi.fn(), run: vi.fn() }));
vi.mock("../../../config/env", () => ({ env: { JWT_SECRET: "bench-history-synthetic-jwt-secret-at-least-32-chars", AUTH_COOKIE_MODE: false, OFFLINE_MODE: false, NODE_ENV: "test" } }));
vi.mock("../../../lib/db", () => ({
  prisma: { benchSuite: { findUnique: m.suite, findMany: vi.fn() }, benchRun: { findMany: m.runs }, user: { findUnique: vi.fn(), findFirst: vi.fn() } },
}));
vi.mock("../../../lib/redis", () => ({ redis: { incr: vi.fn(), expire: vi.fn() } }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../bench.service", () => ({ runBenchSuite: m.run }));

import { compareRuns, comparableKey, historySeries, type BenchHistoryRun } from "../bench-history";
import { recordedJudge } from "../bench-profile";
import { benchRouter } from "../bench.router";
import { errorHandler } from "../../../middleware/error";

const task = (taskId: string, extra: Record<string, unknown> = {}) => ({
  taskId, score: 5, provider: "OLLAMA", model: "m", judgeProvider: "LMSTUDIO", judgeModel: "j", ...extra,
});
const run = (id: string, score: number, tasks: unknown[], extra: Partial<BenchHistoryRun> = {}): BenchHistoryRun => ({
  id, provider: "OLLAMA", model: "m", scoresByTask: tasks, scoreNormalised: score, costUsd: "0.0100", durationMs: 100,
  ranAt: new Date("2026-12-20T10:00:00Z"), ...extra,
});

describe("recordedJudge", () => {
  it("is the unanimous judge, else null (older rows without a judge stay unattributed)", () => {
    expect(recordedJudge([task("a"), task("b")])).toBe(JSON.stringify(["LMSTUDIO", "j"]));
    expect(recordedJudge([task("a"), task("b", { judgeModel: "k" })])).toBeNull();
    expect(recordedJudge([{ taskId: "a", score: 1 }])).toBeNull();
    expect(recordedJudge([])).toBeNull();
    expect(recordedJudge("nope")).toBeNull();
  });
});

describe("compareRuns", () => {
  const now = run("now", 0.8, [task("a"), task("b")], { costUsd: 0.03, durationMs: 150, ranAt: new Date("2026-12-20T12:00:00Z") });
  it("picks the latest earlier run with the same profile and judge and computes deltas", () => {
    const out = compareRuns(now, [now, run("p1", 0.6, [task("a"), task("b")]), run("p2", 0.4, [task("a"), task("b")])], 10);
    expect(out).toMatchObject({ previousRunId: "p1", comparableRuns: 2, durationDeltaMs: 50, previousRanAt: "2026-12-20T10:00:00.000Z" });
    expect(out!.scoreDelta).toBeCloseTo(0.2, 9);
    expect(out!.costDeltaUsd).toBeCloseTo(0.02, 9);
  });
  it("never matches a different role, effort, judge, or a row with unknown dimensions", () => {
    const history = [
      run("role", 0.1, [task("a", { role: "writer" }), task("b", { role: "writer" })]),
      run("effort", 0.1, [task("a", { reasoningEffort: "low" }), task("b", { reasoningEffort: "low" })]),
      run("judge", 0.1, [task("a", { judgeModel: "k" }), task("b", { judgeModel: "k" })]),
      run("legacy", 0.1, [{ taskId: "a", score: 5 }, { taskId: "b", score: 5 }]),
      run("mixed", 0.1, [task("a", { role: "writer" }), task("b")]),
    ];
    expect(compareRuns(now, history, 10)).toBeNull();
  });
  it("never compares across a changed task set or with a later run", () => {
    expect(compareRuns(now, [run("fewer", 0.1, [task("a")])], 10)).toBeNull();
    expect(compareRuns(now, [run("later", 0.1, [task("a"), task("b")], { ranAt: new Date("2026-12-21T10:00:00Z") })], 10)).toBeNull();
    expect(compareRuns(now, [run("same-time", 0.1, [task("a"), task("b")], { ranAt: now.ranAt })], 10)).toBeNull();
  });
  it("a run without a recorded judge has no comparison", () => {
    const legacy = run("legacy", 0.5, [{ taskId: "a", score: 5 }]);
    expect(comparableKey(legacy, 10)).toBeNull();
    expect(compareRuns(legacy, [run("x", 0.5, [{ taskId: "a", score: 5 }])], 10)).toBeNull();
  });
  it("an unusable cost gives a null cost delta, never a guess", () => {
    const out = compareRuns(now, [run("p", 0.6, [task("a"), task("b")], { costUsd: "n/a" })], 10);
    expect(out?.costDeltaUsd).toBeNull();
  });
});

describe("historySeries", () => {
  it("lists each run with its recorded profile, judge and previous-run delta", () => {
    const rows = historySeries([
      run("r3", 0.9, [task("a", { role: "researcher" }), task("b", { role: "researcher" })]),
      run("r2", 0.7, [task("a"), task("b")]),
      run("r1", 0.5, [task("a", { role: "researcher" }), task("b", { role: "researcher" })]),
    ], 10);
    expect(rows.map((r) => [r.id, r.role, r.reasoningEffort, r.judge, r.previous?.runId ?? null])).toEqual([
      ["r3", "researcher", null, "LMSTUDIO/j", "r1"],
      ["r2", null, null, "LMSTUDIO/j", null],
      ["r1", "researcher", null, "LMSTUDIO/j", null],
    ]);
    expect(rows[0].previous!.scoreDelta).toBeCloseTo(0.4, 9);
    expect(JSON.stringify(rows)).not.toContain("judgeNotes");
  });
});

describe("HTTP", () => {
  let server: http.Server;
  let base: string;
  const TOKEN = "bench-history-synthetic-worker-token";
  beforeAll(async () => {
    process.env.BENCH_WORKER_TOKEN = TOKEN;
    const app = express();
    app.use(express.json());
    app.use("/api/v1/bench", benchRouter);
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/bench`;
  });
  afterAll(() => {
    delete process.env.BENCH_WORKER_TOKEN;
    return new Promise<void>((r) => (server?.listening ? server.close(() => r()) : r()));
  });
  beforeEach(() => {
    vi.clearAllMocks();
    m.suite.mockImplementation(async ({ where }: any) =>
      where.slug === "pub" ? { id: "s1", slug: "pub", isPublic: true, maxScorePerTask: 10 }
        : where.slug === "priv" ? { id: "s2", slug: "priv", isPublic: false, maxScorePerTask: 10 } : null);
    m.runs.mockResolvedValue([run("r2", 0.7, [task("a"), task("b")]), run("r1", 0.5, [task("a"), task("b")])]);
    m.run.mockResolvedValue({ skipped: false, runId: "r", score: 0.5, cost: 0, history: null });
  });

  it("GET /:slug/history is public and reads completed runs of one provider and model", async () => {
    const res = await fetch(`${base}/pub/history?provider=OLLAMA&model=m`);
    expect(res.status).toBe(200);
    const body = await res.json() as { suite: string; runs: Array<{ id: string; previous: { runId: string } | null }> };
    expect(body.suite).toBe("pub");
    expect(body.runs.map((r) => [r.id, r.previous?.runId ?? null])).toEqual([["r2", "r1"], ["r1", null]]);
    expect(m.runs).toHaveBeenCalledWith(expect.objectContaining({
      where: { suiteId: "s1", provider: "OLLAMA", model: "m", status: "COMPLETED" }, take: 200,
    }));
  });
  it("GET /:slug/history refuses bad queries (400) and private or unknown suites (404)", async () => {
    expect((await fetch(`${base}/pub/history?provider=NOPE&model=m`)).status).toBe(400);
    expect((await fetch(`${base}/pub/history?provider=OLLAMA`)).status).toBe(400);
    expect((await fetch(`${base}/pub/history?provider=OLLAMA&model=m&x=1`)).status).toBe(400);
    expect((await fetch(`${base}/priv/history?provider=OLLAMA&model=m`)).status).toBe(404);
    expect((await fetch(`${base}/none/history?provider=OLLAMA&model=m`)).status).toBe(404);
    expect(m.runs).not.toHaveBeenCalled();
  });
  it("POST /run passes role, effort, judge and cost cap to the runner", async () => {
    const body = { suiteSlug: "pub", provider: "OLLAMA", model: "m", role: "researcher", reasoningEffort: "low",
      judge: { provider: "LMSTUDIO", model: "j" }, maxCostUsd: 0.1 };
    const res = await fetch(`${base}/run`, { method: "POST", headers: { "Content-Type": "application/json", "X-Bench-Worker-Token": TOKEN }, body: JSON.stringify(body) });
    expect(res.status).toBe(200);
    expect(m.run).toHaveBeenCalledWith(body);
  });
  it.each([
    { role: "Bad Role" },
    { reasoningEffort: "max" },
    { maxCostUsd: 5 },
    { maxCostUsd: -1 },
    { judge: { provider: "OLLAMA" } },
    { judge: { provider: "OLLAMA", model: "j", apiKey: "x" } },
  ])("POST /run rejects an invalid profile or cap field %o", async (extra) => {
    const res = await fetch(`${base}/run`, { method: "POST", headers: { "Content-Type": "application/json", "X-Bench-Worker-Token": TOKEN },
      body: JSON.stringify({ suiteSlug: "pub", provider: "OLLAMA", model: "m", ...extra }) });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(m.run).not.toHaveBeenCalled();
  });
});
