// A step rerun (POST /runs/steps/:id/rerun) and a pause in the first moments of a step, with RUN_TASK_EFFECTS, RUN_TOOL_LOOP and
// PROVIDER_SPEND_CAP on. Real HTTP, router, executor, agent loop, provider client, ledger and PostgreSQL. Stood in: the socket
// (safeExternalFetch), the queue and push; the ledger and the provider chain only tell the test which moment it is. No real key.
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, decider } from "./db-harness";

bindEnvToTestDb();

type Hook = undefined | (() => Promise<unknown>);
/** The model: asks for these calls, one entry per turn, then answers. */
const wire = vi.hoisted(() => ({ sent: [] as { messages: unknown[] }[], turns: [] as string[][], during: undefined as Hook, refuse: false }));
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(),
  safeExternalFetch: async (_url: string, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body));
    wire.sent.push(body);
    const calls = wire.turns.shift() ?? [];
    await wire.during?.();
    if (wire.refuse) return new Response("{}", { status: 401, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ model: body.model, choices: [{ finish_reason: calls.length ? "tool_calls" : "stop",
      message: { content: calls.length ? "" : "## Reasoning\ndone", ...(calls.length ? { tool_calls: calls.map((args, i) => ({
        id: `c${wire.sent.length}-${i}`, type: "function", // a leading "!": the tool that needs an approval
        // a leading "@": the manager gives a task to a worker
        function: args.startsWith("@") ? { name: "delegate", arguments: args.slice(1) } : args.startsWith("!") ? { name: "rerun_gated", arguments: args.slice(1) } : { name: "rerun_probe", arguments: args } })) } : {}) } }],
      usage: { prompt_tokens: 30, completion_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } });
  },
}));
/** One moment each, used once: right before and right after a reservation, and before the loop reads its saved turns. */
const at = vi.hoisted(() => ({ beforeReserve: undefined as Hook, reserved: undefined as Hook, chain: undefined as Hook,
  /** Between a step's last look at its run and the write that parks or ends it. */ exit: undefined as Hook,
  /** Each time the tool journal is asked whether a call may start; stays until the test takes it away. */ journal: undefined as Hook }));
const once = async (moment: "beforeReserve" | "reserved" | "chain" | "exit") => { const hook = at[moment]; at[moment] = undefined; await hook?.(); };
vi.mock("../../lib/run-loop-store", async original => {
  const real = await original<typeof import("../../lib/run-loop-store")>();
  return { ...real,
    checkDispatch: async (d: Parameters<typeof real.checkDispatch>[0]) => { await at.journal?.(); return real.checkDispatch(d); },
    beginTool: async (d: Parameters<typeof real.beginTool>[0]) => { await at.journal?.(); return real.beginTool(d); } };
});
vi.mock("../../lib/spend-store", async original => {
  const real = await original<typeof import("../../lib/spend-store")>();
  return { ...real, spendStore: (...args: Parameters<typeof real.spendStore>) => {
    const store = real.spendStore(...args);
    return { transact: async (call: never, action: "reserve" | "resolve", fn: never) => {
      if (action === "reserve") await once("beforeReserve");
      const result = await store.transact(call, action, fn);
      if (action === "reserve") await once("reserved");
      return result;
    } };
  } };
});
vi.mock("../../services/provider-chain", async original => {
  const real = await original<typeof import("../../services/provider-chain")>();
  return { ...real, buildTenantProviderChain: async (...args: Parameters<typeof real.buildTenantProviderChain>) => {
    const chain = await real.buildTenantProviderChain(...args);
    await once("chain");
    return chain;
  } };
});
vi.mock("../../modules/pipeline/step-cost", async original => {
  const real = await original<typeof import("../../modules/pipeline/step-cost")>();
  return { ...real, writeStepCostFloor: async (...args: Parameters<typeof real.writeStepCostFloor>) => { await once("exit"); return real.writeStepCostFloor(...args); } };
});
vi.mock("../../modules/pipeline/approved-calls", async original => {
  const real = await original<typeof import("../../modules/pipeline/approved-calls")>();
  return { ...real, approvedNotDone: async (...args: Parameters<typeof real.approvedNotDone>) => { await once("exit"); return real.approvedNotDone(...args); } };
});
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../services/push", () => ({ notifyUser: vi.fn(), notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

