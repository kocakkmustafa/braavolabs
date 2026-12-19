/**
 * BRA-227 PR-4a — A5 end to end (real Postgres + the real queue, model scripted): a paid call approved by a human is run by the
 * EXECUTOR on resume with a budget share, and the replayed amount is part of the step cost and of the loop budget.
 *   - the budget share is loaded BEFORE the replay (so the replay has a share to spend from)
 *   - the replayed paid amount is added to the step cost and taken off the resumed loop's budget (double counting is the safe side)
 *   - the sequential executor marks the loop context `sequential: true`
 * Skips unless TEST_DATABASE_URL and TEST_REDIS_URL are set.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const order = vi.hoisted(() => [] as string[]);
const LIMITS = vi.hoisted(() => ({}) as Record<string, number>);
const loopMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => loopMock(...a) };
});
vi.mock("../../modules/approval/paid-spend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/approval/paid-spend")>();
  return {
    ...actual,
    PAID_CALLS_PER_MINUTE: LIMITS,
    loadSpendBudget: (...a: Parameters<typeof actual.loadSpendBudget>) => { order.push("loadSpendBudget"); return actual.loadSpendBudget(...a); },
  };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
const connectorTools = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("../../modules/marketplace/dynamic-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/marketplace/dynamic-tools")>();
  return { ...actual, listConnectorToolsForTenant: async () => connectorTools.list };
});

const dRedis = hasTestDb && TEST_REDIS_URL ? describe : describe.skip;
const viaRun = (tenantId: string) => ({ run: { tenantId } });

type Msg = { role: "user" | "assistant" | "tool" | "system"; content: string; toolCallId?: string; toolCalls?: Array<{ id: string; name: string; input: unknown }> };
type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
function getHandler(router: Router, method: string, path: string): Handler {
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find((l) => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 30_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const paidHandler = vi.fn();
const PAID_USD = 0.3;
const tool = {
  name: "paid_r",
  description: "paid tool (test)",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  meta: { requiresApproval: false, riskLevel: "medium" as const, moneyTouching: true, estimateCostUsd: () => PAID_USD },
  handler: (...a: unknown[]) => { order.push("handler"); return paidHandler(...a); },
};

// BRA-550: hook budget (vitest default 10 s) - the dynamic imports of the runner/queue/router modules and the worker drain run for much longer than that on a loaded machine
const HOOK_MS = 120_000;
dRedis("A5: the replayed paid call has a budget share, and its amount is in the step cost and the loop budget", () => {
  let db: PrismaClient;
  let seed: Seed;
  let userId: string;
  let decide: Handler;
  let enqueueRun: (id: string) => Promise<string>;
  let closeWorkers: () => Promise<void>;
  let getQueueJob: (id: string) => Promise<{ getState: () => Promise<string> } | undefined>;
  let ApprovalPauseInterrupt: typeof import("../../modules/agent/claude").ApprovalPauseInterrupt;
  let createPaidSpend: typeof import("../../modules/approval/paid-spend").createPaidSpend;
  let executeToolFn: typeof import("../../modules/agent/tool-executor").executeTool;
  let resumed: Array<{ budgetUsd: number; govContext: Record<string, unknown> }>;
  let first: Array<{ govContext: Record<string, unknown> }>;

  let releaseQueueLock: () => Promise<void>;
  beforeAll(async () => { releaseQueueLock = await acquireRealQueueLock(TEST_REDIS_URL!); }, 300_000);
  afterAll(async () => { await releaseQueueLock?.(); });
  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "pcore-r");
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: userId, role: "MEMBER" } });
    await db.agent.create({ data: { id: randomUUID(), companyId: seed.companyId, name: "Buyer", role: "buyer", systemPrompt: "sys", tools: ["paid_r"], autonomy: "AUTONOMOUS" } });
    await db.pipeline.update({ where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data: { steps: [{ name: "buy", agentRole: "buyer", order: 0 }] as never } });
    ({ ApprovalPauseInterrupt } = await import("../../modules/agent/claude"));
    ({ createPaidSpend } = await import("../../modules/approval/paid-spend"));
    ({ executeTool: executeToolFn } = await import("../../modules/agent/tool-executor"));
    const runner = await import("../../modules/pipeline/runner");
    ({ enqueueRun } = runner);
    const queueLib = await import("../../lib/queue");
    ({ closeWorkers } = queueLib);
    getQueueJob = (id) => queueLib.runQueue.getJob(id);
    const { approvalRouter } = await import("../../modules/approval/router");
    decide = getHandler(approvalRouter as Router, "post", "/:id/decide");
    runner.initPipelineRunner();
  }, HOOK_MS);
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  }, HOOK_MS);
  beforeEach(() => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    connectorTools.list = [tool];
    for (const k of Object.keys(LIMITS)) delete LIMITS[k];
    LIMITS.paid_r = 5;
    order.length = 0;
    resumed = [];
    first = [];
    paidHandler.mockReset();
    paidHandler.mockResolvedValue({ ok: true });
    loopMock.mockReset();
    loopMock.mockImplementation(async (params: { budgetUsd: number; userMessage: string; resumeMessages?: Msg[]; govContext: Record<string, unknown> }) => {
      if (params.resumeMessages) {
        resumed.push({ budgetUsd: params.budgetUsd, govContext: params.govContext });
        return { finalContent: "nothing more", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };
      }
      first.push({ govContext: params.govContext });
      const sb = params.govContext.spendBudget as { limitMicros: number | null; seedMicros: number };
      const spend = createPaidSpend({ limitMicros: sb.limitMicros, seedMicros: sb.seedMicros, loopLlmMicros: () => 0, onCharge: () => {} });
      const res = await executeToolFn("paid_r", { q: "a" }, { ...(params.govContext as never), spend, extraTools: new Map([[tool.name, tool as never]]) });
      const messages: Msg[] = [
        { role: "user", content: params.userMessage },
        { role: "assistant", content: "calling paid_r", toolCalls: [{ id: "c1", name: "paid_r", input: { q: "a" } }] },
        { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: approvalPauseText(res.approvalId) }) },
      ];
      await db.runStep.update({ where: { id: params.govContext.runStepId as string, ...viaRun(seed.tenantId) }, data: { transcript: { messages } as never } });
      const turns = [{ content: "calling paid_r", inputTokens: 1, outputTokens: 1, costUsd: 0.02, stopReason: "tool_calls", toolCalls: [{ id: "c1", name: "paid_r", input: { q: "a" }, output: null, durationMs: 1, error: approvalPauseText(res.approvalId) }] }];
      throw new ApprovalPauseInterrupt(params.govContext.runId as string, [res.approvalId as string], 0.02, turns);
    });
  });
  afterEach(() => { delete process.env.EXACT_ACTION_APPROVAL; });

  async function decideNow(approvalId: string, decision: "APPROVED" | "REJECTED") {
    const { runWithTenant } = await import("../../lib/tenant-context");
    const res = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
    await runWithTenant(seed.tenantId, async () => {
      await decide({ params: { id: approvalId }, body: { decision }, query: {}, auth: { tenantId: seed.tenantId, userId, role: "ADMIN" } }, res, () => undefined);
    });
  }

  it.each([1, 0.32])("BRA-358: $%s budget, approve → the executor runs the paid call ONCE on resume (share loaded before the replay); step cost = paused leg + replayed estimate; the resumed loop's budget is reduced by the same amount; both loops carry `sequential: true`", async (budgetUsd) => {
    const runId = await seedRun(db, seed, "PENDING");
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd, input: { task: "buy" } } });
    const { runWithTenant } = await import("../../lib/tenant-context");
    const jobId = await runWithTenant(seed.tenantId, () => enqueueRun(runId));
    const approval = await waitFor(async () => db.approval.findFirst({ where: { runId, tenantId: seed.tenantId, status: "PENDING", type: "SPEND" } }), "PENDING approval");
    await waitFor(async () => (await (await getQueueJob(jobId))?.getState()) === "completed", "original queue job finished (parked)");
    expect(paidHandler).not.toHaveBeenCalled();

    await decideNow(approval.id, "APPROVED");
    const exhausted = budgetUsd === 0.32;
    await waitFor(async () => (await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status === (exhausted ? "FAILED" : "COMPLETED"), "run settled after approve");
    expect(paidHandler).toHaveBeenCalledTimes(1);
    expect(order.lastIndexOf("loadSpendBudget")).toBeLessThan(order.indexOf("handler")); // the share is loaded for the resumed leg BEFORE the replay
    expect((first[0].govContext as { sequential?: unknown }).sequential).toBe(true);
    if (exhausted) {
      expect(resumed).toHaveLength(0);
    } else {
      expect((resumed[0].govContext as { sequential?: unknown }).sequential).toBe(true);
      expect(resumed[0].budgetUsd).toBeCloseTo(1 - 0.02 - PAID_USD, 6);
    }
    const step = await db.runStep.findFirstOrThrow({ where: { runId, stepIndex: 0, run: { tenantId: seed.tenantId } } });
    expect(Number(step.costUsd)).toBeCloseTo(0.02 + PAID_USD, 6);
    expect((await db.approval.findUniqueOrThrow({ where: { id: approval.id, tenantId: seed.tenantId } })).metadata).toMatchObject({ execution: { state: "RAN" } });
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: runId, action: "tool.spend" } })).toBe(1);
  });
});
