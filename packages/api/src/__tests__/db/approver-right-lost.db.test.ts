/**
 * SH-RIGHTS2: a yes falls with the right to give it. When the person who said yes was removed from the workspace, lost the
 * role, or the key they said it with was taken away before the yes is used, the action is not done and the question is asked
 * again; the new card says why. Real Postgres, as the schema owner and as aicos_app. The end-to-end block needs Redis too.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalPauseInterrupt } from "../../modules/agent/claude";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const loopMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../modules/agent/claude")>(), runAgentLoop: (...a: unknown[]) => loopMock(...a) }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
const connectorTools = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("../../modules/marketplace/dynamic-tools", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../modules/marketplace/dynamic-tools")>(), listConnectorToolsForTenant: async () => connectorTools.list }));

type Msg = { role: "user" | "assistant" | "tool"; content: string; toolCallId?: string; toolCalls?: Array<{ id: string; name: string; input: unknown }> };
type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
const acted = vi.fn();
const tool = {
  name: "act_x", description: "side effect (test)", inputSchema: { type: "object", properties: {} },
  meta: { requiresApproval: true, riskLevel: "medium" as const, moneyTouching: false },
  handler: async (input: unknown) => { acted(input); return { ok: true, via: "handler" }; },
};
const LONG = 120_000;
/** The form of a public key; nobody signs with it. */
const publicKey = () => "04" + randomBytes(64).toString("hex");
const WHY = "approver_right_lost";