describe.skipIf(!hasTestDb)("step rerun and early pause with the engine switches on", () => {
  let db: ReturnType<typeof makeClient>;
  let server: Server;
  let base: string;
  let encrypt: typeof import("../../lib/encryption").encryptForTenant;
  const tenants: string[] = [];
  /** The action outside: how often it ran, and what it does. */
  const act = vi.fn(async (_input: unknown): Promise<unknown> => ({ ok: true }));

  beforeAll(async () => {
    db = makeClient();
    ({ encryptForTenant: encrypt } = await import("../../lib/encryption"));
    const { registerTool, getTool } = await import("../../modules/agent/registry");
    if (!getTool("rerun_probe")) {
      registerTool({ name: "rerun_probe", description: "probe", inputSchema: { type: "object" }, handler: act } as never);
      registerTool({ name: "rerun_gated", description: "probe", inputSchema: { type: "object" }, handler: act,
        meta: { requiresApproval: true, riskLevel: "medium", moneyTouching: false } } as never);
    }
    const { runRouter } = await import("../../modules/run/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/runs", runRouter);
    app.use("/runs/governance", (await import("../../modules/governance/router")).governanceRouter);
    app.use("/runs/approvals", (await import("../../modules/approval/router")).approvalRouter);
    app.use(errorHandler);
    await new Promise<void>(done => { server = app.listen(0, "127.0.0.1", done); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/runs`;
  });
  beforeEach(() => {
    wire.sent = []; wire.turns = []; wire.during = undefined;
    at.beforeReserve = at.reserved = at.chain = at.journal = at.exit = undefined;
    act.mockReset().mockResolvedValue({ ok: true });
  });
  afterEach(() => { vi.unstubAllEnvs(); wire.refuse = false; });
  afterAll(async () => {
    await new Promise<void>(done => server.close(() => done()));
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  const on = (...names: string[]) => { for (const n of names) vi.stubEnv(n, "true"); };
  const EFFECTS = "RUN_TASK_EFFECTS", LOOP = "RUN_TOOL_LOOP", CAP = "PROVIDER_SPEND_CAP";

  /** `runStatus` ended: a run with one failed step. RUNNING: a run whose step did not begin yet. */
  async function setup(runStatus: "FAILED" | "COMPLETED" | "RUNNING" = "FAILED") {
    const seed = await seedTenant(db, "reruns");
    const { tenantId, companyId, pipelineId } = seed;
    tenants.push(tenantId);
    await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [{ name: "s", agentRole: "operator", order: 0 }] as never } });
    const agent = await db.agent.create({ data: { companyId, name: "operator", role: "operator", systemPrompt: "", tools: ["rerun_probe", "rerun_gated"] as never } });
    await db.userAIConfig.create({ data: { tenantId, provider: "CEREBRAS", model: "gpt-oss-120b", isDefault: true, encryptedApiKey: encrypt(randomUUID(), tenantId) } });
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId, userId, companyId } });
    const ended = runStatus !== "RUNNING";
    const runId = await seedRun(db, seed, runStatus, runStatus);
    await db.run.update({ where: { id: runId }, data: { ownerUserId: userId, completedAt: ended ? new Date("2026-12-01T10:00:00.123Z") : null } });
    const old = ended ? await db.runStep.create({ data: { runId, agentId: agent.id, stepIndex: 0, name: "s", status: "FAILED", reasoning: "seed",
      error: "old", startedAt: new Date("2026-12-01T09:59:00Z"), completedAt: new Date("2026-12-01T10:00:00Z"), createdAt: new Date("2026-12-01T09:59:00Z") } }) : null;
    const post = async (path: string, send: unknown = {}) => {
      const res = await fetch(`${base}/${path}`, { method: "POST", headers: { "content-type": "application/json",
        authorization: `Bearer ${jwt.sign({ userId, tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" })}` }, body: JSON.stringify(send) });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    const { executeStep } = await import("../../modules/pipeline/executor");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    return {
      ...seed, runId, agent, old, post,
      rerun: () => post(`steps/${old!.id}/rerun`),
      /** One pass of the worker over the step. */
      work: () => runWithoutTenant("worker:pipeline-runs", () =>
        executeStep(runId, { name: "s", agentRole: "operator", order: 0 }, 0, {}, undefined, { workerId: randomUUID() })),
      run: () => db.run.findUniqueOrThrow({ where: { id: runId } }),
      set: (data: Record<string, unknown>) => db.run.update({ where: { id: runId }, data }),
      steps: async () => (await db.runStep.findMany({ where: { runId }, orderBy: { createdAt: "asc" } })).filter(r => r.id !== old?.id),
      holds: async () => (await db.spendHold.findMany({ where: { runId } })).map(h => h.state).sort(),
    };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;
  /** Nothing of a rerun may make the run look alive. */
  const runUntouched = async (s: Setup, before: Awaited<ReturnType<Setup["run"]>>) => {
    const pick = ({ status, state, completedAt, ownerFence, ownerUntil }: typeof before) => ({ status, state, completedAt, ownerFence, ownerUntil });
    expect(pick(await s.run())).toEqual(pick(before));
    expect(await db.runStep.findUniqueOrThrow({ where: { id: s.old!.id } })).toEqual(s.old);
  };

  describe("the rerun does its work", () => {
    it.each([[EFFECTS], [LOOP], [EFFECTS, LOOP], ["none"]])("once, with %s %s on", async (...names) => {
      on(...names.filter(n => n && n !== "none"));
      for (const status of ["FAILED", "COMPLETED"] as const) {
        act.mockClear();
        const s = await setup(status);
        const before = await s.run();
        wire.turns = [['{"to":"a"}']];
        expect(await s.rerun()).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
        expect(act).toHaveBeenCalledTimes(1);
        await runUntouched(s, before);
        // finished work is not done again by a second click
        expect((await s.rerun()).status).toBe(409);
        if (!names.includes(EFFECTS)) continue;
        // and an attempt that was rolled back finds the action done
        const [attempt] = await s.steps();
        expect((await s.post(`steps/${attempt.id}/rollback`)).status).toBe(200);
        wire.turns = [['{"to":"a"}']];
        expect(await s.rerun()).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
        expect(act).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(wire.sent.at(-1))).toContain("already completed");
      }
    }, 60_000);

    it.each(["none", LOOP])("of a manager run's dispatch row, with %s on", async (name) => {
      if (name !== "none") on(name);
      const s = await setup();
      await db.pipeline.update({ where: { id: s.pipelineId }, data: { pipelineType: "HIERARCHICAL", steps: [{ name: "manager:dispatch", agentRole: "operator", order: 0 }] as never } });
      await db.runStep.update({ where: { id: s.old!.id }, data: { name: "manager:dispatch" } });
      expect(await s.rerun()).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
    }, 60_000);
  });

  describe("a step whose action was refused does not say COMPLETED", () => {
    it("a rerun of an action whose first result is not known", async () => {
      on(EFFECTS);
      const s = await setup();
      const { stepEffectKey } = await import("../../lib/task-effects");
      await db.taskEffect.create({ data: { tenantId: s.tenantId, runId: s.runId, effectKey: stepEffectKey(0, "rerun_probe", { to: "a" }) } });
      wire.turns = [['{"to":"a"}']];
      expect(await s.rerun()).toMatchObject({ status: 200, body: { status: "FAILED" } });
      expect(act).not.toHaveBeenCalled();
      expect((await s.steps())[0].error).toMatch(/outcome unknown/);
    }, 30_000);

    it("a worker's step whose company was stopped while the model answered", async () => {
      on(EFFECTS);
      const s = await setup("RUNNING");
      wire.turns = [['{"to":"a"}']];
      wire.during = () => db.company.update({ where: { id: s.companyId }, data: { status: "PAUSED" } });
      expect(await s.work()).toMatchObject({ status: "FAILED" });
      expect(act).not.toHaveBeenCalled();
      expect(wire.sent).toHaveLength(1);
      expect((await s.steps())[0]).toMatchObject({ status: "FAILED", error: expect.stringMatching(/dispatch unavailable/) });
    }, 30_000);

    it.each(["PAUSED", "WAITING_APPROVAL"])("a worker's step whose run went to %s meanwhile goes on after it", async (status) => {
      on(EFFECTS);
      const s = await setup("RUNNING");
      wire.turns = [['{"to":"a"}']];
      wire.during = () => s.set({ status, state: null });
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      expect(act).not.toHaveBeenCalled();
      wire.during = undefined;
      await s.set({ status: "RUNNING", state: null });
      wire.turns = [['{"to":"a"}']];
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
      expect(act).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(wire.sent[1])).toContain("not started");
      expect(JSON.stringify(wire.sent[1])).toContain("is not finished: if it is still needed, call it again");
    }, 30_000);

    it.each([[[EFFECTS]], [[EFFECTS, LOOP]]])("nor when the model does not ask again after the wait (%s)", async (names) => {
      on(...names);
      const s = await setup("RUNNING");
      wire.turns = [['{"to":"a"}']];
      wire.during = () => s.set({ status: "PAUSED", state: null });
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      wire.during = undefined;
      await s.set({ status: "RUNNING", state: null });
      expect(await s.work()).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(/not started/) });
      expect(act).not.toHaveBeenCalled();
    }, 30_000);

    it("nor when the same turn also asked for an approval that is given later", async () => {
      on(EFFECTS, "EXACT_ACTION_APPROVAL");
      const s = await setup("RUNNING");
      const { stepEffectKey } = await import("../../lib/task-effects");
      await db.taskEffect.create({ data: { tenantId: s.tenantId, runId: s.runId, effectKey: stepEffectKey(0, "rerun_probe", { to: "a" }) } });
      wire.turns = [['{"to":"a"}', '!{"to":"b"}']];
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      const card = await db.approval.findFirstOrThrow({ where: { runId: s.runId } });
      await db.approval.update({ where: { id: card.id }, data: { status: "APPROVED", decidedBy: await decider(db, s), decidedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000) } });
      await s.set({ status: "RUNNING", state: null });
      // The two calls run side by side: the refused one saw either the unknown first try or already the waiting run.
      expect(await s.work()).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(/outcome unknown|not started/) });
      expect(act).not.toHaveBeenCalledWith(expect.objectContaining({ to: "a" }), expect.anything());
    }, 30_000);

    it("two equal calls in one turn: the action ran once, and that is no refusal", async () => {
      on(EFFECTS);
      const s = await setup("RUNNING");
      act.mockImplementation(async () => { await new Promise((ok) => setTimeout(ok, 150)); return { ok: true }; });
      wire.turns = [['{"to":"a"}', '{"to":"a"}']];
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
      expect(act).toHaveBeenCalledTimes(1);
    }, 30_000);
  });

  describe("a rerun still stops", () => {
    it.each([
      ["the run was cancelled", { status: "CANCELLED" }],
      ["the run was started again", { status: "RUNNING", completedAt: null }],
      ["the run was started again and stopped", { status: "FAILED", completedAt: new Date("2026-12-02T10:00:00Z") }],
    ])("when %s: no action, no further turn", async (_why, data) => {
      for (const names of [[EFFECTS], [LOOP], [EFFECTS, LOOP]]) {
        on(...names);
        const s = await setup();
        const sent = wire.sent.length;
        wire.turns = [['{"to":"a"}'], ['{"to":"b"}']];
        wire.during = () => s.set({ ...data, state: null });
        const { body } = await s.rerun();
        expect(["FAILED", "INTERRUPTED"]).toContain(body.status);
        expect(act).not.toHaveBeenCalled();
        expect(wire.sent.length - sent).toBe(1);
        vi.unstubAllEnvs();
      }
    }, 60_000);

    it.each([[EFFECTS], [LOOP]])("and leaves the step to a run that a person started again meanwhile (%s)", async (name) => {
      on(name, "JOB_STATE_DUAL_WRITE");
      const s = await setup();
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => {
        wire.during = undefined;
        expect((await s.post(`${s.runId}/retry`)).status).toBeLessThan(300);
        await s.set({ status: "RUNNING", state: null });
      };
      expect((await s.rerun()).body.status).not.toBe("COMPLETED");
      expect(act).not.toHaveBeenCalled();
      wire.turns = [['{"to":"a"}']];
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
      expect(act).toHaveBeenCalledTimes(1);
    }, 30_000);

    // The provider refuses the key: the kind of failure that offers to go on with another provider, on the run.
    it.each([["is put aside and offers nothing on a run that a person started again", true], ["still offers it on a run that is over", false]])("a rerun the provider refuses %s", async (_what, again) => {
      on(EFFECTS);
      const s = await setup();
      wire.refuse = true;
      if (again) wire.during = async () => { await s.set({ status: "RUNNING", completedAt: null }); };
      await s.rerun();
      expect((await s.steps()).at(-1)?.status).toBe(again ? "ROLLED_BACK" : "FAILED");
      expect(await db.handoffLedger.count({ where: { runId: s.runId } })).toBe(again ? 0 : 1);
      if (again) expect((await s.run()).status).toBe("RUNNING");
    });

    it("but not because of a repeated-tool pause its run had before it ended", async () => {
      on(LOOP);
      const s = await setup();
      await db.runToolCompletion.create({ data: { tenantId: s.tenantId, runId: s.runId, companyId: s.companyId, stepId: s.old!.id, agentId: s.agent.id,
        attempt: s.old!.startedAt!, eventId: randomUUID(), tool: "rerun_probe", sequence: 6, outcome: "success", consecutive: 6,
        reason: "repeated_tool", owner: "", claimed: true, resumed: false } });
      wire.turns = [['{"to":"a"}']];
      expect((await s.rerun()).body.status).toBe("COMPLETED");
      expect(act).toHaveBeenCalledTimes(1);
    }, 30_000);

    it("when its attempt was rolled back", async () => {
      on(EFFECTS, LOOP);
      const s = await setup();
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => { const [row] = await s.steps(); expect((await s.post(`steps/${row.id}/rollback`)).status).toBe(200); };
      const { body } = await s.rerun();
      expect(body.status).not.toBe("COMPLETED");
      expect(act).not.toHaveBeenCalled();
    }, 30_000);

    it("on a run that is CANCELLED: refused, no turn and no new row", async () => {
      on(EFFECTS, LOOP);
      const s = await setup();
      await s.set({ status: "CANCELLED", state: null });
      expect((await s.rerun()).status).toBe(409);
      expect(wire.sent).toHaveLength(0);
      expect(await s.steps()).toEqual([]);
    }, 30_000);

    it.each([["no switch", []], ["the tool loop", [LOOP]], ["both", [EFFECTS, LOOP]]] as const)(
      "a run that was going and is cancelled while the step is repeated: the attempt does not wait (%s)", async (_what, names) => {
      on(...names);
      const s = await setup();
      await s.set({ status: "RUNNING", completedAt: null });
      wire.turns = [['{"to":"a"}'], ['{"to":"b"}']];
      wire.during = async () => { wire.during = undefined; await s.set({ status: "CANCELLED", state: null }); };
      const { body } = await s.rerun();
      expect(body.status).toBe("FAILED");
      expect(wire.sent).toHaveLength(1);
      expect((await s.steps()).map(r => [r.status, r.error])).toEqual([["FAILED", "The run was cancelled."]]);
    }, 30_000);

    it("at the limit of the same tool in a row, says so, and the next rerun is not blocked by it", async () => {
      on(LOOP);
      const s = await setup();
      const before = await s.run();
      wire.turns = [Array.from({ length: 7 }, (_, i) => JSON.stringify({ to: i }))];
      expect((await s.rerun()).body).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(/in a row/) });
      expect(act).toHaveBeenCalledTimes(5);
      await runUntouched(s, before);
      wire.turns = [['{"to":"z"}']];
      expect((await s.rerun()).body.status).toBe("COMPLETED");
      expect(act).toHaveBeenCalledTimes(6);
      await runUntouched(s, before);
    }, 30_000);

  });

  describe("its attempt on a run that is paused or stopped leaves nothing waiting", () => {
    const EXACT = "EXACT_ACTION_APPROVAL", OWNER = "RUN_SINGLE_OWNER", DUAL = "JOB_STATE_DUAL_WRITE";
    const switches: [string, string[]][] = [["no switch", []], ["the tool loop", [LOOP]], ["the spend cap", [CAP]], ["a run owner", [OWNER]],
      ["most of them", [EFFECTS, LOOP, CAP, EXACT, OWNER, DUAL]]];
    /** A run at work with one step that failed; a person repeats that step while the rest goes on. */
    const atWork = async () => { const s = await setup(); await s.set({ status: "RUNNING", state: null, completedAt: null }); return s; };
    const states = async (s: Setup) => (await s.steps()).map(r => [r.status, r.error]);
    const CANCELLED = ["FAILED", "The run was cancelled."], STOPPED = ["FAILED", "The run was stopped."];

    it.each(switches)("a paused run: refused, nothing is written and no model is asked (%s)", async (_what, names) => {
      on(...names);
      const s = await atWork();
      expect((await s.post(`${s.runId}/pause`)).status).toBe(200);
      const before = await s.run();
      expect(await s.rerun()).toMatchObject({ status: 409, body: { code: "step_rerun_run_paused" } });
      expect(wire.sent).toHaveLength(0);
      expect(await s.steps()).toEqual([]);
      const { ownerFence: _f, ownerUntil: _u, ...rest } = await s.run();
      expect(before).toMatchObject(rest);
      expect(await db.runStep.findUniqueOrThrow({ where: { id: s.old!.id } })).toEqual(s.old);
    }, 30_000);

    it("after the resume it is done: by the run when the attempt was rolled back, else repeated once the run has ended", async () => {
      const s = await atWork();
      await s.post(`${s.runId}/pause`);
      expect((await s.rerun()).status).toBe(409);
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      expect(await s.work()).toMatchObject({ status: "FAILED" });
      await s.set({ status: "FAILED", state: null, completedAt: new Date() });
      expect(await s.rerun()).toMatchObject({ status: 200, body: { status: "COMPLETED" } });

      const r = await atWork();
      await db.runStep.update({ where: { id: r.old!.id }, data: { status: "ROLLED_BACK" } });
      await r.post(`${r.runId}/pause`);
      expect((await r.rerun()).status).toBe(409);
      expect((await r.post(`${r.runId}/resume`)).status).toBe(200);
      expect(await r.work()).toMatchObject({ status: "COMPLETED" });
    }, 30_000);

    it.each(switches)("paused after the request read the run: put aside without a model call, and the resumed run does the step (%s)", async (_what, names) => {
      on(...names);
      const s = await atWork();
      at.chain = async () => expect((await s.post(`${s.runId}/pause`)).status).toBe(200);
      expect((await s.rerun()).body).toMatchObject({ status: "FAILED", reasoning: expect.stringContaining("nothing was done") });
      expect(at.chain).toBeUndefined();
      expect(wire.sent).toHaveLength(0);
      expect((await s.steps()).map(r => [r.status, r.completedAt !== null])).toEqual([["ROLLED_BACK", true]]);
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
      expect((await s.steps()).map(r => r.status)).toEqual(["ROLLED_BACK", "COMPLETED"]);
    }, 30_000);

    it("the run waits for another step's approval, with the tool loop on: put aside as well", async () => {
      on(LOOP);
      const s = await atWork();
      await s.set({ status: "WAITING_APPROVAL", state: null });
      expect((await s.rerun()).body.status).toBe("FAILED");
      expect(wire.sent).toHaveLength(0);
      await s.set({ status: "RUNNING", state: null });
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
      expect((await s.steps()).map(r => r.status)).toEqual(["ROLLED_BACK", "COMPLETED"]);
    }, 30_000);

    /** The attempt is parked by a pause after the model's first answer. */
    const parked = async () => {
      const s = await atWork();
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => { wire.during = undefined; expect((await s.post(`${s.runId}/pause`)).status).toBe(200); };
      expect((await s.rerun()).body.status).toBe("INTERRUPTED");
      expect((await s.steps()).map(r => r.status)).toEqual(["PENDING"]);
      return s;
    };

    it.each(switches)("paused after the model's first answer: it waits for the resume and goes on, on its own row (%s)", async (_what, names) => {
      on(...names);
      const s = await parked();
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      if (act.mock.calls.length === 0) wire.turns = [['{"to":"a"}']];
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
      expect(act).toHaveBeenCalledTimes(1);
      expect(await states(s)).toEqual([["COMPLETED", null]]);
    }, 30_000);

    it.each(switches)("stopped while it waits for the resume: it ends with the run (%s)", async (_what, names) => {
      on(...names);
      const s = await parked();
      const cost = (await s.steps())[0].costUsd;
      expect((await s.post(`${s.runId}/stop`)).body).toMatchObject({ status: "CANCELLED" });
      expect(await states(s)).toEqual([CANCELLED]);
      const [row] = await s.steps();
      expect([row.reasoning, row.completedAt !== null, row.costUsd]).toEqual(["Step failed: The run was cancelled.", true, cost]);
      expect(await db.runStep.findUniqueOrThrow({ where: { id: s.old!.id } })).toEqual(s.old);
    }, 30_000);

    it("a hard stop ends it too, and the step can be repeated again", async () => {
      const s = await parked();
      expect((await s.post(`governance/hard-stop/${s.runId}`)).status).toBe(200);
      expect(await states(s)).toEqual([STOPPED]);
      const [row] = await s.steps();
      expect((await s.post(`steps/${row.id}/rerun`)).body.status).toBe("COMPLETED");
    }, 30_000);

    it.each([["a stop", CANCELLED], ["a refusal", CANCELLED], ["a hard stop", STOPPED]])("waiting for an approval of its own: %s of the run ends it", async (how, end) => {
      on(EXACT);
      const s = await atWork();
      wire.turns = [['!{"to":"b"}']];
      expect((await s.rerun()).body.status).toBe("INTERRUPTED");
      expect((await s.steps()).map(r => r.status)).toEqual(["PENDING"]);
      const card = await db.approval.findFirstOrThrow({ where: { runId: s.runId, status: "PENDING" } });
      const res = how === "a stop" ? await s.post(`${s.runId}/stop`) : how === "a hard stop" ? await s.post(`governance/hard-stop/${s.runId}`)
        : await s.post(`approvals/${card.id}/decide`, { decision: "REJECTED" });
      expect(res).toMatchObject({ status: 200 });
      expect((await s.run()).status).toBe(how === "a hard stop" ? "FAILED" : "CANCELLED");
      expect(await states(s)).toEqual([end]);
      expect(act).not.toHaveBeenCalled();
    }, 30_000);

    it.each([["stop", "a pause", CANCELLED], ["hard stop", "a pause", STOPPED], ["stop", "an approval", CANCELLED], ["hard stop", "an approval", STOPPED]])(
      "a %s between its last look at the run and the moment it is parked for %s: it does not wait", async (how, why, end) => {
      if (why === "an approval") on(EXACT);
      const s = await atWork();
      wire.turns = [[why === "an approval" ? '!{"to":"b"}' : '{"to":"a"}']];
      wire.during = async () => {
        wire.during = undefined;
        if (why === "a pause") await s.post(`${s.runId}/pause`);
        at.exit = async () => expect((await s.post(how === "stop" ? `${s.runId}/stop` : `governance/hard-stop/${s.runId}`)).status).toBe(200);
      };
      const { body } = await s.rerun();
      expect(at.exit).toBeUndefined();
      expect(await states(s)).toEqual([end]);
      expect(body).toMatchObject({ status: "FAILED", reasoning: `Step failed: ${end[1]}` });
    }, 30_000);

    const waiting = async (s: Setup) => (await s.steps()).filter(r => r.status === "PENDING" || r.status === "RUNNING");
    it.each(switches.flatMap(([what, names]) => [[what, "stop", names], [what, "hard stop", names]] as [string, string, string[]][]))(
      "resumed, and the run is stopped while the worker goes on with the attempt: it does not wait (%s, %s)", async (_what, how, names) => {
      on(...names);
      const s = await parked();
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      wire.turns = [['{"to":"c"}'], ['{"to":"d"}']];
      wire.during = async () => {
        wire.during = undefined;
        expect((await s.post(how === "stop" ? `${s.runId}/stop` : `governance/hard-stop/${s.runId}`)).status).toBe(200);
      };
      expect((await s.work()).status).not.toBe("COMPLETED");
      expect(wire.during).toBeUndefined();
      expect(await waiting(s)).toEqual([]);
      const rows = await s.steps();
      expect([rows.length, rows[0].status, rows[0].completedAt !== null]).toEqual([1, "FAILED", true]);
    }, 30_000);

    it("the same while the worker waits to park it for an approval", async () => {
      on(EXACT);
      const s = await parked();
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      wire.turns = [['!{"to":"b"}']];
      at.exit = async () => expect((await s.post(`${s.runId}/stop`)).status).toBe(200);
      expect((await s.work()).status).toBe("INTERRUPTED");
      expect(at.exit).toBeUndefined();
      expect(await states(s)).toEqual([CANCELLED]);
    }, 30_000);

    it.each(switches)("the run ends as done while the step is repeated: the attempt does not wait (%s)", async (_what, names) => {
      on(...names);
      const s = await atWork();
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => { wire.during = undefined; await s.set({ status: "COMPLETED", state: null, completedAt: new Date() }); };
      expect(["COMPLETED", "FAILED"]).toContain((await s.rerun()).body.status);
      expect(await waiting(s)).toEqual([]);
      expect((await s.steps()).map(r => r.completedAt !== null)).toEqual([true]);
    }, 30_000);

    /** The queue's own job for the run, start to end. */
    const job = async (s: Setup) => {
      const { processRun } = await vi.importActual<{ processRun: (job: unknown) => Promise<void> }>("../../modules/pipeline/runner");
      const { runWithoutTenant } = await import("../../lib/tenant-context");
      return runWithoutTenant("worker:pipeline-runs", () =>
        processRun({ id: randomUUID(), name: "run", data: { runId: s.runId, tenantId: s.tenantId }, attemptsMade: 0, opts: { attempts: 2 } }));
    };
    /** Step s is done and t at work in the real runner. s is rolled back and repeated, and parked by a pause; only then t answers, or is refused. */
    const parkedThenEnds = async (kind: string, t: "answers" | "is refused", run: Record<string, unknown> = {}) => {
      const s = await setup("RUNNING");
      await db.pipeline.update({ where: { id: s.pipelineId }, data: { steps: [{ name: "s", agentRole: "operator", order: 0 },
        { name: "t", agentRole: "operator", order: kind === "in a row" ? 1 : 0 }] as never } });
      await s.set({ status: "PENDING", state: null });
      const gate = () => { let open!: () => void; const passed = new Promise<void>(ok => { open = ok; }); return { passed, open }; };
      const atLast = gate(), may = gate();
      let calls = 0;
      wire.during = async () => { if (++calls === 2) { atLast.open(); await may.passed; if (t === "is refused") wire.refuse = true; } };
      const worker = job(s);
      await atLast.passed;
      let done: Awaited<ReturnType<Setup["steps"]>>[number] | undefined;
      for (let i = 0; i < 200 && !done; i++) { done = (await s.steps()).find(r => r.status === "COMPLETED"); if (!done) await new Promise(ok => setTimeout(ok, 25)); }
      expect((await s.post(`steps/${done!.id}/rollback`)).status).toBe(200);
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => { wire.during = undefined; expect((await s.post(`${s.runId}/pause`)).status).toBe(200); };
      const again = await s.post(`steps/${done!.id}/rerun`);
      if (again.status === 200) expect((await waiting(s)).map(r => r.status).sort()).toEqual(["PENDING", "RUNNING"]);
      await s.set(run);
      may.open();
      await worker;
      wire.refuse = false;
      return { ...s, again, attempt: async () => (await db.runStep.findMany({ where: { runId: s.runId, stepIndex: done!.stepIndex, name: done!.name }, orderBy: { createdAt: "asc" } }))[1] };
    };

    it.each(switches.flatMap(([what, names]) => [[what, "in a row", names], [what, "side by side", names]] as [string, string, string[]][]))(
      "parked first, and then another step ends the run as done: it ends with the run (%s, steps %s)", async (_what, kind, names) => {
      on(...names);
      const s = await parkedThenEnds(kind, "answers");
      if (names.includes(OWNER)) { // the worker has the run: nothing is repeated beside it
        expect(s.again.status).toBe(409);
        return;
      }
      expect((await s.run()).status).toBe("COMPLETED");
      expect(await waiting(s)).toEqual([]);
      expect(await s.attempt()).toMatchObject({ status: "FAILED", error: "The run changed while this step was being repeated." });
      // and the step can be repeated on the run that is done
      expect((await s.post(`steps/${(await s.attempt()).id}/rerun`)).body.status).toBe("COMPLETED");
    }, 60_000);

    it("with the full record of states the pause holds: the run goes on with the attempt and ends with nothing waiting", async () => {
      on(DUAL);
      const s = await parkedThenEnds("in a row", "answers");
      expect((await s.run()).status).toBe("PAUSED");
      expect((await s.attempt()).status).toBe("PENDING");
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      await job(s);
      expect((await s.run()).status).toBe("COMPLETED");
      expect(await waiting(s)).toEqual([]);
    }, 60_000);

    it.each([["a failed step", "is refused", {}], ["its budget", "answers", { jobBudget: { maxUsd: 0.0000001 } }]] as const)(
      "parked first, and then the run ends by %s: a run that can be started again keeps the attempt and goes on with it", async (_what, t, run) => {
      on(DUAL);
      const s = await parkedThenEnds("in a row", t, run);
      expect((await s.run()).status).toBe("FAILED");
      const kept = await s.attempt();
      expect(kept.status).toBe("PENDING");
      await s.set({ jobBudget: { maxUsd: 1 } });
      await db.handoffLedger.updateMany({ where: { runId: s.runId }, data: { status: "CANCELLED" } }); // nobody takes the offer of another provider
      expect((await s.post(`${s.runId}/retry`)).status).toBeLessThan(300);
      await job(s);
      expect((await s.run()).status).toBe("COMPLETED");
      expect(await waiting(s)).toEqual([]);
      expect(await s.attempt()).toMatchObject({ id: kept.id, status: "COMPLETED" });
    }, 60_000);

    it("on a run that failed: whoever repeats the step again begins a newer attempt, and the one that waited ends", async () => {
      const s = await parkedThenEnds("in a row", "is refused");
      expect((await s.run()).status).toBe("FAILED");
      const [first] = await db.runStep.findMany({ where: { runId: s.runId, name: "s" }, orderBy: { createdAt: "asc" } });
      expect((await s.post(`steps/${first.id}/rerun`)).body.status).toBe("COMPLETED");
      expect(await s.attempt()).toMatchObject({ status: "FAILED", error: "A newer attempt of this step was begun." });
      expect(await waiting(s)).toEqual([]);
    }, 60_000);

    it.each(["FAILED", "COMPLETED", "CANCELLED"] as const)("the end of the run as %s: of its waiting attempts only one that the run could go on with is kept", async (to) => {
      const s = await atWork();
      const row = (stepIndex: number, name: string, status: "PENDING" | "COMPLETED" | "FAILED", minute: number) =>
        db.runStep.create({ data: { runId: s.runId, stepIndex, name, status, reasoning: "seed", createdAt: new Date(Date.UTC(2026, 11, 2, 10, minute)) } });
      const replaced = await row(0, "s", "PENDING", 1);
      await row(0, "s", "COMPLETED", 2);
      await row(1, "t", "FAILED", 3);
      const newest = await row(1, "t", "PENDING", 4), first = await row(2, "u", "PENDING", 5);
      const { transitionRun } = await import("../../modules/run/transition");
      expect(await db.$transaction(tx => transitionRun(tx, s.runId, to, { tenantId: s.tenantId }))).toMatchObject({ ok: true });
      const now = async (id: string) => { const r = await db.runStep.findUniqueOrThrow({ where: { id } }); return [r.status, r.error]; };
      const end = ["FAILED", to === "CANCELLED" ? "The run was cancelled." : "The run changed while this step was being repeated."];
      expect(await now(replaced.id)).toEqual(to === "FAILED" ? ["FAILED", "A newer attempt of this step was begun."] : end);
      expect(await now(newest.id)).toEqual(to === "FAILED" ? ["PENDING", null] : end);
      expect(await now(first.id)).toEqual(to === "CANCELLED" ? end : ["PENDING", null]);
    }, 30_000);

    it("waiting for an approval that runs out: it ends with the run", async () => {
      on(EXACT);
      const s = await atWork();
      wire.turns = [['!{"to":"b"}']];
      expect((await s.rerun()).body.status).toBe("INTERRUPTED");
      const card = await db.approval.findFirstOrThrow({ where: { runId: s.runId, status: "PENDING" } });
      await db.approval.update({ where: { id: card.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
      const { runApprovalExpiry } = await import("../../modules/approval/expiry-cron");
      await runApprovalExpiry([s.tenantId]);
      expect((await s.run()).status).toBe("CANCELLED");
      expect(await states(s)).toEqual([CANCELLED]);
    }, 30_000);

    it("resumed, and a worker begins the step anew before the attempt is parked: only the worker's row counts", async () => {
      const s = await atWork();
      const { AsyncResource } = await import("node:async_hooks");
      const work = AsyncResource.bind(() => s.work());
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => {
        wire.during = undefined;
        await s.post(`${s.runId}/pause`);
        at.exit = async () => {
          expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
          expect((await work()).status).toBe("COMPLETED");
        };
      };
      expect((await s.rerun()).body).toMatchObject({ status: "FAILED", reasoning: "Step failed: The run changed while this step was being repeated." });
      expect(at.exit).toBeUndefined();
      expect((await s.steps()).map(r => r.status)).toEqual(["FAILED", "COMPLETED"]);
      expect((await s.run()).status).toBe("RUNNING");
    }, 30_000);

    it("only the waiting attempt of a repeated step of this account's run is ended", async () => {
      const s = await atWork(), other = await atWork();
      const row = (runId: string, stepIndex: number, name: string, status: "PENDING" | "COMPLETED", createdAt = new Date()) =>
        db.runStep.create({ data: { runId, stepIndex, name, status, reasoning: "seed", createdAt } });
      const repeated = await row(s.runId, 0, "s", "PENDING");
      const same = [
        await row(s.runId, 1, "s", "PENDING"), await row(s.runId, 0, "t", "PENDING"), await row(s.runId, 0, "s", "COMPLETED"),
        await row(s.runId, 0, "s", "PENDING", new Date("2026-11-01T00:00:00Z")), await row(other.runId, 0, "s", "PENDING"),
      ];
      const { endWaitingRepeats, RUN_CHANGED } = await import("../../modules/run/waiting-repeat");
      await endWaitingRepeats(db, other.tenantId, s.runId, RUN_CHANGED);
      expect(await db.runStep.findUniqueOrThrow({ where: { id: repeated.id } })).toEqual(repeated);
      const { transitionRun } = await import("../../modules/run/transition");
      expect(await db.$transaction(tx => transitionRun(tx, s.runId, "COMPLETED", { tenantId: s.tenantId }))).toMatchObject({ ok: true });
      expect(await db.runStep.findUniqueOrThrow({ where: { id: repeated.id } })).toMatchObject({ status: "FAILED", error: RUN_CHANGED });
      for (const r of same) expect(await db.runStep.findUniqueOrThrow({ where: { id: r.id } })).toEqual(r);
    }, 30_000);

    it("a stop that is being written while the attempt is parked ends it as well", async () => {
      const s = await atWork();
      let stop: Promise<unknown> | undefined;
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => {
        wire.during = undefined;
        await s.post(`${s.runId}/pause`);
        // Written, seen by nobody yet, and committed only after the park.
        at.exit = () => new Promise<void>((written) => {
          stop = db.$transaction(async (tx) => {
            await tx.run.update({ where: { id: s.runId }, data: { status: "CANCELLED", completedAt: new Date() } });
            written();
            await new Promise((ok) => setTimeout(ok, 700));
          });
        });
      };
      expect((await s.rerun()).body.status).toBe("FAILED");
      await stop;
      expect(await states(s)).toEqual([CANCELLED]);
    }, 30_000);

    it("a run that failed in the same moment without a stop can be retried, so its attempt is kept", async () => {
      const s = await atWork();
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => {
        wire.during = undefined;
        await s.post(`${s.runId}/pause`);
        at.exit = () => s.set({ status: "FAILED", state: null, completedAt: new Date() });
      };
      expect((await s.rerun()).body.status).toBe("INTERRUPTED");
      expect(at.exit).toBeUndefined();
      expect(await states(s)).toEqual([["PENDING", null]]);
    }, 30_000);

    it("an offer to another provider before the first answer keeps the attempt it is about; a stop of the run ends it", async () => {
      const s = await atWork();
      at.chain = async () => db.handoffLedger.create({ data: { tenantId: s.tenantId, runId: s.runId, runStepId: (await s.steps())[0].id, stepIndex: 0,
        fromProvider: "CEREBRAS", fromModel: "gpt-oss-120b", reason: "MANUAL" } });
      expect((await s.rerun()).body).toMatchObject({ status: "INTERRUPTED" });
      expect(at.chain).toBeUndefined();
      expect(wire.sent).toHaveLength(0);
      expect(await states(s)).toEqual([["PENDING", null]]);
      expect((await s.post(`${s.runId}/stop`)).status).toBe(200);
      expect(await states(s)).toEqual([CANCELLED]);
    }, 30_000);

    it.each(["FAILED", "COMPLETED"] as const)("a step in its first attempt stays as it is when the run ends as %s", async (to) => {
      const s = await atWork();
      await db.runStep.create({ data: { runId: s.runId, stepIndex: 1, name: "t", status: "PENDING", reasoning: "seed" } });
      const before = await s.steps();
      const { transitionRun } = await import("../../modules/run/transition");
      expect(await db.$transaction(tx => transitionRun(tx, s.runId, to, { tenantId: s.tenantId }))).toMatchObject({ ok: true });
      expect(await s.steps()).toEqual(before);
    }, 30_000);
  });

  describe("a step in its first attempt", () => {
    const EXACT = "EXACT_ACTION_APPROVAL", OWNER = "RUN_SINGLE_OWNER", DUAL = "JOB_STATE_DUAL_WRITE";
    const switches: [string, string[]][] = [["no switch", []], ["the tool loop", [LOOP]], ["a run owner", [OWNER]], ["most of them", [EFFECTS, LOOP, CAP, EXACT, OWNER, DUAL]]];
    const states = async (s: Setup) => (await s.steps()).map(r => [r.status, r.error]);
    const CANCELLED = ["FAILED", "The run was cancelled."], STOPPED = ["FAILED", "The run was stopped."];
    const ends = [["stop", CANCELLED], ["hard stop", STOPPED]] as const;
    const end = (s: Setup, how: string) => s.post(how === "stop" ? `${s.runId}/stop` : `governance/hard-stop/${s.runId}`);
    const cases = switches.flatMap(([what, names]) => ends.map(([how, last]) => [how, what, names, last] as const));
    /** Parked by a pause after the model's first answer. */
    const paused = async () => {
      const s = await setup("RUNNING");
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => { wire.during = undefined; expect((await s.post(`${s.runId}/pause`)).status).toBe(200); };
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      expect(await states(s)).toEqual([["PENDING", null]]);
      return s;
    };

    it.each(cases)("waits in a paused run: a %s ends it with the run, and what it cost stays (%s)", async (how, _what, names, last) => {
      on(...names);
      const s = await paused(), other = await paused();
      const [before] = await s.steps();
      expect((await end(s, how)).status).toBe(200);
      expect(await states(s)).toEqual([last]);
      const [row] = await s.steps();
      expect([row.reasoning, row.completedAt !== null, row.costUsd, row.transcript]).toEqual([`Step failed: ${last[1]}`, true, before.costUsd, before.transcript]);
      expect(await states(other)).toEqual([["PENDING", null]]);
    }, 30_000);

    it.each(cases)("a %s while the worker is at it: it does not wait (%s)", async (how, _what, names, last) => {
      on(...names);
      const s = await setup("RUNNING");
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => { wire.during = undefined; expect((await end(s, how)).status).toBe(200); };
      await s.work();
      expect(act).not.toHaveBeenCalled();
      expect((await s.steps()).map(r => r.status)).toEqual([last[0]]);
    }, 30_000);

    it.each(ends)("waiting for an approval: a %s ends it", async (how, last) => {
      on(EXACT);
      const s = await setup("RUNNING");
      wire.turns = [['!{"to":"b"}']];
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      expect((await end(s, how)).status).toBe(200);
      expect(await states(s)).toEqual([last]);
    }, 30_000);

    it("a stop that is being written while it is parked ends it as well", async () => {
      const s = await setup("RUNNING");
      let stop: Promise<unknown> | undefined;
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => {
        wire.during = undefined;
        await s.post(`${s.runId}/pause`);
        at.exit = () => new Promise<void>((written) => {
          stop = db.$transaction(async (tx) => {
            await tx.run.update({ where: { id: s.runId }, data: { status: "CANCELLED", completedAt: new Date() } });
            written();
            await new Promise((ok) => setTimeout(ok, 700));
          });
        });
      };
      await s.work();
      await stop;
      expect(await states(s)).toEqual([CANCELLED]);
    }, 30_000);

    it.each(["pause, then stop", "pause, then hard stop", "stop", "hard stop"])("of a manager and of the worker it gave a task to, with a %s", async (how) => {
      const last = how.endsWith("hard stop") ? STOPPED : CANCELLED;
      const s = await setup("RUNNING");
      const member = (name: string, tools: string[]) => db.agent.create({ data: { companyId: s.companyId, name, role: name, systemPrompt: "", tools } });
      const [manager, worker] = [await member("manager", []), await member("worker", ["rerun_probe"])];
      const pipeline = await db.pipeline.update({ where: { id: s.pipelineId }, data: { pipelineType: "HIERARCHICAL", managerAgentId: manager.id,
        steps: [{ name: "w", agentRole: "worker", order: 0 }] as never } });
      wire.turns = [["@" + JSON.stringify({ agentId: worker.id, task: "look" })], ['{"to":"a"}']];
      wire.during = async () => {
        if (wire.sent.length !== 2) return; // the worker's first turn
        wire.during = undefined;
        expect((how.startsWith("pause") ? await s.post(`${s.runId}/pause`) : await end(s, how)).status).toBe(200);
      };
      const { processHierarchicalRun } = await import("../../modules/pipeline/hierarchical-runner");
      const { runWithoutTenant } = await import("../../lib/tenant-context");
      await runWithoutTenant("worker:pipeline-runs", () => processHierarchicalRun({ runId: s.runId, tenantId: s.tenantId, pipeline: pipeline as never, input: {}, jobId: randomUUID(), attempt: 1 }));
      const now = async () => (await s.steps()).map(r => [r.name.replace(/:.*/, ""), r.status, r.error]);
      if (how.startsWith("pause")) {
        expect(await now()).toEqual([["manager", "PENDING", null], ["delegate", "PENDING", null]]);
        expect((await end(s, how.slice("pause, then ".length))).status).toBe(200);
      }
      expect(wire.sent).toHaveLength(2);
      expect(await now()).toEqual([["manager", ...last], ["delegate", ...last]]);
      expect((await s.steps()).map(r => r.completedAt !== null)).toEqual([true, true]);
    }, 30_000);

    it("finished and other steps, and the same step of another account, stay as they are", async () => {
      const s = await paused(), other = await paused();
      const done = await db.runStep.create({ data: { runId: s.runId, stepIndex: 1, name: "t", status: "COMPLETED", reasoning: "seed", completedAt: new Date() } });
      const { endWaitingSteps, RUN_CANCELLED } = await import("../../modules/run/waiting-repeat");
      const before = await s.steps();
      await endWaitingSteps(db, other.tenantId, s.runId, RUN_CANCELLED);
      expect(await s.steps()).toEqual(before);
      expect((await s.post(`${s.runId}/stop`)).status).toBe(200);
      expect(await db.runStep.findUniqueOrThrow({ where: { id: done.id } })).toEqual(done);
      expect(await states(other)).toEqual([["PENDING", null]]);
    }, 30_000);
  });

  describe("an attempt that another one takes the place of ends when that one begins", () => {
    const OWNER = "RUN_SINGLE_OWNER", DUAL = "JOB_STATE_DUAL_WRITE";
    const AWAY = ["ROLLED_BACK", "A newer attempt of this step was begun."];
    const states = async (s: Setup) => (await s.steps()).map(r => [r.status, r.error]);
    const model = async (s: Setup) => { // the provider the step is handed to
      await db.userAIConfig.create({ data: { tenantId: s.tenantId, provider: "GROQ", model: "llama-3.3-70b-versatile", encryptedApiKey: encrypt(randomUUID(), s.tenantId) } });
    };

    it.each([["no switch", []], ["a run owner", [OWNER]], ["the record of states", [DUAL]], ["the tool loop", [LOOP]]] as [string, string[]][])(
      "a step handed to another model, in its first attempt and when it was repeated (%s)", async (_what, names) => {
      on(...names);
      for (const repeated of [false, true]) {
        const s = await setup(repeated ? "FAILED" : "RUNNING");
        if (repeated) await s.set({ status: "RUNNING", state: null, completedAt: null });
        await model(s);
        wire.turns = [['{"to":"a"}']];
        wire.during = async () => { wire.during = undefined; expect((await s.post(`${s.runId}/handoff`)).status).toBe(201); };
        if (repeated) await s.rerun(); else await s.work();
        expect(await states(s)).toEqual([["PENDING", null]]);
        const [first] = await s.steps();
        // With the tool loop the journal stops the step before its turn is frozen into the offer; after two minutes it is read from the row.
        await db.handoffLedger.updateMany({ where: { runId: s.runId }, data: { createdAt: new Date(Date.now() - 180_000) } });
        expect((await s.post(`${s.runId}/continue`, { provider: "GROQ" })).body).toMatchObject({ success: true });
        wire.during = async () => { wire.during = undefined; expect(await states(s)).toEqual([AWAY, ["RUNNING", null]]); };
        expect(await s.work()).toMatchObject({ status: "COMPLETED" });
        expect(wire.during).toBeUndefined();
        expect(await states(s)).toEqual([AWAY, ["COMPLETED", null]]);
        const [old] = await s.steps();
        expect([old.costUsd, old.transcript, old.completedAt]).toEqual([first.costUsd, first.transcript, null]);
      }
    }, 60_000);

    it("only older waiting attempts of this very step", async () => {
      const s = await setup("RUNNING"), other = await setup("RUNNING");
      const row = (runId: string, stepIndex: number, status: "PENDING" | "FAILED" | "COMPLETED", createdAt = new Date(Date.now() - 60_000)) =>
        db.runStep.create({ data: { runId, stepIndex, name: "s", status, reasoning: "seed", createdAt } });
      const waits = await row(s.runId, 0, "PENDING");
      const rest = [await row(s.runId, 1, "PENDING"), await row(s.runId, 0, "FAILED", new Date(Date.now() - 120_000)), await row(other.runId, 0, "PENDING"),
        await row(s.runId, 0, "PENDING", new Date(Date.now() + 3_600_000))];
      const { beginInPlaceOf } = await import("../../modules/run/waiting-repeat");
      await beginInPlaceOf(db, other.tenantId, { runId: s.runId, stepIndex: 0, id: "x", createdAt: new Date() });
      expect(await db.runStep.findUniqueOrThrow({ where: { id: waits.id } })).toEqual(waits);
      await beginInPlaceOf(db, s.tenantId, { runId: s.runId, stepIndex: 0, id: "x", createdAt: new Date() });
      expect(await db.runStep.findUniqueOrThrow({ where: { id: waits.id } })).toMatchObject({ status: "ROLLED_BACK", error: AWAY[1] });
      for (const r of rest) expect(await db.runStep.findUniqueOrThrow({ where: { id: r.id } })).toEqual(r);
    }, 30_000);

    it.each([["none"], ["JOB_STATE_DUAL_WRITE"], ["RUN_SINGLE_OWNER"]])("the one put aside is not repeated while the run is at the newer one (%s)", async (name) => {
      if (name !== "none") on(name);
      const s = await setup("RUNNING");
      at.chain = async () => { await s.post(`${s.runId}/pause`); };
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      const [first] = await s.steps();
      let beside: { status: number; body: unknown } | undefined;
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => { wire.during = undefined; beside = await s.post(`steps/${first.id}/rerun`); };
      await s.work();
      expect(beside).toMatchObject({ status: 409 });
      expect(JSON.stringify(beside!.body)).toMatch(/newer attempt of this step is waiting or at work|already being rerun|step_rerun_conflict/);
      expect(act).toHaveBeenCalledTimes(1);
      expect((await states(s)).map(([status]) => status)).toEqual(["ROLLED_BACK", "COMPLETED"]);
    }, 30_000);

    it("nor one that failed, while a newer one waits for the run; on a run that is over it is", async () => {
      const s = await setup();
      await s.set({ status: "RUNNING", state: null, completedAt: null });
      const own = await db.runStep.create({ data: { runId: s.runId, stepIndex: 0, name: "s", status: "PENDING", reasoning: "seed", createdAt: new Date(Date.now() - 60_000) } });
      expect((await s.rerun()).status).toBe(409);
      expect([await s.steps(), act.mock.calls.length]).toEqual([[own], 0]);
      await s.set({ status: "FAILED", completedAt: new Date() });
      expect((await s.rerun()).body).toMatchObject({ status: "COMPLETED" });
    }, 30_000);

    describe("two attempts of one step on a run that is over are not repeated at the same time", () => {
      const row = (s: Setup, status: "ROLLED_BACK" | "FAILED" | "RUNNING", minute: number, startedAt: Date | null = null) =>
        db.runStep.create({ data: { runId: s.runId, agentId: s.agent.id, stepIndex: 0, name: "s", status, reasoning: "seed", startedAt, createdAt: new Date(Date.UTC(2026, 11, 1, 11, minute)) } });
      const conflict = { status: 409, body: { error: expect.stringContaining("step_rerun_conflict") } };

      it.each([["the newer one works, then the older one", 1, 0], ["the older one works, then the newer one", 0, 1]])("%s", async (_what, first, second) => {
        const s = await setup();
        const two = [await row(s, "ROLLED_BACK", 1), await row(s, "FAILED", 2)];
        let beside: unknown;
        wire.turns = [['{"to":"a"}']];
        wire.during = async () => { wire.during = undefined; beside = await s.post(`steps/${two[second].id}/rerun`); };
        expect(await s.post(`steps/${two[first].id}/rerun`)).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
        expect(beside).toMatchObject(conflict);
        expect(act).toHaveBeenCalledTimes(1);
        expect((await s.steps()).map(r => r.status)).toEqual(["ROLLED_BACK", "FAILED", "COMPLETED"]);
        expect(await db.runStep.findUniqueOrThrow({ where: { id: two[second].id } })).toEqual(two[second]);
      }, 30_000);

      it("both pressed at once: never two", async () => {
        for (let i = 0; i < 12; i++) {
          act.mockClear();
          const s = await setup();
          const two = [await row(s, "ROLLED_BACK", 1), await row(s, "FAILED", 2)];
          const answers = await Promise.all([0, 1].map(async n => { await new Promise(ok => setTimeout(ok, n ? i % 4 : 0)); return (await s.post(`steps/${two[n].id}/rerun`)).status; }));
          expect(answers.filter(a => a === 200).length).toBeLessThanOrEqual(1);
          expect((await s.steps()).filter(r => r.status === "COMPLETED").length).toBeLessThanOrEqual(1);
        }
      }, 60_000);

      it("an older one that was taken, without its new row yet, holds it; one that stood still before this attempt was made does not", async () => {
        const s = await setup();
        const older = await row(s, "RUNNING", 1, new Date());
        const step = await row(s, "FAILED", 2);
        expect(await s.post(`steps/${step.id}/rerun`)).toMatchObject(conflict);
        expect(act).not.toHaveBeenCalled();
        await db.runStep.update({ where: { id: older.id }, data: { startedAt: older.createdAt } });
        expect(await s.post(`steps/${step.id}/rerun`)).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
      }, 30_000);
    });

    it("a person's rerun on a run that is going takes the place of an older one that waits", async () => {
      const s = await setup();
      await s.set({ status: "RUNNING", state: null, completedAt: null });
      const old = await db.runStep.create({ data: { runId: s.runId, stepIndex: 0, name: "s", status: "PENDING", reasoning: "seed", createdAt: new Date("2026-12-01T09:00:00Z") } });
      expect((await s.rerun()).body).toMatchObject({ status: "COMPLETED" });
      expect(await db.runStep.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({ status: "ROLLED_BACK", error: AWAY[1], completedAt: null });
    }, 30_000);

    it("parked before its first answer by the offer of another step: the run that goes on begins it anew", async () => {
      const s = await setup("RUNNING");
      at.chain = async () => db.handoffLedger.create({ data: { tenantId: s.tenantId, runId: s.runId, stepIndex: 1, fromProvider: "CEREBRAS", fromModel: "m", reason: "MANUAL" } });
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      expect(await states(s)).toEqual([["PENDING", null]]);
      await db.handoffLedger.updateMany({ where: { runId: s.runId }, data: { status: "CANCELLED" } });
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
      expect(await states(s)).toEqual([AWAY, ["COMPLETED", null]]);
    }, 30_000);
  });

  describe("the steps of a run that a person can still run again, for the total of a work session", () => {
    const again = async (s: Setup) => {
      const { readSessionLedger } = await import("../../modules/run/session-totals");
      return (await db.$transaction(tx => readSessionLedger(tx, s.tenantId, [s.runId]))).runs.map(r => r.rerunnableSteps);
    };
    it("none of a run that was paused and then stopped", async () => {
      const s = await setup("RUNNING");
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => { wire.during = undefined; await s.post(`${s.runId}/pause`); };
      await s.work();
      expect((await s.post(`${s.runId}/stop`)).status).toBe(200);
      const [row] = await s.steps();
      expect([row.status, await again(s), (await s.post(`steps/${row.id}/rerun`)).status]).toEqual(["FAILED", [0], 409]);
    }, 30_000);
    it("none that was put aside for one that is done; one that failed, and one whose newer attempt is of another step, count", async () => {
      const s = await setup("RUNNING");
      const row = (status: "ROLLED_BACK" | "COMPLETED" | "FAILED", minute: number, more: { stepIndex?: number; name?: string } = {}) =>
        db.runStep.create({ data: { runId: s.runId, stepIndex: 0, name: "s", status, reasoning: "seed", createdAt: new Date(Date.UTC(2027, 0, 2, 10, minute)), ...more } });
      const aside = await row("ROLLED_BACK", 1);
      await row("COMPLETED", 2);
      await s.set({ status: "COMPLETED", state: null, completedAt: new Date() });
      expect([await again(s), (await s.post(`steps/${aside.id}/rerun`)).status]).toEqual([[0], 409]);
      await row("FAILED", 3); // newer than the one that is done
      expect(await again(s)).toEqual([1]);
      await row("FAILED", 1, { stepIndex: 1 });
      await row("FAILED", 1, { name: "t" });
      expect(await again(s)).toEqual([3]);
    }, 30_000);
  });

  describe("an open offer to go on with another model ends when the run is started again without it", () => {
    const DUAL = "JOB_STATE_DUAL_WRITE";
    /** The provider refuses the key: the step fails, the run fails, and the offer stands with its card. */
    const offered = async () => {
      const s = await setup("RUNNING");
      await db.userAIConfig.create({ data: { tenantId: s.tenantId, provider: "GROQ", model: "llama-3.3-70b-versatile", encryptedApiKey: encrypt(randomUUID(), s.tenantId) } });
      return s;
    };
    const ledgers = async (s: Setup) => (await db.handoffLedger.findMany({ where: { runId: s.runId } })).map(l => l.status);
    const cards = async (s: Setup) => (await db.approval.findMany({ where: { runId: s.runId } })).map(a => [a.type, a.status]);

    it.each([["APPROVALS_WAIT off", []], ["APPROVALS_WAIT on", ["APPROVALS_WAIT"]]] as [string, string[]][])("a retry after the provider failed does the step (%s)", async (_what, names) => {
      on(DUAL, ...names);
      const s = await offered();
      const ledger = await db.handoffLedger.create({ data: { tenantId: s.tenantId, runId: s.runId, stepIndex: 0, fromProvider: "CEREBRAS", fromModel: "m", reason: "PROVIDER_FAILOVER", checkpoint: { messages: [] } } });
      await db.approval.create({ data: { tenantId: s.tenantId, runId: s.runId, type: "HANDOFF", status: "PENDING", description: "Go on elsewhere", metadata: { handoffId: ledger.id } } });
      await s.set({ status: "FAILED", state: null, completedAt: new Date() });
      expect((await s.post(`${s.runId}/retry`)).status).toBe(200);
      expect([await ledgers(s), await cards(s)]).toEqual([["CANCELLED"], [["HANDOFF", "REJECTED"]]]);
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
    }, 30_000);

    it.each([["no switch", []], ["the record of states", [DUAL]]] as [string, string[]][])("a resume after an offer a person asked for goes on with the step (%s)", async (_what, names) => {
      on(...names);
      const s = await offered();
      wire.turns = [['{"to":"a"}']];
      wire.during = async () => { wire.during = undefined; expect((await s.post(`${s.runId}/handoff`)).status).toBe(201); };
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      expect(await ledgers(s)).toEqual(["CANCELLED"]);
      if (act.mock.calls.length === 0) wire.turns = [['{"to":"a"}']];
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
      expect(act).toHaveBeenCalledTimes(1);
      expect((await s.steps()).filter(r => r.status === "PENDING")).toEqual([]);
    }, 30_000);

    const openOffer = (s: Setup) => db.handoffLedger.create({ data: { tenantId: s.tenantId, runId: s.runId, stepIndex: 0, fromProvider: "CEREBRAS", fromModel: "m", reason: "MANUAL", checkpoint: { messages: [] } } });

    it.each(["retry", "resume"])("an offer that is given back while the %s moves the run ends as well", async (how) => {
      on(DUAL);
      const s = await offered();
      const offer = await openOffer(s);
      await db.handoffLedger.update({ where: { id: offer.id }, data: { status: "CLAIMED", claimedAt: new Date() } });
      await s.set({ status: "PAUSED", state: null });
      let start: Promise<{ status: number }> | undefined;
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM runs WHERE id = ${s.runId} FOR UPDATE`;
        start = s.post(`${s.runId}/${how}`);
        await new Promise(ok => setTimeout(ok, 800)); // it waits for the run
        await db.handoffLedger.update({ where: { id: offer.id }, data: { status: "OPEN", claimedAt: null } });
      }, { timeout: 10_000 });
      expect((await start!).status).toBe(200);
      expect([(await s.run()).status, await ledgers(s)]).toEqual(["RUNNING", ["CANCELLED"]]);
    }, 30_000);

    it.each([["PAUSED", "OPEN"], ["FAILED", "OPEN"], ["WAITING_APPROVAL", "OPEN"], ["RUNNING", "CANCELLED"], ["COMPLETED", "CANCELLED"], ["CANCELLED", "CANCELLED"]])(
      "a claim that led to no start on a run that is %s leaves the offer %s", async (status, left) => {
      const s = await offered();
      const offer = await openOffer(s);
      const claimedAt = new Date();
      await db.handoffLedger.update({ where: { id: offer.id }, data: { status: "CLAIMED", claimedAt } });
      await s.set({ status, state: null });
      const { reopenClaimedHandoff } = await import("../../modules/run/handoff.service");
      const { runWithTenant } = await import("../../lib/tenant-context");
      const giveBack = (token: Date) => runWithTenant(s.tenantId, () => reopenClaimedHandoff(offer.id, token));
      expect(await giveBack(new Date(claimedAt.getTime() - 1))).toBe(false);
      expect(await ledgers(s)).toEqual(["CLAIMED"]);
      expect(await giveBack(claimedAt)).toBe(left === "OPEN");
      expect(await ledgers(s)).toEqual([left]);
    }, 30_000);

    it.each(["retry", "resume"])("a %s and the choice of another model at once: the run that goes has no open offer", async (how) => {
      on(DUAL);
      for (let i = 0; i < 20; i++) {
        const s = await offered();
        await openOffer(s);
        await s.set({ status: "PAUSED", state: null });
        const both = await Promise.all([s.post(`${s.runId}/${how}`), new Promise(ok => setTimeout(ok, i % 5)).then(() => s.post(`${s.runId}/continue`, { provider: "GROQ" }))]);
        expect(both.map(b => b.status)).toContain(200);
        expect([(await s.run()).status, (await ledgers(s)).includes("OPEN")]).toEqual(["RUNNING", false]);
      }
    }, 60_000);

    it("a resume closes the card of the offer too", async () => {
      const s = await offered();
      const offer = await openOffer(s);
      await db.approval.create({ data: { tenantId: s.tenantId, runId: s.runId, type: "HANDOFF", status: "PENDING", description: "Go on elsewhere", metadata: { handoffId: offer.id } } });
      await s.set({ status: "PAUSED", state: null });
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      expect([await ledgers(s), await cards(s)]).toEqual([["CANCELLED"], [["HANDOFF", "REJECTED"]]]);
    }, 30_000);

    it("a claim is given back after a start that is just being written: the offer ends", async () => {
      const s = await offered();
      const offer = await openOffer(s);
      const claimedAt = new Date();
      await db.handoffLedger.update({ where: { id: offer.id }, data: { status: "CLAIMED", claimedAt } });
      await s.set({ status: "PAUSED", state: null });
      const { reopenClaimedHandoff } = await import("../../modules/run/handoff.service");
      const { runWithTenant } = await import("../../lib/tenant-context");
      let back: Promise<boolean> | undefined;
      await db.$transaction(async (tx) => {
        await tx.run.update({ where: { id: s.runId }, data: { status: "RUNNING" } });
        back = runWithTenant(s.tenantId, () => reopenClaimedHandoff(offer.id, claimedAt));
        await new Promise(ok => setTimeout(ok, 500));
      }, { timeout: 10_000 });
      expect([await back, await ledgers(s)]).toEqual([false, ["CANCELLED"]]);
    }, 30_000);

    it("another run of the account, an offer that is over and a card that asks something else stay as they are", async () => {
      on(DUAL);
      const s = await offered();
      const beside = await seedRun(db, s, "PAUSED", "PAUSED");
      const offer = (runId: string, status: "OPEN" | "COMPLETED") => db.handoffLedger.create({ data: { tenantId: s.tenantId, runId, stepIndex: 0, status, fromProvider: "CEREBRAS", fromModel: "m", reason: "MANUAL", checkpoint: { messages: [] } } });
      const rest = [await offer(beside, "OPEN"), await offer(s.runId, "COMPLETED")];
      const open = await offer(s.runId, "OPEN");
      const question = await db.approval.create({ data: { tenantId: s.tenantId, runId: s.runId, type: "INPUT", status: "PENDING", description: "May I?", metadata: { scopedPermissionQuestion: {} } } });
      await s.set({ status: "PAUSED", state: null });
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      expect(await db.handoffLedger.findUniqueOrThrow({ where: { id: open.id } })).toMatchObject({ status: "CANCELLED" });
      for (const r of rest) expect(await db.handoffLedger.findUniqueOrThrow({ where: { id: r.id } })).toEqual(r);
      expect(await db.approval.findUniqueOrThrow({ where: { id: question.id } })).toMatchObject({ status: "PENDING" });
    }, 30_000);

    it("a start that is refused leaves the offer, and so does one on another run", async () => {
      on(DUAL);
      const s = await offered(), other = await offered();
      for (const x of [s, other]) await db.handoffLedger.create({ data: { tenantId: x.tenantId, runId: x.runId, stepIndex: 0, fromProvider: "CEREBRAS", fromModel: "m", reason: "MANUAL", checkpoint: { messages: [] } } });
      await s.set({ status: "CANCELLED", state: null });
      expect((await s.post(`${s.runId}/resume`)).status).toBe(400);
      expect((await s.post(`${s.runId}/retry`)).status).toBe(409);
      expect(await ledgers(s)).toEqual(["OPEN"]);
      await s.set({ status: "PAUSED", state: null });
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      expect([await ledgers(s), await ledgers(other)]).toEqual([["CANCELLED"], ["OPEN"]]);
    }, 30_000);
  });

  describe("under the spend cap", () => {
    /** Of two clicks one starts. The other lost the row or met the new attempt (409), or read the row only after it was taken (400: RUNNING). */
    const oneStarted = (both: { status: number; body: Record<string, any> }[]) => {
      const [started, refused] = [...both].sort((a, b) => a.status - b.status);
      expect(started).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
      expect(`${refused.status} ${JSON.stringify(refused.body)}`)
        .toMatch(/^409 .*(already being rerun|rerun meanwhile|later attempt|newer attempt)|^400 .*Only FAILED or ROLLED_BACK/);
    };
    const actuals = async (s: Setup) => (await db.spendHold.findMany({ where: { runId: s.runId }, orderBy: { createdAt: "asc" } })).map(h => [h.state, h.stepId, Number(h.actual)]);

    it.each([[CAP], [EFFECTS, CAP], [EFFECTS, LOOP, CAP], [EFFECTS, LOOP, CAP, "RUN_COST_ATTRIBUTION", "GOVERNANCE_SCOPE_STOP"]])(
      "a rerun works and settles one reservation for each turn (%s %s %s)", async (...names) => {
      on(...names);
      for (const status of ["FAILED", "COMPLETED"] as const) {
        act.mockClear();
        wire.sent = [];
        const s = await setup(status);
        const before = await s.run();
        wire.turns = [['{"to":"a"}']];
        let marked: unknown;
        wire.during = async () => { const [row] = await s.steps(); marked ??= [row.rerunClaim, row.startedAt]; };
        expect((await s.rerun()).body).toMatchObject({ status: "COMPLETED" });
        expect(act).toHaveBeenCalledTimes(1);
        expect(wire.sent).toHaveLength(2);
        const [attempt] = await s.steps();
        expect(marked).toEqual([attempt.startedAt, attempt.startedAt]);
        expect(attempt.rerunClaim).toBeNull();
        const held = await actuals(s);
        expect(held.map(([state, stepId]) => [state, stepId])).toEqual([["settled", attempt.id], ["settled", attempt.id]]);
        expect(held.every(([, , actual]) => (actual as number) > 0)).toBe(true);
        await runUntouched(s, before);
        expect((await s.rerun()).status).toBe(409);
        expect(await s.holds()).toHaveLength(2);
      }
    }, 60_000);

    it("without the cap the attempt carries no mark", async () => {
      const s = await setup();
      let mark: unknown = "not read";
      wire.during = async () => { mark = (await s.steps())[0].rerunClaim; };
      expect((await s.rerun()).body.status).toBe("COMPLETED");
      expect(mark).toBeNull();
    }, 30_000);

    it.each([["the run", { run: 0.000001 }], ["the account", { tenant: 0.000001 }]])("a limit of %s that is used up still refuses it: nothing sent, held or done", async (_whose, limit) => {
      on(CAP);
      const s = await setup();
      if ("run" in limit) await s.set({ budgetUsd: limit.run });
      else await db.tenant.update({ where: { id: s.tenantId }, data: { monthlyBudgetUsd: limit.tenant } });
      const before = await s.run();
      wire.turns = [['{"to":"a"}']];
      expect((await s.rerun()).body.status).not.toBe("COMPLETED");
      expect(wire.sent).toHaveLength(0);
      expect(act).not.toHaveBeenCalled();
      expect(await s.holds()).toEqual([]);
      await runUntouched(s, before);
    }, 30_000);

    it("a halted account refuses it", async () => {
      on(CAP);
      const s = await setup();
      await db.spendFence.create({ data: { tenantId: s.tenantId, halted: true } });
      expect((await s.rerun()).body.status).toBe("FAILED");
      expect(wire.sent).toHaveLength(0);
      expect(await s.holds()).toEqual([]);
    }, 30_000);

    describe("with RUN_LOOP_BUDGET as well", () => {
      const TURNS = "RUN_LOOP_BUDGET";
      const limits = (turns: number, messages = 20) => { vi.stubEnv("RUN_MAX_TURNS", String(turns)); vi.stubEnv("RUN_MAX_AGENT_MESSAGES", String(messages)); };
      const receipts = async (s: Setup) => (await db.runLoopReceipt.findMany({ where: { runId: s.runId }, orderBy: { sequence: "asc" } })).map(r => Number(r.turns));
      /** The run took `n` turns before it ended. */
      const took = async (s: Setup, n: number, maxTurns: number, messages = 0) => {
        const { status, state, completedAt } = await s.run();
        await s.set({ status: "RUNNING", state: null, completedAt: null });
        for (let i = 1; i <= n; i++) await db.runLoopReceipt.create({ data: { tenantId: s.tenantId, runId: s.runId, eventId: String(i).repeat(64), binding: "a".repeat(64),
          kind: "turn", sequence: i, turns: i, agentMessages: 0, maxTurns, maxAgentMessages: messages || 20 } });
        for (let i = 1; i <= messages; i++) await db.runLoopReceipt.create({ data: { tenantId: s.tenantId, runId: s.runId, eventId: "abcdef"[i].repeat(64), binding: "a".repeat(64),
          kind: "agent_message", sequence: n + i, turns: n, agentMessages: i, maxTurns, maxAgentMessages: messages } });
        await s.set({ status, state, completedAt });
      };
      const WORDS = "Provider spend blocked: the run's limit of AI turns is reached. Start the job as a new run to go on.";

      it.each([["FAILED", [CAP, TURNS]], ["COMPLETED", [CAP, TURNS]], ["FAILED", [CAP, TURNS, EFFECTS, LOOP]], ["FAILED", [CAP, TURNS, EFFECTS, LOOP, "RUN_SINGLE_OWNER"]]] as const)(
        "it acts once on a run that is %s, and its turns count on where the run ended (%s)", async (status, names) => {
        on(...names); limits(20);
        const s = await setup(status);
        await took(s, 3, 20);
        const before = await s.run();
        wire.turns = [['{"to":"a"}']];
        expect(await s.rerun()).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
        expect(act).toHaveBeenCalledTimes(1);
        expect(await receipts(s)).toEqual([1, 2, 3, 4, 5]);
        expect(await s.holds()).toEqual(["settled", "settled"]);
        if (!names.includes("RUN_SINGLE_OWNER" as never)) await runUntouched(s, before);
        expect((await s.run()).status).toBe(status);
        expect((await s.rerun()).status).toBe(409);
        expect(act).toHaveBeenCalledTimes(1);
      }, 60_000);

      it("a run that ended at its ceiling is not rerun step by step, nor by a retry; a new run is", async () => {
        on(CAP, TURNS); limits(2);
        const s = await setup();
        await took(s, 2, 2);
        const before = await s.run();
        expect((await s.rerun()).body.status).toBe("FAILED");
        expect((await s.steps())[0].error).toBe(WORDS);
        await runUntouched(s, before);
        await s.set({ status: "RUNNING", state: null, completedAt: null });
        expect(await s.work()).toMatchObject({ status: "FAILED", reasoning: expect.stringContaining(WORDS) });
        expect(wire.sent).toHaveLength(0);
        expect(await s.holds()).toEqual([]);
        expect(await receipts(s)).toEqual([1, 2]);
        const fresh = await setup("RUNNING");
        expect(await fresh.work()).toMatchObject({ status: "COMPLETED" });
      }, 60_000);

      it("a run that used up its messages between agents is not rerun either; a ceiling of 0 does not touch a run without messages", async () => {
        on(CAP, TURNS); limits(20, 2);
        const s = await setup();
        await took(s, 1, 20, 2);
        const before = await s.run();
        expect((await s.rerun()).body.status).toBe("FAILED");
        expect((await s.steps())[0].error).toBe(WORDS.replace("AI turns", "messages between agents"));
        expect(wire.sent).toHaveLength(0);
        expect(await s.holds()).toEqual([]);
        await runUntouched(s, before);
        limits(20, 0);
        const plain = await setup();
        expect((await plain.rerun()).body.status).toBe("COMPLETED");
      }, 60_000);

      it("the counter itself asks for the stand: a run started again, or ended again, takes no turn of the rerun", async () => {
        on(CAP, TURNS); limits(20);
        const { runLoopStore } = await import("../../lib/run-loop-store");
        const { claimLoopEvent } = await import("../../modules/pipeline/loop-budget");
        const { runWithTenant } = await import("../../lib/tenant-context");
        const s = await setup();
        const { completedAt } = await s.run();
        const startedAt = new Date();
        const row = await db.runStep.create({ data: { runId: s.runId, agentId: s.agent.id, stepIndex: 0, name: "s", status: "RUNNING", reasoning: "seed", startedAt, rerunClaim: startedAt } });
        const claim = (id: string) => runWithTenant(s.tenantId, () => claimLoopEvent(runLoopStore({ tenantId: s.tenantId, runId: s.runId, companyId: s.companyId,
          runStepId: row.id, claimStartedAt: startedAt, rerun: { status: "FAILED", completedAt: completedAt! } }),
        { tenantId: s.tenantId, runId: s.runId, kind: "turn", eventId: id.repeat(64), binding: "a".repeat(64) }));
        await s.set({ status: "RUNNING", state: null, completedAt: null });
        expect(await claim("1")).toMatchObject({ action: "stop", reason: "forbidden" });
        await s.set({ status: "FAILED", completedAt: new Date("2026-12-02T10:00:00Z") });
        expect(await claim("2")).toMatchObject({ action: "stop", reason: "forbidden" });
        await s.set({ completedAt });
        expect(await claim("3")).toMatchObject({ action: "allow" });
        expect(await receipts(s)).toEqual([1]);
      }, 30_000);

      it("a ceiling reached between two turns ends it after the action, with the same words", async () => {
        on(CAP, TURNS, EFFECTS, LOOP); limits(3);
        const s = await setup();
        await took(s, 2, 3);
        wire.turns = [['{"to":"a"}'], ['{"to":"b"}']];
        expect((await s.rerun()).body.status).toBe("FAILED");
        expect((await s.steps())[0].error).toBe(WORDS);
        expect(act).toHaveBeenCalledTimes(1);
        expect(wire.sent).toHaveLength(1);
        expect(await s.holds()).toEqual(["settled"]);
      }, 60_000);

      it("ceilings that were changed since the run refuse it", async () => {
        on(CAP, TURNS); limits(30);
        const s = await setup();
        await took(s, 2, 20);
        expect((await s.rerun()).body.status).toBe("FAILED");
        expect((await s.steps())[0].error).toBe("Provider spend blocked: the limits of AI turns and messages were changed after this run had begun. Start the job as a new run to go on.");
        expect(wire.sent).toHaveLength(0);
        expect(await receipts(s)).toEqual([1, 2]);
        // No limit that can be read is not a changed one: the operator's fault keeps its own name.
        vi.stubEnv("RUN_MAX_TURNS", "many");
        const other = await setup();
        await took(other, 2, 20);
        expect((await other.rerun()).body.status).toBe("FAILED");
        expect((await other.steps())[0].error).toBe("Provider spend blocked: loop unknown");
      }, 30_000);

      it("a used-up budget refuses it", async () => {
        on(CAP, TURNS, EFFECTS, LOOP); limits(20);
        const s = await setup();
        await s.set({ budgetUsd: 0.5, costUsd: 0.5 });
        expect(await s.rerun()).toMatchObject({ status: 409, body: { error: expect.stringContaining("Run budget exhausted") } });
        await s.set({ budgetUsd: 0.000001, costUsd: null });
        expect(await s.rerun()).toMatchObject({ status: 200, body: { status: "FAILED" } });
        expect((await s.steps())[0].error).toMatch(/^Provider spend blocked: /);
        expect(wire.sent).toHaveLength(0);
        expect(await s.holds()).toEqual([]);
      }, 30_000);

      it.each([["cancelled", { status: "CANCELLED" }], ["paused", { status: "PAUSED" }], ["started again", { status: "RUNNING", completedAt: null }],
        ["started again and stopped", { status: "FAILED", completedAt: new Date("2026-12-02T10:00:00Z") }]] as const)(
        "a run that was %s before the turn is counted ends it: no receipt, nothing sent", async (_what, data) => {
        on(CAP, TURNS); limits(20);
        const s = await setup();
        at.chain = () => s.set({ ...data, state: null });
        expect((await s.rerun()).body.status).not.toBe("COMPLETED");
        expect(at.chain).toBeUndefined();
        expect(wire.sent).toHaveLength(0);
        expect(await receipts(s)).toEqual([]);
        expect(await s.holds()).toEqual([]);
      }, 30_000);

      it("a stopped company between two turns ends it", async () => {
        on(CAP, TURNS, EFFECTS, LOOP); limits(20);
        const s = await setup();
        wire.turns = [['{"to":"a"}'], ['{"to":"b"}']];
        act.mockImplementation(async () => { await db.company.update({ where: { id: s.companyId }, data: { status: "PAUSED" } }); return { ok: true }; });
        expect((await s.rerun()).body.status).not.toBe("COMPLETED");
        expect(act).toHaveBeenCalledTimes(1);
        expect(wire.sent).toHaveLength(1);
        expect(await receipts(s)).toEqual([1]);
      }, 30_000);

      it("two clicks at once: one attempt, one set of receipts", async () => {
        on(CAP, TURNS, EFFECTS); limits(20);
        const s = await setup();
        wire.turns = [['{"to":"a"}']];
        const both = await Promise.all([s.rerun(), s.rerun()]);
        oneStarted(both);
        expect(act).toHaveBeenCalledTimes(1);
        expect(await receipts(s)).toEqual([1, 2]);
      }, 30_000);
    });

    it.each([["started again", 0], ["started again, with run cost that no step explains,", 0.4], ["cancelled, with such cost,", 0.4]] as const)(
      "its cost is counted once when the run was %s meanwhile", async (what, unexplained) => {
      on(CAP, "JOB_STATE_DUAL_WRITE");
      const s = await setup();
      if (unexplained) await s.set({ costUsd: unexplained });
      const rows = async () => Number((await db.runStep.aggregate({ where: { runId: s.runId }, _sum: { costUsd: true } }))._sum.costUsd ?? 0);
      wire.turns = [['{"to":1}'], []];
      let turn = 0;
      wire.during = async () => {
        if (++turn !== 2) return;
        expect(await rows()).toBeGreaterThan(0);
        if (what.startsWith("cancelled")) return void await s.set({ status: "CANCELLED", state: null });
        expect((await s.post(`${s.runId}/retry`)).status).toBeLessThan(300);
        // the new pass begins with what the rows say, or the run if that is more (startOfPassUsd)
        await s.set({ costUsd: Math.max(unexplained, await rows()) });
      };
      expect((await s.rerun()).status).toBe(200);
      expect(turn).toBe(2);
      expect(await rows()).toBeGreaterThan(0);
      expect(Number((await s.run()).costUsd)).toBeCloseTo(unexplained + await rows(), 6);
    }, 60_000);

    const changes: [string, Record<string, unknown>][] = [
      ["cancelled", { status: "CANCELLED" }], ["started again", { status: "RUNNING", completedAt: null }],
      ["started again and stopped", { status: "FAILED", completedAt: new Date("2026-12-02T10:00:00Z") }],
    ];
    it.each(changes.flatMap(([what, data]) => (["beforeReserve", "reserved"] as const).map(moment => ({ what, data, moment }))))(
      "a run that was $what in the moment $moment ends it unsent", async ({ data, moment }) => {
      on(CAP);
      const s = await setup();
      at[moment] = () => s.set({ ...data, state: null });
      expect((await s.rerun()).body.status).not.toBe("COMPLETED");
      expect(wire.sent).toHaveLength(0);
      expect(await s.holds()).toEqual(moment === "reserved" ? ["cancelled"] : []);
    }, 30_000);

    it("a rollback of the attempt while the model answers ends it: the turn is paid, no other one is asked", async () => {
      on(CAP, EFFECTS);
      const s = await setup();
      wire.turns = [['{"to":"a"}'], ['{"to":"b"}']];
      wire.during = async () => { wire.during = undefined; const [row] = await s.steps(); expect((await s.post(`steps/${row.id}/rollback`)).status).toBe(200); };
      expect((await s.rerun()).body.status).not.toBe("COMPLETED");
      expect(act).not.toHaveBeenCalled();
      expect(wire.sent).toHaveLength(1);
      expect(await s.holds()).toEqual(["settled"]);
    }, 30_000);

    it("leaves the step to a run that a person started again meanwhile, also with the cap alone", async () => {
      on(CAP, "JOB_STATE_DUAL_WRITE");
      const s = await setup();
      wire.during = async () => {
        wire.during = undefined;
        expect((await s.post(`${s.runId}/retry`)).status).toBeLessThan(300);
        await s.set({ status: "RUNNING", state: null });
      };
      wire.turns = [['{"to":1}'], []];
      expect((await s.rerun()).body.status).not.toBe("COMPLETED");
      expect((await s.steps())[0].status).toBe("ROLLED_BACK");
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
      expect(await s.holds()).not.toContain("open");
    }, 30_000);

    it("takes up a row that still waited from before, and reserves on it", async () => {
      on(CAP, "EXACT_ACTION_APPROVAL");
      const s = await setup("RUNNING");
      wire.turns = [['!{"to":"b"}']];
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      await db.approval.updateMany({ where: { runId: s.runId }, data: { status: "REJECTED", decidedAt: new Date() } });
      const failed = await db.runStep.create({ data: { runId: s.runId, agentId: s.agent.id, stepIndex: 0, name: "s", status: "FAILED", reasoning: "seed", error: "old", startedAt: new Date(), completedAt: new Date() } });
      await s.set({ status: "FAILED", state: "FAILED", completedAt: new Date() });
      expect(await s.holds()).toEqual(["settled"]);
      expect(await s.post(`steps/${failed.id}/rerun`)).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
      expect(await s.holds()).toEqual(["settled", "settled"]);
      expect(await db.runStep.count({ where: { runId: s.runId, rerunClaim: { not: null } } })).toBe(0);
    }, 60_000);

    it("only the newest attempt runs again, and what it paid is in the run cost", async () => {
      on(CAP);
      const s = await setup();
      const newer = await db.runStep.create({ data: { runId: s.runId, agentId: s.agent.id, stepIndex: 0, name: "s", status: "FAILED", reasoning: "seed", error: "old", startedAt: new Date(), completedAt: new Date() } });
      expect(await s.rerun()).toMatchObject({ status: 409 });
      expect(wire.sent).toHaveLength(0);
      const before = Number((await s.run()).costUsd ?? 0);
      expect(await s.post(`steps/${newer.id}/rerun`)).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
      const paid = Number((await s.steps()).at(-1)!.costUsd);
      expect(paid).toBeGreaterThan(0);
      expect(Number((await s.run()).costUsd) - before).toBeCloseTo(paid, 6);
    }, 60_000);

    it("two clicks at once: one attempt, one set of reservations", async () => {
      on(CAP, EFFECTS);
      const s = await setup();
      wire.turns = [['{"to":"a"}']];
      const both = await Promise.all([s.rerun(), s.rerun()]);
      oneStarted(both);
      expect(act).toHaveBeenCalledTimes(1);
      expect(await s.holds()).toEqual(["settled", "settled"]);
    }, 30_000);
  });

  describe("an approved action whose run is paused in the moment before it starts", () => {
    /** The step asked, a person approved, the run goes on; the pause lands when the loop journal is asked for the `n`th time. */
    it.each([
      ["before the approval is used", 1, [EFFECTS, LOOP]], ["before the approval is used", 1, [LOOP]],
      ["after the approval is used", 2, [EFFECTS, LOOP]], ["after the approval is used", 2, [LOOP]],
    ] as const)("%s: it is done once and never lost (%s, %s)", async (_when, n, names) => {
      on(...names, "EXACT_ACTION_APPROVAL");
      const s = await setup("RUNNING");
      const yes = async () => {
        const card = await db.approval.findFirstOrThrow({ where: { runId: s.runId, status: "PENDING" } });
        await db.approval.update({ where: { id: card.id }, data: { status: "APPROVED", decidedBy: await decider(db, s), decidedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000) } });
        await s.set({ status: "RUNNING", state: null });
        return card.id;
      };
      wire.turns = [['!{"to":"b"}']];
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      const id = await yes();
      let asked = 0;
      at.journal = async () => { if (++asked === n) { at.journal = undefined; await s.set({ status: "PAUSED", state: null }); } };
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      expect(act).not.toHaveBeenCalled();
      await s.set({ status: "RUNNING", state: null });
      expect((await db.approval.findUniqueOrThrow({ where: { id } })).consumedAt !== null).toBe(n === 2);
      if (n === 2) {
        // The yes is used up. The model is told so, in one voice, and asks again; a person decides again.
        const before = wire.sent.length;
        wire.turns = [['!{"to":"b"}']];
        expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
        const told = JSON.stringify(wire.sent[before]);
        expect(told).toContain("a person is asked again");
        expect(told).not.toMatch(/run by the platform and failed|Do NOT call it again|Do not repeat it/);
        expect(act).not.toHaveBeenCalled();
        expect(await yes()).not.toBe(id);
      }
      // The person's word stands: the platform does the action itself, the model need not ask again.
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
      expect(act).toHaveBeenCalledTimes(1);
      expect(await db.approval.count({ where: { runId: s.runId, consumedAt: null } })).toBe(0);
    }, 60_000);
  });

  describe("a pause around the first reservation is a pause", () => {
    it.each<["reserved" | "beforeReserve", string[]]>([
      ["reserved", []], ["reserved", [LOOP]], ["reserved", ["RUN_SINGLE_OWNER"]], ["reserved", ["EXACT_ACTION_APPROVAL"]],
      ["beforeReserve", []], ["beforeReserve", [LOOP]], ["beforeReserve", ["RUN_LOOP_BUDGET"]], ["reserved", ["RUN_LOOP_BUDGET"]],
    ])("%s, with %s: the step goes on after the resume", async (moment, names) => {
      on(CAP, ...names);
      vi.stubEnv("RUN_MAX_TURNS", "20"); vi.stubEnv("RUN_MAX_AGENT_MESSAGES", "20");
      const s = await setup("RUNNING");
      at[moment] = async () => expect((await s.post(`${s.runId}/pause`)).status).toBe(200);
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      expect(wire.sent).toHaveLength(0);
      expect(await s.holds()).toEqual(moment === "reserved" ? ["cancelled"] : []);
      expect((await s.steps()).map(r => r.status)).toEqual(["PENDING"]);
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
      expect(wire.sent).toHaveLength(1);
      expect((await s.holds()).filter(h => h !== "cancelled")).toEqual(["settled"]);
    }, 30_000);

    it("three times in a row, and once more between two turns: nothing is done twice", async () => {
      on(CAP, LOOP, EFFECTS);
      const s = await setup("RUNNING");
      for (let i = 0; i < 3; i++) {
        at.reserved = () => s.post(`${s.runId}/pause`);
        expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
        expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      }
      wire.turns = [['{"to":"a"}']];
      act.mockImplementation(async () => { at.reserved = () => s.post(`${s.runId}/pause`); return { ok: true }; });
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
      expect(act).toHaveBeenCalledTimes(1);
      expect(wire.sent).toHaveLength(2);
      expect(await s.steps()).toHaveLength(1);
      expect(await s.holds()).toEqual(["cancelled", "cancelled", "cancelled", "cancelled", "settled", "settled"]);
    }, 30_000);

    it("a pause right after a resume, before the saved turns are read", async () => {
      on(CAP, LOOP);
      const s = await setup("RUNNING");
      at.reserved = () => s.post(`${s.runId}/pause`);
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      at.chain = () => s.post(`${s.runId}/pause`);
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      expect((await s.post(`${s.runId}/resume`)).status).toBe(200);
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
      expect(wire.sent).toHaveLength(1);
    }, 30_000);

    it("a run that waits for the approval of another step is no stop either", async () => {
      on(CAP);
      const s = await setup("RUNNING");
      at.reserved = () => s.set({ status: "WAITING_APPROVAL", state: null });
      expect(await s.work()).toMatchObject({ status: "INTERRUPTED" });
      await s.set({ status: "RUNNING", state: null });
      expect(await s.work()).toMatchObject({ status: "COMPLETED" });
    }, 30_000);

    it.each([["a hard stop", { status: "FAILED" }], ["a cancel", { status: "CANCELLED" }]])("%s in the same moment stays a refusal", async (_what, data) => {
      on(CAP);
      const s = await setup("RUNNING");
      at.reserved = () => s.set({ ...data, state: null });
      expect(await s.work()).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(/stopped/) });
      expect(await s.holds()).toEqual(["cancelled"]);
      expect(wire.sent).toHaveLength(0);
    }, 30_000);

    it("a limit still refuses after the resume, and a halted tenant refuses although the run was paused as well", async () => {
      on(CAP);
      const s = await setup("RUNNING");
      await s.set({ budgetUsd: 0.000001 });
      at.beforeReserve = () => s.post(`${s.runId}/pause`);
      await s.work();
      await s.post(`${s.runId}/resume`);
      expect(await s.work()).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(/limit/) });

      const h = await setup("RUNNING");
      at.reserved = async () => {
        await h.post(`${h.runId}/pause`);
        await db.spendFence.update({ where: { tenantId: h.tenantId }, data: { halted: true } });
      };
      expect(await h.work()).toMatchObject({ status: "FAILED", reasoning: expect.stringMatching(/stopped/) });
      expect(wire.sent).toHaveLength(0);
    }, 30_000);
  });
});
