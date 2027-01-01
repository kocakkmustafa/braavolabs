import { registerSpendStoreContract } from "../../modules/spend-cap/__tests__/store-contract";
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, waitOutMonthEnd } from "./db-harness";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { reserve, resolveHold, scopes, type Call, type Balances, type SpendStore } from "../../modules/spend-cap/reservation";
import type { Admission } from "../../lib/spend-store";

bindEnvToTestDb();
const dispatch = vi.hoisted(() => vi.fn());
vi.mock("../../services/ai-client", async original => ({
  ...await original<typeof import("../../services/ai-client")>(), chatCompletion: dispatch,
}));

async function setup() {
  const { spendStore } = await import("../../lib/spend-store");
  const { tenantTx } = await import("../../lib/db");
  const db = makeClient();
  const seed = await seedTenant(db, "holds");
  const { tenantId, companyId, pipelineId } = seed;
  await db.company.update({ where: { id: companyId }, data: { config: { monthlyBudgetUsd: 0.01 } } });
  const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
  const claimAt = new Date();
  const steps = await Promise.all([0, 1].map(async () => db.runStep.create({ data: {
    runId: await seedRun(db, seed, "RUNNING"), agentId: agent.id, name: "synthetic", stepIndex: 0,
    reasoning: "", status: "RUNNING", startedAt: claimAt,
  } })));
  const calls: Call[] = [0, 1, 0].map(() => ({ tenantId, callId: randomUUID(), binding: randomUUID() }));
  const outside = Object.fromEntries(scopes.map(s => [s, { limit: null, spent: 0n, open: 0n }])) as Balances;
  const periodStartMs = Date.UTC(claimAt.getUTCFullYear(), claimAt.getUTCMonth(), 1);
  const monthly = <K extends "agent" | "project" | "company">(scope: K, scopeId: string) =>
    ({ ...outside[scope], tenantId, periodStartMs, scope, scopeId });
  const admissions: Admission[] = [0, 1, 0].map(i => ({
    runId: steps[i].runId, stepId: steps[i].id, claimAt, agentId: agent.id, companyId, projectId: pipelineId,
    maximum: 6000n, outside: { ...outside, agent: monthly("agent", agent.id), project: monthly("project", pipelineId),
      company: monthly("company", companyId) }, model: "synthetic", keySource: "tenant", payer: "tenant",
  }));
  let gate: (() => Promise<void>) | undefined;
  let fail: "reserve" | "resolve" | undefined;
  let failures = 0;
  let allowReceipt = true;
  const transaction = async <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
    tenantTx(async tx => {
      // A live query and barrier inside both interactive transactions guarantees
      // distinct checked-out sessions before either attempts the tenant lock.
      await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { id: true } });
      await gate?.();
      const value = await fn(tx);
      if (fail) {
        const action = fail === "reserve" ? "model.hold.open" : "model.spend";
        await tx.activityLog.findFirstOrThrow({ where: { tenantId, action } });
        failures++;
        fail = undefined;
        throw new Error("synthetic after-write failure");
      }
      return value;
    });
  const raw = spendStore({
    target: call => admissions[calls.findIndex(c => c.callId === call.callId)]?.runId ?? null,
    async admit(_tx, call) {
      const index = calls.findIndex(c => c.callId === call.callId && c.binding === call.binding && c.tenantId === call.tenantId);
      return admissions[index] ?? null;
    },
    async reconcile(_tx, call) {
      return allowReceipt && { verified: true, outside: admissions[calls.findIndex(c => c.callId === call.callId)].outside };
    },
  }, transaction);
  const store: SpendStore = {
    transact(call, action, transition) {
      return runWithTenant(tenantId, () => raw.transact(call, action, transition));
    },
  };
  return {
    transaction, calls, admissions, store, db, tenantId, denyReceipt() { allowReceipt = false; },
    async read() {
      const rows = await db.spendHold.findMany({ where: { tenantId } });
      return {
        open: rows.reduce((n, r) => n + (r.state === "open" ? r.maximum : 0n), 0n),
        spent: rows.reduce((n, r) => n + (r.actual ?? 0n), 0n),
        postings: await db.activityLog.count({ where: { tenantId, action: "model.spend" } }),
        holds: rows.map(r => ({ ...r, state: r.state as "open" | "cancelled" | "settled", actual: r.actual ?? undefined })),
      };
    },
    async race<L,R>(left: () => Promise<L>, right: () => Promise<R>): Promise<readonly [L,R]> {
      let release!: () => void;
      let arrivals = 0;
      const both = new Promise<void>(resolve => { release = resolve; });
      gate = async () => {
        if (++arrivals === 2) release();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([both, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("missing second session")), 3000);
          })]);
        } finally { clearTimeout(timer); }
      };
      try {
        const [a, b] = await Promise.allSettled([left(), right()] as const);
        if (a.status === "rejected") throw a.reason;
        if (b.status === "rejected") throw b.reason;
        expect(arrivals).toBe(2);
        return [a.value, b.value];
      } finally { gate = undefined; }
    },
    async stop(call: Call) {
      const id = admissions[calls.indexOf(call)].runId;
      await runWithTenant(tenantId, () => transaction(tx => tx.run.update({ where: { id }, data: { status: "CANCELLED" } })));
    },
    async failNext(action: "reserve" | "resolve") { fail = action; return () => failures; },
    async dispose() { await dropTenants(db, [tenantId]); await db.$disconnect(); },
  };
}

