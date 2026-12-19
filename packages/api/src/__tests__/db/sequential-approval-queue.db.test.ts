/**
 * BRA-227 PR-0b — the sequential approval fate END TO END: real Postgres + real BullMQ/Redis worker + the real runner,
 * executor, tool gate and decide handler. ONLY the model is replaced (a scripted agent loop that calls the REAL
 * `executeTool`), and the paid tool is a spy. The flags-OFF test is the PINNED live behaviour (unchanged by PR-1);
 * the EXACT_ACTION_APPROVAL ON tests are BRA-227 PR-1 (milestone M: the step waits, resumes on its own row, the model
 * repeats the call, the approved call runs once).
 * Skips unless TEST_DATABASE_URL and TEST_REDIS_URL are set (a throwaway Redis, never a real environment).
 *
 * Live flag values: JOB_STATE_DUAL_WRITE, EXACT_ACTION_APPROVAL, STEP_APPROVAL_GATE unset = OFF (`=== "true"` readers:
 * run/transition.ts:56-57, approval/exact-action.ts:26-27, pipeline/step-approval.ts:35-36). The live mode (all OFF)
 * is the first block.
 *
 * Observed chain for a sequential step whose tool call needs approval (all flags OFF):
 *   gate opens a PENDING SPEND approval, run -> WAITING_APPROVAL, tool returns PENDING_APPROVAL, the loop turns that into
 *   an error text and the step ENDS -> executeStep writes the step COMPLETED -> runner exits on WAITING_APPROVAL ->
 *   decide(APPROVED) re-enqueues the run -> the worker skips the COMPLETED step -> the approved call NEVER runs.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { ApprovalPauseInterrupt } from "../../modules/agent/claude";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const loopMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => loopMock(...a) };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

const d = hasTestDb && TEST_REDIS_URL ? describe : describe.skip;

// Codex P1 (repo rule: every Prisma where is tenant-scoped): models with a tenantId column filter on it, the others traverse to it.
const viaRun = (tenantId: string) => ({ run: { tenantId } });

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

// BRA-550: hook budget (vitest default 10 s) - the dynamic imports of the runner/queue/router modules and the worker drain run for much longer than that on a loaded machine
const HOOK_MS = 120_000;
d("sequential approval fate, real Postgres + real queue (BRA-227 PR-0b, characterisation)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let userId: string;
  let decide: Handler;
  let enqueueRun: (id: string) => Promise<string>;
  let closeWorkers: () => Promise<void>;
  let getQueueJob: (id: string) => Promise<{ getState: () => Promise<string> } | undefined>;
  const paidHandler = vi.fn().mockResolvedValue({ ok: true });
  const paidTool = {
    name: "paid_x",
    description: "paid tool (test)",
    inputSchema: { type: "object", properties: {} },
    meta: { requiresApproval: true, riskLevel: "medium" as const, moneyTouching: true },
    handler: (...a: unknown[]) => paidHandler(...a),
  };
  let executeToolFn: typeof import("../../modules/agent/tool-executor").executeTool;
  let stepsRun: string[];

  let releaseQueueLock: () => Promise<void>;
  beforeAll(async () => { releaseQueueLock = await acquireRealQueueLock(TEST_REDIS_URL!); }, 300_000); // one real-queue file at a time
  afterAll(async () => { await releaseQueueLock?.(); }); // registered first: runs last, after the worker is closed
  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "seqq");
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: userId, role: "MEMBER" } });
    await db.agent.create({ data: { id: randomUUID(), companyId: seed.companyId, name: "Buyer", role: "buyer", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    await db.pipeline.update({
      where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } },
      data: { steps: [{ name: "buy", agentRole: "buyer", order: 0 }, { name: "report", agentRole: "buyer", order: 1 }] as never },
    });
    ({ executeTool: executeToolFn } = await import("../../modules/agent/tool-executor"));
    ({ enqueueRun } = await import("../../modules/pipeline/runner"));
    const runner = await import("../../modules/pipeline/runner");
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
    stepsRun = [];
    paidHandler.mockClear();
    // The scripted "model": step "buy" calls the paid tool through the REAL gate, step "report" just answers.
    loopMock.mockReset();
    loopMock.mockImplementation(async (params: { userMessage: string; govContext: Record<string, unknown> }) => {
      const row = await db.runStep.findUniqueOrThrow({ where: { id: params.govContext.runStepId as string, ...viaRun(seed.tenantId) }, select: { name: true } });
      const isBuy = row.name === "buy";
      stepsRun.push(isBuy ? "buy" : "report");
      if (!isBuy) {
        return { finalContent: "report done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };
      }
      const res = await executeToolFn("paid_x", { q: "a" }, { ...(params.govContext as never), extraTools: new Map([[paidTool.name, paidTool as never]]) });
      const error = res.status === "PENDING_APPROVAL" ? approvalPauseText(res.approvalId) : res.error;
      // BRA-227 PR-1: like the real loop, a governed loop with stopOnApproval persists its checkpoint and stops at the turn boundary
      if (res.status === "PENDING_APPROVAL" && params.govContext.stopOnApproval) {
        const messages = [{ role: "user", content: params.userMessage }, { role: "assistant", content: "calling paid_x" }];
        await db.runStep.update({ where: { id: params.govContext.runStepId as string, ...viaRun(seed.tenantId) }, data: { transcript: { messages } as never } });
        throw new ApprovalPauseInterrupt(params.govContext.runId as string, [res.approvalId as string], 0.02);
      }
      return {
        finalContent: "the purchase is waiting for approval",
        turns: [{ toolCalls: [{ id: "c1", name: "paid_x", input: { q: "a" }, output: res.output, durationMs: 1, ...(error ? { error } : {}) }] }],
        totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 1,
      };
    });
  });
  afterEach(() => { delete process.env.JOB_STATE_DUAL_WRITE; delete process.env.EXACT_ACTION_APPROVAL; });

  async function startRun(): Promise<{ runId: string; jobId: string }> {
    const runId = await seedRun(db, seed, "PENDING");
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd: 1, input: { task: "buy something" } } });
    const { runWithTenant } = await import("../../lib/tenant-context");
    const jobId = await runWithTenant(seed.tenantId, () => enqueueRun(runId)); // the API request binds the tenant like this
    return { runId, jobId };
  }
  // Codex P2: approving while the ORIGINAL worker is still alive lets that worker run the next step itself (it only
  // exits on WAITING_APPROVAL at its next status check), so the test could pass without the re-enqueued worker ever
  // skipping the COMPLETED step. Wait until the original queue job has FINISHED while the run is still parked.
  async function waitParked(runId: string, jobId: string): Promise<void> {
    await waitFor(async () => (await (await getQueueJob(jobId))?.getState()) === "completed", "original queue job finished (parked)");
    expect((await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status).toBe("WAITING_APPROVAL");
    expect(stepsRun).toEqual(["buy"]); // only step "buy" has run so far
  }
  const decideApproved = async (approvalId: string) => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    const res = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
    let nextErr: unknown;
    await runWithTenant(seed.tenantId, async () => {
      await decide({ params: { id: approvalId }, body: { decision: "APPROVED" }, query: {}, auth: { tenantId: seed.tenantId, userId, role: "ADMIN" } }, res, (e?: unknown) => { nextErr = e; });
    });
    return { res, nextErr };
  };

  it("all flags OFF (live) — PINNED (defect): the step is COMPLETED while waiting, and after approve the run COMPLETES without the approved call ever running", async () => {
    const { runId, jobId } = await startRun();

    // 1. the run parks on the approval
    const approval = await waitFor(async () => db.approval.findFirst({ where: { runId, tenantId: seed.tenantId, status: "PENDING", type: "SPEND" } }), "PENDING approval");
    await waitFor(async () => (await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status === "WAITING_APPROVAL", "WAITING_APPROVAL");
    expect(paidHandler).not.toHaveBeenCalled();
    // 2. DEFECT: the step that is waiting for approval is already COMPLETED
    // (the gate parks the run first; the executor writes the step status a moment later, so wait for it)
    const buyStep = await waitFor(async () => db.runStep.findFirst({ where: { runId, ...viaRun(seed.tenantId), stepIndex: 0, status: { in: ["COMPLETED", "FAILED", "PENDING"] } } }), "step 0 end state");
    expect(buyStep.status).toBe("COMPLETED");

    await waitParked(runId, jobId);
    // 3. the human approves; the run is re-enqueued on the REAL queue
    const r = await decideApproved(approval.id);
    expect(r.nextErr).toBeUndefined();
    expect((await db.approval.findUniqueOrThrow({ where: { id: approval.id, tenantId: seed.tenantId } })).status).toBe("APPROVED");

    // 4. the worker resumes: step "buy" is skipped (COMPLETED), step "report" runs, the run COMPLETES
    await waitFor(async () => (await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status === "COMPLETED", "run COMPLETED after approve");
    expect(stepsRun).toEqual(["buy", "report"]); // "buy" ran ONCE (before the pause), never again
    // 5. DEFECT: the approved action never ran, yet the user saw "approved"
    expect(paidHandler).not.toHaveBeenCalled();
    expect((await db.approval.findUniqueOrThrow({ where: { id: approval.id, tenantId: seed.tenantId } })).consumedAt).toBeNull();
  });

  it("EXACT_ACTION_APPROVAL ON (dual write OFF) — BRA-227 PR-1 (milestone M): the step WAITS (PENDING, not COMPLETED), and after approve it resumes on the SAME row; the model repeats the call and the approved call runs exactly ONCE", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const { runId, jobId } = await startRun();
    const approval = await waitFor(async () => db.approval.findFirst({ where: { runId, tenantId: seed.tenantId, status: "PENDING", type: "SPEND" } }), "PENDING approval");
    expect(approval.nonce).toBeTruthy();
    expect(approval.actionHash).toMatch(/^v1:/);
    // the step is NOT completed while it waits: PENDING on its own row, with the pause marker and the paid leg's cost
    const parked = await waitFor(async () => db.runStep.findFirst({ where: { runId, ...viaRun(seed.tenantId), stepIndex: 0, status: "PENDING" } }), "step 0 PENDING (approval-paused)");
    expect(parked.output).toMatchObject({ approvalPause: { approvalIds: [approval.id] } });
    expect(Number(parked.costUsd)).toBeCloseTo(0.02, 9);
    await waitParked(runId, jobId);
    expect(paidHandler).not.toHaveBeenCalled();

    const r = await decideApproved(approval.id);
    expect(r.nextErr).toBeUndefined();
    await waitFor(async () => (await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status === "COMPLETED", "run COMPLETED after approve");
    expect(stepsRun).toEqual(["buy", "buy", "report"]); // "buy" ran a second (resumed) leg, then "report"
    expect(paidHandler).toHaveBeenCalledTimes(1); // the approved action ran, once
    expect((await db.approval.findUniqueOrThrow({ where: { id: approval.id, tenantId: seed.tenantId } })).consumedAt).not.toBeNull();
    // same row resumed: one row for step 0, now COMPLETED, marker gone, cost = paused leg
    const rows = await db.runStep.findMany({ where: { runId, ...viaRun(seed.tenantId), stepIndex: 0 } });
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(parked.id);
    expect(rows[0].status).toBe("COMPLETED");
    expect(rows[0].output).not.toMatchObject({ approvalPause: expect.anything() });
    expect(Number(rows[0].costUsd)).toBeGreaterThanOrEqual(0.02);
  });

  it("N7 EXACT_ACTION_APPROVAL ON, PARALLEL group: one step pauses for approval, its sibling finishes; after approve ONLY the paused step runs again (same row), the sibling does not, the approved call runs once", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const original = [{ name: "buy", agentRole: "buyer", order: 0 }, { name: "report", agentRole: "buyer", order: 1 }];
    await db.pipeline.update({
      where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } },
      data: { steps: [{ name: "buy", agentRole: "buyer", order: 0 }, { name: "report", agentRole: "buyer", order: 0 }] as never },
    });
    try {
      const { runId, jobId } = await startRun();
      const approval = await waitFor(async () => db.approval.findFirst({ where: { runId, tenantId: seed.tenantId, status: "PENDING", type: "SPEND" } }), "PENDING approval");
      // the sibling finished, the paused step is PENDING with its marker; the run parks
      await waitFor(async () => db.runStep.findFirst({ where: { runId, ...viaRun(seed.tenantId), name: "report", status: "COMPLETED" } }), "sibling COMPLETED");
      const parked = await waitFor(async () => db.runStep.findFirst({ where: { runId, ...viaRun(seed.tenantId), name: "buy", status: "PENDING" } }), "buy PENDING (approval-paused)");
      expect(parked.output).toMatchObject({ approvalPause: { approvalIds: [approval.id] } });
      await waitFor(async () => (await (await getQueueJob(jobId))?.getState()) === "completed", "original queue job finished (parked)");
      expect((await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status).toBe("WAITING_APPROVAL");
      expect([...stepsRun].sort()).toEqual(["buy", "report"]);
      expect(paidHandler).not.toHaveBeenCalled();

      const r = await decideApproved(approval.id);
      expect(r.nextErr).toBeUndefined();
      await waitFor(async () => (await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status === "COMPLETED", "run COMPLETED after approve");
      expect([...stepsRun].sort()).toEqual(["buy", "buy", "report"]); // the sibling ("report") did NOT run again
      expect(paidHandler).toHaveBeenCalledTimes(1);
      const buyRows = await db.runStep.findMany({ where: { runId, ...viaRun(seed.tenantId), name: "buy" } });
      expect(buyRows).toHaveLength(1);
      expect(buyRows[0].id).toBe(parked.id);
      expect(buyRows[0].status).toBe("COMPLETED");
    } finally {
      await db.pipeline.update({ where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data: { steps: original as never } });
    }
  });

  it("EXACT_ACTION_APPROVAL ON, REJECTED: the run is CANCELLED, nothing resumes, the paid call never runs", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const { runId, jobId } = await startRun();
    const approval = await waitFor(async () => db.approval.findFirst({ where: { runId, tenantId: seed.tenantId, status: "PENDING", type: "SPEND" } }), "PENDING approval");
    await waitFor(async () => db.runStep.findFirst({ where: { runId, ...viaRun(seed.tenantId), stepIndex: 0, status: "PENDING" } }), "step 0 PENDING (approval-paused)");
    await waitParked(runId, jobId);
    const { runWithTenant } = await import("../../lib/tenant-context");
    const res = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
    await runWithTenant(seed.tenantId, async () => {
      await decide({ params: { id: approval.id }, body: { decision: "REJECTED" }, query: {}, auth: { tenantId: seed.tenantId, userId, role: "ADMIN" } }, res, () => undefined);
    });
    // a rejection ends the run in the decide path (CANCELLED); nothing resumes, nothing runs
    await waitFor(async () => (await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status === "CANCELLED", "run CANCELLED after REJECTED");
    await new Promise((r) => setTimeout(r, 500)); // a (wrongly) re-enqueued worker would have run by now
    expect(paidHandler).not.toHaveBeenCalled();
    expect(stepsRun).toEqual(["buy"]);
    expect((await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status).toBe("CANCELLED");
  });
});
