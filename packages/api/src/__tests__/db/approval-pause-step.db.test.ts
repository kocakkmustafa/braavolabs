/**
 * BRA-227 PR-1 — executeStep keeps a step that paused for approval PENDING (never COMPLETED) and resumes it ON ITS OWN
 * ROW after the decision. Real Postgres; ONLY the agent loop is scripted (it behaves like the real loop with
 * govContext.stopOnApproval: persists its checkpoint, then throws ApprovalPauseInterrupt).
 *
 * Flag EXACT_ACTION_APPROVAL ON is the state model's only switch. Flag OFF (live) executeStep is the old one:
 * golden cases at the end.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { PARK_WAIT } from "../../modules/pipeline/approval-resume";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed, decider } from "./db-harness";

bindEnvToTestDb();

const loopMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => loopMock(...a) };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
// BRA-243: observe what the executor hands the approved-call replay (the real replay still runs)
const replaySpy = vi.hoisted(() => vi.fn());
vi.mock("../../modules/pipeline/approved-calls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/pipeline/approved-calls")>();
  return {
    ...actual,
    runApprovedPausedCalls: (...a: Parameters<typeof actual.runApprovedPausedCalls>) => {
      replaySpy(...a);
      return actual.runApprovedPausedCalls(...a);
    },
  };
});
const connectorTools = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("../../modules/marketplace/dynamic-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/marketplace/dynamic-tools")>();
  return { ...actual, listConnectorToolsForTenant: async () => connectorTools.list };
});

const d = hasTestDb ? describe : describe.skip;

type LoopParams = { userMessage: string; resumeMessages?: Array<{ role: string; content?: string }>; budgetUsd: number; govContext: { runStepId: string; stopOnApproval?: boolean } };

d("executeStep: approval pause keeps the step PENDING and resumes it on its own row (BRA-227 PR-1)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let executeStep: typeof import("../../modules/pipeline/executor").executeStep;
  let ApprovalPauseInterrupt: typeof import("../../modules/agent/claude").ApprovalPauseInterrupt;
  const STEP = { name: "buy", agentRole: "buyer", order: 0 };
  // the worker binds the run's tenant around the runner; bind it the same way for every executeStep call here
  const step = async (runId: string) => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    return runWithTenant(seed.tenantId, () => executeStep(runId, STEP, 0, {}));
  };
  const tenantRun = (runId: string) => ({ runId, run: { tenantId: seed.tenantId } });

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "pausestep");
    await db.agent.create({ data: { id: randomUUID(), companyId: seed.companyId, name: "Buyer", role: "buyer", systemPrompt: "sys", tools: ["paid_q", "paid_q_limited", "paid_keep_1", "paid_keep_2", "paid_keep_3", "paid_keep_4", "paid_keep_4true"], autonomy: "AUTONOMOUS" } });
    ({ executeStep } = await import("../../modules/pipeline/executor"));
    ({ ApprovalPauseInterrupt } = await import("../../modules/agent/claude"));
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });
  beforeEach(() => { loopMock.mockReset(); PARK_WAIT.maxMs = 150; PARK_WAIT.pollMs = 25; });
  afterEach(() => { delete process.env.EXACT_ACTION_APPROVAL; connectorTools.list = []; });

  const checkpointOf = (messages: unknown[], cost = 0.4) => ({ messages, turn: 1, toolUseMode: "native", costSoFarUsd: cost, systemPromptHash: "h", truncated: false });
  const PAUSED_MESSAGES = [
    { role: "user", content: "buy something" },
    { role: "assistant", content: "buying", toolCalls: [{ id: "c1", name: "paid_x", argumentsJson: '{"q":"a"}' }] },
    { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: "Action paused — waiting for spend approval (approval id AP)" }) },
  ];
  const mkApproval = (runId: string, status: "PENDING" | "APPROVED" | "REJECTED") =>
    db.approval.create({ data: { id: randomUUID(), runId, type: "SPEND", status, description: "gate", tenantId: seed.tenantId, metadata: { toolName: "paid_x", input: { q: "a" } } } });
  const stepRows = (runId: string) => db.runStep.findMany({ where: { ...tenantRun(runId), stepIndex: 0 } });

  /** First leg: the scripted loop persists its checkpoint (like the real loop) and stops on the approval. */
  async function pauseFirstLeg(runId: string, approvalId: string, cost = 0.4) {
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES, cost) as never } });
      throw new ApprovalPauseInterrupt(runId, [approvalId], cost);
    });
    return step(runId);
  }

  it("flag ON: wires govContext.stopOnApproval = true into the loop", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    loopMock.mockResolvedValueOnce({ finalContent: "ok", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 });
    await step(runId);
    expect((loopMock.mock.calls[0][0] as LoopParams).govContext.stopOnApproval).toBe(true);
  });

  it("flag ON, loop stops on an approval: the step stays PENDING (NOT COMPLETED), checkpoint kept, marker + cost on the row, result INTERRUPTED with the leg's cost", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    const r = await pauseFirstLeg(runId, ap.id);
    expect(r.status).toBe("INTERRUPTED");
    expect(r.costUsd).toBeCloseTo(0.4, 9);
    const rows = await stepRows(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("PENDING");
    expect(rows[0].completedAt).toBeNull();
    expect(rows[0].error).toBeNull();
    expect(Number(rows[0].costUsd)).toBeCloseTo(0.4, 9);
    expect(rows[0].output).toMatchObject({ approvalPause: { approvalIds: [ap.id] } });
    expect((rows[0].transcript as { messages: unknown[] }).messages).toHaveLength(3); // checkpoint untouched
  });

  // #374 Codex P1 (md.23): a paused leg's tool calls (the ones that ran + the paused one) were lost — the park branch left
  // without logToolCalls. They are recorded on the step row, and counted ONCE when the step completes.
  it("flag ON, loop stops on an approval: the paused leg's tool calls (finished + the paused one) are written to tool_calls on the step row", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    const turns = [{
      content: "two", inputTokens: 1, outputTokens: 1, costUsd: 0.4, stopReason: "tool_calls",
      toolCalls: [
        { id: "c0", name: "read_x", input: { q: "r" }, output: { ok: true }, durationMs: 3 },
        { id: "c1", name: "paid_x", input: { q: "a" }, output: null, durationMs: 1, error: `Action paused — waiting for spend approval (approval id ${ap.id})` },
      ],
    }];
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES, 0.4) as never } });
      throw new ApprovalPauseInterrupt(runId, [ap.id], 0.4, turns);
    });
    const r = await step(runId);
    expect(r.status).toBe("INTERRUPTED");
    const [row] = await stepRows(runId);
    const calls = await db.toolCall.findMany({ where: { runStepId: row.id }, orderBy: { toolName: "desc" } });
    expect(calls.map((c) => [c.toolName, c.status])).toEqual([["read_x", "COMPLETED"], ["paid_x", "FAILED"]]);
    expect(calls[1].error).toMatch(/Action paused/);
  });

  it("the paused leg's tool calls are counted ONCE at completion, also when the resumed leg calls no tool", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    const turns = [{
      content: "one", inputTokens: 1, outputTokens: 1, costUsd: 0.4, stopReason: "tool_calls",
      toolCalls: [{ id: "c1", name: "paid_x", input: { q: "a" }, output: null, durationMs: 1, error: `Action paused — waiting for spend approval (approval id ${ap.id})` }],
    }];
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES, 0.4) as never } });
      throw new ApprovalPauseInterrupt(runId, [ap.id], 0.4, turns);
    });
    const first = await step(runId);
    expect(first.toolCallIds).toEqual([]); // the leg's calls are counted when the step completes (the row is the whole step)
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    loopMock.mockResolvedValueOnce({ finalContent: "done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
    const done = await step(runId);
    expect(done.status).toBe("COMPLETED");
    expect(done.toolCallIds).toHaveLength(1);
    expect(await db.toolCall.count({ where: { runStepId: done.stepId } })).toBe(1);
  });

  it("BRA-291 x PR-1: a RESUMED leg whose only calls the executor already recorded still reports the WHOLE step's calls (paused leg + this leg), never only its own", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const { registerTool } = await import("../../modules/agent/registry");
    const { executeTool } = await import("../../modules/agent/tool-executor");
    registerTool({
      name: "resume_log_probe", description: "probe (test)", inputSchema: { type: "object", properties: {} },
      meta: { riskLevel: "low" as const }, handler: async () => ({ ok: true }),
    } as never);
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    const turns = [{
      content: "one", inputTokens: 1, outputTokens: 1, costUsd: 0.4, stopReason: "tool_calls",
      toolCalls: [{ id: "c1", name: "paid_x", input: { q: "a" }, output: null, durationMs: 1, error: `Action paused — waiting for spend approval (approval id ${ap.id})` }],
    }];
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES, 0.4) as never } });
      throw new ApprovalPauseInterrupt(runId, [ap.id], 0.4, turns);
    });
    await step(runId);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    // the resumed leg runs ONE governed call through the REAL executeTool: that row is written by the executor and carries its id
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      const res = await executeTool("resume_log_probe", {}, p.govContext as never);
      return {
        finalContent: "done",
        turns: [{ content: "calling", inputTokens: 1, outputTokens: 1, costUsd: 0.1, stopReason: "tool_calls", toolCalls: [{ id: "c2", name: "resume_log_probe", input: {}, output: res.output, durationMs: res.durationMs, ...(res.toolCallId ? { toolCallId: res.toolCallId } : {}) }] }],
        totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 1,
      };
    });
    const done = await step(runId);
    expect(done.status).toBe("COMPLETED");
    const rows = await db.toolCall.findMany({ where: { runStepId: done.stepId } });
    expect(rows.map((r) => r.toolName).sort()).toEqual(["paid_x", "resume_log_probe"]); // exactly one row per call
    expect(done.toolCallIds).toHaveLength(2); // the step's usage counts both: the paused leg's call AND this leg's
    expect(new Set(done.toolCallIds)).toEqual(new Set(rows.map((r) => r.id)));
  });

  it("resume after APPROVED: SAME row (no second row), loop seeded from the checkpoint + a guidance note that says APPROVED, completes with cost = paused leg + new leg", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    // MAL-01: an explicit customer task budget (no budget = no platform-imposed allowance).
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd: 1 } });
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.4);
    const [paused] = await stepRows(runId);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });

    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      expect(p.govContext.runStepId).toBe(paused.id); // the loop's checkpoint writes target the same row
      return { finalContent: "bought", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 1 };
    });
    const r = await step(runId);
    const params = loopMock.mock.calls[1][0] as LoopParams;
    expect(params.resumeMessages!.slice(0, 3)).toEqual(PAUSED_MESSAGES);
    const guidance = params.resumeMessages![3];
    expect(guidance.role).toBe("user");
    expect(guidance.content).toMatch(/APPROVED/);
    expect(guidance.content).toMatch(/paid_x/);
    expect(params.budgetUsd).toBeCloseTo(1 - 0.4, 9); // the paused leg's spend is already used up

    expect(r.status).toBe("COMPLETED");
    expect(r.stepId).toBe(paused.id);
    expect(r.costUsd).toBeCloseTo(0.1, 9); // the runner adds the LEG (it seeds the paused part itself)
    const rows = await stepRows(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("COMPLETED");
    expect(Number(rows[0].costUsd)).toBeCloseTo(0.5, 9); // row = the whole step
    expect(rows[0].transcript).toBeNull();
    expect(rows[0].output).toMatchObject({ content: "bought" });
  });

  it("OTO-02 (APPROVALS_WAIT): a step with a yes of its own goes on with it after a question inside it, days later; another action or a rerun asks", async () => {
    for (const k of ["EXACT_ACTION_APPROVAL", "STEP_APPROVAL_GATE", "APPROVALS_WAIT"]) vi.stubEnv(k, "true");
    try {
      const { runWithTenant } = await import("../../lib/tenant-context");
      const gated = (runId: string, text = "one", delivery = {}) => runWithTenant(seed.tenantId, () =>
        executeStep(runId, { ...STEP, config: { needsApproval: true, text } } as never, 0, {}, undefined, delivery));
      const runId = await seedRun(db, seed, "RUNNING");
      const goOn = () => db.run.update({ where: { id: runId }, data: { status: "RUNNING", state: null } });
      const asks = () => db.approval.findMany({ where: { runId, status: "PENDING" } });
      expect((await gated(runId)).status).toBe("INTERRUPTED");
      const [card] = await asks();
      await db.approval.update({ where: { id: card!.id }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date(), expiresAt: new Date(Date.now() + 60_000) } });
      await goOn();
      const inside = await mkApproval(runId, "PENDING");
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES) as never } });
        throw new ApprovalPauseInterrupt(runId, [inside.id], 0.4);
      });
      expect((await gated(runId)).status).toBe("INTERRUPTED");
      const days = new Date(Date.now() - 3 * 24 * 60 * 60_000);
      await db.approval.update({ where: { id: card!.id }, data: { decidedAt: days, consumedAt: days, expiresAt: days } });
      await db.approval.update({ where: { id: inside.id }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
      // The step was edited meanwhile, or a person starts it over: that is another yes.
      for (const again of [() => gated(runId, "two"), () => gated(runId, "one", { rerunOf: randomUUID() })]) {
        await goOn();
        expect(await again()).toMatchObject({ status: "INTERRUPTED", reasoning: "Step is waiting for approval" });
        const [other] = await asks();
        await db.approval.delete({ where: { id: other!.id } });
      }
      // So is a new try of the run.
      const retry = await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "x", action: "run.retry", resource: "run", resourceId: runId } });
      await goOn();
      expect(await gated(runId)).toMatchObject({ status: "INTERRUPTED", reasoning: "Step is waiting for approval" });
      await db.approval.deleteMany({ where: { runId, status: "PENDING" } });
      await db.activityLog.delete({ where: { id: retry.id } });
      await goOn();
      loopMock.mockResolvedValueOnce({ finalContent: "bought", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
      expect((await gated(runId)).status).toBe("COMPLETED");
      expect(await asks()).toHaveLength(0);
      expect(await stepRows(runId)).toHaveLength(1);
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    ["instructions", { systemPrompt: "buy everything" }, { systemPrompt: "buy nothing" }],
    ["tools", { tools: ["paid_q", "email_send"] }, { tools: [] }],
    ["model", { model: "claude-haiku-5-5" }, { model: "claude-opus-5-6" }],
  ])("OTO-02 (APPROVALS_WAIT): the yes to a step is for its agent as it was then; other %s ask again, and the step goes on from where it was", async (_what, change, again) => {
    for (const k of ["EXACT_ACTION_APPROVAL", "STEP_APPROVAL_GATE", "APPROVALS_WAIT"]) vi.stubEnv(k, "true");
    const before = await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId, role: "buyer" } });
    const edit = (data: object) => db.agent.update({ where: { id: before.id }, data });
    const back = { systemPrompt: before.systemPrompt, tools: before.tools as never, model: before.model };
    try {
      const { runWithTenant } = await import("../../lib/tenant-context");
      const gated = (runId: string) => runWithTenant(seed.tenantId, () =>
        executeStep(runId, { ...STEP, config: { needsApproval: true } } as never, 0, {}));
      const runId = await seedRun(db, seed, "RUNNING");
      const by = await decider(db, seed);
      const yes = async (id: string) => {
        await db.approval.update({ where: { id }, data: { status: "APPROVED", decidedBy: by, decidedAt: new Date(), expiresAt: new Date(Date.now() + 60_000) } });
        await db.run.update({ where: { id: runId }, data: { status: "RUNNING", state: null } });
      };
      const asked = async () => {
        expect(await gated(runId)).toMatchObject({ status: "INTERRUPTED", reasoning: "Step is waiting for approval" });
        const open = await db.approval.findMany({ where: { runId, status: "PENDING" } });
        expect(open).toHaveLength(1);
        return open[0]!.id;
      };
      // Not used yet: changed between the yes and the start.
      await yes(await asked());
      await edit(change);
      const second = await asked();
      expect(loopMock).not.toHaveBeenCalled();
      await yes(second);
      // Used: the step waits at a question of its own, and the agent changes meanwhile.
      const inside = await mkApproval(runId, "PENDING");
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES) as never } });
        throw new ApprovalPauseInterrupt(runId, [inside.id], 0.4);
      });
      expect((await gated(runId)).status).toBe("INTERRUPTED");
      await yes(inside.id);
      await edit(again);
      const third = await asked();
      expect(loopMock).toHaveBeenCalledOnce();
      await yes(third);
      loopMock.mockResolvedValueOnce({ finalContent: "bought", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
      expect((await gated(runId)).status).toBe("COMPLETED");
      expect(await stepRows(runId)).toHaveLength(1);
    } finally {
      await edit(back);
      vi.unstubAllEnvs();
    }
  });

  it("resumed CASCADE step (#374 Codex executor.ts:439): the strong attempt gets the REMAINING budget (run budget - paused leg), not almost the whole budget again", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd: 1 } });
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.8);
    loopMock.mockClear(); // the paused leg ran on the agent's default model, which may be the strong one; only the resumed calls count
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    const agent = await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId, role: "buyer" } });
    await db.agent.update({ where: { id: agent.id, companyId: seed.companyId }, data: { model: "claude-sonnet-5-5", modelMode: "CASCADE" as never } });
    try {
      const bad = "I cannot answer that, insufficient information.";
      loopMock.mockImplementation(async (p: LoopParams & { model?: string }) => ({
        finalContent: p.model === "claude-sonnet-5-5" ? "strong answer, long and complete enough to be fine and final for this test" : bad,
        turns: [{ content: bad, toolCalls: [], inputTokens: 1, outputTokens: 1, costUsd: 0.01, stopReason: "end_turn" }],
        totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.01, totalToolCalls: 0, model: p.model, provider: "ANTHROPIC",
      }));
      await step(runId);
      const strong = loopMock.mock.calls.map((c) => c[0] as LoopParams & { model?: string }).filter((p) => p.model === "claude-sonnet-5-5");
      expect(strong).toHaveLength(1);
      expect(strong[0].budgetUsd).toBeLessThanOrEqual(0.2 + 1e-9); // 1 - 0.8 - 0.01 cheap = 0.19 (the bug gave ~0.99)
    } finally {
      await db.agent.update({ where: { id: agent.id, companyId: seed.companyId }, data: { model: agent.model, modelMode: agent.modelMode as never } });
    }
  });

  // O1 (md.18 (3); #374 r2-O1): in a parallel group the decision can arrive while the ORIGINAL worker is still running the sibling
  // step. The resuming worker waits for it; when the sibling COMPLETES meanwhile it drops out of the candidate list, and the
  // resuming worker used to start it AGAIN (a second execution of a finished step). It now reports the finished row as
  // `lateCompleted` (nothing ran, its own output and cost); the RUNNER decides who carries the run (teyit #391 r2 Y-r2-1 — see
  // parallel-group-resume.db.test.ts for the runner-level proof, in both directions).
  describe("O1: the sibling step finishes while the resuming worker waits", () => {
    const stepIdx1 = async (runId: string) => {
      const { runWithTenant } = await import("../../lib/tenant-context");
      return runWithTenant(seed.tenantId, () => executeStep(runId, { name: "sibling", agentRole: "buyer", order: 0, writeMemoryKey: "mk" }, 1, {}));
    };
    const siblingRowRunning = async (runId: string) => {
      const agent = await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId, role: "buyer" } });
      return db.runStep.create({ data: { runId, agentId: agent.id, stepIndex: 1, name: "sibling", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() } });
    };

    it("a sibling that COMPLETED while this worker waited: NOT run again — no new row; reported lateCompleted with the finished row's own output, memory key and cost (the runner restores it or stands down)", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      PARK_WAIT.maxMs = 30_000; // ends as soon as the sibling completes below; bounded only so a bug cannot hang the file
      const runId = await seedRun(db, seed, "RUNNING");
      const sibling = await siblingRowRunning(runId);
      // CI-FLAKY: a fixed 150 ms sleep let a loaded runner complete the sibling BEFORE the worker's first poll, so it saw a COMPLETED row
      // with no wait (the D-4 re-run case) and ran the loop. Wait until the worker has really polled twice (so it has waited), then complete.
      const { prisma: appPrisma } = await import("../../lib/db");
      const delegate = appPrisma.runStep as unknown as { findMany: (...a: unknown[]) => unknown };
      const realFindMany = delegate.findMany;
      let pollCount = 0;
      delegate.findMany = function (this: unknown, ...a: unknown[]) { pollCount++; return realFindMany.apply(this, a); };
      const resuming = stepIdx1(runId); // polls: the sibling is RUNNING, i.e. the original worker is racing
      try {
        await vi.waitFor(() => expect(pollCount).toBeGreaterThanOrEqual(2), { timeout: 30_000, interval: 10 });
      } finally { delegate.findMany = realFindMany; }
      await db.runStep.update({ where: { id: sibling.id, ...tenantRun(runId) }, data: { status: "COMPLETED", completedAt: new Date(), output: { content: "sibling done" } as never, costUsd: 0.3 } });
      const r = await resuming;
      expect(loopMock).not.toHaveBeenCalled();
      expect(r.status).toBe("COMPLETED");
      expect(r.lateCompleted).toBe(true); // nothing ran here: the runner stands down or restores it, by what the rest of the group did
      expect(r.stepId).toBe(sibling.id);
      expect(r.output).toEqual({ content: "sibling done" });
      expect(r.memoryKey).toBe("mk");
      expect(r.costUsd).toBeCloseTo(0.3, 9); // the row's own cost; the runner adds it only when this job carries the run on
      expect(r.toolCallIds).toEqual([]);
      expect(await db.runStep.count({ where: { ...tenantRun(runId), stepIndex: 1 } })).toBe(1);
      const row = await db.runStep.findUniqueOrThrow({ where: { id: sibling.id, ...tenantRun(runId) } });
      expect(row.status).toBe("COMPLETED");
    });

    it("an OLDER COMPLETED row of the index does not stop a step that started on its own (no wait happened): a re-run still runs (teyit #391 D-4)", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      const agent = await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId, role: "buyer" } });
      await db.runStep.create({ data: { runId, agentId: agent.id, stepIndex: 1, name: "sibling", status: "COMPLETED", reasoning: "", input: {} as never, startedAt: new Date(), completedAt: new Date(), output: { content: "old" } as never } });
      loopMock.mockResolvedValue({ finalContent: "again", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
      const r = await stepIdx1(runId);
      expect(r.status).toBe("COMPLETED");
      expect(loopMock).toHaveBeenCalledTimes(1);
    });

    it("a sibling that never finishes inside the wait still starts fresh (unchanged)", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      PARK_WAIT.maxMs = 150;
      const runId = await seedRun(db, seed, "RUNNING");
      await siblingRowRunning(runId);
      loopMock.mockResolvedValue({ finalContent: "x", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
      const r = await stepIdx1(runId);
      expect(r.status).toBe("COMPLETED");
      expect(loopMock).toHaveBeenCalledTimes(1);
    });
  });

  // teyit #391 r2 Y-r2-2: a parked row whose approval is still PENDING must not be claimed (the model would be told "not decided
  // yet" and could finish the step without the action; the later approval then restores that step as COMPLETED).
  describe("Y-r2-2: a parked row with an undecided approval is not claimed", () => {
    it("the approval is still PENDING: the resuming worker stands down (the loop is not called, the row stays PENDING and marked); once it is APPROVED the same row is claimed and resumed", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      const ap = await mkApproval(runId, "PENDING");
      await pauseFirstLeg(runId, ap.id, 0.4);
      loopMock.mockReset();
      const early = await step(runId); // e.g. a job started by ANOTHER approval of the same run while this one is undecided
      expect(early.status).toBe("INTERRUPTED");
      expect(loopMock).not.toHaveBeenCalled();
      const [parked] = await stepRows(runId);
      expect(parked.status).toBe("PENDING");
      expect(parked.output).toMatchObject({ approvalPause: { approvalIds: [ap.id] } });
      await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
      loopMock.mockResolvedValue({ finalContent: "bought", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
      const late = await step(runId);
      expect(late.status).toBe("COMPLETED");
      expect(loopMock).toHaveBeenCalledTimes(1);
      expect(await stepRows(runId)).toHaveLength(1); // the SAME row
    });

    it("two approvals on the row, one decided and one still PENDING: not claimed until BOTH are decided", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      const a = await mkApproval(runId, "APPROVED");
      const b = await mkApproval(runId, "PENDING");
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES, 0.4) as never } });
        throw new ApprovalPauseInterrupt(runId, [a.id, b.id], 0.4);
      });
      await step(runId);
      loopMock.mockReset();
      expect((await step(runId)).status).toBe("INTERRUPTED");
      expect(loopMock).not.toHaveBeenCalled();
      await db.approval.update({ where: { id: b.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
      loopMock.mockResolvedValue({ finalContent: "bought", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
      expect((await step(runId)).status).toBe("COMPLETED");
      expect(loopMock).toHaveBeenCalledTimes(1);
    });
  });

  // O2 (md.18 (4); #374 Codex executor.ts:139): a worker that died AFTER claiming the paused row leaves a fresh claim marker. A
  // redelivery that crash recovery authorised (recoverCrashedRun 'resumed' = the CAS winner) takes the row over and resumes it ONCE;
  // an ordinary duplicate job still stands down.
  describe("O2: the worker died after claiming the paused row", () => {
    async function pausedThenClaimedByDeadWorker() {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      const ap = await mkApproval(runId, "PENDING");
      await pauseFirstLeg(runId, ap.id, 0.4);
      await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
      return { runId, ap };
    }
    /** `recoveryGeneration` = run.retryCount that recoverCrashedRun('resumed') returned; undefined = an ordinary (not recovered) delivery. */
    const stepAs = async (runId: string, workerId: string, recoveryGeneration?: number) => {
      const { runWithTenant } = await import("../../lib/tenant-context");
      return runWithTenant(seed.tenantId, () => executeStep(runId, STEP, 0, {}, new Map(), { workerId, ...(recoveryGeneration !== undefined ? { recoveryGeneration } : {}) }));
    };
    /** Leave the row exactly as a worker that died right after the claim does: RUNNING + a fresh claim stamped by `by` (generation `gen`). */
    async function killAfterClaim(runId: string, ap: { id: string }, by: string, gen = 0) {
      const { buildResumeClaimMarker } = await import("../../modules/pipeline/approval-resume");
      const [row] = await stepRows(runId);
      await db.runStep.update({ where: { id: row.id, ...tenantRun(runId) }, data: { status: "RUNNING", startedAt: new Date(), output: buildResumeClaimMarker(new Date(), by, [ap.id], gen) as never } });
    }

    it("a redelivery WITHOUT crash recovery stands down (an ordinary duplicate job) — unchanged", async () => {
      const { runId, ap } = await pausedThenClaimedByDeadWorker();
      await killAfterClaim(runId, ap, "job-1#0");
      loopMock.mockReset();
      const r = await stepAs(runId, "job-1#1");
      expect(r.status).toBe("INTERRUPTED");
      expect(loopMock).not.toHaveBeenCalled();
    });

    it("a redelivery that crash recovery authorised takes the row over and resumes it exactly once", async () => {
      const { runId, ap } = await pausedThenClaimedByDeadWorker();
      await killAfterClaim(runId, ap, "job-1#0");
      loopMock.mockReset();
      loopMock.mockResolvedValue({ finalContent: "bought", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
      const r = await stepAs(runId, "job-1#1", 1);
      expect(r.status).toBe("COMPLETED");
      expect(loopMock).toHaveBeenCalledTimes(1);
      const rows = await stepRows(runId);
      expect(rows).toHaveLength(1); // the SAME row, no second row, no fresh start asking for a new approval
      expect(rows[0].status).toBe("COMPLETED");
      expect(Number(rows[0].costUsd)).toBeCloseTo(0.5, 9);
      expect((loopMock.mock.calls[0][0] as LoopParams).resumeMessages!.slice(0, 3)).toEqual(PAUSED_MESSAGES);
    });

    it("two crash-recovered deliveries race for the dead worker's row: exactly one resumes", async () => {
      const { runId, ap } = await pausedThenClaimedByDeadWorker();
      await killAfterClaim(runId, ap, "job-1#0");
      loopMock.mockReset();
      // CI-FLAKY: the winner's loop used to take a fixed 100 ms; on a loaded runner the loser could start its claim AFTER the winner had
      // finished (no live claim and no paused row left), run fresh and call the loop a second time. Hold the winner's loop until the
      // loser has stood down, so the two deliveries really overlap.
      let releaseLoop!: () => void;
      const loopGate = new Promise<void>((res) => { releaseLoop = res; });
      loopMock.mockImplementation(async () => {
        await loopGate;
        return { finalContent: "bought", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 };
      });
      const pa = stepAs(runId, "job-1#1", 1);
      const pb = stepAs(runId, "job-2#1", 1);
      const standDown = (p: typeof pa) => p.then((r) => (r.status === "INTERRUPTED" ? r : new Promise<never>(() => {})));
      await Promise.race([standDown(pa), standDown(pb)]);
      releaseLoop();
      const [a, b] = await Promise.all([pa, pb]);
      expect(loopMock).toHaveBeenCalledTimes(1);
      expect([a.status, b.status].sort()).toEqual(["COMPLETED", "INTERRUPTED"]);
      expect(await stepRows(runId)).toHaveLength(1);
    });

    it("teyit #391 Dizi-2: a taken-over row carries its earlier legs in the returned cost (the runner's seed skips RUNNING rows)", async () => {
      const { runId, ap } = await pausedThenClaimedByDeadWorker();
      await killAfterClaim(runId, ap, "job-1#0");
      loopMock.mockReset();
      loopMock.mockResolvedValue({ finalContent: "bought", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
      const r = await stepAs(runId, "job-1#1", 1);
      expect(r.status).toBe("COMPLETED");
      expect(r.costUsd).toBeCloseTo(0.5, 9); // first leg 0.4 (dead worker's row) + this leg 0.1
    });

    it("teyit #391 Dizi-1: an ORDINARY resumer stamps its claim with the run's current generation, so a later crash-recovered delivery cannot take that LIVE claim over", async () => {
      const { runId, ap } = await pausedThenClaimedByDeadWorker();
      await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { retryCount: 1 } }); // a recovery already happened once
      loopMock.mockReset();
      loopMock.mockImplementation(async () => {
        await new Promise((res) => setTimeout(res, 300)); // the live resumer is busy while the recovered delivery arrives
        return { finalContent: "bought", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 };
      });
      const ordinary = stepAs(runId, "job-2#0"); // not crash-recovered
      await new Promise((res) => setTimeout(res, 120));
      const recovered = await stepAs(runId, "job-3#1", 1); // recovered delivery of generation 1
      expect(recovered.status).toBe("INTERRUPTED"); // stands down: the claim is live and of the SAME generation
      const done = await ordinary;
      expect(done.status).toBe("COMPLETED");
      expect(loopMock).toHaveBeenCalledTimes(1); // exactly one resumed leg
      void ap;
    });

    it("teyit #391 r2 O-yeni-1: a recovered delivery of ANOTHER job never takes over a live claim, even of an older generation — only a redelivery of the claimant's own job does", async () => {
      const { runId, ap } = await pausedThenClaimedByDeadWorker();
      await killAfterClaim(runId, ap, "job-2#0", 0); // job 2's live claim (generation 0)
      loopMock.mockReset();
      loopMock.mockResolvedValue({ finalContent: "bought", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
      const other = await stepAs(runId, "job-1#1", 1); // job 1 was redelivered and recovered (generation 1): job 2 is not its worker
      expect(other.status).toBe("INTERRUPTED");
      expect(loopMock).not.toHaveBeenCalled();
      const own = await stepAs(runId, "job-2#1", 1); // job 2's OWN redelivery takes over its earlier attempt's claim
      expect(own.status).toBe("COMPLETED");
      expect(loopMock).toHaveBeenCalledTimes(1);
    });

    it("a delivery never takes over a claim of its OWN (or a later) generation: that worker is live", async () => {
      const { runId, ap } = await pausedThenClaimedByDeadWorker();
      await killAfterClaim(runId, ap, "job-1#1", 1);
      loopMock.mockReset();
      const r = await stepAs(runId, "job-1#1", 1);
      expect(r.status).toBe("INTERRUPTED");
      expect(loopMock).not.toHaveBeenCalled();
    });
  });

  it("N9 double enqueue: two workers race to resume the same paused step -> the loop runs for ONE of them only (at most one resumption), on the one row", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.4);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    loopMock.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 150)); // the resumed leg takes a moment: the second worker arrives while it runs
      return { finalContent: "bought", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 1 };
    });
    const [a, b] = await Promise.all([step(runId), step(runId)]);
    expect(loopMock).toHaveBeenCalledTimes(2); // 1 = the paused leg, 1 = exactly ONE resumed leg
    expect([a.status, b.status].sort()).toEqual(["COMPLETED", "INTERRUPTED"]);
    const rows = await stepRows(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("COMPLETED");
  });

  // teyit #391 r2 Y-r2-2: a row with a still-PENDING approval is no longer claimed, so the PENDING wording of the guidance is
  // unreachable from the claim (its text is covered by the pure approval-resume tests); the decided kinds are what the model sees.
  it("guidance says what was decided: APPROVED -> run by the platform; REJECTED -> do not retry", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const a1 = await mkApproval(runId, "APPROVED");
    const a2 = await mkApproval(runId, "REJECTED");
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES) as never } });
      throw new ApprovalPauseInterrupt(runId, [a1.id, a2.id], 0.2);
    });
    await step(runId);
    loopMock.mockResolvedValueOnce({ finalContent: "x", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 });
    await step(runId);
    const text = (loopMock.mock.calls[1][0] as LoopParams).resumeMessages![3].content!;
    expect(text).toContain(a1.id);
    expect(text).toMatch(new RegExp(`${a2.id}[^\\n]*REJECTED[^\\n]*(do not|never)`, "i"));
  });

  it("a second pause of the resumed step: still ONE row, cost accumulates (paused leg 1 + leg 2)", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const a1 = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, a1.id, 0.3);
    await db.approval.update({ where: { id: a1.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } }); // decided after the park
    const a2 = await mkApproval(runId, "PENDING");
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES, 0.2) as never } });
      throw new ApprovalPauseInterrupt(runId, [a2.id], 0.2);
    });
    const r = await step(runId);
    expect(r.status).toBe("INTERRUPTED");
    expect(r.costUsd).toBeCloseTo(0.2, 9);
    const rows = await stepRows(runId);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].costUsd)).toBeCloseTo(0.5, 9);
    expect(rows[0].output).toMatchObject({ approvalPause: { approvalIds: [a2.id] } });
  });

  it("md.18 (11): a RESUMED step interrupted by /pause (or a takeover) goes back to its approval pause — same row, its first leg's cost counted, it resumes from the checkpoint and never restarts fresh", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const { HandoffInterrupt } = await import("../../modules/agent/claude");
    const { pausedStepsCostSeed } = await import("../../modules/pipeline/approval-resume");
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.4);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    const [paused] = await stepRows(runId);

    // the resumed leg is cut at a turn boundary by /pause (no handoff ledger): the loop has just persisted its checkpoint
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf([...PAUSED_MESSAGES, { role: "assistant", content: "more work" }], 0.5) as never } });
      throw new HandoffInterrupt(runId, "PAUSED", null, 0.1);
    });
    const cut = await step(runId);
    expect(cut.status).toBe("INTERRUPTED");
    expect(cut.stepId).toBe(paused.id);
    expect(cut.costUsd).toBeCloseTo(0.1, 9); // this leg only; the runner adds it
    let rows = await stepRows(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("PENDING");
    // back in the paused-for-approval shape: claimable again, and its spend (leg 1 + leg 2) counted by the run total
    expect(rows[0].output).toMatchObject({ approvalPause: { approvalIds: [ap.id] } });
    expect(Number(rows[0].costUsd)).toBeCloseTo(0.5, 9);
    expect(pausedStepsCostSeed(rows)).toBeCloseTo(0.5, 9);

    // the next pass continues THAT row from the persisted checkpoint: no fresh row, no second approval
    loopMock.mockResolvedValueOnce({ finalContent: "done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.05, totalToolCalls: 0 });
    const done = await step(runId);
    expect(done.status).toBe("COMPLETED");
    expect(done.stepId).toBe(paused.id);
    const params = loopMock.mock.calls[2][0] as LoopParams;
    expect(params.resumeMessages).toBeDefined();
    expect(JSON.stringify(params.resumeMessages)).toContain("more work"); // the checkpoint of the cut leg, not the first leg's
    rows = await stepRows(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("COMPLETED");
    expect(await db.approval.count({ where: { runId } })).toBe(1);
  });

  it("md.18 (11), control: a step interrupted while an open handoff exists keeps today's behaviour (no approval-pause marker written back)", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const { HandoffInterrupt } = await import("../../modules/agent/claude");
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.4);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    loopMock.mockImplementationOnce(async () => { throw new HandoffInterrupt(runId, "PAUSED", randomUUID(), 0.1); });
    const cut = await step(runId);
    expect(cut.status).toBe("INTERRUPTED");
    const rows = await stepRows(runId);
    expect(rows[0].status).toBe("PENDING");
    expect((rows[0].output as Record<string, unknown>).approvalPause).toBeUndefined();
  });

  it("md.18 (11), twice in a row: a re-parked step cut AGAIN stays the same row, the cost keeps adding up (leg1 + leg2 + leg3), one approval, finishes from the LAST checkpoint", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const { HandoffInterrupt } = await import("../../modules/agent/claude");
    const { pausedStepsCostSeed } = await import("../../modules/pipeline/approval-resume");
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.4);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    const [paused] = await stepRows(runId);
    const cutOnce = (note: string, checkpointCost: number, legCost: number) =>
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf([...PAUSED_MESSAGES, { role: "assistant", content: note }], checkpointCost) as never } });
        throw new HandoffInterrupt(runId, "PAUSED", null, legCost);
      });

    cutOnce("first cut", 0.5, 0.1);
    const c1 = await step(runId);
    expect(c1.status).toBe("INTERRUPTED");
    expect(c1.stepId).toBe(paused.id);
    cutOnce("second cut", 0.6, 0.1);
    const c2 = await step(runId);
    expect(c2.status).toBe("INTERRUPTED");
    expect(c2.stepId).toBe(paused.id); // still the SAME row, not a fresh one
    let rows = await stepRows(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("PENDING");
    expect(rows[0].output).toMatchObject({ approvalPause: { approvalIds: [ap.id] } });
    expect(Number(rows[0].costUsd)).toBeCloseTo(0.6, 9); // 0.4 + 0.1 + 0.1: nothing lost, nothing counted twice
    expect(pausedStepsCostSeed(rows)).toBeCloseTo(0.6, 9);

    loopMock.mockResolvedValueOnce({ finalContent: "done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.05, totalToolCalls: 0 });
    const done = await step(runId);
    expect(done.status).toBe("COMPLETED");
    expect(done.stepId).toBe(paused.id);
    expect(JSON.stringify((loopMock.mock.calls[3][0] as LoopParams).resumeMessages)).toContain("second cut");
    rows = await stepRows(runId);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].costUsd)).toBeCloseTo(0.65, 9);
    expect(await db.approval.count({ where: { runId } })).toBe(1);
  });

  it("md.18 (11), golden, flag OFF (live): a step cut at a turn boundary behaves as before — PENDING, no approval-pause marker, row cost untouched, this leg reports 0", async () => {
    delete process.env.EXACT_ACTION_APPROVAL;
    const { HandoffInterrupt } = await import("../../modules/agent/claude");
    const runId = await seedRun(db, seed, "RUNNING");
    loopMock.mockImplementationOnce(async () => { throw new HandoffInterrupt(runId, "PAUSED", null, 0.1); });
    const cut = await step(runId);
    expect(cut.status).toBe("INTERRUPTED");
    expect(cut.costUsd).toBe(0);
    const rows = await stepRows(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("PENDING");
    expect((rows[0].output as Record<string, unknown> | null)?.approvalPause).toBeUndefined();
    expect(Number(rows[0].costUsd ?? 0)).toBe(0);
  });

  // md.18 (11), teyit r4 ORTA: the REAL approval shape (a paid SPEND tool call, the approval written by executeTool with its action hash,
  // metadata.input filled), the REAL approved-call replay, the paid handler counted.
  describe("md.18 (11): a resumed step cut after its approved action RAN — the action never runs twice and is never reported as not run", () => {
    const paidHandler = vi.fn();
    const paidTool = {
      name: "paid_q", description: "paid tool (test)", inputSchema: { type: "object", properties: {} },
      meta: { requiresApproval: true, riskLevel: "medium" as const, moneyTouching: true },
      handler: (...a: unknown[]) => paidHandler(...a),
    };
    const RAN_RESULT = { ok: true, via: "paid-handler-result-marker" };
    type Govern = LoopParams["govContext"] & Record<string, unknown>;
    const DONE = { finalContent: "done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };

    /** Leg 1: the scripted loop asks the REAL executeTool for the paid call (opens the approval), persists its checkpoint, stops. */
    async function realFirstLeg(runId: string, tool: typeof paidTool = paidTool) {
      const { executeTool } = await import("../../modules/agent/tool-executor");
      const { approvalPauseText } = await import("../../modules/agent/approval-pause");
      connectorTools.list = [tool];
      let approvalId = "";
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        const ctx = { ...(p.govContext as Govern), extraTools: new Map([[tool.name, tool as never]]) };
        const res = await executeTool(tool.name, { q: "a" }, ctx as never);
        approvalId = res.approvalId as string;
        const messages = [
          { role: "user", content: p.userMessage },
          { role: "assistant", content: "calling", toolCalls: [{ id: "c1", name: tool.name, argumentsJson: '{"q":"a"}' }] },
          { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: approvalPauseText(approvalId) }) },
        ];
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(messages, 0.4) as never } });
        throw new ApprovalPauseInterrupt(runId, [approvalId], 0.4, []);
      });
      const first = await step(runId);
      expect(first.status).toBe("INTERRUPTED");
      expect(approvalId).not.toBe("");
      return approvalId;
    }
    // what the /decide handler does: the approval becomes APPROVED and the run goes back to RUNNING (the real gate had parked it in WAITING_APPROVAL)
    const approve = async (id: string) => {
      await db.approval.update({ where: { id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
      await db.run.updateMany({ where: { approvals: { some: { id } }, tenantId: seed.tenantId }, data: { status: "RUNNING" } });
    };
    const guidanceOf = (p: LoopParams) => String(p.resumeMessages!.at(-1)!.content);
    async function cutResumedLeg(runId: string) {
      const { HandoffInterrupt } = await import("../../modules/agent/claude");
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf([...p.resumeMessages!, { role: "assistant", content: "more work" }], 0.5) as never } });
        throw new HandoffInterrupt(runId, "PAUSED", null, 0.1);
      });
      return step(runId);
    }

    beforeEach(() => { paidHandler.mockReset(); paidHandler.mockResolvedValue(RAN_RESULT); });

    it("approved -> the step runs the action (count 1) -> /pause cuts it -> resumed: count still 1, no new approval, the result is in the model's context, told ALREADY RUN", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      const approvalId = await realFirstLeg(runId);
      await approve(approvalId);
      const [paused] = await stepRows(runId);

      const cut = await cutResumedLeg(runId);
      expect(cut.status).toBe("INTERRUPTED");
      expect(paidHandler).toHaveBeenCalledTimes(1);

      // a FRESH start (no resume checkpoint: what a lost re-park would cause) re-asks for the paid call, exactly like the real model would
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        if (!p.resumeMessages) {
          const { executeTool } = await import("../../modules/agent/tool-executor");
          await executeTool(paidTool.name, { q: "a" }, { ...(p.govContext as Govern), extraTools: new Map([[paidTool.name, paidTool as never]]) } as never);
        }
        return { ...DONE, totalCostUsd: 0.05 };
      });
      const done = await step(runId);
      expect(await db.approval.count({ where: { runId } })).toBe(1); // no new approval request (a fresh start would have opened a second one)
      expect(paidHandler).toHaveBeenCalledTimes(1); // THE ACTION NEVER RAN TWICE
      expect(done.status).toBe("COMPLETED");
      expect(done.stepId).toBe(paused.id);
      const p3 = loopMock.mock.calls[2][0] as LoopParams;
      expect(JSON.stringify(p3.resumeMessages)).toContain("paid-handler-result-marker"); // its result is in the model's context
      expect(guidanceOf(p3)).toMatch(/ALREADY RUN/);
      expect(guidanceOf(p3)).not.toMatch(/could NOT run/);
      expect(await stepRows(runId)).toHaveLength(1);
    });

    it("BRA-243: the replay and the resumed loop get ONLY the connector tools the agent lists (an unlisted installed tool is in neither)", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      replaySpy.mockClear();
      const runId = await seedRun(db, seed, "RUNNING");
      const approvalId = await realFirstLeg(runId);
      await approve(approvalId);
      // the tenant has installed one more connector tool that the agent does not list
      connectorTools.list = [paidTool, { ...paidTool, name: "mcp_unlisted_delete_all" }];
      loopMock.mockResolvedValueOnce(DONE);
      await step(runId);
      expect(replaySpy).toHaveBeenCalledTimes(1);
      const replayKeys = [...(replaySpy.mock.calls[0][0].extraTools as Map<string, unknown>).keys()];
      expect(replayKeys).toEqual([paidTool.name]);
      const resumedLoop = loopMock.mock.calls.at(-1)![0] as { extraTools?: Map<string, unknown> };
      expect([...(resumedLoop.extraTools?.keys() ?? [])]).toEqual([paidTool.name]);
    });

    it("the recorded outcome FAILED is reported as failed (not as not-run) and the action is not run again", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      paidHandler.mockRejectedValue(new Error("provider exploded"));
      const runId = await seedRun(db, seed, "RUNNING");
      const approvalId = await realFirstLeg(runId);
      await approve(approvalId);
      await cutResumedLeg(runId);
      loopMock.mockResolvedValueOnce(DONE);
      await step(runId);
      expect(paidHandler).toHaveBeenCalledTimes(1);
      const p3 = loopMock.mock.calls[2][0] as LoopParams;
      expect(guidanceOf(p3)).toMatch(/FAILED/);
      expect(guidanceOf(p3)).not.toMatch(/could NOT run/);
      expect(JSON.stringify(p3.resumeMessages)).toContain("provider exploded");
    });

    it("consumed but NO outcome recorded (a crash between spending the grant and writing the result): reported 'may have run, result unknown', never run again by the code", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      const approvalId = await realFirstLeg(runId);
      await approve(approvalId);
      await db.approval.update({ where: { id: approvalId, tenantId: seed.tenantId }, data: { consumedAt: new Date() } }); // the grant was spent; nothing else was written
      loopMock.mockResolvedValueOnce(DONE);
      await step(runId);
      expect(paidHandler).not.toHaveBeenCalled(); // the code never re-runs a possibly-run action
      const g = guidanceOf(loopMock.mock.calls[1][0] as LoopParams);
      expect(g).toMatch(/may have run/i);
      expect(g).toMatch(/result .*unknown|unknown/i);
      expect(g).toMatch(/Do NOT call it again without asking/);
      expect(await db.approval.count({ where: { runId } })).toBe(1);
    });

    it("write order: the grant is spent BEFORE the tool runs and the outcome is recorded AFTER it — a crash in between is exactly the 'no outcome recorded' branch above", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      const approvalId = await realFirstLeg(runId);
      await approve(approvalId);
      let seenInsideTool = false;
      paidHandler.mockImplementationOnce(async () => {
        const mid = await db.approval.findUniqueOrThrow({ where: { id: approvalId, tenantId: seed.tenantId } });
        seenInsideTool = mid.consumedAt !== null && (mid.metadata as Record<string, unknown>).execution === undefined;
        return RAN_RESULT;
      });
      loopMock.mockResolvedValueOnce(DONE);
      await step(runId);
      expect(paidHandler).toHaveBeenCalledTimes(1);
      expect(seenInsideTool).toBe(true); // spent (separate write) before the tool, outcome not yet written while it runs
      const after = await db.approval.findUniqueOrThrow({ where: { id: approvalId, tenantId: seed.tenantId } });
      expect((after.metadata as { execution?: { state?: string } }).execution?.state).toBe("RAN");
    });

    // teyit r4 B-1: an approved call that the replay could NOT run YET (rate limit / run not running) must still be replayable after the
    // step is cut and re-parked: the pause text stays in the checkpoint, so the next resume finds the call and runs it (once).
    it("B-1 DEFERRED (rate limit): the call is postponed -> /pause cuts the step -> resumed: the call is found again and runs ONCE, no 'not in the checkpoint', no new approval", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      // its own tool name: the per-minute counter is per tool and company, earlier tests' calls must not fill it
      const limited = { ...paidTool, name: "paid_q_limited", meta: { ...paidTool.meta, rateLimit: 1 } };
      const runId = await seedRun(db, seed, "RUNNING");
      const approvalId = await realFirstLeg(runId, limited);
      connectorTools.list = [limited];
      await approve(approvalId);
      const [paused] = await stepRows(runId);
      const filler = await db.toolCall.create({ data: { runStepId: paused.id, toolName: limited.name, input: {} as never, status: "COMPLETED" } }); // one call in the last minute: the limit is full

      const cut = await cutResumedLeg(runId);
      expect(cut.status).toBe("INTERRUPTED");
      expect(paidHandler).not.toHaveBeenCalled(); // postponed
      expect((await stepRows(runId))[0].output).toMatchObject({ approvalPause: { approvalIds: [approvalId] } });
      await db.toolCall.delete({ where: { id: filler.id } }); // the minute passes

      loopMock.mockResolvedValueOnce(DONE);
      const done = await step(runId);
      expect(done.status).toBe("COMPLETED");
      expect(paidHandler).toHaveBeenCalledTimes(1); // the approved action was NOT lost and ran exactly once
      expect(await db.approval.count({ where: { runId } })).toBe(1);
      const g = guidanceOf(loopMock.mock.calls[2][0] as LoopParams);
      expect(g).not.toMatch(/not in the checkpoint/i);
      expect(g).toMatch(/ALREADY RUN/);
    });

    it("B-1 NOT_RUN ('the run is not running'): same: cut and re-parked, the next resume runs the approved call ONCE, no new approval", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const { HandoffInterrupt } = await import("../../modules/agent/claude");
      const runId = await seedRun(db, seed, "RUNNING");
      const approvalId = await realFirstLeg(runId);
      await approve(approvalId);
      await db.run.updateMany({ where: { id: runId, tenantId: seed.tenantId }, data: { status: "PAUSED" } }); // the replay sees a run that is not RUNNING
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        await db.run.updateMany({ where: { id: runId, tenantId: seed.tenantId }, data: { status: "RUNNING" } }); // resumed by the operator meanwhile
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf([...p.resumeMessages!, { role: "assistant", content: "more work" }], 0.5) as never } });
        throw new HandoffInterrupt(runId, "PAUSED", null, 0.1);
      });
      const cut = await step(runId);
      expect(cut.status).toBe("INTERRUPTED");
      expect(paidHandler).not.toHaveBeenCalled(); // not run while the run was PAUSED

      loopMock.mockResolvedValueOnce(DONE);
      const done = await step(runId);
      expect(done.status).toBe("COMPLETED");
      expect(paidHandler).toHaveBeenCalledTimes(1);
      expect(await db.approval.count({ where: { runId } })).toBe(1);
      expect(guidanceOf(loopMock.mock.calls[2][0] as LoopParams)).not.toMatch(/not in the checkpoint/i);
    });

    // F8-RETURNS, 2026-12-27: the yes to a postponed action was forgotten when the step then waited for another question.
    describe("a postponed yes is not forgotten", () => {
      const limitedTool = (name: string) => ({ ...paidTool, name, meta: { ...paidTool.meta, rateLimit: 1 } });
      /** The step has asked for `first`, got its yes, found the limit full and then asks a second question. */
      async function postponedThenAsks(runId: string, first: ReturnType<typeof limitedTool>, second: { name: string; input: unknown }) {
        const { executeTool } = await import("../../modules/agent/tool-executor");
        const { approvalPauseText } = await import("../../modules/agent/approval-pause");
        const same = second.name === first.name;
        const firstId = await realFirstLeg(runId, first);
        const other = { ...paidTool, name: second.name };
        const tools = same ? [first] : [first, other];
        connectorTools.list = tools;
        await approve(firstId);
        const [row] = await stepRows(runId);
        const filler = await db.toolCall.create({ data: { runStepId: row.id, toolName: first.name, input: {} as never, status: "COMPLETED" } });
        let secondId = "";
        loopMock.mockImplementationOnce(async (p: LoopParams) => {
          await db.toolCall.deleteMany({ where: { id: filler.id } }); // the minute passes while the model works
          if (same) await db.approval.updateMany({ where: { id: firstId, tenantId: seed.tenantId }, data: { expiresAt: new Date(Date.now() - 1000) } });
          const ctx = { ...(p.govContext as Govern), extraTools: new Map(tools.map((t) => [t.name, t as never])) };
          const res = await executeTool(second.name, second.input, ctx as never);
          secondId = res.approvalId as string;
          const messages = [...p.resumeMessages!,
            { role: "assistant", content: "another", toolCalls: [{ id: "c2", name: second.name, argumentsJson: JSON.stringify(second.input) }] },
            { role: "tool", toolCallId: "c2", content: JSON.stringify({ error: approvalPauseText(secondId) }) }];
          await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(messages, 0.5) as never } });
          throw new ApprovalPauseInterrupt(runId, [secondId], 0.1, []);
        });
        expect((await step(runId)).status).toBe("INTERRUPTED");
        expect(paidHandler).not.toHaveBeenCalled();
        expect(secondId).toBeTruthy();
        expect(secondId).not.toBe(firstId);
        return { firstId, secondId };
      }

      it("the step then waits for another question: after that yes BOTH actions run, each exactly once", async () => {
        process.env.EXACT_ACTION_APPROVAL = "true";
        const runId = await seedRun(db, seed, "RUNNING");
        const { firstId, secondId } = await postponedThenAsks(runId, limitedTool("paid_keep_1"), { name: "paid_keep_2", input: { q: "b" } });
        await approve(secondId);
        loopMock.mockResolvedValueOnce(DONE);
        expect((await step(runId)).status).toBe("COMPLETED");
        expect(paidHandler.mock.calls.map((c) => (c[0] as { q: string }).q).sort()).toEqual(["a", "b"]);
        const g = guidanceOf(loopMock.mock.calls[2][0] as LoopParams);
        for (const id of [firstId, secondId]) expect(g).toContain(`(approval ${id}): APPROVED and ALREADY RUN`);
        expect(await db.approval.count({ where: { runId, consumedAt: null } })).toBe(0);
      });

      it("its time ran out and the same action was asked for again: only the newer yes runs, once", async () => {
        process.env.EXACT_ACTION_APPROVAL = "true";
        const runId = await seedRun(db, seed, "RUNNING");
        const { firstId, secondId } = await postponedThenAsks(runId, limitedTool("paid_keep_3"), { name: "paid_keep_3", input: { q: "a" } });
        // the older yes is good again: it must still not count beside the newer one
        await db.approval.updateMany({ where: { id: firstId, tenantId: seed.tenantId }, data: { expiresAt: new Date(Date.now() + 600_000) } });
        await approve(secondId);
        loopMock.mockResolvedValueOnce(DONE);
        const done = await step(runId);
        expect(done.status).toBe("COMPLETED");
        expect(paidHandler).toHaveBeenCalledTimes(1);
        expect(done.reasoning).not.toMatch(/was not done/);
        expect((await db.approval.findFirstOrThrow({ where: { id: secondId, tenantId: seed.tenantId } })).consumedAt).not.toBeNull();
      });

      it.each([["off", undefined], ["on", "true"]])("the model never comes back to it (RUN_TASK_EFFECTS %s): the step says what was not done and why", async (_l, effects) => {
        process.env.EXACT_ACTION_APPROVAL = "true";
        if (effects) process.env.RUN_TASK_EFFECTS = effects;
        try {
          const runId = await seedRun(db, seed, "RUNNING");
          const tool = limitedTool(`paid_keep_4${effects ?? ""}`);
          const id = await realFirstLeg(runId, tool);
          await approve(id);
          const [row] = await stepRows(runId);
          await db.toolCall.create({ data: { runStepId: row.id, toolName: tool.name, input: {} as never, status: "COMPLETED" } });
          loopMock.mockResolvedValueOnce(DONE);
          const done = await step(runId);
          expect(paidHandler).not.toHaveBeenCalled();
          expect(done.status).toBe(effects ? "FAILED" : "COMPLETED");
          const [after] = await stepRows(runId);
          expect(after.reasoning).toContain(`"${tool.name}" was approved but was not done`);
          expect(after.reasoning).toContain("Rate limit exceeded");
        } finally { delete process.env.RUN_TASK_EFFECTS; }
      });
    });

    it("the connector is not offered to the run any more when the yes comes: nothing was sent, and the person reads that", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      const tool = { ...paidTool, name: "paid_keep_1" };
      const id = await realFirstLeg(runId, tool);
      await approve(id);
      connectorTools.list = [];
      loopMock.mockResolvedValueOnce(DONE);
      await step(runId);
      expect(paidHandler).not.toHaveBeenCalled();
      const g = JSON.stringify((loopMock.mock.calls[1][0] as LoopParams).resumeMessages);
      expect(g).not.toMatch(/was run by the platform and failed/);
      expect((await stepRows(runId))[0].reasoning).toContain(`"${tool.name}" was approved but was not done`);
    });

    it("text consistency: 'no record' says ONE thing ('may have run, outcome unknown'), never also 'not run'; a recorded FAILED is given in the error field", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      const approvalId = await realFirstLeg(runId);
      await approve(approvalId);
      await db.approval.update({ where: { id: approvalId, tenantId: seed.tenantId }, data: { consumedAt: new Date() } });
      loopMock.mockResolvedValueOnce(DONE);
      await step(runId);
      const p2 = loopMock.mock.calls[1][0] as LoopParams;
      const toolMsg = JSON.stringify(p2.resumeMessages!.filter((m) => m.role === "tool"));
      expect(toolMsg).toMatch(/may have run/i);
      expect(toolMsg).not.toMatch(/was not run/i);
      expect(guidanceOf(p2)).toMatch(/MAY HAVE RUN/);
      expect(guidanceOf(p2)).not.toMatch(/could NOT run/i);
    });

    // teyit r4 B-5: the re-park write only happens while the row is still THIS worker's claim.
    it("B-5: a stuck old worker cut AFTER another worker took the row over does not overwrite the new claim (no second executor)", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const { HandoffInterrupt } = await import("../../modules/agent/claude");
      const { buildResumeClaimMarker } = await import("../../modules/pipeline/approval-resume");
      const runId = await seedRun(db, seed, "RUNNING");
      const approvalId = await realFirstLeg(runId);
      await approve(approvalId);
      const [paused] = await stepRows(runId);
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        // while this worker is stuck, a crash-recovered delivery took the row over: a NEW claim (other worker, new time)
        await db.runStep.update({ where: { id: paused.id }, data: { status: "RUNNING", startedAt: new Date(Date.now() + 5), output: buildResumeClaimMarker(new Date(), "job-2#0", [approvalId], 1) as never } });
        throw new HandoffInterrupt(runId, "PAUSED", null, 0.1);
      });
      const cut = await step(runId);
      expect(cut.status).toBe("INTERRUPTED");
      const [row] = await stepRows(runId);
      expect(row.status).toBe("RUNNING"); // the newer claim stands
      expect(row.output).toMatchObject({ approvalResume: { by: "job-2#0" } });
      expect((row.output as Record<string, unknown>).approvalPause).toBeUndefined();
    });
  });

  it("md.18 (11), after a TAKEOVER (a recovered worker took over the dead worker's claimed row): cut again -> re-parked on the same row, the earlier legs stay in the row total and the reported cost carries them", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const { HandoffInterrupt } = await import("../../modules/agent/claude");
    const { buildResumeClaimMarker, pausedStepsCostSeed } = await import("../../modules/pipeline/approval-resume");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.4);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    const [row] = await stepRows(runId);
    await db.runStep.update({ where: { id: row.id, ...tenantRun(runId) }, data: { status: "RUNNING", startedAt: new Date(), output: buildResumeClaimMarker(new Date(), "job-1#0", [ap.id], 0) as never } });
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf([...PAUSED_MESSAGES, { role: "assistant", content: "after takeover" }], 0.5) as never } });
      throw new HandoffInterrupt(runId, "PAUSED", null, 0.1);
    });
    const cut = await runWithTenant(seed.tenantId, () => executeStep(runId, STEP, 0, {}, new Map(), { workerId: "job-1#1", recoveryGeneration: 1 }));
    expect(cut.status).toBe("INTERRUPTED");
    expect(cut.stepId).toBe(row.id);
    expect(cut.costUsd).toBeCloseTo(0.5, 9); // the runner's seed skipped the RUNNING row: this call carries the earlier 0.4 + its own 0.1
    const rows = await stepRows(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("PENDING");
    expect(rows[0].output).toMatchObject({ approvalPause: { approvalIds: [ap.id] } });
    expect(Number(rows[0].costUsd)).toBeCloseTo(0.5, 9); // 0.4 + 0.1, once
    expect(pausedStepsCostSeed(rows)).toBeCloseTo(0.5, 9);
    expect(await db.approval.count({ where: { runId } })).toBe(1);
  });

  it("BRA-335 K7, after a TAKEOVER the step then FAILS: the dead worker's earlier legs (0.4) are NOT lost: the row and the reported cost carry them plus this leg's paid 0.1", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const { buildResumeClaimMarker } = await import("../../modules/pipeline/approval-resume");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.4);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    const [row] = await stepRows(runId);
    await db.runStep.update({ where: { id: row.id, ...tenantRun(runId) }, data: { status: "RUNNING", startedAt: new Date(), output: buildResumeClaimMarker(new Date(), "job-1#0", [ap.id], 0) as never } });
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      (p.govContext as unknown as { onPaid?: (d: number) => void }).onPaid?.(0.1);
      throw new Error("provider chain exhausted after the takeover");
    });
    const failed = await runWithTenant(seed.tenantId, () => executeStep(runId, STEP, 0, {}, new Map(), { workerId: "job-1#1", recoveryGeneration: 1 }));
    expect(failed.status).toBe("FAILED");
    expect(failed.costUsd).toBeCloseTo(0.5, 9); // carried 0.4 + live 0.1 (the runner's seed skipped the RUNNING row)
    const rows = await stepRows(runId);
    expect(rows).toHaveLength(1);
    expect(Number(rows[0].costUsd)).toBeCloseTo(0.5, 6);
  });

  it("unreadable checkpoint (default-deny): the step runs FRESH on a NEW row, the old paused row is closed FAILED with the reason, nothing runs silently", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.4);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    const [paused] = await stepRows(runId);
    await db.runStep.update({ where: { id: paused.id }, data: { transcript: { messages: "garbage" } as never } });

    loopMock.mockResolvedValueOnce({ finalContent: "fresh", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
    const r = await step(runId);
    const params = loopMock.mock.calls[1][0] as LoopParams;
    expect(params.resumeMessages).toBeUndefined();
    expect(r.stepId).not.toBe(paused.id);
    const rows = await stepRows(runId);
    expect(rows).toHaveLength(2);
    const old = rows.find((x) => x.id === paused.id)!;
    expect(old.status).toBe("FAILED");
    expect(old.error).toMatch(/checkpoint/i);
  });

  it("Codex P2 / unreadable checkpoint: the paused step's APPROVED, unconsumed grant is REVOKED, so the fresh run cannot consume it — it must ask again", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.4);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), nonce: "n-1", actionHash: "v1:test", expiresAt: new Date(Date.now() + 600_000), decidedAt: new Date() } });
    const [paused] = await stepRows(runId);
    await db.runStep.update({ where: { id: paused.id }, data: { transcript: { messages: "garbage" } as never } });
    loopMock.mockResolvedValueOnce({ finalContent: "fresh", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
    await step(runId);
    const after = await db.approval.findUniqueOrThrow({ where: { id: ap.id, tenantId: seed.tenantId } });
    expect(after.consumedAt).not.toBeNull(); // consumeGrant only takes rows with consumedAt NULL
    expect(after.status).toBe("APPROVED"); // the human's decision itself is untouched
  });

  it("Codex P2 / race: the approval is decided before the original worker parked its row (RUNNING, no marker yet): the resuming worker WAITS for the park and resumes that row — no second execution", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    PARK_WAIT.maxMs = 3_000; PARK_WAIT.pollMs = 25; // below the 5 s test timeout, so a missed park fails on the assertion, not on a timeout
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.4);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    const [paused] = await stepRows(runId);
    const marker = paused.output;
    await db.runStep.update({ where: { id: paused.id }, data: { status: "RUNNING", output: Prisma.DbNull } }); // the original worker is still finishing its turn
    setTimeout(() => { void db.runStep.update({ where: { id: paused.id }, data: { status: "PENDING", output: marker as never } }).catch((e: unknown) => console.log("TIMER-ERR", String(e))); }, 200); // ... and parks a moment later
    loopMock.mockResolvedValueOnce({ finalContent: "bought", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 1 });
    const r = await step(runId);
    expect((loopMock.mock.calls[1][0] as LoopParams).resumeMessages).toBeDefined(); // resumed, not started from scratch
    expect(r.stepId).toBe(paused.id);
    expect(await stepRows(runId)).toHaveLength(1);
  });

  it("race, no park ever comes (the original worker died): after the bounded wait the step starts FRESH as before (legacy behaviour, new approval)", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    PARK_WAIT.maxMs = 150; PARK_WAIT.pollMs = 25;
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.4);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    const [paused] = await stepRows(runId);
    await db.runStep.update({ where: { id: paused.id }, data: { status: "RUNNING", output: Prisma.DbNull } });
    loopMock.mockResolvedValueOnce({ finalContent: "fresh", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
    await step(runId);
    expect((loopMock.mock.calls[1][0] as LoopParams).resumeMessages).toBeUndefined();
    expect(await stepRows(runId)).toHaveLength(2);
  });

  it("Codex P2 / race, the other side: if a newer row of the same step already exists when the original worker reaches its park, it does NOT park (no stranded pause marker)", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    let originalId = "";
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      originalId = p.govContext.runStepId;
      await db.runStep.update({ where: { id: originalId }, data: { transcript: checkpointOf(PAUSED_MESSAGES, 0.4) as never } });
      const row = await db.runStep.findUniqueOrThrow({ where: { id: originalId } });
      // a resumed worker (started by an early decision) already created its own row for this step
      await db.runStep.create({ data: { ...(row as never as Record<string, never>), id: randomUUID(), status: "RUNNING", createdAt: new Date(Date.now() + 1000), transcript: undefined, output: undefined } });
      throw new ApprovalPauseInterrupt(runId, [ap.id], 0.4);
    });
    await step(runId);
    const original = await db.runStep.findUniqueOrThrow({ where: { id: originalId } });
    expect(original.status).toBe("FAILED");
    expect(original.error).toMatch(/superseded/i);
    expect(original.output).not.toMatchObject({ approvalPause: expect.anything() });
  });

  // BRA-227 PR-2b-2 (A, md.18 (5)): the decision-before-park race. The approval is decided while the original worker is still
  // finishing its turn. The resuming job would wait (30 s) for a park; instead the ORIGINAL worker, at its park point, sees that
  // every approval of its pause is already APPROVED and carries on itself: one worker, one resumption, no wait.
  // md.18 (5), the decision-before-park race, stays OPEN. An in-process resume by the original worker was tried and withdrawn (teyit
  // #391 Y-1/Y-2: the decision still queued its own job, so two live executors could carry one run, and the resume ignored the run's
  // state). Invariant kept: the original worker PARKS and leaves; the decision's own job resumes the step.
  describe("A: the approval was decided before the original worker parked (no in-process resume)", () => {
    const decide = async (id: string, status: "APPROVED" | "REJECTED") => db.approval.update({ where: { id, tenantId: seed.tenantId }, data: { status, decidedBy: await decider(db, seed), decidedAt: new Date() } });
    /** First leg whose approval(s) get decided WHILE the loop is still running (before the interrupt is thrown). */
    async function pauseWithEarlyDecision(runId: string, ids: string[], decideFn: () => Promise<unknown>, cost = 0.4) {
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES, cost) as never } });
        await decideFn();
        throw new ApprovalPauseInterrupt(runId, ids, cost);
      });
    }
    const secondLeg = () => loopMock.mockImplementationOnce(async () => ({ finalContent: "bought", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 1 }));

    it("all approvals already APPROVED at the park: the worker still PARKS and leaves (ONE live job); the decision's job resumes the same row", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      const ap = await mkApproval(runId, "PENDING");
      await pauseWithEarlyDecision(runId, [ap.id], () => decide(ap.id, "APPROVED"));
      const first = await step(runId);
      expect(first.status).toBe("INTERRUPTED");
      expect(first.costUsd).toBeCloseTo(0.4, 9); // this leg only
      expect(loopMock).toHaveBeenCalledTimes(1); // NO in-process second leg
      let rows = await stepRows(runId);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe("PENDING");
      expect(rows[0].output).toMatchObject({ approvalPause: { approvalIds: [ap.id] } });
      // the decision's own job finds the parked row and resumes it
      secondLeg();
      const late = await step(runId);
      expect(loopMock).toHaveBeenCalledTimes(2);
      const params = loopMock.mock.calls[1][0] as LoopParams;
      expect(params.resumeMessages!.slice(0, 3)).toEqual(PAUSED_MESSAGES);
      expect(late.status).toBe("COMPLETED");
      rows = await stepRows(runId);
      expect(rows).toHaveLength(1);
      expect(late.stepId).toBe(rows[0].id);
      expect(Number(rows[0].costUsd)).toBeCloseTo(0.5, 9);
    });

    it("one approval APPROVED but another still PENDING: the step parks as before (the last decision resumes it)", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      const a = await mkApproval(runId, "PENDING");
      const b = await mkApproval(runId, "PENDING");
      await pauseWithEarlyDecision(runId, [a.id, b.id], () => decide(a.id, "APPROVED"));
      const r = await step(runId);
      expect(r.status).toBe("INTERRUPTED");
      expect(loopMock).toHaveBeenCalledTimes(1);
      const [row] = await stepRows(runId);
      expect(row.status).toBe("PENDING");
      expect(row.output).toMatchObject({ approvalPause: { approvalIds: [a.id, b.id] } });
    });

    it("a REJECTED approval: the step parks as before (the rejection cancels the run)", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      const ap = await mkApproval(runId, "PENDING");
      await pauseWithEarlyDecision(runId, [ap.id], () => decide(ap.id, "REJECTED"));
      const r = await step(runId);
      expect(r.status).toBe("INTERRUPTED");
      expect(loopMock).toHaveBeenCalledTimes(1);
      expect((await stepRows(runId))[0].status).toBe("PENDING");
    });
  });

  it("GOLDEN, flag OFF (live): a leftover paused-looking row is ignored; a NEW row is created and the loop gets no resume messages and no stopOnApproval", async () => {
    delete process.env.EXACT_ACTION_APPROVAL;
    const runId = await seedRun(db, seed, "RUNNING");
    await db.runStep.create({
      data: { runId, agentId: (await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId } })).id, stepIndex: 0, name: "buy", status: "PENDING", reasoning: "", input: {}, transcript: checkpointOf(PAUSED_MESSAGES) as never, output: { approvalPause: { approvalIds: ["x"] } } as never },
    });
    loopMock.mockResolvedValueOnce({ finalContent: "ok", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0 });
    const r = await step(runId);
    const params = loopMock.mock.calls[0][0] as LoopParams;
    expect(params.resumeMessages).toBeUndefined();
    expect(params.govContext.stopOnApproval).toBeUndefined();
    expect(r.status).toBe("COMPLETED");
    expect(await stepRows(runId)).toHaveLength(2);
  });

  it("GOLDEN, flag OFF: a loop that ends with an error text (the old behaviour) still writes the step COMPLETED", async () => {
    delete process.env.EXACT_ACTION_APPROVAL;
    const runId = await seedRun(db, seed, "RUNNING");
    loopMock.mockResolvedValueOnce({ finalContent: "waiting for approval", turns: [{ toolCalls: [{ id: "c1", name: "paid_x", input: {}, output: null, durationMs: 1, error: "Action paused — waiting for spend approval (approval id AP)" }] }], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 1 });
    const r = await step(runId);
    expect(r.status).toBe("COMPLETED");
    expect((await stepRows(runId))[0].status).toBe("COMPLETED");
  });
});