describe.skipIf(!hasTestDb)("the end of a month", () => {
  it("reserves a call whose month turned between the lock and the hold, once and in the new month", async () => {
    const f = await setup();
    try {
      const { spendStore } = await import("../../lib/spend-store");
      const periods: number[] = [];
      let turned = 0;
      // The first transaction took the lock in the month before; its hold is written in this one.
      const transaction = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => f.transaction(async tx => {
        if (turned++) return fn(tx);
        const spendFence = new Proxy(tx.spendFence, { get: (target, key) => key !== "update" ? Reflect.get(target, key)
          : async (args: Prisma.SpendFenceUpdateArgs) => {
            const row = await target.update(args);
            const at = row.observedAt;
            return { ...row, observedAt: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1) - 1) };
          } });
        return fn(new Proxy(tx, { get: (target, key) => key === "spendFence" ? spendFence : Reflect.get(target, key) }));
      });
      const [a] = f.admissions;
      const store = spendStore({
        target: () => a.runId,
        async admit(_tx, _call, period) {
          periods.push(period.getTime());
          const o = a.outside!;
          const periodStartMs = period.getTime();
          return { ...a, outside: { ...o, agent: { ...o.agent, periodStartMs }, project: { ...o.project, periodStartMs },
            company: { ...o.company, periodStartMs } } };
        },
        reconcile: async () => false,
      }, transaction);
      const decision = await runWithTenant(f.tenantId, () => reserve(store, f.calls[0]));
      expect(decision).toMatchObject({ decision: "allow", reason: "reserved" });
      expect(turned).toBe(2);
      expect(new Set(periods).size).toBe(2);
      const { holds } = await f.read();
      expect(holds).toHaveLength(1);
      expect(periods.at(-1)).toBe(Date.UTC(holds[0].createdAt.getUTCFullYear(), holds[0].createdAt.getUTCMonth(), 1));
      expect(await f.db.activityLog.count({ where: { tenantId: f.tenantId, action: "model.hold.open" } })).toBe(1);
    } finally { await f.dispose(); }
  });
});

