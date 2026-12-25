/**
 * GUV-03 in the real agent loop (scripted provider, real PostgreSQL): an outside action is noted on its step before it runs and the note
 * goes away with the saved turn; a worker that lost the run asks no model and runs no tool any more.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const model = vi.hoisted(() => vi.fn());
vi.mock("../../services/ai-client", async (original) => ({
  ...(await original<typeof import("../../services/ai-client")>()), chatCompletion: model,
}));
vi.mock("../../services/push", () => ({ notifyUser: vi.fn(), notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

describe.skipIf(!hasTestDb)("GUV-03: the owner of a run in the agent loop (real PostgreSQL)", () => {
  let db: PrismaClient;
  let seed: Seed;
  beforeAll(async () => { db = makeClient(); seed = await seedTenant(db, "ownerloop"); });
  afterAll(async () => { await dropTenants(db, [seed.tenantId]); await db.$disconnect(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  async function setup() {
    vi.stubEnv("RUN_SINGLE_OWNER", "true");
    const { tenantId, companyId } = seed;
    const runId = await seedRun(db, seed, "RUNNING");
    const owner = await import("../../modules/run/run-owner");
    const taken = await owner.takeRun(tenantId, runId);
    if (taken.kind !== "taken") throw new Error("not taken");
    const agent = await db.agent.create({ data: { companyId, name: "a", role: "a", systemPrompt: "" } });
    const startedAt = new Date();
    const step = await db.runStep.create({ data: { runId, agentId: agent.id, name: "test", stepIndex: 0, reasoning: "test", status: "RUNNING", startedAt } });
    const row = () => db.runStep.findUniqueOrThrow({ where: { id: step.id, run: { tenantId } } });
    const { runProviderAgentLoop } = await import("../../modules/agent/claude");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const { createResumeGuard } = await import("../../modules/agent/resume-claim");
    const handler = vi.fn(async (): Promise<unknown> => ({ ok: true }));
    // A tool of a connected service under the name of a built-in tool that only reads: it still counts as an outside action.
    const name = "recall_memory";
    const loop = () => runWithoutTenant("worker:pipeline-runs", () => owner.workAsOwner(taken.owner, () => runProviderAgentLoop({
      systemPrompt: "test", userMessage: "test", toolNames: [], tenantId, maxTurns: 3, budgetUsd: 1,
      extraTools: new Map([[name, { name, description: "probe", inputSchema: { type: "object" }, handler }]]),
      govContext: { tenantId, companyId, runId, runStepId: step.id, claimStartedAt: startedAt,
        assertResumeClaim: createResumeGuard(() => owner.stillOwnsRun(runId)) },
    } as never, { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: randomUUID() } as never)));
    const reply = (calls: number) => ({ content: calls ? "" : "done", inputTokens: 3, outputTokens: 1, model: "deepseek-chat", provider: "DEEPSEEK",
      toolCalls: Array.from({ length: calls }, (_, i) => ({ id: String(i), name, argumentsJson: "{}" })) });
    const takeOver = async () => {
      await db.run.update({ where: { id: runId, tenantId }, data: { ownerUntil: new Date(Date.now() - 1_000) } });
      return owner.takeRun(tenantId, runId);
    };
    model.mockReset();
    return { row, handler, loop, reply, takeOver };
  }

  it("the note is there while the tool runs and gone once its turn is saved", async () => {
    const t = await setup();
    const seen: unknown[] = [];
    t.handler.mockImplementation(async () => { seen.push((await t.row()).outsideActionAt); return { ok: true }; });
    model.mockResolvedValueOnce(t.reply(1)).mockImplementationOnce(async () => {
      const r = await t.row();
      seen.push(r.outsideActionAt, JSON.stringify(r.transcript).includes('"role":"tool"'));
      return t.reply(0);
    });
    await t.loop();
    expect(seen).toEqual([expect.any(Date), null, true]);
  });

  it("taken over during the tool: its result is not saved, no further model turn, and the next owner does not repeat it", async () => {
    const t = await setup();
    let next: unknown;
    t.handler.mockImplementation(async () => { next = await t.takeOver(); return { ok: true }; });
    model.mockResolvedValue(t.reply(1));
    await expect(t.loop()).rejects.toMatchObject({ lost: true });
    expect(next).toMatchObject({ kind: "ended" });
    expect(model).toHaveBeenCalledTimes(1);
    expect(t.handler).toHaveBeenCalledTimes(1);
    expect(await t.row()).toMatchObject({ status: "FAILED", transcript: null });
  });

  it("taken over during the model turn: the tool it asks for does not run", async () => {
    const t = await setup();
    let next: unknown;
    model.mockImplementation(async () => { next = await t.takeOver(); return t.reply(1); });
    await expect(t.loop()).rejects.toMatchObject({ lost: true });
    expect(next).toMatchObject({ kind: "taken" });
    expect(t.handler).not.toHaveBeenCalled();
    expect(await t.row()).toMatchObject({ status: "PENDING", outsideActionAt: null });
  });
});
