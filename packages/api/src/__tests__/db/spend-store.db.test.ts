import { registerSpendStoreContract } from "../../modules/spend-cap/__tests__/store-contract";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";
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
  const admissions: Admission[] = [0, 1, 0].map(i => ({
    runId: steps[i].runId, stepId: steps[i].id, claimAt, agentId: agent.id, companyId, projectId: pipelineId,
    maximum: 6000n, outside, model: "synthetic", keySource: "tenant", payer: "tenant",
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
    async reconcile() { return allowReceipt; },
  }, transaction);
  const store: SpendStore = {
    transact(call, action, transition) {
      return runWithTenant(tenantId, () => raw.transact(call, action, transition));
    },
  };
  return {
    calls, admissions, store, db, tenantId, denyReceipt() { allowReceipt = false; },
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

describe.skipIf(!hasTestDb)("MAL-01 PostgreSQL store", () => {
  registerSpendStoreContract(setup);
  it.each(["settle", "timeout", "missing", "overrun", "trial", "noReceipt", "smallBudget"])("governed provider boundary: %s", async mode => {
    const f = await setup();
    const a = f.admissions[0];
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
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
          providerAuthority: mode === "missing" ? undefined : {
            forAttempt: request => ({
              admit: async () => ({ ...a, model: request.model }), reconcile: async () => true,
            }),
            finalMicros: async () => mode === "noReceipt" ? null : mode === "overrun" ? 7000n : 3000n,
          },
        },
      }, { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "synthetic" }, mode === "trial" ? { source: "trial" } : undefined));
      if (mode === "settle") expect((await attempt()).totalCostUsd).toBe(0.003);
      else await expect(attempt()).rejects.toThrow(/spend blocked/i);
      await expect(attempt()).rejects.toThrow(/spend blocked/i);
      await expect(attempt("changed")).rejects.toThrow(/spend blocked/i);
      expect(observed).toEqual(["missing", "trial", "smallBudget"].includes(mode) ? [] : [6000n]);
      expect(await f.read()).toMatchObject({
        open: mode === "timeout" || mode === "noReceipt" ? 6000n : 0n, spent: mode === "overrun" ? 7000n : mode === "settle" ? 3000n : 0n,
      });
      if (mode === "settle") {
        await expect(attempt("again", true)).rejects.toThrow(/unverified checkpoint/);
        a.claimAt = new Date(a.claimAt.getTime() + 1);
        await f.db.runStep.update({ where: { id: a.stepId }, data: { startedAt: a.claimAt } });
        expect((await attempt("approved", true)).totalCostUsd).toBe(0.003);
        expect(await f.read()).toMatchObject({ spent: 6000n, postings: 2, open: 0n });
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
        a.outside = { ...old, [scope]: { limit: 5000n, open: 0n, spent: 0n } };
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
