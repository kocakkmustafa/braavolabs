/**
 * A turn that is cut in the middle, and a message whose turn is not saved (scripted provider, real PostgreSQL, every switch off):
 * what ran is on record for the one who goes on, and an answer or a steering message counts as used only with the turn that used it.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const model = vi.hoisted(() => vi.fn());
vi.mock("../../services/ai-client", async (original) => ({
  ...(await original<typeof import("../../services/ai-client")>()), chatCompletion: model,
}));
vi.mock("../../services/push", () => ({ notifyUser: vi.fn(), notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

/** Runs between taking a message in and asking the model. */
const events = vi.hoisted(() => ({ applied: async () => {} }));
vi.mock("../../lib/runEvents", async (original) => ({
  ...(await original<typeof import("../../lib/runEvents")>()),
  publishRunEvent: async (_runId: string, e: { type: string }) => { if (e.type === "STEERING_APPLIED") await events.applied(); },
}));

describe.skipIf(!hasTestDb)("a turn that is cut, and the messages it used (real PostgreSQL)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let runId: string;
  let stepId: string;
  let startedAt: Date;
  const act = vi.fn(async (): Promise<unknown> => ({ sent: 1 }));
  beforeAll(async () => { db = makeClient(); seed = await seedTenant(db, "turncut"); });
  afterAll(async () => { await dropTenants(db, [seed.tenantId]); await db.$disconnect(); });
  beforeEach(async () => {
    model.mockReset();
    events.applied = async () => {};
    act.mockReset().mockResolvedValue({ sent: 1 });
    runId = await seedRun(db, seed, "RUNNING");
    startedAt = new Date();
    const agent = await db.agent.create({ data: { companyId: seed.companyId, name: "a", role: "a", systemPrompt: "" } });
    stepId = (await db.runStep.create({ data: { runId, agentId: agent.id, name: "test", stepIndex: 0, reasoning: "test", status: "RUNNING", startedAt } })).id;
  });

  type Message = { role: string; content: string; toolCallId?: string };
  const saved = async () => {
    const t = (await db.runStep.findUniqueOrThrow({ where: { id: stepId } })).transcript as { messages: Message[]; turn: number } | null;
    return t?.messages ?? [];
  };
  const results = async () => (await saved()).filter((m) => m.role === "tool").map((m) => JSON.parse(m.content) as { sent?: number; error?: string });
  const reply = (calls: number, content = calls ? "" : "done") => ({ content, inputTokens: 3, outputTokens: 1, model: "deepseek-chat", provider: "DEEPSEEK",
    toolCalls: Array.from({ length: calls }, (_, i) => ({ id: `c${i}`, name: "act", argumentsJson: "{}" })) });
  async function loop(gov: Record<string, unknown> = {}, resumeMessages?: unknown[]) {
    const { runProviderAgentLoop } = await import("../../modules/agent/claude");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    return runWithoutTenant("worker:pipeline-runs", () => runProviderAgentLoop({
      systemPrompt: "test", userMessage: "test", toolNames: [], tenantId: seed.tenantId, maxTurns: 4, budgetUsd: 1, ...(resumeMessages ? { resumeMessages } : {}),
      extraTools: new Map([["act", { name: "act", description: "probe", inputSchema: { type: "object" }, handler: act }]]),
      govContext: { tenantId: seed.tenantId, companyId: seed.companyId, runId, runStepId: stepId, claimStartedAt: startedAt, ...gov },
    } as never, { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: randomUUID() } as never));
  }
  /** Refuses from the moment the first action has begun. */
  const stopOnce = (error: () => Error) => async () => { if (act.mock.calls.length > 0) throw error(); };
  const say = (kind: "STEER" | "INPUT", content: string) => db.steeringMessage.create({ data: { runId, kind, content, createdBy: null } });
  const used = async () => (await db.steeringMessage.findMany({ where: { runId }, orderBy: { createdAt: "asc" } })).map((m) => m.consumedAt !== null);
  const heard = (call: number) => JSON.stringify(model.mock.calls[call]).includes("the blue one");

  it.each(["global stop", "cancelled run"])("%s in the middle of a turn: what ran is saved with its result, and the next leg is told so", async (how) => {
    const { ScopeStopError } = await import("../../modules/pipeline/scope-stop-guard");
    const { HandoffInterrupt } = await import("../../modules/agent/claude");
    model.mockResolvedValueOnce(reply(2));
    await expect(loop({ hierarchical: "worker",
      assertResumeClaim: stopOnce(() => how === "global stop" ? new ScopeStopError("Global stop is engaged") : new HandoffInterrupt(runId, "CANCELLED", null, 0)) }))
      .rejects.toMatchObject({ name: how === "global stop" ? "Error" : "HandoffInterrupt" });
    expect(act).toHaveBeenCalledTimes(1);
    expect(await results()).toEqual([{ sent: 1 }, { error: expect.stringContaining("not started") }]);
    // The next leg goes on from there: the model sees the finished action and has no reason to ask for it again.
    model.mockResolvedValueOnce(reply(0));
    await loop({ hierarchical: "worker" }, await saved());
    expect(JSON.stringify(model.mock.calls[1])).toContain("sent");
    expect(act).toHaveBeenCalledTimes(1);
  });

  it("calls that run side by side: the one still under way is waited for and saved too", async () => {
    const { ScopeStopError } = await import("../../modules/pipeline/scope-stop-guard");
    model.mockResolvedValueOnce(reply(2));
    act.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 300)); return { sent: 1 }; });
    let asked = 0;
    // 1 the turn, 2 the model, 3 the first call, 4 the second one
    await expect(loop({ assertResumeClaim: async () => { if (++asked >= 4) { await new Promise((r) => setTimeout(r, 50)); throw new ScopeStopError("Global stop is engaged"); } } }))
      .rejects.toThrow("Global stop");
    expect(act).toHaveBeenCalledTimes(1);
    expect(await results()).toEqual([{ sent: 1 }, { error: expect.stringContaining("not started") }]);
  });

  /** The next `times` saves fail once they reach the database. */
  const failSaves = (times: number) => ({ onCheckpoint: (c: unknown) => (times-- > 0 ? { broken: "\u0000" } : c) });

  it("the save of a cut turn is tried once more, and the person is told what starting again may do", async () => {
    const { ScopeStopError } = await import("../../modules/pipeline/scope-stop-guard");
    model.mockResolvedValueOnce(reply(2));
    await expect(loop({ hierarchical: "worker", ...failSaves(1), assertResumeClaim: stopOnce(() => new ScopeStopError("Global stop is engaged")) }))
      .rejects.toThrow("Global stop is engaged. What was already done stays done; starting the run again may do parts of it a second time.");
    expect(await results()).toEqual([{ sent: 1 }, { error: expect.stringContaining("not started") }]);
  });

  it("a stop before anything was done says nothing about doing it again", async () => {
    const { ScopeStopError } = await import("../../modules/pipeline/scope-stop-guard");
    model.mockResolvedValueOnce(reply(1));
    let asked = 0;
    await expect(loop({ hierarchical: "worker", assertResumeClaim: async () => { if (++asked >= 3) throw new ScopeStopError("Global stop is engaged"); } }))
      .rejects.toThrow(/^Global stop is engaged$/);
    expect(act).not.toHaveBeenCalled();
  });

  it.each([true, false])("one owner per run, a cut turn: the note about an outside action stays while a result is missing (%s)", async (missing) => {
    const { ScopeStopError } = await import("../../modules/pipeline/scope-stop-guard");
    const { runAsOwner } = await import("../../modules/run/owner-context");
    vi.stubEnv("RUN_SINGLE_OWNER", "true");
    try {
      await db.run.update({ where: { id: runId }, data: { ownerFence: 1, ownerUntil: new Date(Date.now() + 60_000) } });
      const agent = await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId } });
      await db.runStep.create({ data: { runId, agentId: agent.id, name: "manager:dispatch", stepIndex: 0, reasoning: "test", status: "RUNNING", startedAt } });
      model.mockResolvedValueOnce(reply(2));
      const stop = () => new ScopeStopError("Global stop is engaged");
      const { ResumeClaimError } = await import("../../modules/agent/resume-claim");
      if (missing) act.mockRejectedValue(new ResumeClaimError(false));
      await expect(runAsOwner({ tenantId: seed.tenantId, runId, fence: 1, takenOver: false },
        () => loop({ hierarchical: "worker", assertResumeClaim: missing ? async () => {} : stopOnce(stop) }))).rejects.toMatchObject({ lost: false });
      expect(await results()).toEqual([missing ? { error: expect.stringContaining("not known") } : { sent: 1 }, { error: expect.stringContaining("not started") }]);
      expect((await db.runStep.findUniqueOrThrow({ where: { id: stepId } })).outsideActionAt !== null).toBe(missing);
    } finally { vi.unstubAllEnvs(); }
  });

  it("a worker that lost its step saves nothing", async () => {
    const { ResumeClaimError } = await import("../../modules/agent/resume-claim");
    model.mockResolvedValueOnce(reply(2));
    await expect(loop({ hierarchical: "worker", assertResumeClaim: stopOnce(() => new ResumeClaimError(true)) })).rejects.toMatchObject({ lost: true });
    expect(await saved()).toEqual([]);
  });

  it.each(["STEER", "INPUT"] as const)("%s: a turn that fails uses nothing; the next try hears it, and then it is used", async (kind) => {
    await say(kind, "the blue one");
    model.mockRejectedValueOnce(new Error("synthetic: the process is gone"));
    await expect(loop()).rejects.toThrow();
    expect(await used()).toEqual([false]);
    let during: boolean[] = [];
    model.mockImplementationOnce(async () => { during = await used(); return reply(0); });
    await loop();
    expect(heard(1)).toBe(true);
    expect(during).toEqual([false]);
    expect(await used()).toEqual([true]);
    expect(JSON.stringify(await saved())).toContain("the blue one");
  });

  it("a pause between the message and the model turn: the message stays open and is not in the saved turns", async () => {
    await say("STEER", "the blue one");
    model.mockResolvedValueOnce(reply(1)).mockResolvedValue(reply(0));
    events.applied = async () => { await db.run.update({ where: { id: runId }, data: { status: "PAUSED" } }); };
    await expect(loop({ hierarchical: "worker" })).rejects.toMatchObject({ name: "HandoffInterrupt", runStatus: "PAUSED" });
    expect(model).not.toHaveBeenCalled();
    expect(await used()).toEqual([false]);
    expect(JSON.stringify(await saved())).not.toContain("the blue one");
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    events.applied = async () => {};
    await loop({ hierarchical: "worker" }, await saved());
    expect(JSON.stringify(model.mock.calls[0]).split("the blue one")).toHaveLength(2);
    expect(await used()).toEqual([true]);
  });

  it("the save of the turn that used a message fails: the next save of these turns uses it, also at a pause", async () => {
    await say("STEER", "the blue one");
    model.mockResolvedValueOnce(reply(1)).mockResolvedValue(reply(0));
    act.mockImplementation(async () => { await db.run.update({ where: { id: runId }, data: { status: "PAUSED" } }); return { sent: 1 }; });
    await expect(loop(failSaves(1))).rejects.toMatchObject({ name: "HandoffInterrupt", runStatus: "PAUSED" });
    expect(JSON.stringify(await saved())).toContain("the blue one");
    expect(await used()).toEqual([true]);
  });

  it("a loop that ended well has used its messages even when its last turn could not be saved", async () => {
    await say("INPUT", "the blue one");
    model.mockResolvedValueOnce(reply(0));
    await loop(failSaves(5));
    expect(await saved()).toEqual([]);
    expect(await used()).toEqual([true]);
  });

  it("a worker whose step was taken meanwhile and that ends with a plain answer leaves the message to the other one", async () => {
    await say("INPUT", "the blue one");
    model.mockImplementationOnce(async () => { await db.runStep.update({ where: { id: stepId }, data: { status: "PENDING" } }); return reply(0); });
    await loop();
    expect(await used()).toEqual([false]);
  });

  it("two loops of one run at once: one of them hears the message, and it is used once", async () => {
    await say("STEER", "the blue one");
    model.mockImplementation(async () => { await new Promise((r) => setTimeout(r, 200)); return reply(0); });
    const agent = await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId } });
    const second = await db.runStep.create({ data: { runId, agentId: agent.id, name: "test2", stepIndex: 1, reasoning: "test", status: "RUNNING", startedAt } });
    await Promise.all([loop(), loop({ runStepId: second.id })]);
    expect(model).toHaveBeenCalledTimes(2);
    expect([heard(0), heard(1)].filter(Boolean)).toHaveLength(1);
    expect(await used()).toEqual([true]);
  });
});
