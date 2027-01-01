/**
 * A step whose last attempt was paused or cut after a saved turn goes on from there instead of from its prompt, and one that failed stays
 * failed until a person starts the run again, so what was done is not done a second time. The real runner is driven through the captured queue processor; only the agent loop is scripted.
 * Runs with RUN_SINGLE_OWNER on and off.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const loopMock = vi.hoisted(() => vi.fn());
const h = vi.hoisted(() => ({ processor: null as null | ((job: unknown, lock?: string) => Promise<void>) }));
vi.mock("../../modules/agent/claude", async (original) => ({
  ...(await original<typeof import("../../modules/agent/claude")>()), runAgentLoop: (...a: unknown[]) => loopMock(...a),
}));
vi.mock("../../lib/queue", () => ({
  runQueue: { add: vi.fn() }, scheduleQueue: { add: vi.fn() },
  createWorker: (_q: string, p: (job: unknown) => Promise<void>) => { h.processor = p; return { close: async () => undefined }; },
  closeWorkers: async () => undefined,
}));
vi.mock("../../services/push", () => ({ notifyUser: vi.fn(), notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../services/takeover-config", async (original) => ({
  ...(await original<typeof import("../../services/takeover-config")>()),
  resolveTakeoverConfig: async () => ({ provider: "OLLAMA", model: "m" }),
}));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

type Loop = { resumeMessages?: { role: string; content: string }[]; aiConfigOverride?: { provider: string }; govContext: { runStepId: string } };
const done = { finalContent: "done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.01, totalToolCalls: 0 };
/** One finished turn: a message was sent and its result is known. */
const sentOnce = {
  turn: 1, toolUseMode: "native", costSoFarUsd: 0.01, systemPromptHash: "h", truncated: false,
  messages: [
    { role: "user", content: "deliver it" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "act", argumentsJson: "{}" }] },
    { role: "tool", toolCallId: "c1", content: JSON.stringify({ sent: 1 }) },
  ],
};
const knows = (p: Loop) => JSON.stringify(p.resumeMessages ?? []).includes("sent");

