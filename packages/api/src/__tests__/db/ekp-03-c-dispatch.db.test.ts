/**
 * EKP-03 c (BRA-453): a governed run paid with its owner's own key, through the
 * real agent loop, transport gate, spend store and locked key selection.
 * Synthetic keys and a mocked network only: no request leaves the process.
 * Runs as the restricted runtime role when TEST_RUNTIME_DATABASE_URL is set.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { Prisma } from "@prisma/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, changeSchema, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";
import { runWithoutTenant, runWithTenant } from "../../lib/tenant-context";
import { noteJobPlan, withJobPlan } from "../../lib/member-key-scope";
import { planHash } from "../../services/run-consent";

bindEnvToTestDb();
const dispatch = vi.hoisted(() => vi.fn());
const logged = vi.hoisted(() => [] as unknown[]);
/** The credential of every request, read once at send time like the real transport does. */
const wire = vi.hoisted(() => [] as string[]);
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: dispatch,
}));
vi.mock("../../lib/logger", () => {
  const write = (...args: unknown[]) => { logged.push(args); };
  const logger = { debug: write, info: write, warn: write, error: write, fatal: write, trace: write, child: () => logger };
  return { logger };
});

type Policy = { prepareRequest(): { headers: Record<string, string> } };
const reply = (status = 200, usage = { prompt_tokens: 30, completion_tokens: 10 }, refusal = "no") => async (_url: string, _init: unknown, policy: Policy) => {
  wire.push(String(policy.prepareRequest().headers.Authorization).replace("Bearer ", ""));
  return status === 200
    ? new Response(JSON.stringify({ model: "deepseek-chat", choices: [{ message: { content: "done" }, finish_reason: "stop" }], usage }),
      { status: 200, headers: { "content-type": "application/json" } })
    : new Response(refusal, { status });
};

