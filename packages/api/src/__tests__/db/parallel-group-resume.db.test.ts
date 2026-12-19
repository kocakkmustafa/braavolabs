/**
 * BRA-227 PR-2b-2, teyit #391 r2 Y-r2-1 (and the P1 thread on executor.ts:429): the RUNNER-level proof that a run is never left
 * RUNNING with no live job, and never carried by two. Real Postgres, real BullMQ queue + pipeline worker, real /decide handler;
 * only the agent loop is scripted. Skips unless TEST_DATABASE_URL and TEST_REDIS_URL are set. EXACT_ACTION_APPROVAL is ON in
 * this file only; production keeps it OFF.
 *
 *  (i)  parallel group {A parks for approval, B keeps running}: the decision's job resumes A; B is finished by the ORIGINAL worker
 *       meanwhile. The original worker exits (its A is parked), so the resuming job must carry the run: exactly one job finalizes it.
 *  (ii) sequential: the original worker finishes the step itself after the decision arrived (it kept going); the waiting job
 *       stands down, the original worker finalizes: one executor, the step and the paid call ran once.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { ApprovalPauseInterrupt } from "../../modules/agent/claude";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { PARK_WAIT } from "../../modules/pipeline/approval-resume";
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
const connectorTools = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("../../modules/marketplace/dynamic-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/marketplace/dynamic-tools")>();
  return { ...actual, listConnectorToolsForTenant: async () => connectorTools.list };
});

const dRedis = hasTestDb && TEST_REDIS_URL ? describe : describe.skip;
const viaRun = (tenantId: string) => ({ run: { tenantId } });
type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
function getHandler(router: Router, method: string, path: string): Handler {
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find((l) => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 20_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
};

const paidHandler = vi.fn();
const paidTool = {
  name: "paid_p",
  description: "paid tool (test)",
  inputSchema: { type: "object", properties: {} },
  meta: { requiresApproval: true, riskLevel: "medium" as const, moneyTouching: true },
  handler: (...a: unknown[]) => paidHandler(...a),
};
const ok = { finalContent: "done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };

// BRA-550: hook budget (vitest default 10 s) - the dynamic imports of the runner/queue/router modules and the worker drain run for much longer than that on a loaded machine
const HOOK_MS = 120_000;
dRedis("runner level: a run with an approval-parked step always has exactly one live job (teyit #391 r2)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let userId: string;
  let decide: Handler;
  let enqueueRun: (id: string) => Promise<string>;
  let closeWorkers: () => Promise<void>;
  let executeToolFn: typeof import("../../modules/agent/tool-executor").executeTool;
  let stepsRun: string[];
  let releaseQueueLock: () => Promise<void>;
  let gateB: ReturnType<typeof deferred>;
  let approvalSeen: ReturnType<typeof deferred>;
  let decisionMade: ReturnType<typeof deferred>;
  let mode: "parallel" | "sequential" | "keep" | "two";
  let resumeGateA: ReturnType<typeof deferred>;

  beforeAll(async () => { releaseQueueLock = await acquireRealQueueLock(TEST_REDIS_URL!); }, 300_000);
  afterAll(async () => { await releaseQueueLock?.(); });
  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "pgr");
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: userId, role: "MEMBER" } });
    await db.agent.create({ data: { id: randomUUID(), companyId: seed.companyId, name: "Buyer", role: "buyer", systemPrompt: "sys", tools: ["paid_p"], autonomy: "AUTONOMOUS" } });
    ({ executeTool: executeToolFn } = await import("../../modules/agent/tool-executor"));
    const runner = await import("../../modules/pipeline/runner");
    ({ enqueueRun } = runner);
    ({ closeWorkers } = await import("../../lib/queue"));
    const { approvalRouter } = await import("../../modules/approval/router");
    decide = getHandler(approvalRouter as Router, "post", "/:id/decide");
    // production runs several worker processes/replicas: the original worker and the decision's job are live at the same time
    process.env.RUN_WORKER_CONCURRENCY = "4";
    runner.initPipelineRunner();
  }, HOOK_MS);
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  }, HOOK_MS);
  beforeEach(() => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    connectorTools.list = [paidTool];
    stepsRun = [];
    paidHandler.mockReset();
    paidHandler.mockResolvedValue({ ok: true, via: "handler" });
    gateB = deferred();
    approvalSeen = deferred();
    decisionMade = deferred();
    resumeGateA = deferred();
    PARK_WAIT.maxMs = 15_000;
    PARK_WAIT.pollMs = 100;
    loopMock.mockReset();
    loopMock.mockImplementation(async (params: { userMessage: string; resumeMessages?: unknown[]; govContext: Record<string, unknown> }) => {
      const row = await db.runStep.findUniqueOrThrow({ where: { id: params.govContext.runStepId as string, ...viaRun(seed.tenantId) }, select: { name: true } });
      stepsRun.push(row.name);
      if (mode === "two" && row.name === "report") return ok;
      if (mode === "two") {
        // r3 Y-1: BOTH steps of the group park on their own approval; a resumed model does nothing (the executor runs the grant)
        if (params.resumeMessages) { if (row.name === "A") await resumeGateA.promise; return ok; }
        if (row.name === "B") await new Promise((r) => setTimeout(r, 400)); // park one after the other: two PARKS at the same instant race on the run state (separate concern)
        const ctx2 = { ...(params.govContext as never), extraTools: new Map([[paidTool.name, paidTool as never]]) };
        const res2 = await executeToolFn(paidTool.name, { q: row.name }, ctx2);
        const msgs2 = [
          { role: "user", content: params.userMessage },
          { role: "assistant", content: "calling paid_p", toolCalls: [{ id: "c1", name: "paid_p", input: { q: row.name } }] },
          { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: approvalPauseText(res2.approvalId) }) },
        ];
        await db.runStep.update({ where: { id: params.govContext.runStepId as string, ...viaRun(seed.tenantId) }, data: { transcript: { messages: msgs2 } as never } });
        throw new ApprovalPauseInterrupt(params.govContext.runId as string, [res2.approvalId as string], 0.02, []);
      }
      if (mode === "keep" && row.name === "B") return { ...ok, totalCostUsd: 0.01 };
      if (row.name === "B") { await gateB.promise; return ok; }
      if (row.name === "report") return ok;
      // the paid step ("A" in the parallel pipeline, "buy" in the sequential one)
      if (params.resumeMessages) return ok; // the resumed model does NOTHING; the executor ran the approved call
      const ctx = { ...(params.govContext as never), extraTools: new Map([[paidTool.name, paidTool as never]]) };
      const res = await executeToolFn(paidTool.name, { q: "a" }, ctx);
      if (mode === "sequential" || mode === "keep") {
        // this worker KEEPS GOING: the decision arrives while it is still in the turn, and it finishes the step itself (no park)
        approvalSeen.resolve();
        await decisionMade.promise;
        const again = await executeToolFn(paidTool.name, { q: "a" }, ctx);
        if (again.status !== "COMPLETED") throw new Error(`the approved repeat did not run: ${again.status} ${again.error ?? ""}`);
        return mode === "keep" ? { ...ok, totalCostUsd: 0.05 } : ok;
      }
      const messages = [
        { role: "user", content: params.userMessage },
        { role: "assistant", content: "calling paid_p", toolCalls: [{ id: "c1", name: "paid_p", input: { q: "a" } }] },
        { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: approvalPauseText(res.approvalId) }) },
      ];
      await db.runStep.update({ where: { id: params.govContext.runStepId as string, ...viaRun(seed.tenantId) }, data: { transcript: { messages } as never } });
      throw new ApprovalPauseInterrupt(params.govContext.runId as string, [res.approvalId as string], 0.02, []);
    });
  });
  afterEach(() => { delete process.env.EXACT_ACTION_APPROVAL; gateB.resolve(); decisionMade.resolve(); });

  async function startRun(steps: Array<{ name: string; order: number }>) {
    await db.pipeline.update({ where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data: { steps: steps.map((s) => ({ ...s, agentRole: "buyer" })) as never } });
    const runId = await seedRun(db, seed, "PENDING");
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd: 1, input: { task: "buy something" } } });
    const { runWithTenant } = await import("../../lib/tenant-context");
    await runWithTenant(seed.tenantId, () => enqueueRun(runId));
    return runId;
  }
  async function decideNow(approvalId: string, decision: "APPROVED" | "REJECTED") {
    const { runWithTenant } = await import("../../lib/tenant-context");
    const res = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
    await runWithTenant(seed.tenantId, async () => {
      await decide({ params: { id: approvalId }, body: { decision }, query: {}, auth: { tenantId: seed.tenantId, userId, role: "ADMIN" } }, res, () => undefined);
    });
  }
  const runStatus = async (runId: string) => (await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status;
  const rowsOf = (runId: string, name: string) => db.runStep.findMany({ where: { runId, name, ...viaRun(seed.tenantId) } });

  it("(i) parallel group {A parked, B running}: the decision's job resumes A, the original worker finishes B and exits on its parked A — the run still COMPLETES, with B and the paid call run once", async () => {
    mode = "parallel";
    const runId = await startRun([{ name: "A", order: 0 }, { name: "B", order: 0 }, { name: "report", order: 1 }]);
    const approval = await waitFor(async () => db.approval.findFirst({ where: { runId, tenantId: seed.tenantId, status: "PENDING", type: "SPEND" } }), "PENDING approval of A");
    await waitFor(async () => (await rowsOf(runId, "A")).find((r) => r.status === "PENDING"), "A parked");
    await waitFor(async () => (await rowsOf(runId, "B")).find((r) => r.status === "RUNNING"), "B running on the original worker");

    await decideNow(approval.id, "APPROVED");
    await waitFor(async () => (await rowsOf(runId, "A")).find((r) => r.status === "COMPLETED"), "A resumed and completed by the decision's job");
    expect(paidHandler).toHaveBeenCalledTimes(1);
    gateB.resolve(); // the ORIGINAL worker finishes B while the decision's job waits for it

    await waitFor(async () => (await runStatus(runId)) === "COMPLETED", "run COMPLETED (a job must carry it past the group)");
    expect(paidHandler).toHaveBeenCalledTimes(1);
    expect(stepsRun.filter((n) => n === "B")).toHaveLength(1); // B ran once, never started a second time
    expect(stepsRun.filter((n) => n === "report")).toHaveLength(1); // the next group ran exactly once: one carrier
    expect(await rowsOf(runId, "B")).toHaveLength(1);
    expect(await rowsOf(runId, "report")).toHaveLength(1);
  }, 60_000);

  it("(ii) sequential: the original worker finishes the step itself after the decision arrived; the waiting job stands down — one carrier, the paid call and the next step run once", async () => {
    mode = "sequential";
    const runId = await startRun([{ name: "buy", order: 0 }, { name: "report", order: 1 }]);
    await approvalSeen.promise;
    const approval = await waitFor(async () => db.approval.findFirst({ where: { runId, tenantId: seed.tenantId, status: "PENDING", type: "SPEND" } }), "PENDING approval");
    await decideNow(approval.id, "APPROVED"); // enqueues the decision's job; it finds `buy` RUNNING and waits for a park that never comes
    await new Promise((r) => setTimeout(r, 600));
    decisionMade.resolve(); // the original worker repeats the call (runs on the grant) and completes the step

    await waitFor(async () => (await runStatus(runId)) === "COMPLETED", "run COMPLETED by the original worker");
    await new Promise((r) => setTimeout(r, 800)); // a second carrier, if any, would act now
    expect(paidHandler).toHaveBeenCalledTimes(1);
    expect(stepsRun.filter((n) => n === "buy")).toHaveLength(1);
    expect(stepsRun.filter((n) => n === "report")).toHaveLength(1);
    expect(await rowsOf(runId, "buy")).toHaveLength(1);
  }, 60_000);

  it("(iii) r3 P2 (runner.ts:479): a job that STANDS DOWN never writes its stale cost over the carrier's run cost", async () => {
    mode = "keep";
    PARK_WAIT.pollMs = 400; // the stand-down job notices the finished step well after the carrier wrote the final cost
    const runId = await startRun([{ name: "A", order: 0 }, { name: "B", order: 0 }, { name: "report", order: 1 }]);
    await approvalSeen.promise;
    const approval = await waitFor(async () => db.approval.findFirst({ where: { runId, tenantId: seed.tenantId, status: "PENDING", type: "SPEND" } }), "PENDING approval of A");
    await waitFor(async () => (await rowsOf(runId, "B")).find((r) => r.status === "COMPLETED"), "B completed by the original worker");
    await decideNow(approval.id, "APPROVED"); // the decision's job restores B, finds A RUNNING and waits for a park that never comes
    await new Promise((r) => setTimeout(r, 600));
    decisionMade.resolve(); // the original worker finishes A (cost 0.05) and carries the run on

    await waitFor(async () => (await runStatus(runId)) === "COMPLETED", "run COMPLETED by the original worker");
    await new Promise((r) => setTimeout(r, 1500)); // the stand-down job wakes now
    const run = await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } });
    expect(Number(run.costUsd)).toBeGreaterThanOrEqual(0.059); // A 0.05 + B 0.01 (a stale 0.01 write would have lowered it)
    expect(stepsRun.filter((n) => n === "report")).toHaveLength(1);
  }, 60_000);

  for (const dual of [false, true]) {
    describe(`r3 Y-1: two approvals of one parallel group, EXACT on, JOB_STATE_DUAL_WRITE ${dual ? "on" : "off (mixed flags)"}`, () => {
      beforeEach(() => { if (dual) process.env.JOB_STATE_DUAL_WRITE = "true"; });
      afterEach(() => { delete process.env.JOB_STATE_DUAL_WRITE; });
      async function bothParked() {
        mode = "two";
        // the approved call of A runs inside the decision's job: holding it here keeps that job busy for as long as the test wants
        paidHandler.mockImplementation(async (input: { q?: string }) => { if (input?.q === "A") await resumeGateA.promise; return { ok: true, via: "handler" }; });
        const runId = await startRun([{ name: "A", order: 0 }, { name: "B", order: 0 }, { name: "report", order: 1 }]);
        const both = await waitFor(async () => {
          const l = await db.approval.findMany({ where: { runId, tenantId: seed.tenantId, status: "PENDING", type: "SPEND" } });
          return l.length === 2 ? l : null;
        }, "two PENDING approvals");
        await waitFor(async () => (await rowsOf(runId, "A")).find((r) => r.status === "PENDING") && (await rowsOf(runId, "B")).find((r) => r.status === "PENDING"), "both parked");
        return { runId, both };
      }
      const expectCompletedOnce = async (runId: string) => {
        await waitFor(async () => (await runStatus(runId)) === "COMPLETED", "run COMPLETED (a decision's job must carry it)", 30_000);
        await new Promise((r) => setTimeout(r, 800)); // a second carrier would act now
        expect(paidHandler).toHaveBeenCalledTimes(2); // each approved action ran exactly once
        expect(stepsRun.filter((n) => n === "report")).toHaveLength(1);
        expect(await rowsOf(runId, "A")).toHaveLength(1);
        expect(await rowsOf(runId, "B")).toHaveLength(1);
      };

      it("decisions one after the other while the first resumed step is still running: the run is never left RUNNING with no carrier", async () => {
        const { runId, both } = await bothParked();
        await decideNow(both[0].id, "APPROVED");
        await new Promise((r) => setTimeout(r, 700)); // the first decision's job (if any) is now sustaining its step
        await decideNow(both[1].id, "APPROVED");
        resumeGateA.resolve();
        await expectCompletedOnce(runId);
      }, 90_000);

      it("two decisions at the same moment: exactly one carrier, the run COMPLETES", async () => {
        const { runId, both } = await bothParked();
        resumeGateA.resolve();
        await Promise.all([decideNow(both[0].id, "APPROVED"), decideNow(both[1].id, "APPROVED")]);
        await expectCompletedOnce(runId);
      }, 90_000);
    });
  }
});
