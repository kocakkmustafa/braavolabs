/**
 * BRA-291: every tool call must be recorded ONCE in tool_calls. The governed loop executes through executeTool (which writes the
 * row when it runs the tool) AND the pipeline executor then writes every call of the loop result again (logToolCalls): an
 * executed call ended up with two rows, doubling the tool_calls usage meter and the per-minute rate-limit count.
 * Real Postgres (skips unless TEST_DATABASE_URL is set); the model loop is scripted but calls the REAL executeTool.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const loopMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => loopMock(...a) };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

const d = hasTestDb ? describe : describe.skip;
const handler = vi.fn();
const probe = (name: string) => ({
  name,
  description: "probe tool (test)",
  inputSchema: { type: "object", properties: {} },
  meta: { riskLevel: "low" as const },
  handler: (...a: unknown[]) => handler(name, ...a),
});

d("BRA-291: an executed tool call is written to tool_calls once", () => {
  let db: PrismaClient;
  let seed: Seed;
  let executeStep: typeof import("../../modules/pipeline/executor").executeStep;
  let executeToolFn: typeof import("../../modules/agent/tool-executor").executeTool;
  const STEP = { name: "work", agentRole: "worker", order: 0 };

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "logonce");
    await db.agent.create({ data: { id: randomUUID(), companyId: seed.companyId, name: "W", role: "worker", systemPrompt: "s", tools: [], autonomy: "AUTONOMOUS" } });
    ({ executeStep } = await import("../../modules/pipeline/executor"));
    ({ executeTool: executeToolFn } = await import("../../modules/agent/tool-executor"));
    (await import("../../modules/agent/registry")).registerTool(probe("log_once_probe") as never);
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });
  beforeEach(() => { loopMock.mockReset(); handler.mockReset(); handler.mockResolvedValue({ ok: true }); });

  it("one governed call through the loop -> exactly ONE tool_calls row", async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    loopMock.mockImplementation(async (p: { govContext: Record<string, unknown> }) => {
      const res = await executeToolFn("log_once_probe", { q: 1 }, p.govContext as never);
      return {
        finalContent: "done",
        turns: [{ content: "calling", inputTokens: 1, outputTokens: 1, costUsd: 0.01, stopReason: "tool_calls", toolCalls: [{ id: "c1", name: "log_once_probe", input: { q: 1 }, output: res.output, durationMs: res.durationMs, ...(res.toolCallId ? { toolCallId: res.toolCallId } : {}) }] }],
        totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.01, totalToolCalls: 1,
      };
    });
    const { runWithTenant } = await import("../../lib/tenant-context");
    const r = await runWithTenant(seed.tenantId, () => executeStep(runId, STEP, 0, {}));
    expect(r.status).toBe("COMPLETED");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await db.toolCall.count({ where: { runStepId: r.stepId } })).toBe(1);
    expect(r.toolCallIds).toHaveLength(1);
  });

  /** Scripted loop turn: runs `calls` through the real executeTool; `unexecuted` calls never reach it (refused before the executor). */
  const scriptLoop = (calls: Array<{ name: string; input?: unknown }>, unexecuted: Array<{ name: string; error: string }> = []) =>
    loopMock.mockImplementation(async (p: { govContext: Record<string, unknown> }) => {
      const out: Array<Record<string, unknown>> = [];
      let n = 0;
      for (const c of calls) {
        const res = await executeToolFn(c.name, c.input ?? {}, p.govContext as never);
        out.push({ id: `c${n++}`, name: c.name, input: c.input ?? {}, output: res.output, durationMs: res.durationMs, ...(res.error ? { error: res.error } : {}), ...(res.toolCallId ? { toolCallId: res.toolCallId } : {}) });
      }
      for (const u of unexecuted) out.push({ id: `c${n++}`, name: u.name, input: {}, output: null, durationMs: 0, error: u.error });
      return { finalContent: "done", turns: [{ content: "calling", inputTokens: 1, outputTokens: 1, costUsd: 0.01, stopReason: "tool_calls", toolCalls: out }], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.01, totalToolCalls: out.length };
    });
  const run = async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    const { runWithTenant } = await import("../../lib/tenant-context");
    return runWithTenant(seed.tenantId, () => executeStep(runId, STEP, 0, {}));
  };

  it("mixed step: an executed call (row written by the executor) + a call refused before the executor (row written by logToolCalls) -> exactly TWO rows, TWO ids", async () => {
    scriptLoop([{ name: "log_once_probe" }], [{ name: "not_allowed_tool", error: "Tool not in this agent's allowed list" }]);
    const r = await run();
    const rows = await db.toolCall.findMany({ where: { runStepId: r.stepId }, orderBy: { toolName: "asc" } });
    expect(rows.map((x) => x.toolName)).toEqual(["log_once_probe", "not_allowed_tool"]);
    expect(rows.find((x) => x.toolName === "not_allowed_tool")!.status).toBe("FAILED");
    expect(r.toolCallIds).toHaveLength(2);
    expect(new Set(r.toolCallIds)).toEqual(new Set(rows.map((x) => x.id)));
  });

  it("a FAILED execution (the handler throws) -> exactly ONE FAILED row carrying the error", async () => {
    handler.mockRejectedValue(new Error("boom"));
    scriptLoop([{ name: "log_once_probe" }]);
    const r = await run();
    const rows = await db.toolCall.findMany({ where: { runStepId: r.stepId } });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("FAILED");
    expect(rows[0].error).toMatch(/boom/);
    expect(r.toolCallIds).toEqual([rows[0].id]);
  });

  it("a call the executor refuses without running (unknown tool) -> still exactly ONE row, one id", async () => {
    scriptLoop([{ name: "no_such_tool_registered" }]);
    const r = await run();
    expect(await db.toolCall.count({ where: { runStepId: r.stepId } })).toBe(1);
    expect(r.toolCallIds).toHaveLength(1);
  });
});
