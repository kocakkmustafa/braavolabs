/**
 * BRA-227 (#374 Codex executor.ts:584): with EXACT_ACTION_APPROVAL on, the park branch now WRITES the paused leg's calls to
 * tool_calls (the durable "every call is logged" record). The per-minute execution rate limit counts tool_calls rows, so an
 * approval-pending request must NOT count: otherwise the approved re-call, made within a minute, hits the limit AFTER the
 * single-use grant was spent and the action never runs. The rows stay (history); only the execution counter skips them.
 * Real Postgres (skips unless TEST_DATABASE_URL is set); the tool is a spy.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const d = hasTestDb ? describe : describe.skip;
const handler = vi.fn();
const limitedTool = (name: string, rateLimit: number) => ({
  name,
  description: "rate limited tool (test)",
  inputSchema: { type: "object", properties: {} },
  meta: { riskLevel: "low" as const, rateLimit },
  handler: (...a: unknown[]) => handler(name, ...a),
});

d("rate limit: approval-pending records do not count as executions", () => {
  let db: PrismaClient;
  let seed: Seed;
  let agentId: string;
  let stepId: string;
  let executeToolFn: typeof import("../../modules/agent/tool-executor").executeTool;

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "ratepause");
    agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "A", role: "a", systemPrompt: "s", tools: [], autonomy: "AUTONOMOUS" } });
    const runId = await seedRun(db, seed, "RUNNING");
    stepId = (await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "s", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() } })).id;
    ({ executeTool: executeToolFn } = await import("../../modules/agent/tool-executor"));
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });
  beforeEach(() => { handler.mockReset(); handler.mockResolvedValue({ ok: true }); process.env.EXACT_ACTION_APPROVAL = "true"; });
  afterEach(() => { delete process.env.EXACT_ACTION_APPROVAL; });

  const runId = async () => (await db.runStep.findUniqueOrThrow({ where: { id: stepId }, select: { runId: true } })).runId;
  const call = async (tool: ReturnType<typeof limitedTool>) => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    return runWithTenant(seed.tenantId, async () =>
      executeToolFn(tool.name, {}, {
        runId: await runId(), runStepId: stepId, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "AUTONOMOUS",
        extraTools: new Map([[tool.name, tool as never]]),
      } as never));
  };
  const record = (toolName: string, n: number, error: string | null, status: "COMPLETED" | "FAILED") =>
    db.toolCall.createMany({ data: Array.from({ length: n }, () => ({ runStepId: stepId, toolName, input: {} as never, output: {} as never, status, durationMs: 1, error })) });

  it("three approval-pending records of a limit-2 tool do NOT block the call", async () => {
    const tool = limitedTool("rl_paused", 2);
    await record(tool.name, 3, approvalPauseText("ap-x"), "FAILED");
    const res = await call(tool);
    expect(res.status).toBe("COMPLETED");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  // md.21 (the live path stays byte-identical): with the flag OFF (production) the filter does not exist — the paused rows the
  // live loop already writes keep counting exactly as before.
  it("GOLDEN, EXACT_ACTION_APPROVAL off: pause-text rows still count toward the limit (old counting 1:1)", async () => {
    delete process.env.EXACT_ACTION_APPROVAL;
    const tool = limitedTool("rl_flag_off", 2);
    await record(tool.name, 2, approvalPauseText("ap-z"), "FAILED");
    const res = await call(tool);
    expect(res.status).toBe("FAILED");
    expect(res.error).toMatch(/Rate limit exceeded: 2\/2/);
    expect(handler).not.toHaveBeenCalled();
  });

  it("real executions still count: two completed calls of a limit-2 tool block the third (rows with a NULL error included)", async () => {
    const tool = limitedTool("rl_real", 2);
    await record(tool.name, 2, null, "COMPLETED");
    const res = await call(tool);
    expect(res.status).toBe("FAILED");
    expect(res.error).toMatch(/Rate limit exceeded: 2\/2/);
    expect(handler).not.toHaveBeenCalled();
  });

  it("a failed real execution still counts; only the pause text is skipped (1 paused + 1 real + 1 failed real of limit 2 -> blocked at 2)", async () => {
    const tool = limitedTool("rl_mixed", 2);
    await record(tool.name, 1, approvalPauseText("ap-y"), "FAILED");
    await record(tool.name, 1, null, "COMPLETED");
    await record(tool.name, 1, "boom", "FAILED");
    const res = await call(tool);
    expect(res.status).toBe("FAILED");
    expect(res.error).toMatch(/Rate limit exceeded: 2\/2/); // the paused record is not in the 2
  });
});