describe.skipIf(!hasTestDb)("a step goes on from its saved turns (real PostgreSQL)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let HandoffInterrupt: typeof import("../../modules/agent/claude").HandoffInterrupt;
  beforeAll(async () => {
    db = makeClient();
    seed = await seedTenant(db, "goeson");
    await db.agent.create({ data: { companyId: seed.companyId, name: "Worker", role: "worker", systemPrompt: "s", tools: [], autonomy: "AUTONOMOUS" } });
    ({ HandoffInterrupt } = await import("../../modules/agent/claude"));
    (await import("../../modules/pipeline/runner")).initPipelineRunner();
  });
  afterAll(async () => { await dropTenants(db, [seed.tenantId]); await db.$disconnect(); });
  beforeEach(() => { loopMock.mockReset(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  const newRun = async (...names: string[]) => {
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: names.map((name) => ({ name, order: 0, agentRole: "worker" })) as never } });
    const runId = await seedRun(db, seed, "RUNNING");
    await db.run.update({ where: { id: runId }, data: { input: { task: "t" }, budgetUsd: 50 } });
    return runId;
  };
  const rows = (runId: string) => db.runStep.findMany({ where: { runId, run: { tenantId: seed.tenantId } }, orderBy: [{ stepIndex: "asc" }, { createdAt: "asc" }] });
  const status = async (runId: string) => (await db.run.findUniqueOrThrow({ where: { id: runId } })).status;
  const again = (runId: string) => db.run.update({ where: { id: runId }, data: { status: "RUNNING", error: null, completedAt: null } });
  const pass = async (runId: string, id = `j-${randomUUID()}`, attemptsMade = 0) => {
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    await runWithoutTenant("test", () => h.processor!({ id, data: { runId, tenantId: seed.tenantId }, attemptsMade, attemptsStarted: attemptsMade + 1,
      stalledCounter: 0, updateData: async () => undefined, moveToDelayed: async () => undefined }, "lock")).catch((e: Error) => { if (e.name !== "DelayedError") throw e; });
  };
  const claimed = (runId: string, left: { id: string }, toModel = "m") => db.handoffLedger.create({ data: { tenantId: seed.tenantId, runId, stepIndex: 0,
    runStepId: left.id, status: "CLAIMED", claimedAt: new Date(), reason: "MANUAL", fromProvider: "ANTHROPIC", fromModel: toModel, toProvider: "OLLAMA",
    checkpoint: { messages: [sentOnce.messages[0]], turn: 0 } } as never });
  const save = (p: Loop, transcript: unknown) => db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: transcript as never } });
  /** The turn that sends, saved as the loop saves it; then the leg ends as `end` says. */
  const sends = (end: () => Promise<Error> | Error, log: string[]) => async (p: Loop) => {
    if (!knows(p)) { log.push("send"); await save(p, sentOnce); }
    throw await end();
  };
  /** The next leg does what it does not find in its messages. */
  const goesOn = (log: string[]) => async (p: Loop) => { if (!knows(p)) log.push("send"); return done; };
  const pause = (runId: string) => async () => {
    await db.run.update({ where: { id: runId }, data: { status: "PAUSED" } });
    return new HandoffInterrupt(runId, "PAUSED", null, 0.01);
  };
  const noAnswer = () => new Error("the model did not answer");

  it("without an owner: a message in the turns of a running step is opened again only when the same job comes again", async () => {
    vi.stubEnv("RUN_SINGLE_OWNER", "false");
    const runId = await newRun("a", "b");
    const turns = (text: string) => ({ ...sentOnce, messages: [{ role: "user", content: `[Operator steering]: ${text}` }, ...sentOnce.messages.slice(1)] });
    const agent = await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId, role: "worker" } });
    const row = (stepIndex: number, status: string, transcript: unknown) => db.runStep.create({ data: { runId, agentId: agent.id, stepIndex, name: "ab"[stepIndex]!,
      status, reasoning: "r", input: {}, startedAt: new Date(), transcript } as never });
    await row(0, "RUNNING", turns("for a"));
    await row(1, "COMPLETED", turns("for b"));
    for (const content of ["for a", "for b"]) await db.steeringMessage.create({ data: { runId, kind: "STEER", content, consumedAt: new Date() } as never });
    const { lastAttempt, hearAgain } = await import("../../modules/pipeline/goes-on");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const look = (stepIndex: number, redelivered: boolean) => runWithoutTenant("test", () =>
      lastAttempt({ tenantId: seed.tenantId, runId, stepIndex, handoff: null, claims: false, workerId: "j#0", redelivered }));
    expect(await look(0, false)).toEqual({ kind: "none" });
    expect(await look(1, false)).toMatchObject({ kind: "completed" });
    const over = await look(0, true);
    await runWithoutTenant("test", () => hearAgain(seed.tenantId, runId, (over as { left?: unknown }).left));
    expect((await db.steeringMessage.findMany({ where: { runId, consumedAt: null } })).map((m) => m.content)).toEqual(["for a"]);
  });

  it("a handoff names the newest attempt of its step, and keeps its turns, however the rows lie in the table", async () => {
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const { createHandoff } = await import("../../modules/run/handoff.service");
    const agent = await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId, role: "worker" } });
    for (const newestFirst of [false, true]) {
      const runId = await newRun("work");
      const attempt = (ageMs: number, status: string, text: string) => db.runStep.create({ data: { runId, agentId: agent.id, stepIndex: 0, name: "work",
        status, reasoning: "", input: {}, createdAt: new Date(Date.now() - ageMs), transcript: { ...sentOnce, messages: [{ role: "user", content: text }] } } as never });
      const make = [() => attempt(60_000, "FAILED", "older"), () => attempt(1_000, "PENDING", "newer")];
      for (const one of newestFirst ? make.reverse() : make) await one();
      await db.run.update({ where: { id: runId }, data: { status: "PAUSED" } });
      const newest = (await rows(runId)).at(-1)!;
      const ledger = await runWithoutTenant("test", () => createHandoff({ runId, reason: "MANUAL", fromProvider: "ANTHROPIC", fromModel: "m" }));
      expect(ledger.runStepId).toBe(newest.id);
      expect(JSON.stringify(ledger.checkpoint)).toContain("newer");
    }
  });

  it("another job finished the step after this one had read which steps are done: it is not done again", async () => {
    vi.stubEnv("RUN_SINGLE_OWNER", "false");
    const runId = await newRun("work");
    const agent = await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId, role: "worker" } });
    await db.runStep.create({ data: { runId, agentId: agent.id, stepIndex: 0, name: "work", status: "COMPLETED", reasoning: "r", input: {}, output: "ready", startedAt: new Date() } as never });
    const { executeStep } = await import("../../modules/pipeline/executor");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const result = await runWithoutTenant("test", () => executeStep(runId, { name: "work", order: 0, agentRole: "worker" }, 0, {}, new Map(), { workerId: "j#0" }));
    expect(result).toMatchObject({ status: "COMPLETED", lateCompleted: true, output: "ready" });
    // Beside an attempt that ended, a rerun may have finished it. A rerun does not go on with the run: this worker does.
    await db.runStep.create({ data: { runId, agentId: agent.id, stepIndex: 0, name: "work", status: "FAILED", reasoning: "r", input: {}, createdAt: new Date(Date.now() - 60_000) } as never });
    expect(await runWithoutTenant("test", () => executeStep(runId, { name: "work", order: 0, agentRole: "worker" }, 0, {}, new Map(), { workerId: "j#0" }))).toMatchObject({ status: "COMPLETED", lateCompleted: false, output: "ready" });
    expect(loopMock).not.toHaveBeenCalled();
  });

  it.each(["PAUSED", "CANCELLED"] as const)("a person stops the run just after a job has read it: it stays %s and no model is asked", async (stopped) => {
    vi.stubEnv("RUN_SINGLE_OWNER", "false");
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
    const runId = await newRun("work");
    const { prisma: app } = await import("../../lib/db");
    const runs = app.run as unknown as Record<"findUnique" | "findFirst", (...a: unknown[]) => Promise<{ id?: string; status?: string } | null>>;
    const real = { findUnique: runs.findUnique, findFirst: runs.findFirst };
    let done = false;
    for (const how of ["findUnique", "findFirst"] as const) runs[how] = async function (this: unknown, ...a: unknown[]) {
      const read = await real[how].apply(this, a);
      if (!done && read?.status === "RUNNING") { done = true; await db.run.update({ where: { id: runId }, data: { status: stopped } }); }
      return read;
    };
    try { await pass(runId); } finally { Object.assign(runs, real); }
    expect(done).toBe(true);
    expect(await status(runId)).toBe(stopped);
    expect(loopMock).not.toHaveBeenCalled();
  });

  describe.each(["true", "false"])("one owner per run: %s", (on) => {
    beforeEach(() => { vi.stubEnv("RUN_SINGLE_OWNER", on); });

    it("a pause after a turn that sent: the step goes on, on its own row", async () => {
      const log: string[] = [];
      const runId = await newRun("work");
      loopMock.mockImplementationOnce(sends(pause(runId), log)).mockImplementationOnce(goesOn(log));
      await pass(runId);
      expect((await rows(runId)).map((r) => r.status)).toEqual(["PENDING"]);
      await again(runId);
      await pass(runId);
      expect(log).toEqual(["send"]);
      expect((await rows(runId)).map((r) => r.status)).toEqual(["COMPLETED"]);
      expect(await status(runId)).toBe("COMPLETED");
    });

    it("a pause before anything was done: the step starts at its prompt", async () => {
      const runId = await newRun("work");
      loopMock.mockImplementationOnce(async (p: Loop) => {
        await save(p, { ...sentOnce, turn: 0, messages: [sentOnce.messages[0]] });
        throw await pause(runId)();
      }).mockResolvedValueOnce(done);
      await pass(runId);
      await again(runId);
      await pass(runId);
      expect(loopMock.mock.calls[1][0].resumeMessages).toBeUndefined();
      expect(await status(runId)).toBe("COMPLETED");
    });

    it("one of two steps failed after it sent, the other one was paused: the failed one does not send again", async () => {
      const log: string[] = [];
      const runId = await newRun("a", "b");
      loopMock.mockImplementation(async (p: Loop) => {
        const { name } = await db.runStep.findUniqueOrThrow({ where: { id: p.govContext.runStepId } });
        if (knows(p)) return done;
        if (name === "a") return sends(noAnswer, log)(p);
        while ((await rows(runId)).find((r) => r.name === "a")?.status !== "FAILED") await new Promise((r) => setTimeout(r, 20));
        return sends(pause(runId), [])(p);
      });
      await pass(runId);
      expect((await rows(runId)).map((r) => [r.name, r.status])).toEqual([["a", "FAILED"], ["b", "PENDING"]]);
      await again(runId);
      await pass(runId);
      expect(log).toEqual(["send"]);
      expect((await rows(runId)).map((r) => [r.name, r.status])).toEqual([["a", "FAILED"], ["b", "COMPLETED"]]);
      expect(await db.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({ status: "FAILED", error: expect.stringContaining("did not answer") });
    });

    it("the end of the run could not be written after a step failed: the job that comes again ends it, with the same cost", async () => {
      const log: string[] = [];
      const runId = await newRun("work");
      loopMock.mockImplementationOnce(sends(noAnswer, log)).mockImplementationOnce(goesOn(log));
      await pass(runId);
      await db.runStep.updateMany({ where: { runId }, data: { costUsd: 0.01 } });
      await again(runId);
      await pass(runId);
      expect(log).toEqual(["send"]);
      expect(loopMock).toHaveBeenCalledTimes(1);
      expect((await rows(runId)).map((r) => r.status)).toEqual(["FAILED"]);
      const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
      expect([run.status, Number(run.costUsd)]).toEqual(["FAILED", 0.01]);
    });

    it("two jobs find the same paused step: one goes on, the other one does nothing", async () => {
      const log: string[] = [];
      const runId = await newRun("work");
      let both = 0;
      loopMock.mockImplementationOnce(sends(pause(runId), log)).mockImplementation(async (p: Loop) => {
        both++;
        await new Promise((r) => setTimeout(r, 400));
        return goesOn(log)(p);
      });
      await pass(runId);
      await again(runId);
      await Promise.all([pass(runId), pass(runId)]);
      expect([log, both]).toEqual([["send"], 1]);
      expect((await rows(runId)).map((r) => r.status)).toEqual(["COMPLETED"]);
      expect(await status(runId)).toBe("COMPLETED");
    });

    it("the worker of a step that went on dies: the same job, delivered again, goes on from the last saved turn", async () => {
      const log: string[] = [];
      const runId = await newRun("work");
      loopMock.mockImplementationOnce(sends(pause(runId), log)).mockImplementationOnce(() => new Promise(() => undefined)).mockImplementation(goesOn(log));
      await pass(runId);
      await again(runId);
      void pass(runId, "j-same");
      await vi.waitFor(() => expect(loopMock).toHaveBeenCalledTimes(2), 5000);
      await db.run.update({ where: { id: runId }, data: { ownerUntil: on === "true" ? new Date(0) : null } });
      await pass(runId, "j-same", 1);
      expect(log).toEqual(["send"]);
      expect((await rows(runId)).map((r) => r.status)).toEqual(["COMPLETED"]);
      expect(await status(runId)).toBe("COMPLETED");
    });

    it("the leg after a handoff fails before a turn of its own: the step does not start at its prompt again", async () => {
      const log: string[] = [];
      const runId = await newRun("work");
      loopMock.mockImplementationOnce(sends(pause(runId), log)).mockImplementationOnce(async () => { throw noAnswer(); }).mockImplementation(goesOn(log));
      await pass(runId);
      await claimed(runId, (await rows(runId))[0]);
      await again(runId);
      await pass(runId);
      await again(runId);
      await pass(runId);
      expect(log).toEqual(["send"]);
      expect(await status(runId)).toBe("FAILED");
    });

    it("two handoffs in a row: the second leg starts at its own checkpoint, not on the row of the first model", async () => {
      const runId = await newRun("work");
      const thinks = async (p: Loop) => {
        await save(p, { ...sentOnce, messages: [sentOnce.messages[0], { role: "assistant", content: "thinking" }] });
        throw await pause(runId)();
      };
      loopMock.mockImplementationOnce(thinks).mockImplementationOnce(thinks).mockResolvedValueOnce(done);
      await pass(runId);
      const first = await claimed(runId, (await rows(runId))[0]);
      await again(runId);
      await pass(runId);
      await db.handoffLedger.update({ where: { id: first.id }, data: { status: "FAILED" } });
      await claimed(runId, (await rows(runId))[1], "m2");
      await again(runId);
      await pass(runId);
      expect((await rows(runId)).map((r) => r.status)).toEqual(["ROLLED_BACK", "ROLLED_BACK", "COMPLETED"]);
    });

    it("paused after an approval was asked in an earlier turn: the model is told that this call did not run", async () => {
      const runId = await newRun("work");
      const asked = { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: "Action paused — waiting for spend approval (approval id a1)" }) };
      loopMock.mockImplementationOnce(async (p: Loop) => {
        await save(p, { ...sentOnce, turn: 2, messages: [...sentOnce.messages.slice(0, 2), asked,
          { role: "assistant", content: "", toolCalls: [{ id: "c2", name: "act", argumentsJson: "{}" }] }, { ...sentOnce.messages[2], toolCallId: "c2" }] });
        throw await pause(runId)();
      }).mockResolvedValueOnce(done);
      await pass(runId);
      await again(runId);
      await pass(runId);
      const last = (loopMock.mock.calls[1][0] as Loop).resumeMessages!.at(-1)!.content;
      if (on === "false") expect(last).toContain("the call did not run");
      expect(await status(runId)).toBe("COMPLETED");
    });

    it("a leg that starts with the turns of an earlier one and is paused at once goes on from them", async () => {
      const log: string[] = [];
      const runId = await newRun("work");
      loopMock.mockImplementationOnce(async (p: Loop) => {
        log.push("send");
        await save(p, { ...sentOnce, turn: 0 });
        throw await pause(runId)();
      }).mockImplementationOnce(goesOn(log));
      await pass(runId);
      await again(runId);
      await pass(runId);
      expect(log).toEqual(["send"]);
    });

    it("a person starts a failed run again: the step starts over on a row of its own", async () => {
      const log: string[] = [];
      const runId = await newRun("work");
      loopMock.mockImplementationOnce(sends(noAnswer, log)).mockImplementationOnce(goesOn(log));
      await pass(runId);
      await again(runId);
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "p", action: "run.retry", resource: "run", resourceId: runId } });
      await pass(runId);
      expect(log).toEqual(["send", "send"]);
      expect((await rows(runId)).map((r) => r.status)).toEqual(["FAILED", "COMPLETED"]);
    });

    const wrote = (runId: string, content: string) => db.steeringMessage.create({ data: { runId, kind: "STEER", content, consumedAt: new Date() } as never });
    const heard = (content: string) => ({ ...sentOnce, messages: [{ role: "user", content: `deliver it\n\n[Operator steering]: ${content}` }, ...sentOnce.messages.slice(1)] });
    const openAgain = async (runId: string) =>
      (await db.steeringMessage.findMany({ where: { runId, consumedAt: null }, orderBy: { createdAt: "asc" } })).map((m) => m.content);

    it("a person starts a failed run again: what they wrote and the failed attempt used is open again, nothing else", async () => {
      const runId = await newRun("work");
      loopMock.mockImplementationOnce(async (p: Loop) => { await save(p, heard("Be brief and kind")); throw noAnswer(); }).mockResolvedValue(done);
      await pass(runId);
      await wrote(runId, "Be brief");
      const older = await wrote(runId, "Be brief and kind");
      await db.steeringMessage.update({ where: { id: older.id }, data: { createdAt: new Date(Date.now() - 60_000) } });
      await wrote(runId, "Be brief and kind");
      await again(runId);
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "p", action: "run.retry", resource: "run", resourceId: runId } });
      await pass(runId);
      expect(await openAgain(runId)).toEqual(["Be brief and kind"]);
      expect((await db.steeringMessage.findUniqueOrThrow({ where: { id: older.id } })).consumedAt).not.toBeNull();
    });

    it("the leg after a handoff is paused: it goes on from its own turns, with the model of the handoff", async () => {
      const log: string[] = [];
      const runId = await newRun("work");
      loopMock.mockImplementationOnce(async (p: Loop) => {
        await save(p, { ...sentOnce, messages: [sentOnce.messages[0], { role: "assistant", content: "thinking" }] });
        throw await pause(runId)();
      }).mockImplementationOnce(sends(pause(runId), log)).mockImplementationOnce(goesOn(log));
      await pass(runId);
      const [left] = await rows(runId);
      const ledger = await db.handoffLedger.create({ data: { tenantId: seed.tenantId, runId, stepIndex: 0, runStepId: left.id, status: "CLAIMED",
        claimedAt: new Date(), reason: "MANUAL", fromProvider: "ANTHROPIC", fromModel: "m", toProvider: "OLLAMA",
        checkpoint: { messages: [sentOnce.messages[0]], turn: 0 } } as never });
      await again(runId);
      await pass(runId);
      expect(loopMock.mock.calls[1][0].resumeMessages[0]).toMatchObject({ content: "deliver it" });
      await again(runId);
      await pass(runId);
      expect(log).toEqual(["send"]);
      expect(loopMock.mock.calls.map(([p]) => (p as Loop).aiConfigOverride?.provider)).toEqual([undefined, "OLLAMA", "OLLAMA"]);
      expect((await rows(runId)).map((r) => [r.id === left.id, r.status])).toEqual([[true, "ROLLED_BACK"], [false, "COMPLETED"]]);
      expect((await db.handoffLedger.findUniqueOrThrow({ where: { id: ledger.id } })).status).toBe("COMPLETED");
      expect(await status(runId)).toBe("COMPLETED");
    });
  });
});