/** First reply asks for the probe tool, the second one finishes. */
const probing = () => {
  let turn = 0;
  return async (url: string, init: unknown, policy: Policy) => {
    if (turn++) return reply()(url, init, policy);
    await reply()(url, init, policy);
    return new Response(JSON.stringify({ model: "deepseek-chat", usage: { prompt_tokens: 30, completion_tokens: 10 }, choices: [{
      message: { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "probe", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }),
    { status: 200, headers: { "content-type": "application/json" } });
  };
};

type Mode = { model?: string; company?: "DEEPSEEK" | "GROQ" | "OLLAMA" | "none"; baseUrl?: string; companyBudgetUsd?: number; aliceKey?: boolean; state?: "RUNNING" };

async function setup(mode: Mode = {}) {
  vi.stubEnv("PROVIDER_SPEND_CAP", "true");
  vi.stubEnv("MEMBER_PROVIDER_KEYS", "true");
  dispatch.mockReset().mockImplementation(reply());
  logged.length = 0;
  wire.length = 0;
  const db = makeClient();
  const seed = await seedTenant(db, "ekp03c");
  const { tenantId, companyId } = seed;
  const { encryptForTenant } = await import("../../lib/encryption");
  const { registerOwnMemberProviderKey } = await import("../../services/member-provider-key");
  const { runAgentLoop } = await import("../../modules/agent/claude");
  const { tenantKeyProviderAuthority } = await import("../../lib/provider-authority");
  const { withRunOwnerActor } = await import("../../services/team-model-policy");
  const keys = { company: "sk-company-" + randomUUID(), alice: "sk-alice-" + randomUUID(), bob: "sk-bob-" + randomUUID() };
  const provider = mode.company ?? "DEEPSEEK";
  if (provider !== "none") {
    await db.userAIConfig.create({ data: { tenantId, provider, model: mode.model ?? "deepseek-chat", isDefault: true,
      encryptedApiKey: encryptForTenant(keys.company, tenantId), ...(mode.baseUrl ? { baseUrl: mode.baseUrl } : {}) } });
  }
  if (mode.companyBudgetUsd !== undefined) {
    await db.company.update({ where: { id: companyId }, data: { config: { monthlyBudgetUsd: mode.companyBudgetUsd } } });
  }
  const [alice, bob] = [randomUUID(), randomUUID()];
  for (const id of [alice, bob]) {
    await db.user.create({ data: { id, tenantId, email: `${id}@example.invalid`, role: "MEMBER", aiConsentAt: new Date() } });
    await db.companyMember.create({ data: { tenantId, userId: id, companyId } });
  }
  const register = (userId: string, key: string | null) => runWithTenant(tenantId, () =>
    registerOwnMemberProviderKey({ tenantId, userId }, { companyId, provider: "DEEPSEEK" }, key));
  if (mode.aliceKey !== false) await register(alice, keys.alice);
  await register(bob, keys.bob);
  const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
  // runs.state stays NULL, as it is while JOB_STATE_DUAL_WRITE is off (the default).
  const runId = await seedRun(db, seed, "RUNNING", mode.state ?? null);
  const { steps } = await db.pipeline.findFirstOrThrow({ where: { id: seed.pipelineId, company: { tenantId } } });
  await db.run.update({ where: { tenantId, id: runId }, data: { ownerUserId: alice, ownerConsentUserId: alice, ownerConsentPlanHash: planHash(steps) } });
  let index = 0;
  /** One new step of the run, dispatched like the worker does (or like a rerun by `requester`). */
  const step = async (opts: { requester?: string; override?: boolean; model?: string; maxTokens?: number;
    /** The steps the queue job loaded; without it the step runs outside a job. */ plan?: unknown;
    /** A tool the first reply calls: the loop then takes a second turn. */ probe?: () => Promise<unknown> } = {}) => {
    const claimAt = new Date();
    const row = await db.runStep.create({ data: { runId, agentId: agent.id, name: "synthetic", stepIndex: index++,
      reasoning: "", status: "RUNNING", startedAt: claimAt } });
    const inJob = <T>(work: () => T) => "plan" in opts ? withJobPlan(() => { if (opts.plan !== undefined) noteJobPlan(opts.plan); return work(); }) : work();
    return runWithoutTenant("worker:pipeline-runs", () => inJob(() => withRunOwnerActor(runId, tenantId, () => runAgentLoop({
      systemPrompt: "test", userMessage: "hello", toolNames: [], tenantId, maxTurns: opts.probe ? 2 : 1,
      ...(opts.probe ? { extraTools: new Map([["probe", { name: "probe", description: "probe", inputSchema: { type: "object" as const }, handler: opts.probe }]]) } : {}), maxTokens: opts.maxTokens ?? 1_000, budgetUsd: 1,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.override ? { aiConfigOverride: { provider: "DEEPSEEK" as const, model: "deepseek-chat", apiKey: keys.company },
        overrideSource: "byok-default" as const } : {}),
      govContext: { tenantId, companyId, runId, runStepId: row.id, claimStartedAt: claimAt, providerAuthority: tenantKeyProviderAuthority() },
    }), opts.requester)));
  };
  return {
    db, tenantId, companyId, runId, agentId: agent.id, pipelineId: seed.pipelineId, encrypt: (v: string) => encryptForTenant(v, tenantId), alice, bob, keys, register, step,
    sent: () => [...wire],
    holds: () => db.spendHold.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } }),
    log: (action: string) => db.activityLog.findMany({ where: { tenantId, action } }),
    dispose: async () => { await dropTenants(db, [tenantId]); await db.$disconnect(); },
  };
}

const refused = (p: Promise<unknown>, reason = /member-key-unavailable/) => expect(p).rejects.toThrow(reason);

