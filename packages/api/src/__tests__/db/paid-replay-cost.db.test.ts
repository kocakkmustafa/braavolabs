/**
 * BRA-227 PR-4b (B8, "after the replay the step is cut and NOT re-parked"): the amount a replayed paid call spent in a resumed step is
 * part of the cost this leg reports, whatever way the leg ends. Real Postgres; only the agent loop is scripted.
 *   case 1: an open handoff ledger exists (`repark === false`)
 *   case 2: the row is no longer this worker's claim (the re-park update matches nothing): the row is NOT overwritten, the amount travels in
 *           the returned leg cost (counting twice is accepted, losing it is not)
 *   control: the normal re-park still carries it
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { PARK_WAIT } from "../../modules/pipeline/approval-resume";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed, decider } from "./db-harness";

bindEnvToTestDb();

const loopMock = vi.hoisted(() => vi.fn());
const LIMITS = vi.hoisted(() => ({}) as Record<string, number>);
vi.mock("../../modules/agent/claude", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => loopMock(...a) };
});
vi.mock("../../modules/approval/paid-spend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/approval/paid-spend")>();
  return { ...actual, PAID_CALLS_PER_MINUTE: LIMITS };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
const connectorTools = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("../../modules/marketplace/dynamic-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/marketplace/dynamic-tools")>();
  return { ...actual, listConnectorToolsForTenant: async () => connectorTools.list };
});

const d = hasTestDb ? describe : describe.skip;
const PAID_USD = 0.3;
type LoopParams = { userMessage: string; resumeMessages?: Array<{ role: string; content?: string }>; budgetUsd: number; govContext: Record<string, unknown> & { runStepId: string } };

d("B8: a replayed paid amount is never lost when the resumed leg is cut without a re-park", () => {
  let db: PrismaClient;
  let seed: Seed;
  let executeStep: typeof import("../../modules/pipeline/executor").executeStep;
  let ApprovalPauseInterrupt: typeof import("../../modules/agent/claude").ApprovalPauseInterrupt;
  let HandoffInterrupt: typeof import("../../modules/agent/claude").HandoffInterrupt;
  let createPaidSpend: typeof import("../../modules/approval/paid-spend").createPaidSpend;
  let executeToolFn: typeof import("../../modules/agent/tool-executor").executeTool;
  const STEP = { name: "buy", agentRole: "buyer", order: 0 };
  const handler = vi.fn();
  const tool = {
    name: "paid_b8", description: "paid tool (test)", inputSchema: { type: "object", properties: { q: { type: "string" } } },
    meta: { requiresApproval: false, riskLevel: "medium" as const, moneyTouching: true, estimateCostUsd: () => PAID_USD },
    handler: (...a: unknown[]) => handler(...a),
  };
  const step = async (runId: string) => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    return runWithTenant(seed.tenantId, () => executeStep(runId, STEP, 0, {}));
  };
  const rowsOf = (runId: string) => db.runStep.findMany({ where: { runId, stepIndex: 0, run: { tenantId: seed.tenantId } } });

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "b8");
    await db.agent.create({ data: { id: randomUUID(), companyId: seed.companyId, name: "Buyer", role: "buyer", systemPrompt: "sys", tools: ["paid_b8"], autonomy: "AUTONOMOUS" } });
    ({ executeStep } = await import("../../modules/pipeline/executor"));
    ({ ApprovalPauseInterrupt, HandoffInterrupt } = await import("../../modules/agent/claude"));
    ({ createPaidSpend } = await import("../../modules/approval/paid-spend"));
    ({ executeTool: executeToolFn } = await import("../../modules/agent/tool-executor"));
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });
  beforeEach(() => {
    loopMock.mockReset();
    handler.mockReset();
    handler.mockResolvedValue({ ok: true });
    PARK_WAIT.maxMs = 150;
    PARK_WAIT.pollMs = 25;
    process.env.EXACT_ACTION_APPROVAL = "true";
    connectorTools.list = [tool];
    for (const k of Object.keys(LIMITS)) delete LIMITS[k];
    LIMITS.paid_b8 = 5;
  });
  afterEach(() => { delete process.env.EXACT_ACTION_APPROVAL; connectorTools.list = []; });

  /** leg 1 opens the paid card through the real executeTool and parks; then the human approves. Returns the run id. */
  async function parkedAndApproved() {
    const runId = await seedRun(db, seed, "RUNNING");
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd: 5 } });
    let approvalId = "";
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      const sb = p.govContext.spendBudget as { limitMicros: number | null; seedMicros: number };
      const spend = createPaidSpend({ limitMicros: sb.limitMicros, seedMicros: sb.seedMicros, loopLlmMicros: () => 0, onCharge: () => {} });
      const res = await executeToolFn("paid_b8", { q: "a" }, { ...(p.govContext as never), spend, extraTools: new Map([[tool.name, tool as never]]) });
      approvalId = res.approvalId as string;
      const messages = [
        { role: "user", content: p.userMessage },
        { role: "assistant", content: "calling", toolCalls: [{ id: "c1", name: "paid_b8", argumentsJson: '{"q":"a"}' }] },
        { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: approvalPauseText(approvalId) }) },
      ];
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: { messages, turn: 1, toolUseMode: "native", costSoFarUsd: 0.4, systemPromptHash: "h", truncated: false } as never } });
      throw new ApprovalPauseInterrupt(runId, [approvalId], 0.4, []);
    });
    const first = await step(runId);
    expect(first.status).toBe("INTERRUPTED");
    await db.approval.update({ where: { id: approvalId, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { status: "RUNNING" } });
    return runId;
  }

  it("case 1 (open handoff ledger, no re-park): the replayed 0.30 is in the leg cost the step returns (RED before the fix: 0)", async () => {
    const runId = await parkedAndApproved();
    loopMock.mockImplementationOnce(async () => { throw new HandoffInterrupt(runId, "PAUSED", randomUUID(), 0.1); });
    const cut = await step(runId);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(cut.status).toBe("INTERRUPTED");
    expect(cut.costUsd).toBeGreaterThanOrEqual(PAID_USD - 1e-9);
  });

  it("case 2 (ownership lost before the re-park): the row is NOT overwritten, the replayed 0.30 travels in the returned leg cost", async () => {
    const runId = await parkedAndApproved();
    const [parked] = await rowsOf(runId);
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      // another worker "took the row over" meanwhile: the re-park update (RUNNING + this claim's startedAt) matches nothing
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { startedAt: new Date(0) } });
      throw new HandoffInterrupt(runId, "PAUSED", null, 0.1);
    });
    const cut = await step(runId);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(cut.status).toBe("INTERRUPTED");
    expect(cut.costUsd).toBeGreaterThanOrEqual(PAID_USD - 1e-9);
    const [after] = await rowsOf(runId);
    expect(after.id).toBe(parked.id);
    expect(after.status).toBe("RUNNING"); // not overwritten with the park shape
    expect(Number(after.costUsd)).toBeCloseTo(Number(parked.costUsd), 9); // the cost on the row is untouched
  });

  // BRA-335 PR-1 (r2): the loop REPORTS its paid amounts (onPaid) in these two exits; the figures must stay exactly what they were.
  const reportPaid = (p: LoopParams, usd: number) => (p.govContext as { onPaid?: (d: number) => void }).onPaid?.(usd);

  it("BRA-335 re-park with onPaid CALLED: the leg cost and the row total are the same figures as without it (the notification is not added on top)", async () => {
    const runId = await parkedAndApproved();
    loopMock.mockImplementationOnce(async (p: LoopParams) => { reportPaid(p, 0.1); throw new HandoffInterrupt(runId, "PAUSED", null, 0.1); });
    const cut = await step(runId);
    expect(cut.status).toBe("INTERRUPTED");
    expect(cut.costUsd).toBeCloseTo(0.1 + PAID_USD, 9); // costSoFar + replayed paid call, exactly as the control below
    const [row] = await rowsOf(runId);
    expect(row.status).toBe("PENDING");
    expect(Number(row.costUsd)).toBeCloseTo(0.4 + 0.1 + PAID_USD, 6);
  });

  it("BRA-335 claim lost with onPaid CALLED: the row is NOT written (no cost either); the amount travels in the returned leg cost only", async () => {
    const runId = await parkedAndApproved();
    const [parked] = await rowsOf(runId);
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { startedAt: new Date(0) } }); // another worker took the row over
      reportPaid(p, 0.05); // BRA-335 PR-2: paid after the claim was lost: the live write is skipped (the row is no longer this worker's claim)
      throw new HandoffInterrupt(runId, "PAUSED", null, 0.1);
    });
    const cut = await step(runId);
    expect(cut.status).toBe("INTERRUPTED");
    expect(cut.costUsd).toBeGreaterThanOrEqual(PAID_USD + 0.05 - 1e-9);
    const [after] = await rowsOf(runId);
    expect(after.id).toBe(parked.id);
    expect(after.status).toBe("RUNNING");
    expect(Number(after.costUsd)).toBeCloseTo(Number(parked.costUsd), 9); // untouched: the cost write belongs to the not-re-parked branch only
  });

  it("control (normal re-park): the replayed amount is on the row and in the leg cost, as before", async () => {
    const runId = await parkedAndApproved();
    loopMock.mockImplementationOnce(async () => { throw new HandoffInterrupt(runId, "PAUSED", null, 0.1); });
    const cut = await step(runId);
    expect(cut.costUsd).toBeCloseTo(0.1 + PAID_USD, 6);
    const [row] = await rowsOf(runId);
    expect(Number(row.costUsd)).toBeCloseTo(0.4 + 0.1 + PAID_USD, 6);
  });
});
