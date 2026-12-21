// AJS-03: authorized project-limit source and budget alert delivery, on a real
// PostgreSQL (owner and the restricted aicos_app role in CI). Synthetic
// provider and push sender only: no request leaves the process, no key is read.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";

bindEnvToTestDb();
const dispatch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: dispatch,
}));
vi.mock("../../lib/queue", () => ({
  runQueue: { add: vi.fn() }, createWorker: vi.fn(),
  scheduleQueue: { getJobSchedulers: vi.fn(async () => []), upsertJobScheduler: vi.fn(), removeJobScheduler: vi.fn() },
}));
vi.mock("../../modules/billing/metering", () => ({ claimQuota: vi.fn(), incrementMeter: vi.fn(), checkQuota: vi.fn() }));

const reply = () => async () => new Response(JSON.stringify({ model: "deepseek-chat",
  choices: [{ message: { content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 10 } }),
{ status: 200, headers: { "content-type": "application/json" } });

async function seedAdmin(db: ReturnType<typeof makeClient>, tenantId: string, companyId: string | null, role: "OWNER" | "ADMIN" | "MEMBER") {
  const userId = randomUUID();
  await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.invalid", role } });
  if (companyId) await db.companyMember.create({ data: { tenantId, userId, companyId, role: "MEMBER" } });
  return userId;
}

async function audit(db: ReturnType<typeof makeClient>, tenantId: string, pipelineId: string, actor: string, value: unknown) {
  await db.activityLog.create({ data: { tenantId, actor, action: "pipeline.budget.update", resource: "pipeline",
    resourceId: pipelineId, details: { monthlyBudgetUsd: value } as never } });
}

describe.skipIf(!hasTestDb)("AJS-03 authorized project limit in the spend store", () => {
  async function setup(project: { stored?: unknown; audited?: unknown }) {
    const db = makeClient();
    const seed = await seedTenant(db, "ajs03");
    const { tenantId, companyId, pipelineId } = seed;
    const adminId = await seedAdmin(db, tenantId, companyId, "ADMIN");
    if (project.stored !== undefined) {
      await db.pipeline.update({ where: { id: pipelineId }, data: { config: { monthlyBudgetUsd: project.stored } as never } });
    }
    if (project.audited !== undefined) await audit(db, tenantId, pipelineId, adminId, project.audited);
    await db.userAIConfig.create({ data: { tenantId, provider: "DEEPSEEK", model: "deepseek-chat",
      encryptedApiKey: "synthetic-not-a-key", isDefault: true } });
    const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
    const claimAt = new Date();
    const runId = await seedRun(db, seed, "RUNNING");
    const step = await db.runStep.create({ data: { runId, agentId: agent.id, name: "synthetic", stepIndex: 0,
      reasoning: "", status: "RUNNING", startedAt: claimAt } });
    const { runProviderAgentLoop } = await import("../../modules/agent/claude");
    const { tenantKeyProviderAuthority } = await import("../../lib/provider-authority");
    const providerAuthority = tenantKeyProviderAuthority();
    const attempt = () => runWithoutTenant("worker:pipeline-runs", () => runProviderAgentLoop({
      systemPrompt: "test", userMessage: "hello", toolNames: [], tenantId, maxTurns: 1, maxTokens: 20_000, budgetUsd: 1,
      govContext: { tenantId, companyId, runId, runStepId: step.id, claimStartedAt: claimAt, providerAuthority },
    }, { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "synthetic" }, { source: "byok-default" }));
    return {
      db, tenantId, runId, attempt,
      holds: () => db.spendHold.findMany({ where: { tenantId } }),
      dispose: async () => { await dropTenants(db, [tenantId]); await db.$disconnect(); },
    };
  }

  const cases: Array<[string, { stored?: unknown; audited?: unknown }, boolean]> = [
    ["no project budget", {}, true],
    ["an audited project budget above the worst case", { stored: 100, audited: 100 }, true],
    ["a stored project budget with no audited setter", { stored: 100 }, false],
    ["a stored value that differs from the latest audit", { stored: 100, audited: 50 }, false],
    ["an audited budget cleared outside the setter", { audited: 100 }, false],
    ["an audited budget below the worst case", { stored: 0.01, audited: 0.01 }, false],
  ];
  it.each(cases)("%s", async (_name, project, allowed) => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup(project);
    try {
      dispatch.mockReset().mockImplementation(reply());
      if (allowed) {
        await f.attempt();
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect((await f.holds())[0]).toMatchObject({ state: "settled" });
      } else {
        await expect(f.attempt()).rejects.toThrow(/spend blocked/i);
        expect(dispatch).not.toHaveBeenCalled();
        expect(await f.holds()).toHaveLength(0);
      }
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("reads only the latest record and never a system-authored one", async () => {
    const { authorizedScopeLimits } = await import("../../modules/spend-cap/scope-limits");
    const db = makeClient();
    const seed = await seedTenant(db, "ajs03r");
    const { tenantId, companyId, pipelineId } = seed;
    try {
      const adminId = await seedAdmin(db, tenantId, companyId, "ADMIN");
      await db.pipeline.update({ where: { id: pipelineId }, data: { config: { monthlyBudgetUsd: 25 } } });
      const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
      const read = () => runWithTenant(tenantId, () => db.$transaction(tx =>
        authorizedScopeLimits(tx, { tenantId, projectId: pipelineId, agentId: agent.id })));
      await audit(db, tenantId, pipelineId, "system", 25);
      expect(await read()).toBeNull();
      await audit(db, tenantId, pipelineId, adminId, 10);
      expect(await read()).toBeNull();
      await audit(db, tenantId, pipelineId, adminId, 25);
      expect(await read()).toEqual({ project: 25_000_000n, agent: null });
      const peer = await seedTenant(db, "ajs03p");
      try {
        expect(await runWithTenant(peer.tenantId, () => db.$transaction(tx =>
          authorizedScopeLimits(tx, { tenantId: peer.tenantId, projectId: pipelineId, agentId: agent.id })))).toBeNull();
      } finally { await dropTenants(db, [peer.tenantId]); }
    } finally { await dropTenants(db, [tenantId]); await db.$disconnect(); }
  }, 30000);
});

describe.skipIf(!hasTestDb)("AJS-03 PATCH /pipelines/:id/budget", () => {
  it("lets only a company admin set it, writes value and audit together, and binds the spend reader", async () => {
    // config/env is parsed once per file; sign with the secret it read.
    const { env } = await import("../../config/env");
    const key = env.JWT_SECRET;
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { errorHandler } = await import("../../middleware/error");
    const { authorizedScopeLimits } = await import("../../modules/spend-cap/scope-limits");
    const db = makeClient();
    const app = express();
    app.use(express.json(), pipelineRouter, errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const seed = await seedTenant(db, "ajs03h");
    const peer = await seedTenant(db, "ajs03f");
    try {
      const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      const { tenantId, companyId, pipelineId } = seed;
      const admin = await seedAdmin(db, tenantId, companyId, "ADMIN");
      const member = await seedAdmin(db, tenantId, companyId, "MEMBER");
      const outsider = await seedAdmin(db, tenantId, null, "OWNER");
      const foreign = await seedAdmin(db, peer.tenantId, peer.companyId, "OWNER");
      const patch = (userId: string, tenant: string, body: unknown, id = pipelineId) => fetch(url + "/" + id + "/budget", {
        method: "PATCH", body: JSON.stringify(body), headers: {
          Authorization: "Bearer " + jwt.sign({ tenantId: tenant, userId, role: "OWNER" }, key), "Content-Type": "application/json" },
      });
      expect((await patch(member, tenantId, { monthlyBudgetUsd: 5 })).status).toBe(403);
      expect((await patch(outsider, tenantId, { monthlyBudgetUsd: 5 })).status).toBe(404);
      expect((await patch(foreign, peer.tenantId, { monthlyBudgetUsd: 5 })).status).toBe(404);
      for (const bad of [{ monthlyBudgetUsd: -1 }, { monthlyBudgetUsd: 1.005 }, { monthlyBudgetUsd: "5" }, {}, { monthlyBudgetUsd: 5, extra: 1 }]) {
        expect((await patch(admin, tenantId, bad)).status).toBe(400);
      }
      const logs = () => db.activityLog.findMany({ where: { tenantId, action: "pipeline.budget.update" }, orderBy: { createdAt: "asc" } });
      expect(await logs()).toHaveLength(0);
      await db.pipeline.update({ where: { id: pipelineId }, data: { config: { webhookTemplate: { id: "keep" } } } });
      const ok = await patch(admin, tenantId, { monthlyBudgetUsd: 12.5 });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ success: true, monthlyBudgetUsd: 12.5 });
      const stored = await db.pipeline.findUniqueOrThrow({ where: { id: pipelineId } });
      expect(stored.config).toEqual({ webhookTemplate: { id: "keep" }, monthlyBudgetUsd: 12.5 });
      expect((await logs()).map(l => [l.actor, l.details])).toEqual([[admin, { monthlyBudgetUsd: 12.5 }]]);
      const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
      const read = () => runWithTenant(tenantId, () => db.$transaction(tx => authorizedScopeLimits(tx, { tenantId, projectId: pipelineId, agentId: agent.id })));
      expect(await read()).toEqual({ project: 12_500_000n, agent: null });
      expect((await patch(admin, tenantId, { monthlyBudgetUsd: null })).status).toBe(200);
      expect((await db.pipeline.findUniqueOrThrow({ where: { id: pipelineId } })).config).toEqual({ webhookTemplate: { id: "keep" } });
      expect(await read()).toEqual({ project: null, agent: null });
      // Concurrent setters: each answer is 200 or 409, and value and latest record still agree.
      const answers = await Promise.all([1, 2, 3, 4, 5].map(v => patch(admin, tenantId, { monthlyBudgetUsd: v })));
      for (const a of answers) expect([200, 409]).toContain(a.status);
      expect(answers.some(a => a.status === 200)).toBe(true);
      const final = await read();
      expect(final?.project).not.toBeNull();
      expect([1, 2, 3, 4, 5].map(v => BigInt(v) * 1_000_000n)).toContain(final!.project);
    } finally {
      server.close();
      vi.unstubAllEnvs();
      await dropTenants(db, [seed.tenantId, peer.tenantId]);
      await db.$disconnect();
    }
  }, 30000);
});

describe.skipIf(!hasTestDb)("AJS-03 budget alert delivery (separate from the send)", () => {
  async function setup() {
    const db = makeClient();
    const seed = await seedTenant(db, "ajs03d");
    const { tenantId, companyId } = seed;
    const admin = await seedAdmin(db, tenantId, companyId, "ADMIN");
    const owner = await seedAdmin(db, tenantId, companyId, "OWNER");
    await seedAdmin(db, tenantId, companyId, "MEMBER");
    await seedAdmin(db, tenantId, null, "ADMIN");
    const runId = await seedRun(db, seed, "RUNNING");
    const alert = await db.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId,
      action: "budget.project.warn", details: { callId: "c1", scopeId: seed.pipelineId, periodStart: new Date().toISOString() } } });
    const { drainBudgetAlerts } = await import("../../modules/spend-cap/alert-delivery");
    const drain = (send: (u: string, r: string, v: (tx: never) => Promise<boolean>) => Promise<boolean>, at = new Date()) =>
      runWithTenant(tenantId, () => drainBudgetAlerts(tenantId, send as never, at));
    const deliveries = () => db.budgetAlertDelivery.findMany({ where: { tenantId }, orderBy: { userId: "asc" } });
    return { db, tenantId, runId, alert, admin, owner, drain, deliveries,
      dispose: async () => { await dropTenants(db, [tenantId]); await db.$disconnect(); } };
  }

  it("delivers a committed alert once to each current company admin and records each outcome", async () => {
    const f = await setup();
    try {
      const sent: string[] = [];
      const send = vi.fn(async (userId: string, runId: string, valid: (tx: never) => Promise<boolean>) => {
        expect(runId).toBe(f.runId);
        expect(await runWithTenant(f.tenantId, () => f.db.$transaction(tx => valid(tx as never)))).toBe(true);
        sent.push(userId);
        return true;
      });
      expect(await f.drain(send)).toMatchObject({ alerts: 1, accepted: 2 });
      expect(sent.sort()).toEqual([f.admin, f.owner].sort());
      // Second pass: nothing is re-sent.
      await f.drain(send);
      expect(send).toHaveBeenCalledTimes(2);
      // One ledger row per (alert, recipient), one attempt each.
      const rows = await f.deliveries();
      expect(rows.map(r => [r.alertId, r.userId, r.outcome, r.attempts, r.dueAt])).toEqual(
        [f.admin, f.owner].sort().map(u => [f.alert.id, u, "accepted", 1n, null]));
      // The alert row itself (the send) is untouched.
      expect(await f.db.activityLog.findUniqueOrThrow({ where: { id: f.alert.id } })).toMatchObject({ action: "budget.project.warn" });
    } finally { await f.dispose(); }
  }, 30000);

  it("keeps an unconfirmed push retryable with backoff, then gives up after the attempt limit", async () => {
    const { MAX_ATTEMPTS } = await import("../../modules/spend-cap/alert-delivery");
    const f = await setup();
    try {
      await f.db.user.update({ where: { id: f.owner }, data: { role: "MEMBER" } });
      const send = vi.fn(async () => false);
      expect(await f.drain(send)).toMatchObject({ retry: 1 });
      await f.drain(send);
      expect(send).toHaveBeenCalledTimes(1); // backoff
      // Move the pass clock past each backoff (rows keep their database time).
      for (let i = 1; i < MAX_ATTEMPTS + 1; i++) await f.drain(send, new Date(Date.now() + i * 3_600_000));
      expect(send).toHaveBeenCalledTimes(MAX_ATTEMPTS);
      expect((await f.deliveries()).map(r => [r.userId, r.outcome, r.attempts])).toEqual([[f.admin, "abandoned", BigInt(MAX_ATTEMPTS)]]);
      // Final: a later pass changes nothing and sends nothing.
      await f.drain(send, new Date(Date.now() + 100 * 3_600_000));
      expect(send).toHaveBeenCalledTimes(MAX_ATTEMPTS);
    } finally { await f.dispose(); }
  }, 30000);

  it("never sends to a recipient who lost admin rights, even between claim and send", async () => {
    const f = await setup();
    try {
      const send = vi.fn(async () => true);
      await f.db.user.update({ where: { id: f.owner }, data: { role: "MEMBER" } });
      let demoted = false;
      // The admin is demoted between the claim and the send: `valid` must see it.
      const racing = vi.fn(async (userId: string, _run: string, valid: (tx: never) => Promise<boolean>) => {
        if (!demoted) { demoted = true; await f.db.user.update({ where: { id: userId }, data: { role: "MEMBER" } }); }
        return runWithTenant(f.tenantId, () => f.db.$transaction(tx => valid(tx as never)));
      });
      expect(await f.drain(racing)).toMatchObject({ retry: 1, accepted: 0 });
      expect((await f.deliveries()).map(r => [r.outcome, r.attempts])).toEqual([["retry", 1n]]);
      // No admin left: nobody to deliver to, and nothing is sent.
      await f.drain(send, new Date(Date.now() + 3_600_000));
      expect(send).not.toHaveBeenCalled();
    } finally { await f.dispose(); }
  }, 30000);

  it("delivers only the first crossing of a scope and month, says warn vs limit, and honours risk preferences", async () => {
    const f = await setup();
    try {
      const details = (f.alert.details ?? {}) as Record<string, string>;
      // Same threshold crossed again later in the same month: not delivered again.
      await f.db.activityLog.create({ data: { tenantId: f.tenantId, actor: "system", resource: "run", resourceId: f.runId,
        action: "budget.project.warn", details: { ...details, callId: "c2" } } });
      const limit = await f.db.activityLog.create({ data: { tenantId: f.tenantId, actor: "system", resource: "run",
        resourceId: f.runId, action: "budget.project.exhausted", details: { ...details, callId: "c3" } } });
      await f.db.notificationPref.create({ data: { userId: f.owner, risks: false } });
      const levels: string[] = [];
      const send = vi.fn(async (userId: string, _r: string, _v: unknown, level?: string) => {
        expect(userId).toBe(f.admin);
        levels.push(level ?? "");
        return true;
      });
      expect(await f.drain(send as never)).toMatchObject({ alerts: 2, duplicates: 1, accepted: 2 });
      expect(levels.sort()).toEqual(["limit", "warn"]);
      const delivered = new Set((await f.deliveries()).map(r => r.alertId));
      expect(delivered).toEqual(new Set([f.alert.id, limit.id]));
    } finally { await f.dispose(); }
  }, 30000);

  it("a due retry is claimed by one drain only, and a stale attempt never overwrites a newer one", async () => {
    const f = await setup();
    try {
      await f.db.user.update({ where: { id: f.owner }, data: { role: "MEMBER" } });
      expect(await f.drain(vi.fn(async () => false))).toMatchObject({ retry: 1 });
      // Three drains at once on the due retry row: one compare-and-set wins.
      let calls = 0;
      const slow = vi.fn(async () => { calls++; await new Promise(r => setTimeout(r, 50)); return false; });
      const later = new Date(Date.now() + 3_600_000);
      await Promise.all([f.drain(slow, later), f.drain(slow, later), f.drain(slow, later)]);
      expect(calls).toBe(1);
      expect((await f.deliveries()).map(r => [r.outcome, r.attempts])).toEqual([["retry", 2n]]);
      // While attempt 3 is pushing, its lease is taken over by attempt 4
      // (another drain): attempt 3's outcome must not overwrite it.
      const takeover = vi.fn(async () => {
        await f.db.budgetAlertDelivery.updateMany({ where: { tenantId: f.tenantId }, data: { attempts: 4n, outcome: "sending" } });
        return true;
      });
      await f.drain(takeover, new Date(Date.now() + 2 * 3_600_000));
      expect(takeover).toHaveBeenCalledTimes(1);
      expect((await f.deliveries()).map(r => [r.outcome, r.attempts])).toEqual([["sending", 4n]]);
      // An expired sending lease at the attempt limit is abandoned, not sent again.
      await f.db.budgetAlertDelivery.updateMany({ where: { tenantId: f.tenantId }, data: { attempts: 5n, dueAt: new Date(Date.now() - 1000) } });
      const never = vi.fn(async () => true);
      expect(await f.drain(never)).toMatchObject({ abandoned: 1 });
      expect(never).not.toHaveBeenCalled();
      expect((await f.deliveries()).map(r => [r.outcome, r.attempts])).toEqual([["abandoned", 5n]]);
    } finally { await f.dispose(); }
  }, 30000);

  it("two concurrent drains send each delivery once", async () => {
    const f = await setup();
    try {
      let calls = 0;
      const send = vi.fn(async () => { calls++; await new Promise(r => setTimeout(r, 50)); return true; });
      await Promise.all([f.drain(send), f.drain(send), f.drain(send)]);
      await f.drain(send);
      expect(calls).toBe(2);
      const rows = await f.deliveries();
      expect(rows.map(r => [r.outcome, r.attempts])).toEqual([["accepted", 1n], ["accepted", 1n]]);
    } finally { await f.dispose(); }
  }, 30000);
});
