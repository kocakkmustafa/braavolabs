// AJS-03 w: the whole path with BUDGET_ALERT_DELIVERY ON, on a real PostgreSQL
// (owner and the restricted aicos_app role in CI): an admin sets a budget over
// HTTP, a paid call crosses the threshold, the alert is pushed. Also the row
// locks held during the push and the compare-and-set of both setters. Provider
// and push service are synthetic: no request leaves the process, no key is read.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";

bindEnvToTestDb();
const provider = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: provider,
}));
vi.mock("../../lib/queue", () => ({
  runQueue: { add: vi.fn() }, createWorker: vi.fn(),
  scheduleQueue: { getJobSchedulers: vi.fn(async () => []), upsertJobScheduler: vi.fn(), removeJobScheduler: vi.fn() },
}));
vi.mock("../../modules/billing/metering", () => ({ claimQuota: vi.fn(), incrementMeter: vi.fn(), checkQuota: vi.fn() }));

const EXPO = "https://exp.host/--/api/v2/push/send";
const ticket = () => Response.json({ data: [{ status: "ok", id: "fake" }] });

describe.skipIf(!hasTestDb)("AJS-03 w budget setters and alert push", () => {
  let db: ReturnType<typeof makeClient>;
  let seed: Seed, admin: string, token: string, base: string;
  let server: ReturnType<ReturnType<typeof express>["listen"]>;
  let secret: string;
  const realFetch = globalThis.fetch;
  /** Only the push service is replaced; the test's own HTTP calls stay real. */
  const push = vi.fn();

  // The first import of the routers is slow on a loaded machine; keep it out of the tests' own time.
  beforeAll(async () => {
    await import("../../modules/pipeline/router");
    await import("../../modules/agent/claude");
  }, 180_000);
  beforeEach(async () => {
    push.mockReset().mockImplementation(async () => ticket());
    vi.stubGlobal("fetch", (url: unknown, init?: RequestInit) =>
      String(url) === EXPO ? push(url, init) : realFetch(url as string, init));
    db = makeClient();
    seed = await seedTenant(db, "ajs03w");
    const { tenantId, companyId } = seed;
    admin = randomUUID();
    await db.user.create({ data: { id: admin, tenantId, email: admin + "@example.invalid", role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId, userId: admin, companyId, role: "MEMBER" } });
    token = "ExponentPushToken[" + randomUUID() + "]";
    const own = await import("../../lib/pushOwnership");
    const actor = { userId: admin, tenantId, pushSessionId: randomUUID() };
    await runWithTenant(tenantId, async () => {
      await own.createPushSession(actor, actor.pushSessionId, new Date(Date.now() + 120_000));
      await own.registerPushDevice(actor, { token, platform: "ios", revision: 1, locale: "en" });
    });
    const { env } = await import("../../config/env");
    secret = env.JWT_SECRET;
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { agentBudgetRouter } = await import("../../modules/spend-cap/agent-budget-router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/pipelines", pipelineRouter);
    app.use("/agents", agentBudgetRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  }, 30000);
  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    server?.close();
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  const patch = async (path: string, body: unknown) => {
    const res = await fetch(base + path, { method: "PATCH", body: JSON.stringify(body), headers: {
      Authorization: "Bearer " + jwt.sign({ tenantId: seed.tenantId, userId: admin, role: "ADMIN" }, secret),
      "Content-Type": "application/json" } });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const deliveries = () => db.budgetAlertDelivery.findMany({ where: { tenantId: seed.tenantId } });
  async function alert() {
    const runId = await seedRun(db, seed, "RUNNING");
    return db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", resource: "run", resourceId: runId,
      action: "budget.project.warn", details: { callId: "c1", scopeId: seed.pipelineId, periodStart: new Date().toISOString() } } });
  }
  async function drain(at = new Date()) {
    const { drainBudgetAlerts } = await import("../../modules/spend-cap/alert-delivery");
    return runWithTenant(seed.tenantId, () => drainBudgetAlerts(seed.tenantId, undefined, at));
  }

  it.each(["role", "membership", "preference"] as const)("a change of the %s waits for the push in flight", async what => {
    if (what === "preference") await db.notificationPref.create({ data: { userId: admin } });
    await alert();
    const change = (tx: Pick<typeof db, "user" | "companyMember" | "notificationPref">) =>
      what === "role" ? tx.user.update({ where: { id: admin }, data: { role: "MEMBER" } })
        : what === "membership" ? tx.companyMember.deleteMany({ where: { tenantId: seed.tenantId, userId: admin } })
          : tx.notificationPref.update({ where: { userId: admin }, data: { risks: false } });
    let blocked = false;
    push.mockImplementationOnce(async () => {
      try {
        await db.$transaction(async tx => { await tx.$executeRaw`SET LOCAL lock_timeout = '100ms'`; await change(tx as never); });
      } catch (error) { blocked = String(error).includes("lock timeout"); }
      return ticket();
    });
    expect(await drain()).toMatchObject({ accepted: 1 });
    expect(blocked).toBe(true);
    await change(db); // free again once the push has ended
    expect(push).toHaveBeenCalledTimes(1);
  }, 30000);

  it.each(["role", "membership", "preference"] as const)("does not push, and does not wait, while the %s is being changed", async what => {
    if (what === "preference") await db.notificationPref.create({ data: { userId: admin } });
    await alert();
    await db.$transaction(async tx => {
      if (what === "role") await tx.user.update({ where: { id: admin }, data: { role: "MEMBER" } });
      else if (what === "membership") await tx.companyMember.deleteMany({ where: { tenantId: seed.tenantId, userId: admin } });
      else await tx.notificationPref.update({ where: { userId: admin }, data: { risks: false } });
      expect(await drain()).toMatchObject({ retry: 1, accepted: 0 });
    }, { timeout: 20_000 });
    // Committed now: nobody is left to tell.
    await drain(new Date(Date.now() + 3_600_000));
    expect(push).not.toHaveBeenCalled();
  }, 30000);

  it.each(["pipelines", "agents"] as const)("compare-and-set on /%s/:id/budget", async kind => {
    const { tenantId, companyId, pipelineId } = seed;
    const id = kind === "pipelines" ? pipelineId
      : (await db.agent.create({ data: { companyId, name: "a", role: "r", systemPrompt: "" } })).id;
    const path = `/${kind}/${id}/budget`;
    const logs = () => db.activityLog.count({ where: { tenantId, action: kind === "pipelines" ? "pipeline.budget.update" : "agent.budget.update" } });
    expect(await patch(path, { monthlyBudgetUsd: 10, expectedMonthlyBudgetUsd: 5 })).toMatchObject({
      status: 409, body: { code: "BUDGET_CHANGED", details: { monthlyBudgetUsd: null, limitReadable: true } } });
    expect(await patch(path, { monthlyBudgetUsd: 10, expectedMonthlyBudgetUsd: null })).toMatchObject({ status: 200 });
    // Zero is a limit, not "no limit".
    expect(await patch(path, { monthlyBudgetUsd: 0, expectedMonthlyBudgetUsd: 10 })).toMatchObject({ status: 200 });
    expect(await patch(path, { monthlyBudgetUsd: 7, expectedMonthlyBudgetUsd: null })).toMatchObject({
      status: 409, body: { code: "BUDGET_CHANGED", details: { monthlyBudgetUsd: 0 } } });
    expect(await patch(path, { monthlyBudgetUsd: 12.5, expectedMonthlyBudgetUsd: 0 })).toMatchObject({ status: 200 });
    for (const bad of ["12.5", -1, 1.005, {}]) {
      expect((await patch(path, { monthlyBudgetUsd: 1, expectedMonthlyBudgetUsd: bad })).status).toBe(400);
    }
    expect(await logs()).toBe(3);
    // Two admins saw 12.50 and raise it at once: one wins, the other is told.
    // The row is held until both requests have read it and wait to write, so only the updatedAt guard can stop the second.
    let pair!: Promise<Awaited<ReturnType<typeof patch>>[]>;
    await db.$transaction(async tx => {
      if (kind === "pipelines") await tx.$queryRaw`SELECT id FROM pipelines WHERE id = ${id} FOR UPDATE`;
      else await tx.$queryRaw`SELECT id FROM agents WHERE id = ${id} FOR UPDATE`;
      pair = Promise.all([20, 30].map(v => patch(path, { monthlyBudgetUsd: v, expectedMonthlyBudgetUsd: 12.5 })));
      pair.catch(() => {}); // awaited below; not unhandled when the wait fails first
      await vi.waitFor(async () => {
        // Everybody who waits for this transaction, directly or behind the other writer.
        const [row] = await tx.$queryRaw<{ waiting: number }[]>`
          WITH RECURSIVE w(pid) AS (
            SELECT pg_backend_pid()
            UNION SELECT l.pid FROM pg_locks l JOIN w ON w.pid = ANY(pg_blocking_pids(l.pid)) WHERE NOT l.granted
          ) SELECT count(*)::int - 1 AS waiting FROM w`;
        expect(row!.waiting).toBe(2);
      }, { timeout: 15_000, interval: 50 });
    }, { timeout: 20_000 });
    const both = await pair;
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    const won = both.find(r => r.status === 200)!.body.monthlyBudgetUsd;
    expect(both.find(r => r.status === 409)!.body).toMatchObject({ code: "BUDGET_CHANGED", details: { monthlyBudgetUsd: won } });
    expect(await logs()).toBe(4);
    // Without the field nothing is compared (older clients).
    expect(await patch(path, { monthlyBudgetUsd: 3 })).toMatchObject({ status: 200 });
    if (kind === "pipelines") {
      // A stored value that cannot be read equals nothing.
      await db.pipeline.update({ where: { id }, data: { config: { monthlyBudgetUsd: "3" } } });
      for (const seen of [3, null]) expect(await patch(path, { monthlyBudgetUsd: 4, expectedMonthlyBudgetUsd: seen })).toMatchObject({
        status: 409, body: { details: { monthlyBudgetUsd: null, limitReadable: false } } });
      // The admin can still repair it.
      expect(await patch(path, { monthlyBudgetUsd: 4 })).toMatchObject({ status: 200 });
    }
  }, 30000);

  // Last: stopping the sweep also stops every later drain of this process.
  it("switch ON: budget over HTTP, a paid call crosses it, one push reaches the admin's phone", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const { tenantId, companyId, pipelineId } = seed;
    await db.userAIConfig.create({ data: { tenantId, provider: "DEEPSEEK", model: "deepseek-chat",
      encryptedApiKey: "synthetic-not-a-key", isDefault: true } });
    const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
    provider.mockReset().mockImplementation(async () => new Response(JSON.stringify({ model: "deepseek-chat",
      choices: [{ message: { content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 10 } }),
    { status: 200, headers: { "content-type": "application/json" } }));
    const { runProviderAgentLoop } = await import("../../modules/agent/claude");
    const { tenantKeyProviderAuthority } = await import("../../lib/provider-authority");
    const call = async () => {
      const claimStartedAt = new Date();
      const runId = await seedRun(db, seed, "RUNNING");
      const step = await db.runStep.create({ data: { runId, agentId: agent.id, name: "synthetic", stepIndex: 0,
        reasoning: "", status: "RUNNING", startedAt: claimStartedAt } });
      await runWithoutTenant("worker:pipeline-runs", () => runProviderAgentLoop({
        systemPrompt: "test", userMessage: "hello", toolNames: [], tenantId, maxTurns: 1, maxTokens: 20_000, budgetUsd: 1,
        govContext: { tenantId, companyId, runId, runStepId: step.id, claimStartedAt, providerAuthority: tenantKeyProviderAuthority() },
      }, { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "synthetic" }, { source: "byok-default" }));
      return runId;
    };
    const alerts = () => db.activityLog.findMany({ where: { tenantId, action: { startsWith: "budget." } } });
    // The smallest whole-cent limit that still admits the worst case of one call is crossed at 80 % or more.
    let runId = "", limit = 0;
    for (let cents = 1; cents <= 20 && !runId; cents++) {
      const before = limit ? limit : null;
      limit = cents / 100;
      expect(await patch(`/pipelines/${pipelineId}/budget`, { monthlyBudgetUsd: limit, expectedMonthlyBudgetUsd: before }))
        .toMatchObject({ status: 200, body: { monthlyBudgetUsd: limit } });
      runId = await call().catch(error => { expect(String(error)).toMatch(/spend blocked/i); return ""; });
    }
    expect(runId).not.toBe("");
    expect((await alerts()).map(a => [a.action, a.resourceId])).toEqual([["budget.project.warn", runId]]);

    const job = await import("../../modules/spend-cap/alert-delivery");
    const sweeps = vi.spyOn(globalThis, "setInterval");
    const started = () => sweeps.mock.calls.filter(c => c[1] === 60_000).length;
    // OFF: no sweep starts, nothing is read or sent.
    vi.stubEnv("BUDGET_ALERT_DELIVERY", "false");
    job.initBudgetAlertDelivery();
    await job.stopBudgetAlertDelivery();
    expect(started()).toBe(0);
    expect(await deliveries()).toEqual([]);
    // ON: the real sweep, the real sender. Other database files run beside this one on the same
    // database: the sweep gets only this test's tenant, so it cannot take their alerts.
    const { prisma } = await import("../../lib/db");
    const tenants = vi.spyOn(prisma.tenant, "findMany")
      .mockImplementation((() => db.tenant.findMany({ where: { id: tenantId }, select: { id: true } })) as never);
    vi.stubEnv("BUDGET_ALERT_DELIVERY", "true");
    try {
      job.initBudgetAlertDelivery();
      expect(started()).toBe(1);
      sweeps.mockRestore();
      await vi.waitFor(async () => expect(await deliveries()).toMatchObject([{ userId: admin, outcome: "accepted", attempts: 1n }]), { timeout: 15_000, interval: 100 });
      expect(tenants).toHaveBeenCalledExactlyOnceWith({ select: { id: true } });
    } finally {
      await job.stopBudgetAlertDelivery();
      tenants.mockRestore();
    }
    const mine = push.mock.calls.map(c => JSON.parse(String(c[1].body))[0]).filter(m => m.to === token);
    expect(mine).toMatchObject([{ body: "A budget reached 80% of its limit.", data: { v: 1, kind: "run", id: runId } }]);
  }, 120000);
});
