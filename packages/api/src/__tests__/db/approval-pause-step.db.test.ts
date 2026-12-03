/**
 * BRA-227 PR-1 — executeStep keeps a step that paused for approval PENDING (never COMPLETED) and resumes it ON ITS OWN
 * ROW after the decision. Real Postgres; ONLY the agent loop is scripted (it behaves like the real loop with
 * govContext.stopOnApproval: persists its checkpoint, then throws ApprovalPauseInterrupt).
 *
 * Flag EXACT_ACTION_APPROVAL ON is the state model's only switch. Flag OFF (live) executeStep is the old one:
 * golden cases at the end.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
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
    await db.agent.create({ data: { id: randomUUID(), companyId: seed.companyId, name: "Buyer", role: "buyer", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    ({ executeStep } = await import("../../modules/pipeline/executor"));
    ({ ApprovalPauseInterrupt } = await import("../../modules/agent/claude"));
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });
  beforeEach(() => loopMock.mockReset());
  afterEach(() => { delete process.env.EXACT_ACTION_APPROVAL; });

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

  it("resume after APPROVED: SAME row (no second row), loop seeded from the checkpoint + a guidance note that says APPROVED, completes with cost = paused leg + new leg", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.4);
    const [paused] = await stepRows(runId);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedAt: new Date() } });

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

  it("N9 double enqueue: two workers race to resume the same paused step -> the loop runs for ONE of them only (at most one resumption), on the one row", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "PENDING");
    await pauseFirstLeg(runId, ap.id, 0.4);
    await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedAt: new Date() } });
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

  it("guidance says what is still undecided: PENDING -> do not call yet; REJECTED -> do not retry", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const a1 = await mkApproval(runId, "PENDING");
    const a2 = await mkApproval(runId, "REJECTED");
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(PAUSED_MESSAGES) as never } });
      throw new ApprovalPauseInterrupt(runId, [a1.id, a2.id], 0.2);
    });
    await step(runId);
    loopMock.mockResolvedValueOnce({ finalContent: "x", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 });
    await step(runId);
    const text = (loopMock.mock.calls[1][0] as LoopParams).resumeMessages![3].content!;
    expect(text).toMatch(new RegExp(`${a1.id}[^\\n]*PENDING[^\\n]*(do not|not yet)`, "i"));
    expect(text).toMatch(new RegExp(`${a2.id}[^\\n]*REJECTED[^\\n]*(do not|never)`, "i"));
  });

  it("a second pause of the resumed step: still ONE row, cost accumulates (paused leg 1 + leg 2)", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const a1 = await mkApproval(runId, "APPROVED");
    await pauseFirstLeg(runId, a1.id, 0.3);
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

  it("unreadable checkpoint (default-deny): the step runs FRESH on a NEW row, the old paused row is closed FAILED with the reason, nothing runs silently", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const runId = await seedRun(db, seed, "RUNNING");
    const ap = await mkApproval(runId, "APPROVED");
    await pauseFirstLeg(runId, ap.id, 0.4);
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