describe.skipIf(!hasTestDb)("AJS-03 monthly thresholds", () => {
  waitOutMonthEnd();
  it("rejects stale or mismatched scope authority before inserting a hold", async () => {
    const f = await setup();
    try {
      const [a] = f.admissions;
      const old = a.outside!;
      for (const scope of ["company", "project", "agent"] as const) {
        for (const invalid of [{ tenantId: randomUUID() }, { scopeId: randomUUID() }, { periodStartMs: 0 }, { scope: "run" }]) {
          a.outside = { ...old, [scope]: { ...old[scope], ...invalid } };
          expect((await reserve(f.store, f.calls[0])).reason).toBe("incomplete");
        }
      }
      expect((await f.read()).holds).toHaveLength(0);
    } finally { await f.dispose(); }
  });

  it("delivers late crossings after stop without exposing the receipt", async () => {
    const f = await setup();
    try {
      const [a] = f.admissions;
      const [call] = f.calls;
      const old = a.outside!;
      a.outside = { ...old, project: { ...old.project, limit: 11000n }, agent: { ...old.agent, limit: 10000n } };
      expect((await reserve(f.store, call)).decision).toBe("allow");
      await f.stop(call);
      for (let i = 0; i < 2; i++) {
        expect(await resolveHold(f.store, call, { kind: "final", actual: 10000n })).toBe("overrun");
      }
      const { loadRunActivity } = await import("../../modules/run/activity");
      const feed = await loadRunActivity(f.db, { tenantId: f.tenantId, runId: a.runId, limitRaw: undefined, cursorRaw: undefined });
      expect(feed.items.filter(item => item.action.startsWith("budget.")).map(item => item.summary).sort()).toEqual([
        "Agent monthly budget exhausted", "Charge exceeded reservation, spending halted",
        "Company monthly budget exhausted", "Project monthly budget warning",
      ]);
      expect(JSON.stringify(feed)).not.toContain(call.callId);
    } finally { await f.dispose(); }
  });

  it("publishes only committed crossings once to run activity and alerts on overrun", async () => {
    const f = await setup();
    try {
      const [a, b] = f.admissions;
      const [first, second] = f.calls;
      for (const admission of [a, b]) {
        const old = admission.outside!;
        admission.outside = { ...old, project: { ...old.project, limit: 10000n }, agent: { ...old.agent, limit: 10000n } };
      }
      const alerts = async () => (await f.db.activityLog.findMany({
        where: { tenantId: f.tenantId, resource: "run", action: { startsWith: "budget." } },
      })).map(r => [r.resourceId, r.action]).sort();
      a.maximum = 8000n;
      b.maximum = 2000n;
      await f.failNext("reserve");
      expect((await reserve(f.store, first)).reason).toBe("unavailable");
      expect(await alerts()).toEqual([]);
      expect((await reserve(f.store, first)).decision).toBe("allow");
      expect((await reserve(f.store, first)).reason).toBe("duplicate");
      expect((await reserve(f.store, second)).decision).toBe("allow");
      const expected = ["agent", "project", "company"].flatMap(scope =>
        [[a.runId, `budget.${scope}.warn`], [b.runId, `budget.${scope}.exhausted`]]);
      expect(await alerts()).toEqual(expected.sort());
      expect(await resolveHold(f.store, second, { kind: "final", actual: 2100n })).toBe("overrun");
      expect(await alerts()).toEqual([...expected, [b.runId, "budget.overrun"]].sort());
    } finally { await f.dispose(); }
  });
});