describe.skipIf(!hasTestDb)("EKP-03 c: dispatch on the run owner's own key", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("spends only the owner's key, under a hold that counts in every budget, and leaves no key anywhere", async () => {
    const f = await setup();
    try {
      const result = await f.step();
      expect(result).toMatchObject({ finalContent: "done", servedBy: "member-key", provider: "DEEPSEEK" });
      expect(f.sent()).toEqual([f.keys.alice]);
      const [hold] = await f.holds();
      expect(hold).toMatchObject({ state: "settled", keySource: "member", payer: "member", runId: f.runId, companyId: f.companyId });
      expect((await f.log("run.member_key.bound")).map(r => [r.resourceId, r.details])).toEqual([[f.runId, { userId: f.alice, provider: "DEEPSEEK" }]]);
      await f.step();
      expect(await f.log("run.member_key.bound")).toHaveLength(1);
      expect(f.sent()).toEqual([f.keys.alice, f.keys.alice]);
      const everything = JSON.stringify([logged, result, await f.db.activityLog.findMany({ where: { tenantId: f.tenantId } }),
        (await f.holds()).map(h => ({ ...h, maximum: 0, actual: 0 }))]);
      for (const key of Object.values(f.keys)) expect(everything).not.toContain(key);
    } finally { await f.dispose(); }
  }, 300_000);

  it("stops at the company budget before the key is released", async () => {
    const f = await setup({ companyBudgetUsd: 0 });
    try {
      await refused(f.step(), /Provider spend blocked: company/);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await f.holds()).toHaveLength(0);
    } finally { await f.dispose(); }
  }, 300_000);

  it("stays refused at the budget although the company has a local model (MAL-05)", async () => {
    const f = await setup({ companyBudgetUsd: 0 });
    vi.stubEnv("SPEND_CAP_LOCAL_FALLBACK", "true");
    try {
      await f.db.userAIConfig.create({ data: { tenantId: f.tenantId, provider: "OLLAMA", model: "qwen3:8b", fallbackOrder: 1 } });
      await refused(f.step(), /Provider spend blocked: company/);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { await f.dispose(); }
  }, 300_000);

  it("counts settled member spend of an earlier step in all six budget scopes", async () => {
    const f = await setup();
    try {
      dispatch.mockReset().mockImplementation(reply(200, { prompt_tokens: 30, completion_tokens: 90_000 }));
      await f.step({ maxTokens: 100_000 });
      const [first] = await f.holds();
      expect(first).toMatchObject({ state: "settled", keySource: "member" });
      // Room (in whole cents) for one worst case, but not on top of what the member's key already spent.
      const budget = Math.ceil(Number(first.maximum) / 1e4) / 100;
      expect(Number(first.actual) + Number(first.maximum)).toBeGreaterThan(budget * 1e6);
      const { tenantId } = f;
      // Project and agent budgets count only with the record of their setter.
      const audited = (resource: "pipeline" | "agent", resourceId: string, value: number | null) => f.db.activityLog.create({
        data: { tenantId, actor: f.alice, action: `${resource}.budget.update`, resource, resourceId, details: { monthlyBudgetUsd: value } } });
      const limits: Record<string, (value: number | null) => Promise<unknown>> = {
        tenant: value => f.db.tenant.update({ where: { id: tenantId }, data: { monthlyBudgetUsd: value } }),
        company: value => f.db.company.update({ where: { id: f.companyId, tenantId }, data: { config: value === null ? {} : { monthlyBudgetUsd: value } } }),
        project: async value => {
          await f.db.pipeline.update({ where: { id: f.pipelineId }, data: { config: value === null ? {} : { monthlyBudgetUsd: value } } });
          await audited("pipeline", f.pipelineId, value);
        },
        agent: async value => {
          await f.db.agent.update({ where: { id: f.agentId }, data: { monthlyBudgetUsd: value } });
          await audited("agent", f.agentId, value);
        },
        run: value => f.db.run.update({ where: { id: f.runId, tenantId }, data: { budgetUsd: value } }),
        job: value => f.db.run.update({ where: { id: f.runId, tenantId }, data: { jobBudget: value === null ? Prisma.DbNull : { maxUsd: value } } }),
      };
      for (const [scope, set] of Object.entries(limits)) {
        await set(budget);
        await refused(f.step({ maxTokens: 100_000 }), new RegExp(`Provider spend blocked: ${scope}$`));
        await set(null);
      }
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally { await f.dispose(); }
  }, 300_000);

  it("never moves a bound run to the company's or another member's key", async () => {
    const f = await setup();
    try {
      await f.step();
      const own = (data: { ownerUserId: string | null }) => f.db.run.update({ where: { tenantId: f.tenantId, id: f.runId }, data });
      await f.register(f.alice, null);
      await refused(f.step());
      await own({ ownerUserId: f.bob }); // Bob holds a key, but this run is Alice's to pay.
      await refused(f.step());
      await own({ ownerUserId: null });
      await refused(f.step());
      await own({ ownerUserId: f.alice });
      await f.register(f.alice, f.keys.alice);
      await refused(f.step({ override: true })); // a takeover on the company's link
      vi.stubEnv("PROVIDER_SPEND_CAP", "false");
      await refused(f.step()); // no holds, no member spend, still not the company
      vi.stubEnv("PROVIDER_SPEND_CAP", "true");
      await f.db.userAIConfig.updateMany({ where: { tenantId: f.tenantId }, data: { baseUrl: "https://proxy.example.invalid/v1" } });
      await refused(f.step()); // the company's proxy never receives the key
      expect(f.sent()).toEqual([f.keys.alice]);
      await f.db.userAIConfig.updateMany({ where: { tenantId: f.tenantId }, data: { baseUrl: null } });
      await f.step();
      expect(f.sent()).toEqual([f.keys.alice, f.keys.alice]);
    } finally { await f.dispose(); }
  }, 300_000);

  it("closes the hold as no charge when the key is refused after approval", async () => {
    const f = await setup();
    try {
      // Consent is checked only by the locked selection right before the send.
      await f.db.user.update({ where: { id: f.alice }, data: { aiConsentAt: null } });
      await refused(f.step());
      expect(dispatch).not.toHaveBeenCalled();
      expect((await f.holds()).map(h => h.state)).toEqual(["cancelled"]);
    } finally { await f.dispose(); }
  }, 300_000);

  it("is not started by someone else: assignment, retry or rerun", async () => {
    const f = await setup();
    try {
      const act = (action: string, actor: string, details = {}) => f.db.activityLog.create({
        data: { tenantId: f.tenantId, actor, action, resource: "run", resourceId: f.runId, details } });
      await refused(f.step({ requester: f.bob }));
      expect(await f.holds()).toHaveLength(0);
      await f.step({ requester: f.alice });
      await act("run.retry", f.bob);
      await refused(f.step());
      await act("run.retry", f.alice);
      await f.step();
      await act("run.resume", f.bob);
      await refused(f.step());
      await act("run.resume", f.alice);
      await f.step();
      // Someone else's approval: an ordinary one is a decision, one that restarts a stopped run is not Alice's act.
      const approve = (details: object) => f.db.activityLog.create({ data: { tenantId: f.tenantId, actor: f.bob, action: "approval.approved",
        resource: "approval", resourceId: randomUUID(), details: { runId: f.runId, ...details } } });
      await approve({});
      await f.step();
      await approve({ restartedInactiveRun: true });
      await refused(f.step());
      await act("run.resume", f.alice);
      // POST /continue: a claimed takeover is recorded in the handoff ledger.
      const claim = (claimedBy: string) => f.db.handoffLedger.create({ data: { tenantId: f.tenantId, runId: f.runId, stepIndex: 0, fromProvider: "DEEPSEEK",
        fromModel: "deepseek-chat", reason: "MANUAL", status: "CLAIMED", claimedBy, claimedAt: new Date() } });
      await claim(f.bob);
      await refused(f.step());
      await claim(f.alice);
      await f.step();
      // Steps changed by someone else are not what Alice agreed to pay for; her own edit, or her next act, is.
      const edit = (actor: string) => f.db.activityLog.create({ data: { tenantId: f.tenantId, actor, action: "pipeline.revision", resource: "pipeline", resourceId: f.pipelineId } });
      await edit(f.alice);
      await f.step();
      await edit(f.bob);
      await refused(f.step());
      await act("run.resume", f.alice);
      await f.step();
      await act("run.owner.assign", f.bob, { ownerUserId: f.alice });
      await refused(f.step());
      expect(f.sent()).toEqual(Array(7).fill(f.keys.alice));
      // Alice's own act afterwards is her consent to pay for the run handed to her; Bob's next one ends it.
      await act("run.retry", f.alice);
      await f.step();
      await act("run.retry", f.bob);
      await refused(f.step());
      // Acts of two people in one millisecond have no provable order.
      const createdAt = new Date(Date.now() + 1_000);
      for (const actor of [f.bob, f.alice]) {
        await f.db.activityLog.create({ data: { tenantId: f.tenantId, actor, action: "run.retry", resource: "run", resourceId: f.runId, createdAt } });
      }
      await refused(f.step());
      expect(f.sent()).toEqual(Array(8).fill(f.keys.alice));
    } finally { await f.dispose(); }
  }, 300_000);

  it("needs the owner's consent to the live plan, and writes one payer on the run", async () => {
    const f = await setup();
    try {
      const run = () => f.db.run.findFirstOrThrow({ where: { tenantId: f.tenantId, id: f.runId } });
      const set = (data: Prisma.RunUncheckedUpdateInput) => f.db.run.update({ where: { tenantId: f.tenantId, id: f.runId }, data });
      const plan = (steps: Prisma.InputJsonValue) => f.db.pipeline.update({ where: { id: f.pipelineId }, data: { steps } });
      const { ownerConsentPlanHash: hash } = await run();
      // A run from before the columns, or one somebody else consented to: no key, no payer, and not the company's money either.
      for (const consent of [{ ownerConsentUserId: null, ownerConsentPlanHash: null }, { ownerConsentUserId: f.bob, ownerConsentPlanHash: hash }]) {
        await set(consent);
        await refused(f.step());
      }
      expect(await run()).toMatchObject({ memberPayerUserId: null, memberPayerProvider: null });
      expect(await f.log("run.member_key.bound")).toHaveLength(0);
      // Two first loops at once: one payer, one record.
      await set({ ownerConsentUserId: f.alice, ownerConsentPlanHash: hash });
      await Promise.all([f.step(), f.step()]);
      // A plan changed behind the log is still not the plan Alice saw; the same plan with its keys in another order is.
      const { steps } = await f.db.pipeline.findFirstOrThrow({ where: { id: f.pipelineId, company: { tenantId: f.tenantId } } });
      await plan([{ name: "other", agentRole: "test", order: 0 }]);
      await refused(f.step());
      // A job still running the old steps is not what somebody accepts who sees the new ones; a job that loaded those is.
      const next = [{ name: "next", agentRole: "test", order: 0 }];
      await plan(next);
      await set({ ownerConsentPlanHash: planHash(next) });
      await refused(f.step({ plan: steps }));
      await refused(f.step({ plan: undefined })); // a job that has loaded nothing yet
      await f.step({ plan: next });
      await set({ ownerConsentPlanHash: hash });
      await plan(steps as Prisma.InputJsonValue);
      await f.step();
      expect(await run()).toMatchObject({ memberPayerUserId: f.alice, memberPayerProvider: "DEEPSEEK" });
      expect(await f.log("run.member_key.bound")).toHaveLength(1);
      expect(planHash([{ a: 1, b: { c: 2, d: 3 } }])).toBe(planHash([{ b: { d: 3, c: 2 }, a: 1 }]));
      expect(planHash([{ a: 1 }, { b: 2 }])).not.toBe(planHash([{ b: 2 }, { a: 1 }]));
      // The payer on the run counts even without its log row.
      await f.db.activityLog.deleteMany({ where: { tenantId: f.tenantId, action: "run.member_key.bound" } });
      await f.register(f.alice, null);
      await refused(f.step());
      expect(f.sent()).toEqual(Array(4).fill(f.keys.alice));
    } finally { await f.dispose(); }
  }, 300_000);

  it("binds no run of a disabled pipeline to a member, and refuses one bound before", async () => {
    const f = await setup();
    try {
      const enable = (enabled: boolean) => f.db.pipeline.update({ where: { id: f.pipelineId }, data: { enabled } });
      await enable(false);
      await f.step();
      expect(f.sent()).toEqual([f.keys.company]);
      expect(await f.log("run.member_key.bound")).toHaveLength(0);
      await enable(true);
      await f.step();
      await enable(false);
      await refused(f.step()); // Alice pays for this run: not the company
      await enable(true);
      await f.step();
      expect(f.sent()).toEqual([f.keys.company, f.keys.alice, f.keys.alice]);
    } finally { await f.dispose(); }
  }, 300_000);

  it("records what a failed send on the company's key may have cost, and still goes on to the next link", async () => {
    const f = await setup({ model: "deepseek-unlisted", aliceKey: false });
    try {
      const fallback = "gsk-company-" + randomUUID();
      await f.db.userAIConfig.create({ data: { tenantId: f.tenantId, provider: "GROQ", model: "groq-unlisted",
        encryptedApiKey: f.encrypt(fallback), fallbackOrder: 1 } });
      const answer = reply();
      const lost: typeof answer = async (url, init, policy) => { await answer(url, init, policy); throw Object.assign(new Error("no answer in time"), { name: "TimeoutError" }); };
      dispatch.mockReset().mockImplementationOnce(lost).mockImplementation(answer);
      await f.step();
      expect(f.sent()).toEqual([f.keys.company, fallback]);
      const rows = (await f.log("model.cost.unknown")).map(r => r.details as Record<string, unknown>);
      expect(rows).toHaveLength(2);
      expect(rows.find(r => r.answered === false)).toMatchObject({ runStepId: expect.any(String), provider: "DEEPSEEK", model: "deepseek-unlisted",
        inputTokens: null, outputTokens: null, stepContinues: true });
      expect(rows.find(r => r.answered !== false)).toMatchObject({ provider: "GROQ", inputTokens: expect.any(Number) });
      expect(JSON.stringify(rows)).not.toContain(f.keys.company);

      // Every link lost: the step ends with the provider's failure, and each send is on record.
      dispatch.mockReset().mockImplementation(lost);
      await expect(f.step()).rejects.toThrow();
      expect(f.sent()).toEqual([f.keys.company, fallback, f.keys.company, fallback]);
      expect((await f.log("model.cost.unknown")).map(r => (r.details as { answered?: false }).answered === false).sort())
        .toEqual([false, true, true, true]);
    } finally { await f.dispose(); }
  }, 300_000);

  it("logs a failed send of unknown cost when its record cannot be written either", async () => {
    const f = await setup({ model: "deepseek-unlisted" });
    try {
      const name = "ekp03w_" + randomUUID().replaceAll("-", "");
      await f.db.$executeRawUnsafe(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''synthetic''; END'`);
      await changeSchema(f.db, `CREATE TRIGGER ${name} BEFORE INSERT ON activity_log FOR EACH ROW
        WHEN (NEW.action = 'model.cost.unknown' AND NEW.tenant_id = '${f.tenantId}') EXECUTE FUNCTION ${name}()`);
      try {
        dispatch.mockReset().mockImplementation(reply(503));
        await refused(f.step(), /Provider spend blocked: unavailable/);
      } finally {
        await changeSchema(f.db, `DROP TRIGGER ${name} ON activity_log`, `DROP FUNCTION ${name}()`);
      }
      expect(await f.log("model.cost.unknown")).toHaveLength(0);
      const traces = logged.filter(args => JSON.stringify(args).includes("could not be recorded"));
      expect(traces).toHaveLength(1);
      expect(traces[0]).toMatchObject([{ tenantId: f.tenantId, runId: f.runId, provider: "DEEPSEEK" }, expect.any(String)]);
      for (const key of Object.values(f.keys)) expect(JSON.stringify(traces)).not.toContain(key);
    } finally { await f.dispose(); }
  }, 300_000);

  it("stops after another member's plan edit through the real route", async () => {
    const f = await setup();
    const { env } = await import("../../config/env");
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { errorHandler } = await import("../../middleware/error");
    const server = express().use(express.json(), pipelineRouter, errorHandler).listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/" + f.pipelineId;
      const edit = async (userId: string, name: string) => (await fetch(url, {
        method: "PATCH", body: JSON.stringify({ steps: [{ name, agentRole: "test", order: 0 }] }),
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + jwt.sign({ tenantId: f.tenantId, userId, role: "MEMBER" }, env.JWT_SECRET) },
      })).status;
      const { steps: loaded } = await f.db.pipeline.findFirstOrThrow({ where: { id: f.pipelineId, company: { tenantId: f.tenantId } } });
      expect(await edit(f.alice, "mine")).toBe(200);
      await f.step({ plan: loaded }); // the job goes on with the steps it loaded and Alice accepted
      expect(await edit(f.bob, "theirs")).toBe(200);
      await refused(f.step({ plan: loaded }));
      expect(f.sent()).toEqual([f.keys.alice]);
      expect((await f.log("pipeline.revision")).map(r => r.actor).sort()).toEqual([f.alice, f.bob].sort());
    } finally {
      server.close();
      await f.dispose();
    }
  }, 300_000);

  it("fails on the member's key without trying a working company fallback link", async () => {
    // An unpriced model: on this path a company loop would fail over to the next link.
    const f = await setup({ model: "deepseek-unlisted" });
    try {
      const fallback = "gsk-company-" + randomUUID();
      await f.db.userAIConfig.create({ data: { tenantId: f.tenantId, provider: "GROQ", model: "groq-unlisted",
        encryptedApiKey: f.encrypt(fallback), fallbackOrder: 1 } });
      dispatch.mockReset().mockImplementation(reply(401));
      await refused(f.step(), /Provider spend blocked: unavailable/);
      expect(f.sent()).toEqual([f.keys.alice]);
      expect(await f.log("model.cost.unknown")).toHaveLength(0); // a definite refusal costs nothing
      dispatch.mockReset().mockImplementation(reply(503));
      await refused(f.step(), /Provider spend blocked: unavailable/);
      expect((await f.log("model.cost.unknown")).map(r => r.details)).toMatchObject([{ inputTokens: null, outputTokens: null }]);
      expect(f.sent()).toEqual([f.keys.alice, f.keys.alice]);
      // Control: the same chain without the owner's key does use the fallback.
      const other = await setup({ model: "deepseek-unlisted", aliceKey: false });
      try {
        await other.db.userAIConfig.create({ data: { tenantId: other.tenantId, provider: "GROQ", model: "groq-unlisted",
          encryptedApiKey: other.encrypt(fallback), fallbackOrder: 1 } });
        dispatch.mockReset().mockImplementation(reply(401));
        await other.step().catch(() => undefined);
        expect(other.sent()).toEqual([other.keys.company, fallback]);
        expect(await other.log("model.cost.unknown")).toHaveLength(0);
      } finally { await other.dispose(); }
    } finally { await f.dispose(); }
  }, 300_000);

  it("refuses every other credential inside a member-key loop, and any key while the SDK prints headers", async () => {
    const f = await setup();
    try {
      const { chatCompletion } = await import("../../services/ai-client");
      dispatch.mockReset().mockImplementation(probing());
      const refusals: string[] = [];
      await f.step({ probe: async () => {
        await chatCompletion({ provider: "DEEPSEEK", model: "deepseek-chat", apiKey: f.keys.company }, "s", [{ role: "user", content: "u" }])
          .catch(err => { refusals.push(String(err.message)); });
        return { ok: true };
      } });
      expect(refusals).toEqual(["Provider spend blocked: member-key-only"]);
      // Two turns, two holds, the key released once for each.
      expect(f.sent()).toEqual([f.keys.alice, f.keys.alice]);
      expect((await f.holds()).map(h => [h.state, h.keySource])).toEqual([["settled", "member"], ["settled", "member"]]);
      const { getTool } = await import("../../modules/agent/registry");
      const { runWithToolCallContext } = await import("../../lib/tool-call-context");
      // As replayed after its approval: outside the loop, only the run says who pays.
      await refused(runWithToolCallContext({ tenantId: f.tenantId, companyId: f.companyId, runId: f.runId }, async () =>
        getTool("web_research_deep")!.handler({ companyId: f.companyId, query: "synthetic question" })));
      expect(await f.db.webResearchSession.count({ where: { tenantId: f.tenantId } })).toBe(0);
      vi.stubEnv("DEBUG", "true");
      await refused(f.step());
      expect(f.sent()).toHaveLength(2);
    } finally { await f.dispose(); }
  }, 300_000);

  it("stops a loop that began on the company's key once the member pays for the run", async () => {
    const f = await setup({ aliceKey: false });
    try {
      dispatch.mockReset().mockImplementation(probing());
      await refused(f.step({ probe: async () => {
        await f.register(f.alice, f.keys.alice);
        await f.step(); // another loop of the same run, now paid by Alice
        return { ok: true };
      } }));
      expect(f.sent()).toEqual([f.keys.company, f.keys.alice]);
    } finally { await f.dispose(); }
  }, 300_000);

  it("stops when the company moves to another provider, even one the owner also has a key for", async () => {
    const f = await setup({ state: "RUNNING" });
    try {
      await f.step();
      const { registerOwnMemberProviderKey } = await import("../../services/member-provider-key");
      await runWithTenant(f.tenantId, () => registerOwnMemberProviderKey({ tenantId: f.tenantId, userId: f.alice },
        { companyId: f.companyId, provider: "GROQ" }, "gsk-alice-" + randomUUID()));
      await f.db.userAIConfig.updateMany({ where: { tenantId: f.tenantId }, data: { provider: "GROQ", model: "llama-3.3-70b-versatile" } });
      await refused(f.step());
      expect(f.sent()).toEqual([f.keys.alice]);
    } finally { await f.dispose(); }
  }, 300_000);

  it("halts on a charge above the approved worst case", async () => {
    const f = await setup();
    try {
      dispatch.mockReset().mockImplementation(reply(200, { prompt_tokens: 30, completion_tokens: 900_000 }));
      await refused(f.step(), /Provider spend blocked/);
      const [hold] = await f.holds();
      expect(hold.keySource).toBe("member");
      expect(hold.actual! > hold.maximum).toBe(true);
      dispatch.mockReset().mockImplementation(reply());
      await refused(f.step(), /Provider spend blocked/);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { await f.dispose(); }
  }, 300_000);

  it("uses the company's chain, unbound, when the owner has no key for its provider or a flag is off", async () => {
    const f = await setup({ aliceKey: false });
    try {
      await f.step(); // Bob's key exists and is not looked at
      await f.register(f.alice, f.keys.alice);
      vi.stubEnv("MEMBER_PROVIDER_KEYS", "false");
      await f.step();
      vi.stubEnv("MEMBER_PROVIDER_KEYS", "true");
      vi.stubEnv("PROVIDER_SPEND_CAP", "false");
      await f.step();
      vi.stubEnv("PROVIDER_SPEND_CAP", "true");
      expect(f.sent()).toEqual([f.keys.company, f.keys.company, f.keys.company]);
      expect((await f.holds()).map(h => h.keySource)).toEqual(["tenant", "tenant"]);
      expect(await f.log("run.member_key.bound")).toHaveLength(0);
      // Off means off, also for a record left from an earlier flag-on period.
      vi.stubEnv("MEMBER_PROVIDER_KEYS", "false");
      await f.db.activityLog.create({ data: { tenantId: f.tenantId, actor: "system", action: "run.member_key.bound", resource: "run",
        resourceId: f.runId, details: { userId: f.bob, provider: "DEEPSEEK" } } });
      await f.step();
      expect(f.sent()).toEqual(Array(4).fill(f.keys.company));
    } finally { await f.dispose(); }
  }, 300_000);

  it("keeps a local default and a company proxy, and serves a company without any provider row", async () => {
    for (const mode of [{ company: "OLLAMA" as const, model: "llama3" }, { baseUrl: "https://proxy.example.invalid/v1" }]) {
      const f = await setup(mode);
      try {
        expect(await f.step()).toMatchObject({ finalContent: "done", servedBy: "byok-default" });
        expect(f.sent()).toHaveLength(1);
        expect(f.sent()).not.toContain(f.keys.alice);
        if (mode.baseUrl) expect(f.sent()).toEqual([f.keys.company]);
        expect(await f.log("run.member_key.bound")).toHaveLength(0);
      } finally { await f.dispose(); }
    }
    const f = await setup({ company: "none" });
    try {
      await f.step({ model: "deepseek-chat" });
      expect(f.sent()).toEqual([f.keys.alice]);
      expect((await f.holds())[0]).toMatchObject({ keySource: "member", state: "settled" });
      // A later step whose agent names another provider's model stays on the recorded key.
      const { registerOwnMemberProviderKey } = await import("../../services/member-provider-key");
      await runWithTenant(f.tenantId, () => registerOwnMemberProviderKey({ tenantId: f.tenantId, userId: f.alice },
        { companyId: f.companyId, provider: "ANTHROPIC" }, "sk-ant-alice-" + randomUUID()));
      await f.step({ model: "claude-haiku-4-5" });
      expect(f.sent()).toEqual([f.keys.alice, f.keys.alice]);
    } finally { await f.dispose(); }
  }, 300_000);

  it("applies the team model policy to a member's key", async () => {
    const f = await setup();
    try {
      const rule = (model: string) => vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([
        { tenantId: f.tenantId, companyId: f.companyId, allowed: [{ provider: "DEEPSEEK", model }] }]));
      rule("deepseek-reasoner");
      await expect(f.step()).rejects.toThrow(/Team model policy denied/);
      expect(dispatch).not.toHaveBeenCalled();
      rule("deepseek-chat");
      await f.step();
      expect(f.sent()).toEqual([f.keys.alice]);
    } finally { await f.dispose(); }
  }, 300_000);

  it("records an unpriced model as unknown cost, and refuses it under a budget", async () => {
    const f = await setup({ model: "deepseek-unlisted" });
    try {
      await f.step();
      expect(f.sent()).toEqual([f.keys.alice]);
      expect(await f.log("model.cost.unknown")).toHaveLength(1);
      // A failure stays a spend stop: it can open no handoff to a company key.
      dispatch.mockReset().mockImplementation(reply(401));
      await refused(f.step(), /Provider spend blocked: unavailable/);
      await f.db.company.update({ where: { id: f.companyId }, data: { config: { monthlyBudgetUsd: 5 } } });
      dispatch.mockReset().mockImplementation(reply());
      await refused(f.step(), /price-unknown/);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { await f.dispose(); }
  }, 300_000);

  it.each(["deepseek-chat", "deepseek-coder"])("%s, no longer offered: the step ends with the sentence, once, on no other key and without a cost", async (model) => {
    const f = await setup({ model });
    try {
      dispatch.mockReset().mockImplementation(reply(400, undefined, "Model Not Exist"));
      await refused(f.step(), new RegExp(`^The model "${model}" is no longer offered by DEEPSEEK\\. Choose another model`));
      expect(f.sent()).toEqual([f.keys.alice]);
      expect((await f.holds()).filter(h => h.state !== "cancelled")).toEqual([]);
      expect(await f.log("model.cost.unknown")).toHaveLength(0);
    } finally { await f.dispose(); }
  }, 300_000);

  it("cancels a member hold on a definite refusal and settles one left open by a lost answer at its worst case", async () => {
    const f = await setup();
    try {
      dispatch.mockReset().mockImplementation(reply(401));
      await refused(f.step(), /unavailable/);
      expect((await f.holds()).map(h => h.state)).toEqual(["cancelled"]);
      dispatch.mockReset().mockImplementation(reply(503));
      await refused(f.step(), /unavailable/);
      expect((await f.holds())[1]).toMatchObject({ state: "open", keySource: "member" });
      const { settleTenantHolds, HOLD_SETTLEMENT_GRACE_MS } = await import("../../lib/hold-settlement");
      expect(await settleTenantHolds(f.tenantId, { now: Date.now() + HOLD_SETTLEMENT_GRACE_MS + 60_000 })).toEqual({ settled: 1, skipped: 0 });
      const [, hold] = await f.holds();
      expect(hold).toMatchObject({ state: "settled", actual: hold.maximum });
    } finally { await f.dispose(); }
  }, 300_000);
});
