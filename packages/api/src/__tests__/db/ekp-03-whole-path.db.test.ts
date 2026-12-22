/**
 * EKP-03 (BRA-453), the whole path with its switches ON: a member registers
 * their own key over the mounted route, starts a run over the mounted route,
 * the real queue and pipeline worker execute it, the real agent loop pays with
 * that key under a hold, and the run detail names the payer. Synthetic keys and
 * a mocked network only: no request leaves the process.
 * Runs as the restricted runtime role when TEST_RUNTIME_DATABASE_URL is set.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { planHash } from "../../services/run-consent";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;
if (redisUrl) process.env.REDIS_URL = redisUrl;

const dispatch = vi.hoisted(() => vi.fn());
/** The credential of every request, read once at send time like the real transport does. */
const wire = vi.hoisted(() => [] as string[]);
const logged = vi.hoisted(() => [] as unknown[]);
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: dispatch,
}));
vi.mock("../../lib/logger", () => {
  const write = (...args: unknown[]) => { logged.push(args); };
  const logger = { debug: write, info: write, warn: write, error: write, fatal: write, trace: write, child: () => logger };
  return { logger };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

type Policy = { prepareRequest(): { headers: Record<string, string> } };
const reply = (status = 200) => async (_url: string, _init: unknown, policy: Policy) => {
  wire.push(String(policy.prepareRequest().headers.Authorization).replace("Bearer ", ""));
  return status === 200
    ? Response.json({ model: "deepseek-chat", choices: [{ message: { content: "done" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 10 } })
    : new Response("no", { status });
};
const FLAGS = ["MEMBER_PROVIDER_KEYS", "PROVIDER_SPEND_CAP", "RUN_COST_ATTRIBUTION", "JOB_STATE_DUAL_WRITE"];

describe.skipIf(!hasTestDb || !redisUrl)("EKP-03: whole path with the switches on", () => {
  let db: PrismaClient;
  let seed: Seed;
  let server: Server | undefined;
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseQueueLock: (() => Promise<void>) | undefined;
  const keys = { company: "sk-company-" + randomUUID(), alice: "sk-alice-" + randomUUID() };
  const [admin, alice] = [randomUUID(), randomUUID()];
  let tokens: Record<string, string>;

  beforeAll(async () => { releaseQueueLock = await acquireRealQueueLock(redisUrl!); }, 300_000);
  beforeAll(async () => {
    vi.stubEnv("JWT_SECRET", randomUUID());
    for (const flag of FLAGS) vi.stubEnv(flag, "true");
    db = makeClient();
    seed = await seedTenant(db, "ekp03w");
    const { tenantId, companyId, pipelineId } = seed;
    for (const [id, role] of [[admin, "OWNER"], [alice, "MEMBER"]] as const) {
      await db.user.create({ data: { id, tenantId, email: `${id}@example.invalid`, role, aiConsentAt: new Date() } });
      await db.companyMember.create({ data: { tenantId, userId: id, companyId, role } });
    }
    const { encryptForTenant } = await import("../../lib/encryption");
    await db.userAIConfig.create({ data: { tenantId, provider: "DEEPSEEK", model: "deepseek-chat", isDefault: true,
      encryptedApiKey: encryptForTenant(keys.company, tenantId) } });
    await db.agent.create({ data: { companyId, name: "Worker", role: "worker", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [{ name: "write", order: 0, agentRole: "worker" }] } });
    const { issueTokenPair } = await import("../../modules/auth/auth.service");
    const login = async (userId: string, role: "OWNER" | "MEMBER") =>
      (await issueTokenPair({ tenantId, userId, role }, { pushSessionId: null })).token;
    tokens = { [admin]: await login(admin, "OWNER"), [alice]: await login(alice, "MEMBER") };
    const { errorHandler } = await import("../../middleware/error");
    const app = express().use(express.json())
      .use("/member-provider-keys", (await import("../../modules/settings/member-provider-keys-router")).memberProviderKeysRouter)
      .use("/pipelines", (await import("../../modules/pipeline/router")).pipelineRouter)
      .use("/dashboard", (await import("../../modules/dashboard/router")).dashboardRouter)
      .use("/approvals", (await import("../../modules/approval/router")).approvalRouter)
      .use("/runs", (await import("../../modules/run/router")).runRouter)
      .use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    ({ closeWorkers } = await import("../../lib/queue"));
    (await import("../../modules/pipeline/runner")).initPipelineRunner();
  }, 120_000);
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    await new Promise<void>(done => server ? server.close(() => done()) : done());
    if (seed) await dropTenants(db, [seed.tenantId]);
    await db?.$disconnect();
    await releaseQueueLock?.();
    vi.unstubAllEnvs();
  }, 120_000);
  beforeEach(() => { wire.length = 0; dispatch.mockReset().mockImplementation(reply()); });

  const call = async (userId: string, method: string, path: string, body?: object) => {
    const r = await fetch(`http://127.0.0.1:${(server!.address() as AddressInfo).port}${path}`, {
      method, headers: { Authorization: `Bearer ${tokens[userId]}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const start = async (userId: string) => {
    const r = await call(userId, "POST", `/pipelines/${seed.pipelineId}/run`, {});
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    return (r.body.runId ?? r.body.id) as string;
  };
  const ends = async (runId: string, status: "COMPLETED" | "FAILED") => {
    for (let i = 0; i < 300; i++) {
      const run = await db.run.findFirstOrThrow({ where: { id: runId, tenantId: seed.tenantId } });
      if (run.status === status) return;
      if (run.status === "COMPLETED" || run.status === "CANCELLED") break;
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`run did not end ${status}: ` + JSON.stringify(logged.slice(-5)));
  };
  const holds = async (runId: string) => (await db.spendHold.findMany({ where: { tenantId: seed.tenantId, runId }, orderBy: { createdAt: "asc" } }))
    .map(h => [h.keySource, h.state]);
  /** Consent and payer as they stand on the run. */
  const money = async (runId: string) => {
    const r = await db.run.findFirstOrThrow({ where: { id: runId, tenantId: seed.tenantId } });
    return [r.ownerConsentUserId, r.ownerConsentPlanHash, r.memberPayerUserId, r.memberPayerProvider];
  };
  const hash = async () => planHash((await db.pipeline.findFirstOrThrow({ where: { id: seed.pipelineId } })).steps);
  const bound = (runId: string) => db.activityLog.count({ where: { tenantId: seed.tenantId, action: "run.member_key.bound", resourceId: runId } });
  const sources = async (runId: string) => (await call(alice, "GET", `/runs/${runId}`)).body.costAttribution?.sources;

  it("registers a key, starts a run, pays with the key and names the payer; the key is nowhere", async () => {
    expect((await call(alice, "PUT", `/member-provider-keys/${seed.companyId}/DEEPSEEK`, { apiKey: keys.alice })).status).toBe(204);
    const runId = await start(alice);
    await ends(runId, "COMPLETED");
    expect(wire).toEqual([keys.alice]);
    expect(await holds(runId)).toEqual([["member", "settled"]]);
    expect(await money(runId)).toEqual([alice, await hash(), alice, "DEEPSEEK"]);
    for (const path of [`/runs/${runId}`, `/pipelines/${seed.pipelineId}`, "/dashboard/runs"]) {
      const answer = JSON.stringify((await call(alice, "GET", path)).body);
      expect(answer).toContain(runId);
      expect(answer).not.toMatch(/ownerConsent|memberPayer|targetComputer/);
    }
    expect(await sources(runId)).toEqual([{ model: "deepseek-chat", keySource: "member", payer: "member" }]);
    const everything = JSON.stringify([logged,
      await db.activityLog.findMany({ where: { tenantId: seed.tenantId } }),
      await db.run.findMany({ where: { tenantId: seed.tenantId }, include: { steps: true } }),
      (await call(alice, "GET", `/runs/${runId}`)).body]);
    for (const key of Object.values(keys)) expect(everything).not.toContain(key);
  }, 90_000);

  it("a run handed over by someone else waits for the owner's own retry, which does not meet the refused hold", async () => {
    dispatch.mockReset().mockImplementation(reply(401));
    const runId = await start(admin); // the admin holds no key: the company's, refused by the provider
    await ends(runId, "FAILED");
    expect(await bound(runId)).toBe(0);
    dispatch.mockReset().mockImplementation(reply());
    expect((await call(admin, "PATCH", `/runs/${runId}/owner`, { ownerUserId: alice })).status).toBe(200);
    expect((await call(admin, "POST", `/runs/${runId}/retry`)).status).toBe(200);
    await ends(runId, "FAILED");
    expect(wire).toEqual([keys.company]); // Alice's key was never released
    expect(await money(runId)).toEqual([null, null, null, null]);
    expect(await holds(runId)).toEqual([["tenant", "cancelled"]]); // refused before anything was held
    const retry = await call(alice, "POST", `/runs/${runId}/retry`);
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    await ends(runId, "COMPLETED");
    expect(wire).toEqual([keys.company, keys.alice]);
    expect(await holds(runId)).toEqual([["tenant", "cancelled"], ["member", "settled"]]);
  }, 120_000);

  it("a run its owner already pays for: somebody else's retry is held and refused, the owner's own next retry pays", async () => {
    dispatch.mockReset().mockImplementation(reply(401));
    const runId = await start(alice);
    await ends(runId, "FAILED");
    dispatch.mockReset().mockImplementation(reply());
    expect((await call(admin, "POST", `/runs/${runId}/retry`)).status).toBe(200);
    await ends(runId, "FAILED");
    expect(wire).toEqual([keys.alice]); // the first, refused call only
    expect(await money(runId)).toEqual([null, null, alice, "DEEPSEEK"]);
    expect(await holds(runId)).toEqual([["member", "cancelled"], ["member", "cancelled"]]);
    expect((await call(alice, "POST", `/runs/${runId}/retry`)).status).toBe(200);
    await ends(runId, "COMPLETED");
    expect(wire).toEqual([keys.alice, keys.alice]);
    expect(await holds(runId)).toEqual([["member", "cancelled"], ["member", "cancelled"], ["member", "settled"]]);
  }, 120_000);

  it("the owner's own act is consent, the same act by the admin ends it", async () => {
    dispatch.mockReset().mockImplementation(reply(401)); // every run stops at its first call
    const { tenantId, companyId, pipelineId } = seed;
    const consent = async () => ({ ownerConsentUserId: alice, ownerConsentPlanHash: await hash() });
    const seeded = async (status: "PAUSED" | "FAILED") => (await db.run.create({ data: { pipelineId, tenantId, workspaceId: companyId,
      status, state: status, trigger: "manual", input: {}, ownerUserId: alice, ...await consent() } })).id;
    const handoff = (runId: string) => db.handoffLedger.create({ data: { tenantId, runId, stepIndex: 0, fromProvider: "DEEPSEEK",
      fromModel: "deepseek-chat", reason: "MANUAL", status: "OPEN", checkpoint: { messages: [], stepBoundary: true } } });
    const acts = {
      resume: async (who: string) => { const id = await seeded("PAUSED"); return [id, await call(who, "POST", `/runs/${id}/resume`)] as const; },
      retry: async (who: string) => { const id = await seeded("FAILED"); return [id, await call(who, "POST", `/runs/${id}/retry`)] as const; },
      continue: async (who: string) => {
        const id = await seeded("FAILED");
        await handoff(id);
        return [id, await call(who, "POST", `/runs/${id}/continue`, { provider: "DEEPSEEK", model: "deepseek-chat" })] as const;
      },
    };
    const settled = async (runId: string) => {
      for (let i = 0; i < 300; i++) {
        if (!["PENDING", "RUNNING"].includes((await db.run.findFirstOrThrow({ where: { id: runId, tenantId } })).status)) return;
        await new Promise(r => setTimeout(r, 100));
      }
      throw new Error("run did not settle");
    };
    for (const [name, act] of Object.entries(acts)) {
      for (const who of [admin, alice]) {
        const [runId, r] = await act(who);
        expect(r.status, name + JSON.stringify(r.body)).toBeLessThan(300);
        expect((await money(runId)).slice(0, 2), name).toEqual(who === alice ? [alice, await hash()] : [null, null]);
        await settled(runId);
      }
    }
    // An approval that restarts a stopped run is such an act too (legacy state writes); a takeover approval as well.
    const approve = async (runId: string, type: "SPEND" | "HANDOFF", metadata: object) => {
      const a = await db.approval.create({ data: { tenantId, runId, type, description: "synthetic", status: "PENDING", metadata } });
      const r = await call(admin, "POST", `/approvals/${a.id}/decide`, { decision: "APPROVED" });
      expect(r.status, type + JSON.stringify(r.body)).toBeLessThan(300);
      expect((await money(runId)).slice(0, 2), type).toEqual([null, null]);
      await settled(runId);
    };
    const taken = await seeded("FAILED");
    await approve(taken, "HANDOFF", { handoffId: (await handoff(taken)).id, suggestedProvider: "DEEPSEEK", suggestedModel: "deepseek-chat" });
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
    try { await approve(await seeded("FAILED"), "SPEND", {}); } finally { vi.stubEnv("JOB_STATE_DUAL_WRITE", "true"); }
    // An ordinary approval of a waiting run: the owner's accepts the steps it goes on with, another person's changes nothing.
    // Deciding needs the admin role, so here the owner who decides is the admin.
    for (const owner of [alice, admin]) {
      const run = await db.run.create({ data: { pipelineId, tenantId, workspaceId: companyId, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL",
        trigger: "manual", input: {}, ownerUserId: owner, ownerConsentUserId: owner, ownerConsentPlanHash: planHash([{ name: "old" }]) } });
      const a = await db.approval.create({ data: { tenantId, runId: run.id, type: "SPEND", description: "synthetic", status: "PENDING" } });
      const r = await call(admin, "POST", `/approvals/${a.id}/decide`, { decision: "APPROVED" });
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      expect((await money(run.id)).slice(0, 2)).toEqual([owner, owner === admin ? await hash() : planHash([{ name: "old" }])]);
      await settled(run.id);
    }
    // Consent moves with the owner's own plan edit and restore, on unfinished runs only; the admin's edit leaves it behind.
    const [open, done] = [await seeded("PAUSED"), await seeded("FAILED")];
    const before = await hash();
    const steps = (name: string) => ({ steps: [{ name, order: 0, agentRole: "worker" }] });
    expect((await call(alice, "PATCH", `/pipelines/${pipelineId}`, steps("mine"))).status).toBe(200);
    const mine = await hash();
    expect(mine).not.toBe(before);
    expect([(await money(open))[1], (await money(done))[1]]).toEqual([mine, before]);
    expect((await call(alice, "POST", `/pipelines/${pipelineId}/revisions/restore`, { index: 0 })).status).toBe(200);
    expect([(await money(open))[1], await hash()]).toEqual([before, before]);
    expect((await call(admin, "PATCH", `/pipelines/${pipelineId}`, steps("theirs"))).status).toBe(200);
    expect((await money(open))[1]).toBe(before);
    expect((await call(admin, "PATCH", `/pipelines/${pipelineId}`, steps("write"))).status).toBe(200);
    // A planned job carries its starter's consent to the steps as they are stored.
    const { createPlannedRun } = await import("../../modules/jobs/start");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const job = await runWithTenant(tenantId, () => createPlannedRun({ tenantId, workspaceId: companyId, ownerUserId: alice, agentRole: "worker",
      card: { title: "Synthetic", goal: "g", steps: [{ title: "one", risk: "low", needsApproval: false }] },
      planHash: "p", idempotencyKey: randomUUID(), budget: {} } as never));
    const planned = await db.pipeline.findFirstOrThrow({ where: { id: job.pipelineId, company: { tenantId } } });
    expect((await money(job.runId)).slice(0, 2)).toEqual([alice, planHash(planned.steps)]);
    // Switch off: nothing is written.
    vi.stubEnv("MEMBER_PROVIDER_KEYS", "false");
    try {
      const runId = await start(alice);
      expect(await money(runId)).toEqual([null, null, null, null]);
      await settled(runId);
    } finally { vi.stubEnv("MEMBER_PROVIDER_KEYS", "true"); }
  }, 300_000);

  it("a manual run on a disabled pipeline is not bound to a member who can never be charged", async () => {
    const enable = (enabled: boolean) => db.pipeline.update({ where: { id: seed.pipelineId }, data: { enabled } });
    await enable(false);
    try {
      const runId = await start(alice);
      await ends(runId, "COMPLETED");
      expect(wire).toEqual([keys.company]);
      expect(await holds(runId)).toEqual([["tenant", "settled"]]);
      expect(await bound(runId)).toBe(0);
      expect(await sources(runId)).toEqual([{ model: "deepseek-chat", keySource: "byok-default", payer: "tenant" }]);
    } finally { await enable(true); }
  }, 90_000);
});
