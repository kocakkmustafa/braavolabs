/**
 * GUV-03 in the real agent loop (scripted provider, real PostgreSQL): an outside action is noted on its step before it runs and the note
 * goes away with the saved turn; a worker that lost the run asks no model and runs no tool any more.
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const model = vi.hoisted(() => vi.fn());
vi.mock("../../services/ai-client", async (original) => ({
  ...(await original<typeof import("../../services/ai-client")>()), chatCompletion: model,
}));
vi.mock("../../services/push", () => ({ notifyUser: vi.fn(), notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

/** The local command line program gets its answer from here; everything else is started as usual. */
const cli = vi.hoisted(() => ({ reply: "" }));
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const spawn = (...a: Parameters<typeof actual.spawn>) => {
    if (a[0] !== "claude") return actual.spawn(...a);
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(),
      stdin: new Writable({
        write(_chunk, _encoding, done) { done(); },
        final(done) {
          done();
          queueMicrotask(() => {
            child.stdout.write(JSON.stringify({ result: cli.reply, total_cost_usd: 0.001, usage: { input_tokens: 1, output_tokens: 1 } }));
            child.emit("close", 0);
          });
        },
      }),
    });
    return child;
  };
  return { ...actual, spawn };
});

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
    /** The database refuses the n-th write of this column on this step. A sequence is not rolled back, so it counts the tries. */
    const refuseWrite = async (column: "transcript" | "outside_action_at", n: number) => {
      const name = `refuse_${randomUUID().replaceAll("-", "")}`;
      await db.$executeRawUnsafe(`CREATE SEQUENCE ${name}`);
      await db.$executeRawUnsafe(`GRANT USAGE ON SEQUENCE ${name} TO PUBLIC`);
      await db.$executeRawUnsafe(`CREATE FUNCTION ${name}_f() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.${column} IS NOT NULL AND NEW.${column} IS DISTINCT FROM OLD.${column} THEN
          IF nextval('${name}') = ${n} THEN RAISE EXCEPTION 'refused by the test'; END IF;
        END IF;
        RETURN NEW; END $$`);
      await db.$executeRawUnsafe(`CREATE TRIGGER ${name} BEFORE UPDATE ON run_steps FOR EACH ROW WHEN (NEW.id = '${step.id}') EXECUTE FUNCTION ${name}_f()`);
      return async () => {
        await db.$executeRawUnsafe(`DROP TRIGGER ${name} ON run_steps`);
        await db.$executeRawUnsafe(`DROP FUNCTION ${name}_f()`);
        await db.$executeRawUnsafe(`DROP SEQUENCE ${name}`);
      };
    };
    model.mockReset();
    return { runId, stepId: step.id, agentId: agent.id, owner: taken.owner, refuseWrite, row, handler, loop, reply, takeOver };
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

  it("a turn that acted and could not be saved at once is saved again: the work goes on and the tool ran once", async () => {
    const t = await setup();
    const undo = await t.refuseWrite("transcript", 1);
    try {
      let after: unknown;
      model.mockResolvedValueOnce(t.reply(1)).mockImplementationOnce(async () => { after = (await t.row()).outsideActionAt; return t.reply(0); });
      await expect(t.loop()).resolves.toMatchObject({ finalContent: "done" });
      expect(t.handler).toHaveBeenCalledTimes(1);
      expect(after).toBeNull();
    } finally { await undo(); }
  });

  it("a pause whose turn cannot be saved is still a pause; taken over meanwhile it is a lost run", async () => {
    for (const lost of [false, true]) {
      const t = await setup();
      const undo = await t.refuseWrite("transcript", 1);
      try {
        await db.run.update({ where: { id: t.runId, tenantId: seed.tenantId }, data: { status: "PAUSED", ...(lost ? { ownerFence: { increment: 1 } } : {}) } });
        await expect(t.loop()).rejects.toMatchObject(lost ? { lost: true } : { name: "HandoffInterrupt", runStatus: "PAUSED" });
        expect(t.handler).not.toHaveBeenCalled();
      } finally { await undo(); }
    }
  });

  it("the note before a second action cannot be written: the turn ends, it is no tool error the model may answer", async () => {
    const t = await setup();
    const undo = await t.refuseWrite("outside_action_at", 2);
    try {
      model.mockResolvedValue(t.reply(1));
      await expect(t.loop()).rejects.toMatchObject({ lost: false });
      expect(t.handler).toHaveBeenCalledTimes(1);
      expect(model).toHaveBeenCalledTimes(2);
    } finally { await undo(); }
  });

  it("the local program: the note stands on the delegate and on its manager while the tool runs", async () => {
    const t = await setup();
    const own = { run: { tenantId: seed.tenantId } };
    await db.runStep.update({ where: { id: t.stepId, ...own }, data: { name: "manager:dispatch" } });
    const worker = await db.runStep.create({ data: { runId: t.runId, agentId: t.agentId, name: "delegate:a", stepIndex: 1, reasoning: "test", status: "RUNNING", startedAt: new Date() } });
    const { registerTool } = await import("../../modules/agent/registry");
    const { runLocalAgentLoop } = await import("../../modules/agent/claude-local");
    const { runAsOwner } = await import("../../modules/run/owner-context");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const notes: unknown[] = [];
    registerTool({ name: "owner_local_probe", description: "probe", inputSchema: { type: "object", properties: {} }, meta: { riskLevel: "low" },
      handler: async () => {
        notes.push(...(await db.runStep.findMany({ where: { runId: t.runId, ...own } })).map((s) => s.outsideActionAt));
        return { ok: true };
      } } as never);
    cli.reply = "```tool_call\n" + JSON.stringify({ tool: "owner_local_probe", input: {} }) + "\n```";
    await runWithTenant(seed.tenantId, () => runAsOwner(t.owner, () => runLocalAgentLoop({ systemPrompt: "s", userMessage: "u", toolNames: ["owner_local_probe"], maxTurns: 1,
      tenantId: seed.tenantId, audit: { runId: t.runId, runStepId: worker.id, recordCalls: true, delegated: true } } as never)));
    expect(notes).toEqual([expect.any(Date), expect.any(Date)]);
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