describe.skipIf(!hasTestDb)("a yes falls with the right to give it", () => {
  let db: PrismaClient;
  let seed: Seed;
  let agentId: string;
  const inTenant = async <T,>(fn: () => Promise<T>) => (await import("../../lib/tenant-context")).runWithTenant(seed.tenantId, fn);

  /** An admin of the workspace; `lose` takes the right away again. */
  async function person() {
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId, role: "MEMBER" } });
    return userId;
  }
  type Loss = "removed" | "role" | "account" | "phone" | "computer";
  /** The key the yes came with, live at that time. */
  async function yesColumns(userId: string, loss: Loss | null) {
    const base = { status: "APPROVED" as const, decidedBy: userId, decidedAt: new Date() };
    const before = new Date(Date.now() - 60_000);
    if (loss === "phone") {
      const deviceId = randomUUID();
      await db.deviceCredential.create({ data: { publicKey: publicKey(), tenantId: seed.tenantId, userId, sessionId: randomUUID(), phoneSession: randomUUID(),
        challengeHash: randomBytes(32).toString("hex"), deviceId, keyId: randomUUID(), authorizedAt: before, enrolledAt: before, validUntil: new Date(before.getTime() + 60_000) } });
      return { ...base, decidedChannel: "phone", decidedClientId: deviceId };
    }
    if (loss === "computer") {
      const computerId = randomUUID();
      await db.executorCredential.create({ data: { computerId, tenantId: seed.tenantId, userId, keyId: randomUUID(), publicKey: publicKey(), enrolledAt: before } });
      return { ...base, decidedChannel: "desktop", decidedClientId: computerId };
    }
    return base;
  }
  async function lose(userId: string, loss: Loss) {
    const mine = { tenantId: seed.tenantId, userId };
    if (loss === "removed") await db.companyMember.deleteMany({ where: mine });
    if (loss === "role") await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
    if (loss === "account") await db.user.delete({ where: { id: userId } });
    if (loss === "phone") await db.deviceCredential.updateMany({ where: mine, data: { revokedAt: new Date() } });
    if (loss === "computer") await db.executorCredential.updateMany({ where: mine, data: { revokedAt: new Date() } });
  }
  const LOSSES: Loss[] = ["removed", "role", "account", "phone", "computer"];
  const cards = (runId: string) => db.approval.findMany({ where: { runId, tenantId: seed.tenantId }, orderBy: { createdAt: "asc" } });

  /** The old yes is over for good, one new question is open and says why, the run waits for it. */
  async function expectAskedAgain(runId: string, oldId: string) {
    const rows = await cards(runId);
    const old = rows.find((r) => r.id === oldId)!;
    expect(old).toMatchObject({ status: "EXPIRED", consumedAt: null, metadata: { closedBy: "system:right_lost" } });
    const open = rows.filter((r) => r.status === "PENDING");
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ metadata: { askedAgain: WHY }, decidedBy: null });
    expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("WAITING_APPROVAL");
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, action: "approval.right_lost", resourceId: oldId } })).toBe(1);
    const { runDetailApproval } = await import("../../modules/approval/list-select");
    expect(runDetailApproval(open[0] as never)).toMatchObject({ askedAgain: WHY });
    return open[0]!;
  }

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "rightlost");
    agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "Doer", role: "doer", systemPrompt: "sys", tools: ["act_x"], autonomy: "SUPERVISED" } });
    await Promise.all([import("../../modules/agent/tool-executor"), import("../../modules/pipeline/approved-calls")]);
  }, LONG);
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });
  beforeEach(() => { vi.stubEnv("EXACT_ACTION_APPROVAL", "true"); acted.mockReset(); connectorTools.list = [tool]; });
  afterEach(() => { vi.unstubAllEnvs(); });

  describe("a tool call that waited", () => {
    async function paused(loss: Loss | null, count = 1, input = (i: number) => `a${i}`) {
      const { executeTool } = await import("../../modules/agent/tool-executor");
      const runId = await seedRun(db, seed, "RUNNING");
      const step = await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "act", status: "RUNNING", reasoning: "", input: {}, startedAt: new Date() } });
      const ctx = { runId, runStepId: step.id, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "SUPERVISED" as const,
        stopOnApproval: true, extraTools: new Map([[tool.name, tool as never]]) };
      const ids: string[] = [], people: string[] = [];
      for (let i = 0; i < count; i++) {
        const r = await inTenant(() => executeTool(tool.name, { q: input(i) }, ctx as never));
        expect(r).toMatchObject({ status: "PENDING_APPROVAL" });
        ids.push(r.approvalId!);
      }
      for (let i = 0; i < count; i++) {
        people.push(await person());
        await db.approval.update({ where: { id: ids[i] }, data: await yesColumns(people[i]!, loss) });
      }
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      const messages: Msg[] = [{ role: "user", content: "task" },
        { role: "assistant", content: "calling", toolCalls: ids.map((_, i) => ({ id: `c${i}`, name: tool.name, input: { q: input(i) } })) },
        ...ids.map((id, i): Msg => ({ role: "tool", toolCallId: `c${i}`, content: JSON.stringify({ error: approvalPauseText(id) }) }))];
      await db.runStep.update({ where: { id: step.id }, data: { transcript: { messages } as never } });
      const { runApprovedPausedCalls } = await import("../../modules/pipeline/approved-calls");
      const bare = (approvalIds = ids, from = messages) => runApprovedPausedCalls({ runId, runStepId: step.id, tenantId: seed.tenantId,
        companyId: seed.companyId, autonomy: "SUPERVISED", messages: from as never, approvalIds, allowedToolNames: [], extraTools: ctx.extraTools });
      const replay = Object.assign((...a: Parameters<typeof bare>) => inTenant(() => bare(...a)), { bare });
      return { runId, stepId: step.id, ids, people, ctx, replay, messages };
    }

    it("runs with a yes whose giver still has the right (web, phone and computer)", async () => {
      for (const loss of [null, "phone", "computer"] as const) {
        const p = await paused(loss);
        expect((await p.replay()).outcomes[0]!.state).toBe("RAN");
      }
      expect(acted).toHaveBeenCalledTimes(3);
    });

    it.each(LOSSES)("%s: not done, asked again, and done once after a yes of another person", async (loss) => {
      const p = await paused(loss);
      await lose(p.people[0]!, loss);
      const r = await p.replay();
      expect(acted).not.toHaveBeenCalled();
      const open = await expectAskedAgain(p.runId, p.ids[0]!);
      expect(r.askedAgain).toEqual([{ from: p.ids[0], to: open.id }]);
      expect(r.messages.at(-1)!.content).toContain(approvalPauseText(open.id));
      // The right comes back: the old yes stays over.
      if (loss === "role") await db.user.update({ where: { id: p.people[0]! }, data: { role: "ADMIN" } });
      await db.run.update({ where: { id: p.runId }, data: { status: "RUNNING" } });
      await p.replay(p.ids);
      expect(acted).not.toHaveBeenCalled();

      await db.approval.update({ where: { id: open.id }, data: await yesColumns(await person(), null) });
      expect((await p.replay([open.id], r.messages as Msg[])).outcomes[0]!.state).toBe("RAN");
      expect(acted).toHaveBeenCalledTimes(1);
      expect(acted).toHaveBeenCalledWith(expect.objectContaining({ q: "a0" }));
    });

    it("a call with a good yes in the same turn is still done, whatever the order", async () => {
      for (const gone of [0, 1]) {
        acted.mockClear();
        const p = await paused(null, 2);
        await lose(p.people[gone]!, "removed");
        const r = await p.replay();
        expect(acted).toHaveBeenCalledTimes(1);
        expect(acted).toHaveBeenCalledWith(expect.objectContaining({ q: `a${1 - gone}` }));
        expect(r.askedAgain).toHaveLength(1);
        await expectAskedAgain(p.runId, p.ids[gone]!);
      }
    });

    it("the model repeating the call gets a new question too, and a member of another workspace is no member of this one", async () => {
      const { executeTool } = await import("../../modules/agent/tool-executor");
      const p = await paused(null);
      const elsewhere = await db.company.create({ data: { id: randomUUID(), tenantId: seed.tenantId, name: "Else", slug: `else-${randomUUID()}`, status: "ACTIVE" } });
      await db.companyMember.updateMany({ where: { userId: p.people[0]!, tenantId: seed.tenantId }, data: { companyId: elsewhere.id } });
      const r = await inTenant(() => executeTool(tool.name, { q: "a0" }, p.ctx as never));
      expect(r.status).toBe("PENDING_APPROVAL");
      expect(acted).not.toHaveBeenCalled();
      expect((await expectAskedAgain(p.runId, p.ids[0]!)).id).toBe(r.approvalId);
    });

    it("a phone that was set up again after the yes does not bring it back", async () => {
      const p = await paused("phone");
      const old = await db.deviceCredential.findFirstOrThrow({ where: { userId: p.people[0]! } });
      await lose(p.people[0]!, "phone");
      await db.deviceCredential.create({ data: { ...old, publicKey: publicKey(), challengeHash: randomBytes(32).toString("hex"), keyId: randomUUID(), revokedAt: null,
        enrolledAt: new Date(Date.now() + 1000) } });
      await p.replay();
      expect(acted).not.toHaveBeenCalled();
      await expectAskedAgain(p.runId, p.ids[0]!);
    });

  it("a yes signed with a phone or a computer is good for a worker that names no workspace", async () => {
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    for (const kind of ["phone", "computer"] as const) {
      acted.mockClear();
      const p = await paused(kind);
      const r = await runWithoutTenant("test:worker", () => p.replay.bare());
      expect(r.outcomes[0]!.state).toBe("RAN");
      expect(acted).toHaveBeenCalledTimes(1);
      vi.stubEnv("STEP_APPROVAL_GATE", "true");
      const { requireStepApproval } = await import("../../modules/pipeline/step-approval");
      const runId = await seedRun(db, seed, "RUNNING");
      const gate = () => runWithoutTenant("test:worker", () => requireStepApproval({ tenantId: seed.tenantId, runId, stepIndex: 0, stepName: "act", agentRole: "doer", config: { needsApproval: true } }));
      const id = ((await gate()) as { approvalId: string }).approvalId;
      await db.approval.update({ where: { id }, data: await yesColumns(await person(), kind) });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      expect(await gate()).toMatchObject({ proceed: true, gated: true });
    }
  });

  it("two calls of one turn that both lost their yes are both asked again, also when the first answer takes long", async () => {
    const p = await paused(null, 2);
    for (const who of p.people) await lose(who, "removed");
    const r1 = await p.replay();
    const [first] = r1.askedAgain;
    expect(r1.askedAgain).toHaveLength(1);
    const left = p.ids.find((id) => id !== first!.from)!;
    // The answer to the first question comes after the thirty minutes of the second yes.
    await db.approval.update({ where: { id: left }, data: { decidedAt: new Date(Date.now() - 31 * 60_000) } });
    await db.approval.update({ where: { id: first!.to }, data: await yesColumns(await person(), null) });
    await db.run.update({ where: { id: p.runId }, data: { status: "RUNNING" } });
    const r2 = await p.replay([first!.to, left], r1.messages as Msg[]);
    expect(acted).toHaveBeenCalledTimes(1);
    expect(r2.askedAgain).toEqual([{ from: left, to: expect.any(String) }]);
    await expectAskedAgain(p.runId, left);
    await db.approval.update({ where: { id: r2.askedAgain[0]!.to }, data: await yesColumns(await person(), null) });
    await db.run.update({ where: { id: p.runId }, data: { status: "RUNNING" } });
    await p.replay([first!.to, r2.askedAgain[0]!.to], r2.messages as Msg[]);
    expect(acted).toHaveBeenCalledTimes(2);
  });

  it("two calls with the same input that both lost their yes stay two", async () => {
    const p = await paused(null, 2, () => "same");
    for (const who of p.people) await lose(who, "removed");
    const r1 = await p.replay();
    const [first] = r1.askedAgain, left = p.ids.find((id) => id !== first!.from)!;
    await db.approval.update({ where: { id: first!.to }, data: await yesColumns(await person(), null) });
    await db.run.update({ where: { id: p.runId }, data: { status: "RUNNING" } });
    const r2 = await p.replay([first!.to, left], r1.messages as Msg[]);
    expect(acted).toHaveBeenCalledTimes(1);
    expect(r2.askedAgain).toEqual([{ from: left, to: expect.any(String) }]);
  });

  it("a worker that died after it asked again: the new question is found from the old one", async () => {
    const p = await paused(null);
    await lose(p.people[0]!, "removed");
    const { askedAgain: [asked] } = await p.replay(); // nothing of this reached the step
    await db.run.update({ where: { id: p.runId }, data: { status: "RUNNING" } });
    const { followAskedAgain } = await import("../../modules/pipeline/approved-calls");
    const resume = async () => {
      const from = await inTenant(() => followAskedAgain({ runId: p.runId, tenantId: seed.tenantId, approvalIds: p.ids, messages: p.messages as never }));
      expect(from.approvalIds).toEqual([asked!.to]);
      return p.replay(from.approvalIds, from.messages as Msg[]);
    };
    expect((await resume()).askedAgain).toEqual([{ from: asked!.to, to: asked!.to }]); // still open: the step waits for it
    await db.approval.update({ where: { id: asked!.to }, data: await yesColumns(await person(), null) });
    const r = await resume();
    expect(r.outcomes).toMatchObject([{ approvalId: asked!.to, state: "RAN" }]);
    expect(acted).toHaveBeenCalledTimes(1);
    expect((await resume()).outcomes[0]!.state).toBe("RAN"); // told as it was
    expect(acted).toHaveBeenCalledTimes(1);
  });

  it.each([["PAUSED", { notStarted: true }], ["FAILED", { notAsked: true }]] as const)("a run that is %s before it can ask: the call did not run and is still waiting", async (status, answer) => {
    const p = await paused(null);
    await lose(p.people[0]!, "removed");
    const { executeTool } = await import("../../modules/agent/tool-executor");
    await db.run.update({ where: { id: p.runId }, data: { status } });
    const r = await inTenant(() => executeTool(tool.name, { q: "a0" }, { ...p.ctx, replayApproved: true, replayApprovalId: p.ids[0] } as never));
    expect(r).toMatchObject({ status: "FAILED", ...answer });
    expect(await db.approval.findUniqueOrThrow({ where: { id: p.ids[0]! } })).toMatchObject({ status: "APPROVED", consumedAt: null });
    expect(acted).not.toHaveBeenCalled();
  });
  });

  it("a card that asks for a fallen yes too still stands for an earlier yes of the same paid action: done once", async () => {
    const { executeTool } = await import("../../modules/agent/tool-executor");
    const { runApprovedPausedCalls } = await import("../../modules/pipeline/approved-calls");
    const { createPaidSpend } = await import("../../modules/approval/paid-spend");
    const { buildApprovalStamp } = await import("../../modules/approval/exact-action");
    // The name of a paid tool, because only those have a limit per minute; the handler is the one above.
    const paid = { ...tool, name: "text_to_speech", meta: { ...tool.meta, moneyTouching: true, estimateCostUsd: () => 0.01 } };
    const runId = await seedRun(db, seed, "RUNNING");
    await db.run.update({ where: { id: runId }, data: { budgetUsd: 1 } });
    const step = await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "act", status: "RUNNING", reasoning: "", input: {}, startedAt: new Date() } });
    const spend = createPaidSpend({ loopLimitMicros: 1e6, limitMicros: 1e6, seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => undefined });
    const extraTools = new Map([[paid.name, paid as never]]);
    const ctx = { runId, runStepId: step.id, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "SUPERVISED" as const, stopOnApproval: true, sequential: true, spend, extraTools };
    const call = (more = {}) => inTenant(() => executeTool(paid.name, { q: "same" }, { ...ctx, ...more } as never));
    const card = async () => { const r = await call(); expect(r).toMatchObject({ status: "PENDING_APPROVAL" }); return (await db.approval.findUniqueOrThrow({ where: { id: r.approvalId! } })); };
    const again = () => db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    // The newer, ordinary card; before it two yeses of the same action, not used. One of them falls.
    const open = await card();
    await again();
    const meta = open.metadata as Record<string, unknown>;
    const earlier = async (who: string) => db.approval.create({ data: { ...buildApprovalStamp({ tenantId: seed.tenantId, runId, type: "SPEND", toolName: paid.name, input: meta.input, amountUsd: 0.01 }),
      runId, type: "SPEND", description: "paid", metadata: meta as never, ...await yesColumns(who, null), createdAt: new Date(open.createdAt.getTime() - 2000), decidedAt: new Date(open.createdAt.getTime() - 1000) } });
    const gone = await person(), stays = await earlier(await person()), falls = await earlier(gone);
    expect([stays.actionHash, falls.actionHash]).toEqual([open.actionHash, open.actionHash]);
    await lose(gone, "removed");
    expect(await call({ replayApproved: true, replayApprovalId: falls.id })).toMatchObject({ status: "PENDING_APPROVAL", approvalId: open.id });
    expect((await db.approval.findUniqueOrThrow({ where: { id: open.id } })).metadata).toMatchObject({ insteadOf: [falls.id] });
    await db.approval.update({ where: { id: open.id }, data: await yesColumns(await person(), null) });
    await again();
    const ids = [stays.id, open.id];
    const messages: Msg[] = [{ role: "user", content: "task" }, { role: "assistant", content: "x", toolCalls: ids.map((id) => ({ id, name: paid.name, input: { q: "same" } })) },
      ...ids.map((id): Msg => ({ role: "tool", toolCallId: id, content: JSON.stringify({ error: approvalPauseText(id) }) }))];
    const r = await inTenant(() => runApprovedPausedCalls({ runId, runStepId: step.id, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "SUPERVISED",
      messages: messages as never, approvalIds: ids, allowedToolNames: [], extraTools, spend }));
    expect(Object.fromEntries(r.outcomes.map((o) => [o.approvalId, o.state]))).toEqual({ [stays.id]: "NOT_RUN", [open.id]: "RAN" });
    expect(acted).toHaveBeenCalledTimes(1);
  });

  it.each(LOSSES)("a paid call, %s: nothing is reserved", async (loss) => {
    const { reserveAndConsume, createPaidSpend } = await import("../../modules/approval/paid-spend");
    const { buildApprovalStamp } = await import("../../modules/approval/exact-action");
    const { tenantTx } = await import("../../lib/db");
    const deps = { tx: (fn: never, opts: never) => inTenant(() => tenantTx(fn, opts)) } as never;
    for (const lost of [true, false]) {
      const runId = await seedRun(db, seed, "RUNNING");
      const stamp = buildApprovalStamp({ tenantId: seed.tenantId, runId, type: "SPEND", toolName: "paid", input: { q: 1 }, amountUsd: 0.01 });
      const who = await person();
      const row = await db.approval.create({ data: { ...stamp, runId, type: "SPEND", description: "paid", ...await yesColumns(who, loss) } });
      if (lost) await lose(who, loss);
      const spend = createPaidSpend({ loopLimitMicros: 1e6, limitMicros: 1e6, seedMicros: 0, loopLlmMicros: () => 0 });
      const r = await reserveAndConsume(deps, { tenantId: seed.tenantId, runId, toolName: "paid", estimateMicros: 10_000, spend,
        expected: { tenantId: seed.tenantId, runId, actionHash: stamp.actionHash }, minuteLimit: 100, paidBy: "platform" });
      expect(r).toMatchObject(lost ? { ok: false, kind: "grant", reason: "decider_lost_right", lapsed: [row.id] } : { ok: true });
      expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, action: "tool.spend", resourceId: runId } })).toBe(lost ? 0 : 1);
    }
  });

  it.each(LOSSES)("a step that waited for its approval, %s", async (loss) => {
    vi.stubEnv("STEP_APPROVAL_GATE", "true");
    for (const exact of ["true", ""]) {
      vi.stubEnv("EXACT_ACTION_APPROVAL", exact);
      const { requireStepApproval } = await import("../../modules/pipeline/step-approval");
      const runId = await seedRun(db, seed, "RUNNING");
      const gate = () => inTenant(() => requireStepApproval({ tenantId: seed.tenantId, runId, stepIndex: 0, stepName: "act", agentRole: "doer", config: { needsApproval: true } }));
      const first = await gate();
      const id = (first as { approvalId: string }).approvalId;
      const who = await person();
      await db.approval.update({ where: { id }, data: await yesColumns(who, loss) });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      await lose(who, loss);
      const again = await gate();
      expect(again).toMatchObject({ proceed: false, reason: "awaiting_approval" });
      const open = await expectAskedAgain(runId, id);
      expect(open.id).toBe((again as { approvalId: string }).approvalId);
      await db.approval.update({ where: { id: open.id }, data: await yesColumns(await person(), null) });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      expect(await gate()).toMatchObject({ proceed: true, gated: true });
    }
  });

  it.each(LOSSES)("a stage that waited for its approval, %s", async (loss) => {
    vi.stubEnv("MILESTONE_EVIDENCE_GATE", "true");
    const steps = [{ name: "act", agentRole: "doer", order: 0, config: { approveBefore: true } }];
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps } });
    const { passStageApproval } = await import("../../modules/pipeline/stage-approval");
    const runId = await seedRun(db, seed, "RUNNING");
    const gate = () => passStageApproval({ tenantId: seed.tenantId, runId, firstIndex: 0, steps });
    expect(await gate()).toMatchObject({ kind: "waiting" });
    const [asked] = await cards(runId);
    const who = await person();
    await db.approval.update({ where: { id: asked!.id }, data: await yesColumns(who, loss) });
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    await lose(who, loss);
    expect(await gate()).toMatchObject({ kind: "waiting" });
    const open = await expectAskedAgain(runId, asked!.id);
    await db.approval.update({ where: { id: open.id }, data: await yesColumns(await person(), null) });
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    expect(await gate()).toEqual({ kind: "open" });
  });

  it.each(LOSSES)("a control of an outside platform, %s: nothing leaves", async (loss) => {
    const { spendControl } = await import("../../modules/external/n8n-approval");
    const { encrypt } = await import("../../lib/encryption");
    const { credentialsAad } = await import("../../modules/external/poller");
    const connId = randomUUID();
    const conn = await db.externalConnection.create({ data: { id: connId, tenantId: seed.tenantId, companyId: seed.companyId, platform: "MAKE", label: "synthetic",
      baseUrl: "https://eu1.make.com/api/v2/scenarios/123/logs", encryptedCredentials: encrypt("synthetic", credentialsAad(seed.tenantId, connId)) } });
    for (const lost of [false, true]) {
      const runId = await seedRun(db, seed, "RUNNING", "RUNNING");
      const who = await person();
      const row = await db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "EXTERNAL_CONTROL", description: "TRIGGER MAKE",
        metadata: await controlMeta(conn, "TRIGGER", "123"), ...await yesColumns(who, loss) } });
      if (lost) await lose(who, loss);
      const spent = inTenant(() => spendControl(row as never, { tenantId: seed.tenantId, userId: who }, seed.companyId, conn as never));
      if (lost) await expect(spent).rejects.toThrow(/no longer/i);
      else await expect(spent).resolves.toBeTruthy();
      const after = await db.approval.findUniqueOrThrow({ where: { id: row.id } });
      expect(after.consumedAt === null).toBe(lost);
      // A deleted account leaves no name on the row, so nothing can use it.
      if (lost && loss !== "account") expect(after).toMatchObject({ status: "EXPIRED", metadata: { closedBy: "system:right_lost", connectionId: connId } });
    }
  });
  async function controlMeta(conn: { id: string }, action: string, targetId: string) {
    const { controlBinding } = await import("../../modules/external/webhook");
    return { connectionId: conn.id, action, targetId, binding: controlBinding(conn as never) };
  }

  describe.skipIf(!TEST_REDIS_URL)("end to end", () => {
    let release: (() => Promise<void>) | undefined;
    let close: (() => Promise<void>) | undefined;
    let decide: Handler;
    let start: (runId: string) => Promise<string>;
    const shown: Msg[][] = [];
    const until = async <T,>(read: () => Promise<T | null | undefined | false>, what: string): Promise<T> => {
      for (const end = Date.now() + 40_000; ;) {
        const v = await read();
        if (v) return v;
        if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    beforeAll(async () => {
      release = await acquireRealQueueLock(TEST_REDIS_URL!);
      const runner = await import("../../modules/pipeline/runner");
      start = runner.enqueueRun;
      ({ closeWorkers: close } = await import("../../lib/queue"));
      const { approvalRouter } = await import("../../modules/approval/router");
      decide = (approvalRouter as unknown as { stack: Array<{ route?: { path: string; stack: Array<{ handle: Handler }> } }> })
        .stack.find((l) => l.route?.path === "/:id/decide")!.route!.stack.at(-1)!.handle;
      runner.initPipelineRunner();
    }, 300_000);
    afterAll(async () => { await close?.().catch(() => undefined); await release?.(); }, LONG);

    const say = async (id: string, userId: string) => {
      const res = { status() { return this; }, json() { return this; } };
      let failed: unknown;
      await inTenant(async () => { await decide({ params: { id }, body: { decision: "APPROVED" }, query: {}, headers: {},
        auth: { tenantId: seed.tenantId, userId, role: "ADMIN" } }, res, (e) => { failed = e; }); });
      expect(failed).toBeUndefined();
    };

    it.each([false, true])("the run waits for the new question and goes on with the yes of somebody else; the action is done once (the worker died before it noted the new question: %s)", async (died) => {
      const { executeTool } = await import("../../modules/agent/tool-executor");
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [{ name: "act", agentRole: "doer", order: 0 }] } });
      shown.length = 0;
      const first = await person(), second = await person();
      loopMock.mockImplementation(async (p: { userMessage: string; resumeMessages?: Msg[]; govContext: Record<string, string> }) => {
        const done = { finalContent: "done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.01, totalToolCalls: 0 };
        if (p.resumeMessages) { shown.push(p.resumeMessages); return done; }
        const r = await executeTool(tool.name, { q: "a" }, { ...p.govContext as never, extraTools: new Map([[tool.name, tool as never]]) });
        const messages: Msg[] = [{ role: "user", content: p.userMessage }, { role: "assistant", content: "x", toolCalls: [{ id: "c1", name: tool.name, input: { q: "a" } }] },
          { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: approvalPauseText(r.approvalId) }) }];
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: { messages } as never } });
        throw new ApprovalPauseInterrupt(p.govContext.runId!, [r.approvalId!], 0.02, []);
      });
      const runId = await seedRun(db, seed, "PENDING");
      await db.run.update({ where: { id: runId }, data: { budgetUsd: 1, input: { task: "do it" } } });
      await inTenant(() => start(runId));
      const parked = () => db.runStep.findFirst({ where: { runId, status: "PENDING" } });
      await until(parked, "the first question");
      const [asked] = await cards(runId);
      // Removed between the yes and its use: the queue stands still meanwhile.
      const { runQueue } = await import("../../lib/queue");
      await runQueue.pause();
      try {
        await say(asked!.id, first);
        await db.companyMember.deleteMany({ where: { userId: first, tenantId: seed.tenantId } });
      } finally { await runQueue.resume(); }
      const open = await until(async () => (await cards(runId)).find((c) => c.status === "PENDING"), "the second question");
      await until(parked, "the step parked again");
      expect(acted).not.toHaveBeenCalled();
      expect(shown).toHaveLength(0);
      await expectAskedAgain(runId, asked!.id);

      if (died) {
        const row = (await parked())!, old = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(open.id, asked!.id));
        await db.runStep.update({ where: { id: row.id }, data: { output: old(row.output), transcript: old(row.transcript) } });
      }
      await say(open.id, second);
      await until(async () => (await db.run.findUniqueOrThrow({ where: { id: runId } })).status === "COMPLETED", "the end of the run");
      expect(acted).toHaveBeenCalledTimes(1);
      expect(shown).toHaveLength(1);
      expect(JSON.stringify(shown[0])).toContain("via");
      expect(await db.runStep.count({ where: { runId } })).toBe(1);
    }, LONG);
  });
});
