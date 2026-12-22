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
  const bound = (runId: string) => db.activityLog.count({ where: { tenantId: seed.tenantId, action: "run.member_key.bound", resourceId: runId } });
  const sources = async (runId: string) => (await call(alice, "GET", `/runs/${runId}`)).body.costAttribution?.sources;

  it("registers a key, starts a run, pays with the key and names the payer; the key is nowhere", async () => {
    expect((await call(alice, "PUT", `/member-provider-keys/${seed.companyId}/DEEPSEEK`, { apiKey: keys.alice })).status).toBe(204);
    const runId = await start(alice);
    await ends(runId, "COMPLETED");
    expect(wire).toEqual([keys.alice]);
    expect(await holds(runId)).toEqual([["member", "settled"]]);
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
    expect(await holds(runId)).toEqual([["tenant", "cancelled"], ["member", "cancelled"]]);
    const retry = await call(alice, "POST", `/runs/${runId}/retry`);
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    await ends(runId, "COMPLETED");
    expect(wire).toEqual([keys.company, keys.alice]);
    expect(await holds(runId)).toEqual([["tenant", "cancelled"], ["member", "cancelled"], ["member", "settled"]]);
  }, 120_000);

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
