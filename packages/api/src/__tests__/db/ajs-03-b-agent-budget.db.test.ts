// AJS-03 b: the authorized agent monthly limit (agents.monthly_budget_usd,
// schema batch #777) on a real PostgreSQL (owner and the restricted aicos_app
// role in CI). Synthetic provider only: no request leaves the process, no key
// is read.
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
vi.mock("../../lib/ssrf", async (original) => ({
  ...(await original<typeof import("../../lib/ssrf")>()),
  safeExternalFetch: dispatch,
}));
vi.mock("../../lib/queue", () => ({
  runQueue: { add: vi.fn() },
  createWorker: vi.fn(),
  scheduleQueue: { getJobSchedulers: vi.fn(async () => []), upsertJobScheduler: vi.fn(), removeJobScheduler: vi.fn() },
}));
vi.mock("../../modules/billing/metering", () => ({ claimQuota: vi.fn(), incrementMeter: vi.fn(), checkQuota: vi.fn() }));

const reply = () => async () =>
  new Response(
    JSON.stringify({
      model: "deepseek-chat",
      choices: [{ message: { content: "done" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 10 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

type Db = ReturnType<typeof makeClient>;

async function seedUser(db: Db, tenantId: string, companyId: string | null, role: "OWNER" | "ADMIN" | "MEMBER") {
  const userId = randomUUID();
  await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.invalid", role } });
  if (companyId) await db.companyMember.create({ data: { tenantId, userId, companyId, role: "MEMBER" } });
  return userId;
}

async function audit(db: Db, tenantId: string, agentId: string, actor: string, value: unknown) {
  await db.activityLog.create({
    data: {
      tenantId,
      actor,
      action: "agent.budget.update",
      resource: "agent",
      resourceId: agentId,
      details: { monthlyBudgetUsd: value } as never,
    },
  });
}

describe.skipIf(!hasTestDb)("AJS-03 b authorized agent limit in the spend store", () => {
  async function setup(agentBudget: { stored?: string; audited?: unknown }) {
    const db = makeClient();
    const seed = await seedTenant(db, "ajs03b");
    const { tenantId, companyId } = seed;
    const adminId = await seedUser(db, tenantId, companyId, "ADMIN");
    await db.userAIConfig.create({
      data: { tenantId, provider: "DEEPSEEK", model: "deepseek-chat", encryptedApiKey: "synthetic-not-a-key", isDefault: true },
    });
    const agent = await db.agent.create({
      data: {
        companyId,
        name: "test",
        role: "test",
        systemPrompt: "",
        ...(agentBudget.stored !== undefined ? { monthlyBudgetUsd: agentBudget.stored } : {}),
      },
    });
    if (agentBudget.audited !== undefined) await audit(db, tenantId, agent.id, adminId, agentBudget.audited);
    const claimAt = new Date();
    const runId = await seedRun(db, seed, "RUNNING");
    const step = await db.runStep.create({
      data: { runId, agentId: agent.id, name: "synthetic", stepIndex: 0, reasoning: "", status: "RUNNING", startedAt: claimAt },
    });
    const { runProviderAgentLoop } = await import("../../modules/agent/claude");
    const { tenantKeyProviderAuthority } = await import("../../lib/provider-authority");
    const providerAuthority = tenantKeyProviderAuthority();
    const attempt = () =>
      runWithoutTenant("worker:pipeline-runs", () =>
        runProviderAgentLoop(
          {
            systemPrompt: "test",
            userMessage: "hello",
            toolNames: [],
            tenantId,
            maxTurns: 1,
            maxTokens: 20_000,
            budgetUsd: 1,
            govContext: { tenantId, companyId, runId, runStepId: step.id, claimStartedAt: claimAt, providerAuthority },
          },
          { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "synthetic" },
          { source: "byok-default" },
        ),
      );
    return {
      attempt,
      holds: () => db.spendHold.findMany({ where: { tenantId } }),
      dispose: async () => {
        await dropTenants(db, [tenantId]);
        await db.$disconnect();
      },
    };
  }

  const cases: Array<[string, { stored?: string; audited?: unknown }, boolean]> = [
    ["no agent budget", {}, true],
    ["an audited agent budget above the worst case", { stored: "100.00", audited: 100 }, true],
    ["a stored agent budget with no audited setter", { stored: "100.00" }, false],
    ["a stored value that differs from the latest audit", { stored: "100.00", audited: 50 }, false],
    ["an audited budget cleared outside the setter", { audited: 100 }, false],
    ["an audited agent budget below the worst case", { stored: "0.01", audited: 0.01 }, false],
    ["an audited zero (paid calls OFF for this agent)", { stored: "0.00", audited: 0 }, false],
  ];
  it.each(cases)(
    "%s",
    async (_name, agentBudget, allowed) => {
      vi.stubEnv("PROVIDER_SPEND_CAP", "true");
      const f = await setup(agentBudget);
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
      } finally {
        vi.unstubAllEnvs();
        await f.dispose();
      }
    },
    30000,
  );

  it("reads only the latest user record, never a system one, and never another tenant's agent", async () => {
    const { authorizedAgentLimit } = await import("../../modules/spend-cap/scope-limits");
    const db = makeClient();
    const seed = await seedTenant(db, "ajs03br");
    const peer = await seedTenant(db, "ajs03bp");
    const { tenantId, companyId } = seed;
    try {
      const adminId = await seedUser(db, tenantId, companyId, "ADMIN");
      const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "", monthlyBudgetUsd: "25.00" } });
      const read = (t = tenantId) =>
        runWithTenant(t, () => db.$transaction((tx) => authorizedAgentLimit(tx, { tenantId: t, agentId: agent.id })));
      expect(await read()).toBe(false);
      await audit(db, tenantId, agent.id, "system", 25);
      expect(await read()).toBe(false);
      await audit(db, tenantId, agent.id, adminId, 10);
      expect(await read()).toBe(false);
      await audit(db, tenantId, agent.id, adminId, 25);
      expect(await read()).toBe(25_000_000n);
      expect(await read(peer.tenantId)).toBe(false);
    } finally {
      await dropTenants(db, [tenantId, peer.tenantId]);
      await db.$disconnect();
    }
  }, 30000);
});

describe.skipIf(!hasTestDb)("AJS-03 b PATCH /agents/:id/budget", () => {
  it("lets only a company admin set it, writes column and audit together, and binds the spend reader", async () => {
    const { env } = await import("../../config/env");
    const key = env.JWT_SECRET;
    const { agentBudgetRouter } = await import("../../modules/spend-cap/agent-budget-router");
    const { errorHandler } = await import("../../middleware/error");
    const { authorizedAgentLimit } = await import("../../modules/spend-cap/scope-limits");
    const db = makeClient();
    const app = express();
    app.use(express.json(), agentBudgetRouter, errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const seed = await seedTenant(db, "ajs03bh");
    const peer = await seedTenant(db, "ajs03bf");
    try {
      const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      const { tenantId, companyId } = seed;
      const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
      const peerAgent = await db.agent.create({ data: { companyId: peer.companyId, name: "peer", role: "test", systemPrompt: "" } });
      const admin = await seedUser(db, tenantId, companyId, "ADMIN");
      const member = await seedUser(db, tenantId, companyId, "MEMBER");
      const outsider = await seedUser(db, tenantId, null, "OWNER");
      const foreign = await seedUser(db, peer.tenantId, peer.companyId, "OWNER");
      const patch = (userId: string, tenant: string, body: unknown, id = agent.id) =>
        fetch(url + "/" + id + "/budget", {
          method: "PATCH",
          body: JSON.stringify(body),
          headers: {
            Authorization: "Bearer " + jwt.sign({ tenantId: tenant, userId, role: "OWNER" }, key),
            "Content-Type": "application/json",
          },
        });
      expect((await patch(member, tenantId, { monthlyBudgetUsd: 5 })).status).toBe(403);
      expect((await patch(outsider, tenantId, { monthlyBudgetUsd: 5 })).status).toBe(404);
      expect((await patch(foreign, peer.tenantId, { monthlyBudgetUsd: 5 })).status).toBe(404);
      expect((await patch(admin, tenantId, { monthlyBudgetUsd: 5 }, peerAgent.id)).status).toBe(404);
      for (const bad of [
        { monthlyBudgetUsd: -1 },
        { monthlyBudgetUsd: 1.005 },
        { monthlyBudgetUsd: "5" },
        { monthlyBudgetUsd: 1_000_001 },
        {},
        { monthlyBudgetUsd: 5, extra: 1 },
      ]) {
        expect((await patch(admin, tenantId, bad)).status).toBe(400);
      }
      const logs = () => db.activityLog.findMany({ where: { tenantId, action: "agent.budget.update" }, orderBy: { createdAt: "asc" } });
      expect(await logs()).toHaveLength(0);
      expect((await db.agent.findUniqueOrThrow({ where: { id: peerAgent.id } })).monthlyBudgetUsd).toBeNull();
      const ok = await patch(admin, tenantId, { monthlyBudgetUsd: 12.5 });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ success: true, monthlyBudgetUsd: 12.5 });
      expect((await db.agent.findUniqueOrThrow({ where: { id: agent.id } })).monthlyBudgetUsd?.toFixed(2)).toBe("12.50");
      expect((await logs()).map((l) => [l.actor, l.resource, l.resourceId, l.details])).toEqual([
        [admin, "agent", agent.id, { monthlyBudgetUsd: 12.5 }],
      ]);
      const read = () => runWithTenant(tenantId, () => db.$transaction((tx) => authorizedAgentLimit(tx, { tenantId, agentId: agent.id })));
      expect(await read()).toBe(12_500_000n);
      expect((await patch(admin, tenantId, { monthlyBudgetUsd: 0 })).status).toBe(200);
      expect(await read()).toBe(0n);
      expect((await patch(admin, tenantId, { monthlyBudgetUsd: null })).status).toBe(200);
      expect((await db.agent.findUniqueOrThrow({ where: { id: agent.id } })).monthlyBudgetUsd).toBeNull();
      expect(await read()).toBeNull();
      // A write outside the setter is not authorized: the reader fails closed.
      await db.agent.update({ where: { id: agent.id }, data: { monthlyBudgetUsd: "40.00" } });
      expect(await read()).toBe(false);
      // Concurrent setters: each answer is 200 or 409, and column and latest record still agree.
      const answers = await Promise.all([1, 2, 3, 4, 5].map((v) => patch(admin, tenantId, { monthlyBudgetUsd: v })));
      for (const a of answers) expect([200, 409]).toContain(a.status);
      expect(answers.some((a) => a.status === 200)).toBe(true);
      const final = await read();
      expect([1, 2, 3, 4, 5].map((v) => BigInt(v) * 1_000_000n)).toContain(final);
    } finally {
      server.close();
      await dropTenants(db, [seed.tenantId, peer.tenantId]);
      await db.$disconnect();
    }
  }, 30000);
});