describe.skipIf(!hasTestDb)("MAL-01 PostgreSQL store", () => {
  waitOutMonthEnd();
  registerSpendStoreContract(setup);
  it.each(["turn", "agent_message"] as const)("G07 serializes the last %s, rollback and restart", async kind => {
    const f = await setup();
    const { runLoopStore } = await import("../../lib/run-loop-store");
    const { claimLoopEvent } = await import("../../modules/pipeline/loop-budget");
    const a = f.admissions[0];
    const { tenantId } = f;
    const { runId, companyId } = a;
    const scope = { tenantId, runId, companyId, runStepId: a.stepId, claimStartedAt: a.claimAt };
    const event = (id: string) => ({ tenantId, runId, kind, eventId: id.repeat(64), binding: "a".repeat(64) });
    const claim = (e: ReturnType<typeof event>, context = tenantId) => runWithTenant(context, () =>
      claimLoopEvent(runLoopStore(scope, f.transaction), e));
    try {
      vi.stubEnv("RUN_MAX_TURNS", "1");
      vi.stubEnv("RUN_MAX_AGENT_MESSAGES", "1");
      expect(await claim(event("0"), "other")).toMatchObject({ reason: "forbidden" });
      expect(await runWithTenant(tenantId, () => claimLoopEvent(runLoopStore(scope,
        fn => f.transaction(async tx => {
          await fn(tx);
          await tx.runLoopReceipt.findFirstOrThrow({ where: { tenantId, runId } });
          throw new Error("synthetic post-write failure");
        })), event("0")))).toMatchObject({ reason: "unknown" });
      expect(await f.db.runLoopReceipt.count({ where: { tenantId } })).toBe(0);
      const result = await f.race(() => claim(event("1")), () => claim(event("2")));
      expect(result.map(r => r.action).sort()).toEqual(["allow", "stop"]);
      expect(result.find(r => r.action === "stop")).toMatchObject({ reason: kind === "turn" ? "turns" : "agentMessages" });
      const winner = event(result[0].action === "allow" ? "1" : "2");
      expect(await claim(winner)).toMatchObject({ reason: "duplicate" });
      expect(await claim({ ...winner, binding: "b".repeat(64) })).toMatchObject({ reason: "conflict" });
      vi.stubEnv("RUN_MAX_TURNS", "2");
      expect(await claim(event("3"))).toMatchObject({ action: "stop", reason: "limitsChanged" });
      vi.stubEnv("RUN_MAX_TURNS", "1");
      expect(await claim({ ...event("4"), kind: kind === "turn" ? "agent_message" : "turn" })).toMatchObject({
        action: "allow", usage: { turns: 1, agentMessages: 1 },
      });
      expect(await f.db.activityLog.count({ where: { tenantId, action: "run.loop.claim" } })).toBe(2);
      const first = await f.db.runLoopReceipt.findFirstOrThrow({ where: { tenantId, runId, sequence: 1n } });
      await expect(f.db.runLoopReceipt.create({ data: { ...first, eventId: "6".repeat(64), sequence: 3n,
        maxTurns: 3n, turns: 2n, agentMessages: 1n } })).rejects.toThrow(/predecessor/);
      await expect(f.db.runLoopReceipt.updateMany({ where: { tenantId }, data: { maxTurns: 5n } })).rejects.toThrow(/invalid loop/);
      await expect(f.db.runLoopReceipt.deleteMany({ where: { tenantId } })).rejects.toThrow(/retained loop/);
      expect(await runWithTenant(tenantId, () => claimLoopEvent(runLoopStore({ ...scope, claimStartedAt: new Date(1) }),
        event("5")))).toMatchObject({ reason: "forbidden" });
      await f.stop(f.calls[0]);
      expect(await claim(event("5"))).toMatchObject({ reason: "forbidden" });
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  });

  it.each(["settle", "loop", "timeout", "missing", "overrun", "trial", "noReceipt", "smallBudget"])("governed provider boundary: %s", async mode => {
    const f = await setup();
    const a = f.admissions[0];
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    if (mode === "loop") {
      vi.stubEnv("RUN_LOOP_BUDGET", "true");
      vi.stubEnv("RUN_MAX_TURNS", "2");
      vi.stubEnv("RUN_MAX_AGENT_MESSAGES", "1");
    }
    try {
      const { runProviderAgentLoop } = await import("../../modules/agent/claude");
      const observed: bigint[] = [];
      dispatch.mockReset().mockImplementation(async () => {
        observed.push((await f.read()).open);
        if (mode === "timeout") throw new Error("synthetic timeout");
        return { content: "done", inputTokens: 3, outputTokens: 1, model: "deepseek-chat", provider: "DEEPSEEK" };
      });
      const attempt = (message = "test", resume = false) => runWithoutTenant("worker:pipeline-runs", () => runProviderAgentLoop({
        ...(resume ? { resumeMessages: [{ role: "user" as const, content: "continue" }] } : {}),
        systemPrompt: "test", userMessage: message, toolNames: [], tenantId: f.tenantId, maxTurns: 1, budgetUsd: mode === "smallBudget" ? 0.002 : 1,
        govContext: {
          tenantId: f.tenantId, companyId: a.companyId, runId: a.runId, runStepId: a.stepId, claimStartedAt: a.claimAt,
          ...(mode === "loop" ? { hierarchical: "worker" as const } : {}),
          providerAuthority: mode === "missing" ? undefined : {
            approved: async (_, request) => ({ ...a, ...request, approved: true, expiresAt: Date.now() + 60000 }),
            sendBounded: async (permit, payload) => {
              expect(permit.maximum).toBe(6000n);
              expect(payload[0]).toBeTruthy();
              return dispatch();
            },
            receipt: async call => mode === "noReceipt" ? null : { ...call, kind: "final",
              actual: mode === "overrun" ? 7000n : 3000n, outside: a.outside },
          },
        },
      }, { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "synthetic" }, { source: mode === "trial" ? "trial" : "byok-default" }));
      if (mode === "loop") {
        vi.stubEnv("PROVIDER_SPEND_CAP", "false");
        await expect(attempt()).rejects.toThrow(/loop requires spend authority/);
        vi.stubEnv("PROVIDER_SPEND_CAP", "true");
        vi.stubEnv("RUN_MAX_AGENT_MESSAGES", "0");
        await expect(attempt()).rejects.toThrow(/the run's limit of messages between agents is reached\. Start the job as a new run/);
        expect((await f.read()).holds).toHaveLength(0);
        expect(observed).toEqual([]);
        vi.stubEnv("RUN_MAX_AGENT_MESSAGES", "1");
      }
      const success = mode === "settle" || mode === "loop";
      if (success) expect((await attempt()).totalCostUsd).toBe(0.003);
      else await expect(attempt()).rejects.toThrow(/spend blocked/i);
      await expect(attempt()).rejects.toThrow(/spend blocked/i);
      await expect(attempt("changed")).rejects.toThrow(/spend blocked/i);
      expect(observed).toEqual(["missing", "trial", "smallBudget"].includes(mode) ? [] : [6000n]);
      expect(await f.read()).toMatchObject({
        open: mode === "timeout" || mode === "noReceipt" ? 6000n : 0n, spent: mode === "overrun" ? 7000n : success ? 3000n : 0n,
      });
      if (success) {
        await expect(attempt("again", true)).rejects.toThrow(/unverified checkpoint/);
        a.claimAt = new Date(a.claimAt.getTime() + 1);
        await f.db.runStep.update({ where: { id: a.stepId }, data: { startedAt: a.claimAt } });
        expect((await attempt("approved", true)).totalCostUsd).toBe(0.003);
        expect(await f.read()).toMatchObject({ spent: 6000n, postings: 2, open: 0n });
        if (mode === "loop") expect(await f.db.runLoopReceipt.findMany({ where: { tenantId: f.tenantId }, orderBy: { sequence: "asc" },
          select: { kind: true, turns: true, agentMessages: true } })).toEqual([
          { kind: "agent_message", turns: 0n, agentMessages: 1n },
          { kind: "turn", turns: 1n, agentMessages: 1n },
          { kind: "turn", turns: 2n, agentMessages: 1n },
        ]);
      }
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("serializes two runs, persists an overrun halt", async () => {
    const f = await setup();
    try {
      const [a, b] = f.calls;
      const results = await f.race(() => reserve(f.store, a), () => reserve(f.store, b));
      expect(results.map(r => r.reason).sort()).toEqual(["company", "reserved"]);
      const winner = results[0].decision === "allow" ? a : b;
      expect(await resolveHold(f.store, winner, { kind: "final", actual: 7000n })).toBe("overrun");
      expect((await reserve(f.store, f.calls[2])).reason).toBe("forbidden");
      expect(await f.read()).toMatchObject({ spent: 7000n, postings: 1, open: 0n });
      expect((await f.db.spendFence.findUniqueOrThrow({ where: { tenantId: f.tenantId } })).halted).toBe(true);
    } finally { await f.dispose(); }
  });

  it("refuses uncovered legacy charges and honors agent, project and job caps", async () => {
    const f = await setup();
    try {
      const [a] = f.admissions;
      for (const scope of ["agent", "project", "job"] as const) {
        const old = a.outside!;
        a.outside = { ...old, [scope]: { ...old[scope], limit: 5000n, open: 0n, spent: 0n } };
        expect((await reserve(f.store, f.calls[0])).reason).toBe(scope);
        a.outside = old;
      }
      await f.db.run.update({ where: { id: a.runId }, data: { costUsd: "0.005" } });
      expect((await reserve(f.store, f.calls[0])).reason).toBe("incomplete");
      await f.db.run.update({ where: { id: a.runId }, data: { costUsd: null } });
      await f.db.activityLog.create({ data: { tenantId: f.tenantId, resource: "run", resourceId: a.runId,
        actor: "system", action: "tool.spend", details: { estimatedMicros: 5000 } } });
      expect((await reserve(f.store, f.calls[0])).reason).toBe("incomplete");
      expect((await f.read()).holds).toHaveLength(0);
    } finally { await f.dispose(); }
  });

  it("refuses wrong tenant, stale claim, absent bound, incomplete spend and untrusted refunds", async () => {
    const f = await setup();
    try {
      const [call] = f.calls;
      const a = f.admissions[0];
      const copy = { ...a };
      expect((await reserve(f.store, { ...call, tenantId: randomUUID() })).decision).not.toBe("allow");
      a.claimAt = new Date(0);
      expect((await reserve(f.store, call)).reason).toBe("forbidden");
      Object.assign(a, copy, { maximum: null });
      expect((await reserve(f.store, call)).reason).toBe("unbounded");
      Object.assign(a, copy, { outside: null });
      expect((await reserve(f.store, call)).reason).toBe("incomplete");
      Object.assign(a, copy);
      expect((await reserve(f.store, call)).decision).toBe("allow");
      f.denyReceipt();
      expect(await resolveHold(f.store, call, { kind: "proven-no-charge" })).toBe("unknown");
      expect((await f.read()).open).toBe(6000n);
    } finally { await f.dispose(); }
  });
});

describe.skipIf(!hasTestDb)("MAL-03 governed receipt continuity", () => {
  it.each(["open", "wrong-id", "cancelled", "cancelled, a local model on record for another turn", "cancelled, a local model on record for another step"])("rejects a settled last checkpoint with a %s predecessor", async mode => {
    const f = await setup();
    try {
      const { resumedTurnBase } = await import("../../lib/provider-reservation");
      const { tenantId } = f;
      const a = f.admissions[0];
      const { runId, stepId, claimAt, projectId, companyId, agentId, model, keySource, payer } = a;
      for (const turn of [0, 1]) {
        const callId = !turn && mode === "wrong-id" ? randomUUID() :
          createHash("sha256").update(JSON.stringify(["provider.v1", tenantId, runId, stepId, turn])).digest("hex");
        await f.db.spendHold.create({ data: { tenantId, callId, binding: randomUUID(), runId, stepId,
          companyId, agentId, projectId, claimAt, model, keySource, payer, maximum: 100n, state: "open" } });
        if (!turn && mode === "open") continue;
        const cancelled = !turn && mode.startsWith("cancelled");
        await f.db.spendHold.update({ where: { tenantId_callId: { tenantId, callId } },
          data: { state: cancelled ? "cancelled" : "settled", actual: cancelled ? null : 0n, closedAt: new Date() } });
      }
      const local = (runStepId: string, turn: number) => f.db.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId,
        action: "model.turn.local", details: { runStepId, turn } } });
      if (mode.endsWith("turn")) await local(stepId, 1);
      if (mode.endsWith("step")) await local(randomUUID(), 0);
      const claimStartedAt = new Date(claimAt.getTime() + 10);
      await f.db.runStep.update({ where: { id: stepId }, data: { startedAt: claimStartedAt, transcript: { turn: 2 } } });
      await expect(runWithTenant(tenantId, () => resumedTurnBase({
        tenantId, runId, runStepId: stepId, claimStartedAt,
      }))).rejects.toThrow("unverified checkpoint");
    } finally { await f.dispose(); }
  });

  it("continues a step paused before its first request, and only while nothing was reserved", async () => {
    const f = await setup();
    try {
      const { resumedTurnBase } = await import("../../lib/provider-reservation");
      const { tenantId } = f;
      const { runId, stepId, claimAt, projectId, companyId, agentId, model, keySource, payer } = f.admissions[0];
      const claimStartedAt = new Date(claimAt.getTime() + 10);
      const base = () => runWithTenant(tenantId, () => resumedTurnBase({ tenantId, runId, runStepId: stepId, claimStartedAt }));
      const transcript = (turn: number) => f.db.runStep.update({ where: { id: stepId }, data: { startedAt: claimStartedAt, transcript: { turn } } });
      await transcript(0);
      await expect(base()).resolves.toBe(0);
      // A request of unknown price: these records are never changed or removed, so each stand is written once.
      const mark = (db: typeof f.db, tenant: string, run: string, details: object) => db.activityLog.create({ data: { tenantId: tenant,
        actor: "system", resource: "run", resourceId: run, action: "model.cost.unknown", details } });
      // A send that failed on the company's key is on record and does not end the step; nor does one of another step.
      await mark(f.db, tenantId, runId, { runStepId: stepId, answered: false, stepContinues: true });
      await expect(base()).resolves.toBe(0);
      await mark(f.db, tenantId, runId, { runStepId: randomUUID() });
      await expect(base()).resolves.toBe(0);
      // One that was answered, or that ended the step, does, also beside one that did not.
      for (const records of [[{}], [{ answered: false }], [{ answered: false, stepContinues: true }, {}]]) {
        const g = await setup();
        try {
          const a = g.admissions[0];
          const startedAt = new Date(a.claimAt.getTime() + 10);
          await g.db.runStep.update({ where: { id: a.stepId }, data: { startedAt, transcript: { turn: 0 } } });
          const stand = () => runWithTenant(g.tenantId, () => resumedTurnBase({ tenantId: g.tenantId, runId: a.runId, runStepId: a.stepId, claimStartedAt: startedAt }));
          await expect(stand()).resolves.toBe(0);
          for (const details of records) await mark(g.db, g.tenantId, a.runId, { runStepId: a.stepId, ...details });
          await expect(stand()).rejects.toThrow("unverified checkpoint");
        } finally { await g.dispose(); }
      }
      await transcript(-1);
      await expect(base()).rejects.toThrow("unverified checkpoint");
      await f.db.runStep.update({ where: { id: stepId }, data: { startedAt: claimAt } });
      const callId = createHash("sha256").update(JSON.stringify(["provider.v1", tenantId, runId, stepId, 0])).digest("hex");
      await f.db.spendHold.create({ data: { tenantId, callId, binding: randomUUID(), runId, stepId,
        companyId, agentId, projectId, claimAt, model, keySource, payer, maximum: 100n, state: "open" } });
      await transcript(0);
      await expect(base()).rejects.toThrow("unverified checkpoint");
    } finally { await f.dispose(); }
  });

  it("does not burn the next loop receipt before the previous settlement arrives", async () => {
    const f = await setup();
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    vi.stubEnv("RUN_LOOP_BUDGET", "true");
    vi.stubEnv("RUN_MAX_TURNS", "2");
    vi.stubEnv("RUN_MAX_AGENT_MESSAGES", "1");
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    try {
      const { reservedProviderCall } = await import("../../lib/provider-reservation");
      const { tenantId } = f;
      const a = f.admissions[0];
      const send = vi.fn(async () => {
        await wait;
        return { content: "", provider: "DEEPSEEK" as const, model: a.model, inputTokens: 1, outputTokens: 1 };
      });
      const invoke = (turn: number) => runWithTenant(tenantId, () => reservedProviderCall({
        tenantId, companyId: a.companyId, runId: a.runId, runStepId: a.stepId, claimStartedAt: a.claimAt,
        providerAuthority: {
          approved: async (_, request) => ({ ...a, ...request, approved: true, expiresAt: Date.now() + 60000 }),
          sendBounded: send,
          receipt: async call => {
            const actual = 1n;
            return actual === null ? null : { ...call, kind: "final", actual, outside: a.outside };
          },
        },
      }, { provider: "DEEPSEEK", source: "byok-default", model: a.model, turn, remaining: 1, payload: [] }));
      const first = invoke(0);
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      await expect(invoke(1)).rejects.toThrow("unverified turn");
      expect(await f.db.runLoopReceipt.count({ where: { tenantId } })).toBe(1);
      release();
      await first;
      await invoke(1);
      expect(send).toHaveBeenCalledTimes(2);
      expect(await f.read()).toMatchObject({ postings: 2, spent: 2n, open: 0n });
    } finally { release(); vi.unstubAllEnvs(); await f.dispose(); }
  });

  it.each(["lost", "cancel", "race", "wrong-binding", "expired", "wrong-payer", "denied"])(
    "bounded transport and independent settlement: %s", async mode => {
      const f = await setup();
      try {
        const { reservedProviderCall, reconcileProviderCall } = await import("../../lib/provider-reservation");
        const a = f.admissions[0];
        const { tenantId } = f;
        const settle = async (wrong = false) => {
          const [row] = (await f.read()).holds;
          return runWithTenant(tenantId, () => reconcileProviderCall(row, {
            receipt: async call => mode === "cancel"
              ? { ...call, kind: "proven-no-charge", outside: a.outside }
              : { ...call, binding: wrong ? "different" : call.binding, kind: "final", actual: 37n,
                inputTokens: 9, outputTokens: 4, outside: a.outside },
          }));
        };
        const send = vi.fn(async () => {
          expect((await f.read()).open).toBe(6000n);
          if (mode === "lost") throw new Error("lost response");
          if (mode === "race") await settle();
          return { content: "", provider: "DEEPSEEK" as const, model: a.model, inputTokens: 9, outputTokens: 4 };
        });
        const invoke = () => runWithTenant(tenantId, () => reservedProviderCall({
          tenantId, companyId: a.companyId, runId: a.runId, runStepId: a.stepId, claimStartedAt: a.claimAt,
          providerAuthority: {
            approved: async (_, request) => mode === "denied" ? null : ({
              ...a, ...request, approved: true, expiresAt: mode === "expired" ? 1 : Date.now() + 60000,
              binding: mode === "wrong-binding" ? "different" : request.binding,
              payer: mode === "wrong-payer" ? "platform" : "tenant",
            }),
            sendBounded: send,
            receipt: async call => ({ ...call, kind: "final", actual: 37n, outside: a.outside }),
          },
        }, { provider: "DEEPSEEK", source: "byok-fallback", model: a.model, turn: 0, remaining: 1, payload: [] },
        mode === "cancel" ? async () => { await settle(); } : undefined));
        const results = await Promise.allSettled([invoke(), invoke()]);
        expect(results.filter(r => r.status === "fulfilled")).toHaveLength(mode === "race" ? 1 : 0);
        const sent = mode === "lost" || mode === "race";
        expect(send).toHaveBeenCalledTimes(sent ? 1 : 0);
        if (mode === "lost") {
          await f.stop(f.calls[0]);
          await expect(settle(true)).rejects.toThrow("pending receipt");
          expect((await f.read()).open).toBe(6000n);
          expect((await Promise.all([settle(), settle()])).map(x => x.state).sort()).toEqual(["duplicate", "settled"]);
        }
        expect(await f.read()).toMatchObject({ open: 0n, postings: sent ? 1 : 0, spent: sent ? 37n : 0n });
        expect(await f.db.activityLog.count({ where: { tenantId, action: "model.receipt.tokens" } })).toBe(sent ? 1 : 0);
      } finally { await f.dispose(); }
    });

  it.each(["late", "cut", "wrong-provider", "wrong-model", "wrong-reported", "missing-final"])("guards a %s result against replay and skipped turns", async mode => {
    const f = await setup();
    try {
      const { reservedProviderCall } = await import("../../lib/provider-reservation");
      const { readReceiptUsage } = await import("../../modules/run/receipt-usage");
      const a = f.admissions[0];
      const { tenantId } = f;
      const finalMicros = vi.fn(async () => mode === "missing-final" ? null : 37n);
      const send = vi.fn(async () => {
        if (mode === "cut") throw new Error("interrupted");
        if (mode === "late") await f.stop(f.calls[0]);
        return { content: "", provider: mode === "wrong-provider" ? "GOOGLE" as const : "DEEPSEEK" as const,
          model: mode === "wrong-model" ? "other" : a.model, reportedModel: mode === "wrong-reported" ? "other" : undefined, inputTokens: 0, outputTokens: 0, usageIncomplete: true as const };
      });
      const invoke = (turn: number) => runWithTenant(tenantId, () => reservedProviderCall({
        tenantId, companyId: a.companyId, runId: a.runId, runStepId: a.stepId, claimStartedAt: a.claimAt,
        providerAuthority: {
          approved: async (_, request) => ({ ...a, ...request, approved: true, expiresAt: Date.now() + 60000 }),
          sendBounded: send,
          receipt: async call => {
            const actual = await finalMicros();
            return actual === null ? null : { ...call, kind: "final", actual, outside: a.outside };
          },
        },
      }, { provider: "DEEPSEEK", source: "byok-default", model: a.model, turn, remaining: 1, payload: [] }));
      await expect(invoke(1)).rejects.toThrow();
      if (mode === "late") {
        expect(await invoke(0)).toMatchObject({ actual: 37n, result: { usageIncomplete: true } });
      } else await expect(invoke(0)).rejects.toThrow();
      await expect(invoke(0)).rejects.toThrow();
      await expect(invoke(1)).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(1);
      expect(finalMicros).toHaveBeenCalledTimes(mode === "late" || mode === "missing-final" ? 1 : 0);
      expect(await f.read()).toMatchObject(mode === "late"
        ? { open: 0n, postings: 1, spent: 37n } : { open: 6000n, postings: 0 });
      expect(await readReceiptUsage(tenantId, a.runId)).toMatchObject({
        status: "partial", session: null, settled: mode === "late" ? { calls: 1, totalMicroUsd: "37" } : null,
      });
    } finally { await f.dispose(); }
  });
});
