/**
 * GOZ-10 (BRA-395) real PostgreSQL: the executed profile written by a local
 * bench run is stored inside scores_by_task, read back, and compared with the
 * previous run of the same profile and judge — as the schema owner and as the
 * restricted runtime role `aicos_app` (TEST_RUNTIME_DATABASE_URL). The model
 * loop is mocked: no provider call, no spend. Synthetic suite, removed after.
 */
import { randomUUID } from "node:crypto";
import { afterAll, expect, it, vi } from "vitest";
import { bindEnvToTestDb, hasTestDb, makeClient } from "../../../__tests__/db/db-harness";

const loop = vi.hoisted(() => vi.fn());
vi.mock("../../agent/claude", () => ({ runAgentLoop: (...a: unknown[]) => loop(...a) }));
bindEnvToTestDb();

const slug = "goz10-" + randomUUID();
const cleanup: Array<() => Promise<unknown>> = [];
afterAll(async () => {
  for (const f of cleanup.reverse()) await f().catch(() => undefined);
});

it.skipIf(!hasTestDb)("writes the executed profile, refuses cloud routes and compares with history", async () => {
  const owner = makeClient();
  cleanup.push(() => owner.$disconnect());
  const suite = await owner.benchSuite.create({
    data: {
      slug, name: "GOZ-10 synthetic", description: "synthetic", maxScorePerTask: 10, isPublic: true,
      tasks: [{ id: "t1", prompt: "p1", rubric: "r1" }, { id: "t2", prompt: "p2", rubric: "r2" }] as any,
    },
  });
  cleanup.push(() => owner.benchSuite.delete({ where: { id: suite.id } }));

  // Production reaches these through the router's systemScope (bench is tenant-less).
  const { runWithoutTenant } = await import("../../../lib/tenant-context");
  const svc = await import("../bench.service");
  const runBenchSuite = (o: Parameters<typeof svc.runBenchSuite>[0]) => runWithoutTenant("test:goz10-bench", () => svc.runBenchSuite(o));
  const { prisma } = await import("../../../lib/db");
  cleanup.push(() => prisma.$disconnect());
  const hist = await import("../bench-history");
  const { historySeries } = hist;
  const loadHistory = (...a: Parameters<typeof hist.loadHistory>) => runWithoutTenant("test:goz10-history", () => hist.loadHistory(...a));

  let score = 6;
  loop.mockImplementation(async (cfg: { aiConfigOverride?: { provider: string } }) => ({
    finalContent: cfg.aiConfigOverride?.provider === "LMSTUDIO" ? JSON.stringify({ score, notes: "synthetic" }) : "answer",
    turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0, toolUseMode: "native",
    provider: cfg.aiConfigOverride?.provider, model: cfg.aiConfigOverride?.provider === "LMSTUDIO" ? "judge-local" : "local-m",
  }));
  const opts = { suiteSlug: slug, provider: "OLLAMA" as const, model: "local-m", role: "researcher",
    judge: { provider: "LMSTUDIO" as const, model: "judge-local" } };

  const first = await runBenchSuite(opts);
  expect(first).toMatchObject({ skipped: false, history: null });
  score = 8;
  const second = await runBenchSuite(opts);
  if (first.skipped || second.skipped) throw new Error("unexpected skip");
  expect(second.history).toMatchObject({ previousRunId: first.runId, comparableRuns: 1, costDeltaUsd: 0 });
  expect(second.history!.scoreDelta).toBeCloseTo(0.2, 9);

  // Another role is a different profile: no comparison with the researcher runs.
  const writer = await runBenchSuite({ ...opts, role: "writer" });
  if (writer.skipped) throw new Error("unexpected skip");
  expect(writer.history).toBeNull();

  // Spending policy: a cloud candidate leaves only a SKIPPED audit row, no call.
  const calls = loop.mock.calls.length;
  await expect(runBenchSuite({ suiteSlug: slug, provider: "GROQ", model: "cloud-m" })).resolves.toMatchObject({ skipped: true });
  expect(loop.mock.calls.length).toBe(calls);

  const stored = await owner.benchRun.findUniqueOrThrow({ where: { id: second.runId } });
  expect(stored.scoresByTask).toEqual([
    expect.objectContaining({ taskId: "t1", score: 8, provider: "OLLAMA", model: "local-m", role: "researcher", judgeProvider: "LMSTUDIO", judgeModel: "judge-local" }),
    expect.objectContaining({ taskId: "t2", score: 8, provider: "OLLAMA", model: "local-m", role: "researcher", judgeProvider: "LMSTUDIO", judgeModel: "judge-local" }),
  ]);
  const skippedRow = await owner.benchRun.findFirstOrThrow({ where: { suiteId: suite.id, provider: "GROQ" } });
  expect(skippedRow).toMatchObject({ status: "SKIPPED", errorCode: "PLATFORM_SPEND_OFF" });

  const series = historySeries(await loadHistory(suite.id, "OLLAMA", "local-m"), 10);
  expect(series.map((r) => [r.id, r.role, r.judge, r.previous?.runId ?? null])).toEqual([
    [writer.runId, "writer", "LMSTUDIO/judge-local", null],
    [second.runId, "researcher", "LMSTUDIO/judge-local", first.runId],
    [first.runId, "researcher", "LMSTUDIO/judge-local", null],
  ]);
});
