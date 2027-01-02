// A run that is stopped while its model answers starts none of the tools the answer asks for: a plain tool, a paid one, one that needs
// an approval, a question, and the tools of a manager and its workers, with no switch on and with each that matters. Real HTTP for
// the stop, real runner, executor, agent loop and PostgreSQL. Stood in: the socket to the model, push, live events. No real key.
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, decider, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();

type Call = [name: string, args: Record<string, unknown>];
type Hook = undefined | (() => Promise<unknown>);
/** The model: one entry per request, the calls it asks for; `during` runs while it answers. */
const wire = vi.hoisted(() => ({ sent: [] as { messages: { role: string; content?: unknown }[] }[], turns: [] as Call[][], during: undefined as Hook }));
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(),
  safeExternalFetch: async (_url: string, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body));
    wire.sent.push(body);
    const calls = wire.turns.shift() ?? [];
    await wire.during?.();
    return new Response(JSON.stringify({ model: body.model, choices: [{ finish_reason: calls.length ? "tool_calls" : "stop",
      message: { content: calls.length ? "" : "## Reasoning\ndone", ...(calls.length ? { tool_calls: calls.map(([name, args], i) => ({
        id: `c${wire.sent.length}-${i}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) } : {}) } }],
      usage: { prompt_tokens: 30, completion_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } });
  },
}));
/** The last moment before a handler: everything else has been checked, an approval and money are already taken. Used once. */
const last = vi.hoisted(() => ({ moment: undefined as Hook }));
vi.mock("../../modules/run/run-owner", async original => {
  const real = await original<typeof import("../../modules/run/run-owner")>();
  return { ...real, noteOutsideAction: async (...args: Parameters<typeof real.noteOutsideAction>) => {
    const hook = last.moment; last.moment = undefined;
    await hook?.();
    return real.noteOutsideAction(...args);
  } };
});
/** Right after the run was found stopped. Used once. */
const found = vi.hoisted(() => ({ stopped: undefined as Hook }));
vi.mock("../../modules/run/stopped-run", async original => {
  const real = await original<typeof import("../../modules/run/stopped-run")>();
  return { ...real, runStop: async (...args: Parameters<typeof real.runStop>) => {
    const stop = await real.runStop(...args);
    const hook = found.stopped;
    if (stop && hook) { found.stopped = undefined; await hook(); }
    return stop;
  } };
});
vi.mock("../../modules/approval/paid-spend", async original => {
  const real = await original<typeof import("../../modules/approval/paid-spend")>();
  return { ...real, PAID_CALLS_PER_MINUTE: { ...real.PAID_CALLS_PER_MINUTE, halt_paid: 10 } };
});
vi.mock("../../services/push", () => ({ notifyUser: vi.fn(), notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/runEvents", async original => ({ ...await original<typeof import("../../lib/runEvents")>(), publishRunEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

const EXACT = "EXACT_ACTION_APPROVAL", OWNER = "RUN_SINGLE_OWNER", STATE = "JOB_STATE_DUAL_WRITE", CAP = "PROVIDER_SPEND_CAP",
  SCOPE = "GOVERNANCE_SCOPE_STOP", LOOP = "RUN_TOOL_LOOP", EFFECTS = "RUN_TASK_EFFECTS";
const SWITCHES: string[][] = [[], [EXACT], [OWNER], [STATE], [CAP], [SCOPE], [EXACT, OWNER, STATE, CAP, SCOPE], [LOOP], [EFFECTS]];
const named = (sets: string[][]) => sets.map(names => [names.join(" + ") || "no switch", names] as const);

describe.skipIf(!hasTestDb)("a stopped run starts no further tool", () => {
  let db: ReturnType<typeof makeClient>;
  let server: Server;
  let base: string;
  const tenants: string[] = [];
  /** What the tools do outside: their input. */
  const act = vi.fn(async (_input: unknown): Promise<unknown> => ({ ok: true }));

  beforeAll(async () => {
    db = makeClient();
    const { registerTool, getTool } = await import("../../modules/agent/registry");
    if (!getTool("halt_plain")) {
      const tool = (name: string, meta?: object) => registerTool({ name, description: "probe", inputSchema: { type: "object" }, handler: act, ...(meta ? { meta } : {}) } as never);
      tool("halt_plain");
      tool("halt_gated", { requiresApproval: true, riskLevel: "medium", moneyTouching: false });
      tool("halt_paid", { requiresApproval: true, riskLevel: "medium", moneyTouching: true, estimateCostUsd: () => 0.25, paidBy: "tenant" });
    }
    const { runRouter } = await import("../../modules/run/router");
    const { governanceRouter } = await import("../../modules/governance/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/runs", runRouter);
    app.use("/governance", governanceRouter);
    app.use(errorHandler);
    await new Promise<void>(done => { server = app.listen(0, "127.0.0.1", done); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  beforeEach(() => {
    wire.sent = []; wire.turns = []; wire.during = undefined; last.moment = found.stopped = undefined;
    act.mockReset().mockResolvedValue({ ok: true });
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    await new Promise<void>(done => server.close(() => done()));
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function setup({ manager = false, budgetUsd = 5 } = {}) {
    const seed = await seedTenant(db, "halt");
    const { tenantId, companyId, pipelineId } = seed;
    tenants.push(tenantId);
    const { encryptForTenant } = await import("../../lib/encryption");
    const tools = ["halt_plain", "halt_gated", "halt_paid", "ask_user"] as never;
    const operator = await db.agent.create({ data: { companyId, name: "operator", role: "operator", systemPrompt: "", tools } });
    const head = await db.agent.create({ data: { companyId, name: "head", role: "manager", systemPrompt: "", tools } });
    await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [{ name: "s", agentRole: "operator", order: 0 }] as never,
      ...(manager ? { pipelineType: "HIERARCHICAL" as const, managerAgentId: head.id } : {}) } });
    await db.userAIConfig.create({ data: { tenantId, provider: "CEREBRAS", model: "gpt-oss-120b", isDefault: true, encryptedApiKey: encryptForTenant(randomUUID(), tenantId) } });
    const userId = await decider(db, seed);
    const runId = await seedRun(db, seed, "RUNNING", "RUNNING");
    await db.run.update({ where: { id: runId }, data: { budgetUsd, ownerUserId: userId } });
    const post = async (path: string) => {
      const res = await fetch(`${base}/${path}`, { method: "POST", headers: { "content-type": "application/json",
        authorization: `Bearer ${jwt.sign({ userId, tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" })}` }, body: "{}" });
      expect(res.status, await res.clone().text()).toBe(200);
      return await res.json() as { status?: string };
    };
    const { processRun } = await import("../../modules/pipeline/runner");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    return {
      ...seed, runId, operator,
      work: () => runWithoutTenant("worker:pipeline-runs", () => processRun({ id: randomUUID(), data: { runId, tenantId }, attemptsMade: 0, opts: { attempts: 1 } } as never)),
      stop: () => post(`runs/${runId}/stop`),
      repeat: (stepId: string) => post(`runs/steps/${stepId}/rerun`),
      hardStop: () => post(`governance/hard-stop/${runId}`),
      /** As another process writes it: over a connection of its own. */
      set: (status: "PAUSED" | "CANCELLED" | "RUNNING") => db.run.update({ where: { id: runId }, data: { status, state: status } }),
      status: async () => (await db.run.findUniqueOrThrow({ where: { id: runId } })).status,
      steps: () => db.runStep.findMany({ where: { runId }, orderBy: { createdAt: "asc" } }),
      cards: () => db.approval.findMany({ where: { runId }, orderBy: { createdAt: "asc" } }),
      spent: async () => {
        const rows = await db.activityLog.findMany({ where: { tenantId, resourceId: runId, action: { startsWith: "tool.spend" } } });
        return (await import("../../modules/approval/paid-spend")).sumRecordedSpend(rows, { tenantId, runId });
      },
      approve: async () => {
        const [card] = await db.approval.findMany({ where: { runId, status: "PENDING" } });
        await db.approval.update({ where: { id: card.id }, data: { status: "APPROVED", decidedBy: userId, decidedAt: new Date() } });
        await db.run.update({ where: { id: runId }, data: { status: "RUNNING", state: "RUNNING" } });
        return card.id;
      },
    };
  }
  const on = (names: readonly string[]) => { for (const name of names) vi.stubEnv(name, "true"); };
  /** Nothing of the answer happened, and nobody is asked for it. */
  const nothingStarted = async (s: Awaited<ReturnType<typeof setup>>, status = "CANCELLED") => {
    expect(act).not.toHaveBeenCalled();
    expect(await s.cards()).toEqual([]);
    expect(await s.spent()).toEqual({ micros: 0, count: 0 });
    expect(await db.toolCall.count({ where: { runStep: { runId: s.runId }, status: "COMPLETED" } })).toBe(0);
    expect(await s.status()).toBe(status);
    expect((await s.steps()).map(step => step.status)).not.toContain("COMPLETED");
    expect(wire.sent).toHaveLength(1);
  };

  /** One loop of a manager or a worker with a single turn, and what it offers to keep as its answer. */
  const loop = async (s: Awaited<ReturnType<typeof setup>>, hierarchical: "manager" | "worker", arm: () => void) => {
    const step = await db.runStep.create({ data: { runId: s.runId, agentId: s.operator.id, stepIndex: 0, name: "head", status: "RUNNING", reasoning: "", input: {}, startedAt: new Date() } });
    wire.turns = [[["halt_plain", { q: "a" }]]];
    arm();
    const { runAgentLoop } = await import("../../modules/agent/claude");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const onCheckpoint = vi.fn((checkpoint: object, _answer?: string) => checkpoint);
    const out = await runWithoutTenant("worker:pipeline-runs", () => runAgentLoop({ systemPrompt: "s", userMessage: "go", toolNames: ["halt_plain"], maxTurns: 1, tenantId: s.tenantId,
      govContext: { tenantId: s.tenantId, companyId: s.companyId, runId: s.runId, runStepId: step.id, hierarchical, onCheckpoint: onCheckpoint as never } })).catch((err: unknown) => err);
    return { out, answers: onCheckpoint.mock.calls.map(([, answer]) => answer) };
  };

  const KINDS: [string, Call][] = [["a plain tool", ["halt_plain", { q: "a" }]], ["a tool that needs an approval", ["halt_gated", { q: "a" }]],
    ["a paid tool", ["halt_paid", { q: "a" }]], ["a question to the person", ["ask_user", { question: "Which one?" }]]];

  describe.each(named(SWITCHES))("with %s", (_name, names) => {
    it.each(KINDS)("%s is not started when the stop comes while the model answers", async (_kind, call) => {
      on(names);
      const s = await setup();
      wire.turns = [[call]];
      wire.during = s.stop;
      await s.work();
      await nothingStarted(s);
    }, 60_000);

    it.each(KINDS.slice(0, 3))("%s of a manager is not started", async (_kind, call) => {
      on(names);
      const s = await setup({ manager: true });
      wire.turns = [[call]];
      wire.during = s.stop;
      await s.work();
      await nothingStarted(s);
    }, 60_000);

    it("a manager delegates nothing, and a worker starts no tool", async () => {
      on(names);
      const s = await setup({ manager: true });
      const task: Call = ["delegate", { agentId: s.operator.id, task: "look" }];
      wire.turns = [[task]];
      wire.during = s.stop;
      await s.work();
      await nothingStarted(s);

      const t = await setup({ manager: true });
      wire.sent = [];
      wire.turns = [[["delegate", { agentId: t.operator.id, task: "look" }]], [["halt_plain", { q: "a" }]]];
      wire.during = async () => { if (wire.sent.length === 2) await t.stop(); };
      await t.work();
      expect(act).not.toHaveBeenCalled();
      expect(wire.sent).toHaveLength(2);
      expect(await t.status()).toBe("CANCELLED");
    }, 60_000);

    it("a run that was not stopped does its work", async () => {
      on(names);
      const s = await setup();
      wire.turns = [[["halt_plain", { q: "a" }], ["halt_plain", { q: "b" }]]];
      await s.work();
      expect(act.mock.calls.map(([input]) => input)).toEqual(expect.arrayContaining([{ q: "a" }, { q: "b" }]));
      expect(act).toHaveBeenCalledTimes(2);
      expect(await s.status()).toBe("COMPLETED");
      expect((await s.steps()).map(step => step.status)).toEqual(["COMPLETED"]);
    }, 60_000);
  });

  describe("every way to stop, from any process", () => {
    it("a cancelled run, written over another connection", async () => {
      const s = await setup();
      wire.turns = [[["halt_plain", { q: "a" }]]];
      wire.during = () => s.set("CANCELLED");
      await s.work();
      await nothingStarted(s);
    }, 30_000);

    it("a hard stop", async () => {
      const s = await setup();
      wire.turns = [[["halt_plain", { q: "a" }]]];
      wire.during = s.hardStop;
      await s.work();
      await nothingStarted(s, "FAILED");
    }, 30_000);

    it.each(named([[], [EXACT], [OWNER], [CAP], [EFFECTS]]))("a pause: the tool runs once, after the run goes on (%s)", async (_name, names) => {
      on(names);
      const s = await setup();
      wire.turns = [[["halt_plain", { q: "a" }]]];
      wire.during = () => s.set("PAUSED");
      await s.work();
      await nothingStarted(s, "PAUSED");
      // the answer was paid: it stays with the step, and its cost with it
      const [parked] = await s.steps();
      expect(parked).toMatchObject({ status: "PENDING", transcript: { turn: 1 } });
      expect((parked.transcript as { costSoFarUsd: number }).costSoFarUsd).toBeGreaterThan(0);

      wire.during = undefined;
      await s.set("RUNNING");
      wire.turns = [[["halt_plain", { q: "a" }]]];
      await s.work();
      expect(act).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(wire.sent[1].messages)).toContain("the action was not started");
      expect(JSON.stringify(wire.sent[1].messages)).toContain("all it again");
      expect(await s.status()).toBe("COMPLETED");
    }, 60_000);

    it("a run of another workspace is none that works", async () => {
      const [mine, theirs] = [await setup(), await setup()];
      const { runStop } = await import("../../modules/run/stopped-run");
      const { runWithoutTenant } = await import("../../lib/tenant-context");
      const ask = (tenantId: string, runId: string) => runWithoutTenant("worker:pipeline-runs", () => runStop({ tenantId, runId }));
      expect(await ask(mine.tenantId, mine.runId)).toBeNull();
      expect(await ask(mine.tenantId, theirs.runId)).toBe("UNREADABLE");
    }, 30_000);
  });

  describe("a stop in the middle of a turn", () => {
    it("the calls that wait behind the running ones are not started, and what ran is kept", async () => {
      const s = await setup();
      const calls = Array.from({ length: 7 }, (_, i): Call => ["halt_plain", { n: i }]);
      wire.turns = [calls];
      let stopped: Promise<unknown> | undefined;
      act.mockImplementation(async () => { await (stopped ??= s.stop()); return { ok: true }; });
      await s.work();
      expect(act).toHaveBeenCalledTimes(5); // as many as run side by side
      expect(wire.sent).toHaveLength(1);
      const [step] = await s.steps();
      const results = (step.transcript as { messages: { role: string; content: string }[] }).messages.filter(m => m.role === "tool").map(m => m.content);
      expect(results).toHaveLength(7);
      expect(results.slice(0, 5)).toEqual(Array(5).fill(JSON.stringify({ ok: true })));
      for (const text of results.slice(5)) expect(text).toContain("not started");
      expect(await s.status()).toBe("CANCELLED");
    }, 30_000);

    it("a plain tool whose checks were already over", async () => {
      const s = await setup();
      wire.turns = [[["halt_plain", { q: "a" }]]];
      last.moment = s.stop;
      await s.work();
      await nothingStarted(s);
    }, 30_000);

    it.each([["a manager", 1], ["a worker", 2]])("the same for %s", async (_who, turns) => {
      const s = await setup({ manager: true });
      wire.turns = turns === 1 ? [[["halt_plain", { q: "a" }]]] : [[["delegate", { agentId: s.operator.id, task: "look" }]], [["halt_plain", { q: "a" }]]];
      let notes = 0;
      const arm = () => { last.moment = async () => { if (++notes === turns) await s.stop(); else arm(); }; };
      arm();
      await s.work();
      expect(act).not.toHaveBeenCalled();
      expect(wire.sent).toHaveLength(turns);
      expect(await s.status()).toBe("CANCELLED");
    }, 30_000);

    it("a paid tool whose money was already set aside gets it back", async () => {
      on([EXACT]);
      const s = await setup();
      wire.turns = [[["halt_paid", { q: "a" }]]];
      await s.work();
      expect(await s.status()).toBe("WAITING_APPROVAL");
      await s.approve();
      last.moment = s.stop;
      await s.work();
      expect(act).not.toHaveBeenCalled();
      expect(await s.spent()).toEqual({ micros: 0, count: 1 });
      expect(wire.sent).toHaveLength(1);
      expect(await s.status()).toBe("CANCELLED");
    }, 30_000);

    it("a yes that is not used yet stays unused", async () => {
      on([EXACT]);
      const s = await setup();
      wire.turns = [[["halt_gated", { q: "a" }]]];
      await s.work();
      const id = await s.approve();
      const step = (await s.steps())[0];
      await s.set("PAUSED");
      const { executeTool } = await import("../../modules/agent/tool-executor");
      const { runWithoutTenant } = await import("../../lib/tenant-context");
      const call = (more = {}) => runWithoutTenant("worker:pipeline-runs", () => executeTool("halt_gated", { q: "a" }, { runId: s.runId, runStepId: step.id, companyId: s.companyId, tenantId: s.tenantId, ...more }));
      for (const more of [{}, { replayApproved: true, replayApprovalId: id }]) {
        expect(await call(more)).toMatchObject({ status: "FAILED", notStarted: true, runStop: "PAUSED" });
      }
      expect((await db.approval.findUniqueOrThrow({ where: { id } })).consumedAt).toBeNull();
      await s.set("RUNNING");
      expect(await call()).toMatchObject({ status: "COMPLETED" });
      expect(act).toHaveBeenCalledTimes(1);
    }, 30_000);
  });

  describe("what is not a stop", () => {
    it("a step that a person repeats on a run that a hard stop ended", async () => {
      const s = await setup();
      wire.turns = [[["halt_plain", { q: "a" }]]];
      wire.during = async () => { wire.during = undefined; await s.hardStop(); };
      await s.work();
      await nothingStarted(s, "FAILED");
      const { executeTool } = await import("../../modules/agent/tool-executor");
      const { rerunStand } = await import("../../modules/run/rerun-stand");
      const { runWithoutTenant } = await import("../../lib/tenant-context");
      const at = { runId: s.runId, runStepId: (await s.steps())[0].id, companyId: s.companyId, tenantId: s.tenantId };
      const call = (more: object) => runWithoutTenant("test:rerun", () => executeTool("halt_plain", { q: "a" }, { ...at, ...more }));
      expect(await call({})).toMatchObject({ status: "FAILED", runStop: "FAILED" });
      expect(await call({ rerun: rerunStand(await db.run.findUniqueOrThrow({ where: { id: s.runId } })) })).toMatchObject({ status: "COMPLETED" });
      expect(act).toHaveBeenCalledTimes(1);
    }, 30_000);

    it("a run that waits for the approval of a parallel step: this step's tool runs", async () => {
      const s = await setup();
      wire.turns = [[["halt_plain", { q: "a" }]]];
      wire.during = async () => { wire.during = undefined; await db.run.update({ where: { id: s.runId }, data: { status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" } }); };
      await s.work();
      expect(act).toHaveBeenCalledTimes(1);
    }, 30_000);

    it("a run that another step ended as failed: the parallel step finishes its work", async () => {
      const s = await setup();
      wire.turns = [[["halt_plain", { q: "a" }]]];
      wire.during = async () => { wire.during = undefined; await db.run.update({ where: { id: s.runId }, data: { status: "FAILED", state: "FAILED" } }); };
      await s.work();
      expect(act).toHaveBeenCalledTimes(1);
    }, 30_000);
  });

  describe("a step that a person repeats", () => {
    const repeat = async (status: "RUNNING" | "FAILED", names: readonly string[], during: (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>) => {
      on(names);
      const s = await setup();
      const then = new Date("2026-12-01T10:00:00Z");
      await db.run.update({ where: { id: s.runId }, data: { status, state: status, completedAt: status === "FAILED" ? then : null } });
      const old = await db.runStep.create({ data: { runId: s.runId, agentId: s.operator.id, stepIndex: 0, name: "s", status: "FAILED", reasoning: "seed", error: "old", startedAt: then, completedAt: then, createdAt: then } });
      wire.turns = [[["halt_plain", { q: "a" }]]];
      wire.during = async () => { wire.during = undefined; await during(s); };
      const answer = await s.repeat(old.id);
      const attempt = (await s.steps()).find(each => each.id !== old.id)!;
      return { ...s, answer, attempt };
    };
    const SETS = named([[], [OWNER], [CAP], [LOOP], [EFFECTS]]);

    it.each(SETS)("the run is stopped hard while the model answers: no tool, no further question, and the attempt ends as not done (%s)", async (_name, names) => {
      const s = await repeat("RUNNING", names, each => each.hardStop());
      expect(act).not.toHaveBeenCalled();
      expect(wire.sent).toHaveLength(1);
      expect(s.answer.status).toBe("FAILED");
      expect(s.attempt).toMatchObject({ status: "FAILED", error: "The run was stopped." });
    }, 30_000);

    it.each(SETS)("the finished run is started again and stopped hard meanwhile: no tool (%s)", async (_name, names) => {
      const s = await repeat("FAILED", names, async each => {
        await db.run.update({ where: { id: each.runId }, data: { status: "RUNNING", state: "RUNNING", completedAt: null } });
        await each.hardStop();
      });
      expect(act).not.toHaveBeenCalled();
      expect(wire.sent).toHaveLength(1);
      expect(s.attempt.status).toBe("FAILED");
    }, 30_000);

    it.each(SETS)("a run that a hard stop had ended and that stays as it was: the step does its work (%s)", async (_name, names) => {
      const s = await repeat("FAILED", names, async each => {
        await db.activityLog.create({ data: { tenantId: each.tenantId, actor: "user", action: "governance.hard_stop", resource: "run", resourceId: each.runId } });
      });
      expect(act).toHaveBeenCalledTimes(1);
      expect(s.attempt).toMatchObject({ status: "COMPLETED", error: null });
    }, 30_000);
  });

  it("a pause in the last turn of a step: the step waits with what it has, and does not end as done without its action", async () => {
    const s = await setup({ budgetUsd: 0.000001 }); // the first answer uses it up
    wire.turns = [[["halt_plain", { q: "a" }]]];
    wire.during = async () => { wire.during = undefined; await s.set("PAUSED"); };
    await s.work();
    await nothingStarted(s, "PAUSED");
    const [step] = await s.steps();
    expect(step.status).not.toBe("FAILED");
    expect(JSON.stringify(step.transcript)).toContain("not started");
    await s.set("RUNNING");
    await s.work();
    // The money of the run is used up, so it ends here, and not as done.
    const run = await db.run.findUniqueOrThrow({ where: { id: s.runId } });
    expect(run, String(run.error)).toMatchObject({ status: "FAILED", error: expect.stringContaining("budget") });
    expect((await s.steps()).map(each => each.status)).not.toContain("COMPLETED");
    expect(act).not.toHaveBeenCalled();
  }, 30_000);

  it("a pause in the tenth and last turn: the step goes on with new turns and its action runs once", async () => {
    const s = await setup();
    wire.turns = Array.from({ length: 10 }, (_, n): Call[] => [["halt_plain", { n }]]);
    wire.during = async () => { if (wire.sent.length === 10) { wire.during = undefined; await s.set("PAUSED"); } };
    await s.work();
    expect(act).toHaveBeenCalledTimes(9);
    expect((await s.steps()).map(each => each.status)).toEqual(["PENDING"]);
    wire.turns = [[["halt_plain", { n: 9 }]]];
    await s.set("RUNNING");
    await s.work();
    expect(act.mock.calls.map(([input]) => (input as { n: number }).n)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await s.status()).toBe("COMPLETED");
  }, 30_000);

  it.each(named([[], [OWNER], [EXACT, OWNER, STATE, CAP, SCOPE], [EFFECTS]]))("a pause while a manager writes its tenth and last turn: it goes on with new turns and the action runs once (%s)", async (_name, names) => {
    on(names);
    const s = await setup({ manager: true });
    wire.turns = Array.from({ length: 10 }, (_, n): Call[] => [["halt_plain", { n }]]);
    wire.during = async () => { if (wire.sent.length === 10) { wire.during = undefined; await s.set("PAUSED"); } };
    await s.work();
    expect(act).toHaveBeenCalledTimes(9);
    expect(await s.status()).toBe("PAUSED");
    wire.turns = [[["halt_plain", { n: 9 }]]];
    await s.set("RUNNING");
    await s.work();
    expect(act.mock.calls.map(([input]) => (input as { n: number }).n)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(await s.status()).toBe("COMPLETED");
  }, 30_000);

  it.each(["manager", "worker"] as const)("a stop while a %s writes its last turn: the kept turn is no answer", async who => {
    const s = await setup({ manager: true });
    const { out, answers } = await loop(s, who, () => { wire.during = () => s.set("PAUSED"); });
    expect(out).toMatchObject({ runStatus: "PAUSED" });
    expect(act).not.toHaveBeenCalled();
    expect(answers.length).toBeGreaterThan(0);
    expect(answers.every(answer => answer === undefined)).toBe(true);
  }, 30_000);

  it("a stop in the last moment of a manager's last turn: the kept turn is no answer of the manager", async () => {
    const s = await setup({ manager: true });
    const { out, answers } = await loop(s, "manager", () => { last.moment = () => s.set("PAUSED"); });
    expect(out).toMatchObject({ runStatus: "PAUSED" });
    expect(act).not.toHaveBeenCalled();
    expect(answers.length).toBeGreaterThan(0);
    expect(answers.every(answer => answer === undefined)).toBe(true);
  }, 30_000);

  it("a pause that is over before the turn is saved: the tool's row holds the plain reason, and the model is told to call it again", async () => {
    const s = await setup();
    wire.turns = [[["halt_plain", { q: "a" }]]];
    wire.during = async () => { wire.during = undefined; await s.set("PAUSED"); };
    found.stopped = () => s.set("RUNNING");
    await s.work();
    await s.work();
    const rows = await db.toolCall.findMany({ where: { runStep: { runId: s.runId }, status: "FAILED" } });
    expect(rows.map(row => row.error)).toEqual(["Run stopped before dispatch; the action was not started"]);
    const { refusalReason } = await import("../../modules/spend-cap/refusal-reason");
    expect(refusalReason(rows[0].error)).toMatchObject({ code: "ACTION_NOT_RUN" });
    expect(JSON.stringify(wire.sent.map(sent => sent.messages))).toContain("the action was not started. Call it again with exactly the same input if it is still needed");
  }, 30_000);

  it("a step without a turn left does not end as done when its tool was not started", async () => {
    const s = await setup({ budgetUsd: 0.000001 }); // the first answer uses it up
    wire.turns = [[["halt_plain", { q: "a" }]]];
    wire.during = () => s.set("PAUSED");
    found.stopped = () => s.set("RUNNING"); // the pause is over before the turn is saved
    await s.work();
    expect(act).not.toHaveBeenCalled();
    const [step] = await s.steps();
    expect(step).toMatchObject({ status: "FAILED", error: expect.stringMatching(/not started/) });
  }, 30_000);
});
