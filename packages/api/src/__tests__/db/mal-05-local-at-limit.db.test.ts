/**
 * MAL-05: a spend limit does not cover the next model call and the chain has a model on the customer's own machine
 * (SPEND_CAP_LOCAL_FALLBACK with PROVIDER_SPEND_CAP). Real Postgres, real spend holds, agent loop and provider client; the
 * second part also the real queue, worker, executor, hierarchical runner and routes. Stand-in: only the socket of the
 * providers. Nothing leaves the machine. Runs as the schema owner and as aicos_app.
 */
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireRealQueueLock, bindEnvToTestDb, changeSchema, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";
import { runWithoutTenant } from "../../lib/tenant-context";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

type Body = { model: string; messages: { role: string; content: string }[] };
type Reply = { message?: object; status?: number };
const wire = vi.hoisted(() => ({ asked: [] as { host: string; body: unknown }[], answer: undefined as undefined | ((host: string, body: never) => object | undefined) }));
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(),
  safeExternalFetch: async (url: string, init?: { body?: unknown }) => {
    const host = new URL(url).hostname;
    const body = JSON.parse(String(init?.body)) as Body;
    wire.asked.push({ host, body });
    const { message = { content: `done by ${host}` }, status = 200 } = (await wire.answer?.(host, body as never) ?? {}) as Reply;
    if (status !== 200) return new Response("synthetic refusal", { status });
    return new Response(JSON.stringify({ model: body.model, usage: { prompt_tokens: 3000, completion_tokens: 1000 },
      choices: [{ message, finish_reason: "tool_calls" in message ? "tool_calls" : "stop" }] }),
    { status: 200, headers: { "content-type": "application/json" } });
  },
}));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const LONG = 180_000;
const CLOUD = "api.cerebras.ai";
const HOME = "models.customer.example";
const PAID = { provider: "CEREBRAS", model: "gpt-oss-120b" };
const LOCAL = { provider: "OLLAMA", model: "qwen3:8b", baseUrl: `https://${HOME}/v1` };
const SECOND = { provider: "LMSTUDIO", model: LOCAL.model, baseUrl: "https://second.example/v1" };
const wentOn = (l: { provider: string; model: string }) => `The company spend limit did not cover the next call, so this step went on with the local model ${l.model} (${l.provider}).`;
const gaveUp = (l: { provider: string; model: string }) => `The local model ${l.model} (${l.provider}) could not go on.`;
type Link = { provider: string; model: string; baseUrl?: string };
const hosts = () => wire.asked.map(a => a.host);
const call = (name: string, args: object) => ({ message: { content: "", tool_calls: [{ id: "c1", type: "function", function: { name, arguments: JSON.stringify(args) } }] } });

async function setChain(db: PrismaClient, tenantId: string, links: Link[]) {
  const { encryptForTenant } = await import("../../lib/encryption");
  await db.userAIConfig.deleteMany({ where: { tenantId } });
  for (const [i, link] of links.entries()) {
    await db.userAIConfig.create({ data: { tenantId, ...link, isDefault: i === 0, fallbackOrder: i || null,
      ...(["OLLAMA", "LMSTUDIO", "CUSTOM"].includes(link.provider) ? {} : { encryptedApiKey: encryptForTenant(randomUUID(), tenantId) }) } });
  }
}
const setLimit = (db: PrismaClient, { companyId, tenantId }: Seed, usd: number | null) =>
  db.company.update({ where: { id: companyId, tenantId }, data: { config: usd === null ? {} : { monthlyBudgetUsd: usd } } });

afterEach(() => { wire.asked = []; wire.answer = undefined; });

describe.skipIf(!hasTestDb)("MAL-05 the agent loop at a spend limit", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  async function setup(links: Link[], limitUsd: number | null = 0) {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    vi.stubEnv("SPEND_CAP_LOCAL_FALLBACK", "true");
    const db = makeClient();
    const seed = await seedTenant(db, "mal05");
    const { tenantId, companyId } = seed;
    await setChain(db, tenantId, links);
    await setLimit(db, seed, limitUsd);
    const { runAgentLoop } = await import("../../modules/agent/claude");
    const { tenantKeyProviderAuthority } = await import("../../lib/provider-authority");
    (await import("../../services/provider-chain")).resetProviderCircuits();
    const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
    const runId = await seedRun(db, seed, "RUNNING");
    let index = 0;
    const probe = vi.fn(async () => ({ found: 42 }));
    type Opts = Partial<Parameters<typeof runAgentLoop>[0]> & { stepId?: string };
    const step = async ({ stepId, ...opts }: Opts = {}) => {
      const claimStartedAt = new Date();
      const row = stepId ? await db.runStep.update({ where: { id: stepId }, data: { startedAt: claimStartedAt } })
        : await db.runStep.create({ data: { runId, agentId: agent.id, name: "s", stepIndex: index++, reasoning: "", status: "RUNNING", startedAt: claimStartedAt } });
      return runWithoutTenant("worker:pipeline-runs", () => runAgentLoop({ systemPrompt: "test", userMessage: "hello", toolNames: [], tenantId, maxTurns: 5,
        maxTokens: 8000, budgetUsd: Infinity, extraTools: new Map([["probe", { name: "probe", description: "probe", inputSchema: { type: "object" as const }, handler: probe }]]),
        ...opts, govContext: { tenantId, companyId, runId, runStepId: row.id, claimStartedAt, providerAuthority: tenantKeyProviderAuthority(), ...opts.govContext } }));
    };
    return { db, seed, runId, step, probe,
      holds: () => db.spendHold.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } }),
      steps: () => db.runStep.findMany({ where: { runId }, orderBy: { stepIndex: "asc" } }),
      log: async () => (await db.activityLog.findMany({ where: { tenantId, action: { in: ["run.provider_failover", "run.local_fallback_failed"] } }, orderBy: { createdAt: "asc" } }))
        .map(r => ({ action: r.action, resourceId: r.resourceId, ...r.details as object })),
      dispose: async () => { await dropTenants(db, [tenantId]); await db.$disconnect(); } };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;
  const using = async (made: Promise<Setup>, work: (f: Setup) => Promise<void>) => { const f = await made; try { await work(f); } finally { await f.dispose(); } };

  it("goes on in the middle of a step with the same messages, pays nothing more and says why", () => using(setup([PAID, LOCAL], null), async f => {
    wire.answer = host => host === CLOUD ? call("probe", {}) : undefined;
    f.probe.mockImplementation(async () => { await setLimit(f.db, f.seed, 0.01); return { found: 42 }; });
    const result = await f.step();
    expect(hosts()).toEqual([CLOUD, HOME]);
    expect(result).toMatchObject({ finalContent: `done by ${HOME}`, provider: "OLLAMA", model: LOCAL.model, servedBy: "byok-fallback" });
    expect((wire.asked[1].body as Body).messages.map(m => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect((wire.asked[1].body as Body).messages[3].content).toContain("42");
    expect(f.probe).toHaveBeenCalledTimes(1);
    const holds = await f.holds();
    expect(holds.map(h => h.state)).toEqual(["settled"]);
    expect(result.totalCostUsd).toBe(Number(holds[0].actual) / 1e6);
    const [step] = await f.steps();
    expect(await f.log()).toEqual([expect.objectContaining({ action: "run.provider_failover", resourceId: f.runId, cause: "spend_limit", limit: "company",
      from: "CEREBRAS", to: "OLLAMA", model: LOCAL.model, runStepId: step.id, turn: 1 })]);
  }), LONG);

  it("passes over every link that could cost money", () => using(setup([PAID, { provider: "DEEPSEEK", model: "deepseek-chat" },
    { provider: "CUSTOM", model: "m", baseUrl: "https://endpoint.example/v1" }, { provider: "LMSTUDIO", model: "m", baseUrl: "https://ollama.com/v1" }, LOCAL]), async f => {
    expect((await f.step()).provider).toBe("OLLAMA");
    expect(hosts()).toEqual([HOME]);
    // The agent's own model is the one that would be sent, and this one runs in Ollama's cloud.
    await expect(f.step({ model: "gpt-oss:120b-cloud" })).rejects.toThrow(/^Provider spend blocked: company$/);
    expect(hosts()).toEqual([HOME]);
    expect(await f.holds()).toEqual([]);
  }), LONG);

  it("refuses as before without a local model, with the switch off and without a limit of the customer", () => using(setup([PAID]), async f => {
    const refused = async (reason: RegExp, opts = {}) => {
      await expect(f.step(opts)).rejects.toThrow(reason);
      expect([hosts(), await f.log(), await f.holds()]).toEqual([[], [], []]);
    };
    await refused(/^Provider spend blocked: company$/);
    await setChain(f.db, f.seed.tenantId, [PAID, LOCAL]);
    for (const value of ["false", "TRUE", ""]) {
      vi.stubEnv("SPEND_CAP_LOCAL_FALLBACK", value);
      await refused(/^Provider spend blocked: company$/);
    }
    vi.stubEnv("SPEND_CAP_LOCAL_FALLBACK", "true");
    // Not a limit: a model without a price, the loop's own default allowance, a stop of all spending.
    await setChain(f.db, f.seed.tenantId, [{ ...PAID, model: "model-nobody-lists" }, LOCAL]);
    await refused(/^Provider spend blocked: price-unknown$/);
    await setChain(f.db, f.seed.tenantId, [PAID, LOCAL]);
    await setLimit(f.db, f.seed, null);
    await refused(/^Provider spend blocked: forbidden$/, { budgetUsd: undefined, maxTokens: 2_000_000 });
    await f.db.spendFence.upsert({ where: { tenantId: f.seed.tenantId }, create: { tenantId: f.seed.tenantId, halted: true }, update: { halted: true } });
    await refused(/^Provider spend blocked: (?!company)/);
  }), LONG);

  it("takes over at the limit of the run and at the allowance of the step too", () => using(setup([PAID, LOCAL], null), async f => {
    await f.step({ budgetUsd: 0.000001, govContext: { runLimit: { micros: 1, sharing: 1, stepUsd: 0.000001 } } as never });
    await f.step({ budgetUsd: 0.000001 });
    expect(hosts()).toEqual([HOME, HOME]);
    expect((await f.log()).map(r => (r as { limit?: unknown }).limit)).toEqual(["run", "step"]);
  }), LONG);

  it("ends with the refusal of the limit when the local model fails, and asks no paid provider", () =>
    using(setup([PAID, { provider: "DEEPSEEK", model: "deepseek-chat" }, LOCAL, SECOND]), async f => {
      const { spendStopScopeOfError } = await import("../../modules/spend-cap/spend-stop");
      for (const status of [500, 404]) {
        wire.asked = [];
        wire.answer = () => ({ status });
        const err = await f.step().catch((e: unknown) => e);
        expect((err as Error).message).toBe("Provider spend blocked: company");
        expect(spendStopScopeOfError(err)).toBe("company");
        expect(err).not.toHaveProperty("mayHaveCost");
        expect(hosts()).toEqual([HOME, "second.example"]);
      }
      expect((await f.log()).slice(0, 4).map(r => r.action))
        .toEqual(["run.provider_failover", "run.local_fallback_failed", "run.provider_failover", "run.local_fallback_failed"]);
      // The second one answers: the step is done.
      wire.answer = host => host === HOME ? { status: 500 } : undefined;
      expect((await f.step()).provider).toBe("LMSTUDIO");
    }), LONG);

  it("says that an earlier provider of the same turn may have cost money", () =>
    using(setup([{ ...PAID, model: "model-nobody-lists" }, { provider: "DEEPSEEK", model: "deepseek-chat" }, LOCAL], null), async f => {
      wire.answer = () => ({ status: 500 });
      const err = await f.step({ budgetUsd: 0.000001 }).catch((e: unknown) => e);
      expect(err).toMatchObject({ message: "Provider spend blocked: forbidden", mayHaveCost: true });
      expect(hosts()).toEqual([CLOUD, HOME]);
    }), LONG);

  it("stays refused outside a step, where nobody would see the switch", () => using(setup([PAID, LOCAL]), async f => {
    const { runAgentLoop } = await import("../../modules/agent/claude");
    const { tenantId, companyId } = f.seed;
    await expect(runWithoutTenant("worker:pipeline-runs", () => runAgentLoop({ systemPrompt: "t", userMessage: "u", toolNames: [], tenantId, companyId,
      callSession: { kind: "research", id: randomUUID(), companyId } }))).rejects.toThrow(/^Provider spend blocked: company$/);
    expect(hosts()).toEqual([]);
  }), LONG);

  it("asks no local model the team's rules leave out", () => using(setup([PAID, { provider: "OLLAMA", model: LOCAL.model }]), async f => {
    const { tenantId, companyId } = f.seed;
    const { withTeamActor } = await import("../../services/team-model-policy");
    const userId = randomUUID();
    await f.db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: userId + "@example.invalid", aiConsentAt: new Date() } });
    await f.db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ tenantId, companyId, allowed: [PAID] }]));
    await expect(withTeamActor({ tenantId, userId, role: "OWNER" }, companyId, () => f.step())).rejects.toThrow(/^Provider spend blocked: company$/);
    expect(hosts()).toEqual([]);
    expect((await f.log()).at(-1)).toMatchObject({ action: "run.local_fallback_failed", class: "DENIED" });
  }), LONG);

  it("does not switch when the switch cannot be recorded", () => using(setup([PAID, LOCAL]), async f => {
    const name = "mal05_" + randomUUID().replaceAll("-", "");
    await changeSchema(f.db,
      `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.tenant_id = '${f.seed.tenantId}' AND NEW.action = 'run.provider_failover' THEN RAISE EXCEPTION 'synthetic'; END IF; RETURN NEW; END $$`,
      `CREATE TRIGGER ${name} BEFORE INSERT ON activity_log FOR EACH ROW EXECUTE FUNCTION ${name}()`);
    try {
      await expect(f.step()).rejects.toThrow(/^Provider spend blocked: company$/);
      expect(hosts()).toEqual([]);
    } finally { await changeSchema(f.db, `DROP TRIGGER ${name} ON activity_log`, `DROP FUNCTION ${name}()`); }
  }), LONG);

  it("goes back to the paid model when the step is taken up again under a higher limit", () => using(setup([PAID, LOCAL], null), async f => {
    wire.answer = (host, body: Body) => host === CLOUD || body.messages.length < 5 ? call("probe", {}) : undefined;
    f.probe.mockImplementationOnce(async () => { await setLimit(f.db, f.seed, 0.01); return { found: 1 }; });
    await f.step({ maxTurns: 2 });
    expect(hosts()).toEqual([CLOUD, HOME]);
    const [step] = await f.steps();
    const { messages } = wire.asked[1].body as Body;
    await f.db.runStep.update({ where: { id: step.id }, data: { transcript: { turn: 2, messages } as never } });
    await setLimit(f.db, f.seed, 100);
    wire.answer = undefined;
    const again = await f.step({ stepId: step.id, resumeMessages: [{ role: "user", content: "go on" }] });
    expect(again.provider).toBe("CEREBRAS");
    expect((await f.holds()).map(h => h.state)).toEqual(["settled", "settled"]);
  }), LONG);

  /** Turn 0 is paid. Turn 1 is reserved and given back unsent, as at a pause right before the send. */
  const givenBackAtTurn1 = async (f: Setup) => {
    wire.answer = () => call("probe", {});
    await f.step({ maxTurns: 1 });
    const [{ id: stepId }] = await f.steps();
    const [paid] = await f.holds();
    const callId = createHash("sha256").update(JSON.stringify(["provider.v1", f.seed.tenantId, f.runId, stepId, 1])).digest("hex");
    await f.db.spendHold.create({ data: { ...paid, callId, state: "open", actual: null, closedAt: null } });
    await f.db.spendHold.updateMany({ where: { tenantId: f.seed.tenantId, callId }, data: { state: "cancelled" } });
    const { messages } = wire.asked[0].body as Body;
    return { saved: (turn: number) => f.db.runStep.update({ where: { id: stepId }, data: { transcript: { turn, messages } as never } }),
      again: (maxTurns = 1) => f.step({ stepId, resumeMessages: [{ role: "user", content: "go on" }], maxTurns }) };
  };

  it.each([["raised", 100, CLOUD], ["still full", 0.01, HOME]] as const)("takes a step up again when the local model answered a turn whose hold had been given back, limit %s", (_what, usd, next) =>
    using(setup([PAID, LOCAL], null), async f => {
      const { saved, again } = await givenBackAtTurn1(f);
      await saved(1);
      await setLimit(f.db, f.seed, 0.01);
      expect((await again()).provider).toBe("OLLAMA");
      await saved(2);
      await setLimit(f.db, f.seed, usd);
      await again();
      expect(hosts()).toEqual([CLOUD, HOME, next]);
      expect((await f.log()).map(l => (l as { turn?: unknown }).turn)).toEqual(next === CLOUD ? [1] : [1, 2]);
      expect((await f.holds()).map(h => h.state)).toEqual(["settled", "cancelled", ...(next === CLOUD ? ["settled"] : [])]);
      if (next === HOME) return;
      // Never a turn a second time: the checkpoint stands before a turn that is paid.
      await saved(1);
      await expect(again()).rejects.toThrow(/unverified checkpoint/);
      expect(hosts()).toHaveLength(3);
    }), LONG);

  it.each([
    ["its paid provider is passed over for its failures", false],
    ["the local model was made the first one", false],
    ["its paid provider is passed over for its failures", true],
  ] as const)("takes a step up again that was paused right before a send and then went on with a local model because %s (loop budget %s)", (why, loopBudget) =>
    using(setup([PAID, LOCAL], null), async f => {
      const { recordProviderFailure, resetProviderCircuits } = await import("../../services/provider-chain");
      const { tenantId } = f.seed;
      // No spend limit is reached here, so the switch of MAL-05 has no part in it.
      vi.stubEnv("SPEND_CAP_LOCAL_FALLBACK", "false");
      if (loopBudget) for (const [name, value] of [["RUN_LOOP_BUDGET", "true"], ["RUN_MAX_TURNS", "9"], ["RUN_MAX_AGENT_MESSAGES", "9"]]) vi.stubEnv(name, value);
      wire.answer = () => call("probe", {});
      // The pause lands between the reservation and the send of turn 1.
      const pause = async () => {
        if (await f.db.spendHold.count({ where: { tenantId, state: "open" } }) && wire.asked.length === 1) await f.db.run.update({ where: { id: f.runId }, data: { status: "PAUSED" } });
      };
      await expect(f.step({ govContext: { assertResumeClaim: pause } as never })).rejects.toMatchObject({ name: "HandoffInterrupt", runStatus: "PAUSED" });
      const [{ id: stepId }] = await f.steps();
      const again = async () => {
        const { messages } = (await f.steps())[0].transcript as { messages: never[] };
        return f.step({ stepId, resumeMessages: messages, maxTurns: 1 });
      };
      const saved = async () => ((await f.steps())[0].transcript as { turn: number }).turn;
      const states = async () => (await f.holds()).map(h => h.state);
      expect([hosts(), await saved(), await states()]).toEqual([[CLOUD], 1, ["settled", "cancelled"]]);

      await f.db.run.update({ where: { id: f.runId }, data: { status: "RUNNING" } });
      if (why.startsWith("its paid")) for (let i = 0; i < 3; i++) recordProviderFailure(tenantId, "CEREBRAS");
      else await setChain(f.db, tenantId, [LOCAL]);
      expect((await again()).provider).toBe("OLLAMA");
      expect((await again()).provider).toBe("OLLAMA");
      expect([hosts(), await saved(), await states()]).toEqual([[CLOUD, HOME, HOME], 3, ["settled", "cancelled"]]);
      const noted = await f.db.activityLog.findMany({ where: { tenantId, action: "model.turn.local" } });
      expect(noted.map(n => [n.resourceId, n.details])).toEqual([[f.runId, { runStepId: stepId, turn: 1 }]]);

      resetProviderCircuits();
      await setChain(f.db, tenantId, [PAID, LOCAL]);
      expect((await again()).provider).toBe("CEREBRAS");
      expect([hosts(), await saved(), await states()]).toEqual([[CLOUD, HOME, HOME, CLOUD], 4, ["settled", "cancelled", "settled"]]);
      expect(await f.log()).toHaveLength(why.startsWith("its paid") ? 2 : 0);
      // Never a turn a second time: the checkpoint stands before a turn that is paid.
      await f.db.runStep.update({ where: { id: stepId }, data: { transcript: { ...(await f.steps())[0].transcript as object, turn: 3 } } });
      await expect(again()).rejects.toThrow(/unverified checkpoint/);
      expect(hosts()).toHaveLength(4);
    }), LONG);

  it("says each sentence once on a delegated step, also when the step is taken up again", () => using(setup([PAID, LOCAL, SECOND]), async f => {
    wire.answer = () => ({ status: 404 });
    const govContext = { hierarchical: true } as never;
    await expect(f.step({ govContext })).rejects.toThrow(/^Provider spend blocked: company$/);
    const [{ id: stepId }] = await f.steps();
    const note = async () => (await f.steps())[0].reasoning;
    const failed = [wentOn(LOCAL), gaveUp(LOCAL), wentOn(SECOND), gaveUp(SECOND)];
    expect(await note()).toBe(failed.join(" "));
    await f.db.runStep.update({ where: { id: stepId }, data: { reasoning: `Manager delegated task: research ${failed.join(" ")}` } });
    await expect(f.step({ stepId, govContext })).rejects.toThrow(/^Provider spend blocked: company$/);
    expect(await note()).toBe(`Manager delegated task: research ${failed.join(" ")}`);
    // What was true last stands last.
    wire.answer = undefined;
    await f.step({ stepId, govContext });
    expect(await note()).toBe(`Manager delegated task: research ${[gaveUp(LOCAL), wentOn(SECOND), gaveUp(SECOND), wentOn(LOCAL)].join(" ")}`);
  }), LONG);

  it("never leaves a local default, whatever the limit", () => using(setup([LOCAL, PAID]), async f => {
    expect((await f.step()).provider).toBe("OLLAMA");
    wire.answer = () => ({ status: 500 });
    await expect(f.step()).rejects.toThrow(/OLLAMA/);
    expect(hosts()).toEqual([HOME, HOME]);
    expect(await f.log()).toEqual([]);
  }), LONG);
});

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 90_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timeout waiting for ${what}`);
    await new Promise(r => setTimeout(r, 100));
  }
}

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("MAL-05 the whole path at a full limit", () => {
  let db: PrismaClient;
  let seed: Seed;
  let server: Server;
  let base: string;
  let userId: string;
  let agentId: string, managerId: string;
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseLock: (() => Promise<void>) | undefined;
  // The routes read it once, and the first part may have loaded them already.
  const signing = process.env.JWT_SECRET!;
  const http = globalThis.fetch;

  beforeAll(async () => {
    releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!, 600_000);
    vi.stubGlobal("fetch", async () => { throw new Error("No outbound traffic"); });
    db = makeClient();
    seed = await seedTenant(db, "mal05w");
    const { tenantId, companyId } = seed;
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: userId + "@example.invalid", aiConsentAt: new Date() } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    ({ id: agentId } = await db.agent.create({ data: { companyId, name: "worker", role: "worker", systemPrompt: "t", model: PAID.model } }));
    ({ id: managerId } = await db.agent.create({ data: { companyId, name: "lead", role: "lead", systemPrompt: "t", model: PAID.model } }));
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { runRouter } = await import("../../modules/run/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/pipelines", pipelineRouter);
    app.use("/runs", runRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    ({ closeWorkers } = await import("../../lib/queue"));
    (await import("../../modules/pipeline/runner")).initPipelineRunner();
  }, 600_000);
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    server?.closeAllConnections();
    await new Promise(done => server ? server.close(done) : done(undefined));
    if (seed) await dropTenants(db, [seed.tenantId]);
    await db?.$disconnect();
    await releaseLock?.();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }, LONG);
  beforeEach(async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    vi.stubEnv("SPEND_CAP_LOCAL_FALLBACK", "true");
    await setLimit(db, seed, 0);
  });

  const headers = () => ({ "Content-Type": "application/json", Authorization: "Bearer " + jwt.sign({ userId, tenantId: seed.tenantId, role: "OWNER" }, signing) });
  const get = async (path: string) => {
    const answer = await http(base + path, { headers: headers() });
    expect(answer.status).toBe(200);
    return await answer.json() as Record<string, never>;
  };
  const begin = async (manager = false) => {
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [{ name: "one", agentRole: "worker", order: 0 }] as never,
      managerAgentId: manager ? managerId : null, pipelineType: manager ? "HIERARCHICAL" : "SEQUENTIAL" } });
    const answer = await http(`${base}/pipelines/${seed.pipelineId}/run`, { method: "POST", body: "{}", headers: headers() });
    const body = await answer.json() as { id: string };
    expect(answer.status, JSON.stringify(body)).toBeLessThan(300);
    return body.id;
  };
  const ended = (id: string) => waitFor(async () => {
    const r = await db.run.findUniqueOrThrow({ where: { id }, include: { steps: { orderBy: { stepIndex: "asc" } } } });
    return ["FAILED", "COMPLETED", "CANCELLED"].includes(r.status) && r;
  }, "the end of the run", 30_000);
  const run = async (manager = false) => ended(await begin(manager));
  const SAID = wentOn(LOCAL);
  const isLead = (body: Body) => body.messages[0].content.includes("TEAM CONTEXT");
  const heldDelegation = (runId: string) => waitFor(() => db.runStep.findFirst({ where: { runId, stepIndex: { gt: 0 }, status: "PENDING" } }), "the held delegation", 20_000);

  it("finishes the run on the local model, and the run shows the switch", async () => {
    await setChain(db, seed.tenantId, [PAID, LOCAL]);
    const done = await run();
    expect(done.status, JSON.stringify(done.error)).toBe("COMPLETED");
    expect(hosts()).toEqual([HOME]);
    expect(Number(done.costUsd ?? 0)).toBe(0);
    expect(done.steps[0].reasoning).toContain(SAID);
    expect(done.steps[0].output).toMatchObject({ provider: "OLLAMA", model: LOCAL.model });
    const { items } = await get(`/runs/${done.id}/activity`) as unknown as { items: { action: string; summary: string }[] };
    expect(items.find(i => i.action === "run.provider_failover")?.summary).toBe("Another AI provider took over · spend limit reached, local model");
    expect(await db.spendHold.count({ where: { tenantId: seed.tenantId } })).toBe(0);
  }, LONG);

  it("stops with the offer to raise the limit when there is no local model or it fails", async () => {
    await setChain(db, seed.tenantId, [PAID]);
    const none = await run();
    await setChain(db, seed.tenantId, [PAID, LOCAL]);
    wire.answer = () => ({ status: 404 });
    const failed = await run();
    for (const ended of [none, failed]) {
      expect([ended.status, ended.error]).toEqual(["FAILED", "Step failed: Provider spend blocked: company"]);
      const shown = await get(`/runs/${ended.id}`) as unknown as { spendStop: unknown; steps: { noteReason: unknown }[] };
      expect(shown.spendStop).toEqual({ code: "SPEND_STOPPED", scope: "company", raiseCompanyId: seed.companyId });
      expect(shown.steps[0].noteReason).toMatchObject({ code: "SPEND_STOPPED" });
    }
    expect(none.steps[0].reasoning).toBe("Step failed: Provider spend blocked: company");
    expect(failed.steps[0].reasoning).toBe(`Step failed: Provider spend blocked: company ${SAID} ${gaveUp(LOCAL)}`);
    expect(new Set(hosts())).toEqual(new Set([HOME]));
  }, LONG);

  it("holds for a manager and its delegation too, each says it on its own step", async () => {
    await setChain(db, seed.tenantId, [PAID, LOCAL]);
    wire.answer = (_host, body: Body) => body.messages[0].content.includes("TEAM CONTEXT") && !body.messages.some(m => m.role === "tool")
      ? call("delegate", { agentId, task: "research" }) : undefined;
    const done = await run(true);
    expect(done.status, JSON.stringify(done.error)).toBe("COMPLETED");
    expect(hosts()).toEqual([HOME, HOME, HOME]);
    expect(done.steps).toHaveLength(2);
    for (const step of done.steps) expect(step.reasoning).toContain(SAID);
    expect(done.steps[1].reasoning).toMatch(/^Manager delegated task: research The company/);
  }, LONG);

  it("keeps the switch on a delegation that is paused and goes on under a higher limit", async () => {
    await setChain(db, seed.tenantId, [PAID, LOCAL, SECOND]);
    const delegate = (body: Body) => body.messages.some(m => m.role === "tool" && String(m.content).includes("done by")) ? undefined : call("delegate", { agentId, task: "research" });
    const where = { pipelineId: seed.pipelineId, status: "RUNNING" as const };
    let runId = "";
    // The pause lands while the first local model of the delegation fails, so the second one is not asked any more.
    wire.answer = async (host: string, body: Body) => {
      if (isLead(body)) return delegate(body);
      if (host === CLOUD) return undefined;
      runId = (await db.run.findFirstOrThrow({ where })).id;
      await db.run.updateMany({ where, data: { status: "PAUSED" } });
      return { status: 404 };
    };
    await begin(true);
    const said = [wentOn(LOCAL), gaveUp(LOCAL), wentOn(SECOND)].join(" ");
    const waiting = await waitFor(async () => {
      const steps = await db.runStep.findMany({ where: { runId }, orderBy: { stepIndex: "asc" } });
      return steps.length === 2 && steps.every(s => s.status === "PENDING") && steps;
    }, "the pause of the delegation");
    expect(waiting[1].reasoning).toBe(`Interrupted at a turn boundary (pause/handoff) — delegation not completed. ${said}`);
    expect(hosts()).toEqual([HOME, HOME]);

    await setLimit(db, seed, 100);
    await waitFor(async () => (await http(`${base}/runs/${runId}/resume`, { method: "POST", body: "{}", headers: headers() })).status === 200, "the resume");
    const done = await ended(runId);
    expect(done.status, JSON.stringify(done.error)).toBe("COMPLETED");
    expect(new Set(hosts().slice(2))).toEqual(new Set([CLOUD]));
    expect(done.steps).toHaveLength(2);
    expect(done.steps[1]).toMatchObject({ status: "COMPLETED", output: { provider: "CEREBRAS" },
      reasoning: `Resumed from its checkpoint after an interruption (no tool that already ran is repeated). ${said}` });
  }, LONG);

  it("keeps the switch on a delegation that waits for an approval", async () => {
    await setChain(db, seed.tenantId, [PAID, LOCAL]);
    const { registerTool } = await import("../../modules/agent/registry");
    registerTool({ name: "mal05_send", description: "Send (test)", inputSchema: { type: "object", properties: {} }, handler: async () => ({ ok: true }), meta: { requiresApproval: true } });
    await db.agent.update({ where: { id: agentId }, data: { tools: ["mal05_send"], autonomy: "SUPERVISED" } });
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    try {
      wire.answer = (_host, body: Body) => isLead(body) ? call("delegate", { agentId, task: "research" }) : call("mal05_send", {});
      const runId = await begin(true);
      const { reasoning } = await heldDelegation(runId);
      expect(reasoning).toBe(`Paused: a tool call is waiting for approval — delegation not completed; it resumes from its checkpoint. ${wentOn(LOCAL)}`);
      await waitFor(async () => (await db.runStep.findFirstOrThrow({ where: { runId, stepIndex: 0 } })).status === "PENDING", "the end of the leg", 20_000);
    } finally {
      vi.stubEnv("EXACT_ACTION_APPROVAL", "false");
      await db.agent.update({ where: { id: agentId }, data: { tools: [] } });
    }
  }, LONG);

  it("gives the reason of a Stop that holds a delegation on a local model, and the switch again when it goes on", async () => {
    await setChain(db, seed.tenantId, [PAID, LOCAL, SECOND]);
    const { registerTool } = await import("../../modules/agent/registry");
    registerTool({ name: "mal05_look", description: "Look (test)", inputSchema: { type: "object", properties: {} }, handler: async () => ({ ok: true }), meta: { requiresApproval: false } });
    await db.agent.update({ where: { id: agentId }, data: { tools: ["mal05_look"], autonomy: "AUTONOMOUS" } });
    vi.stubEnv("GOVERNANCE_SCOPE_STOP", "true");
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
    try {
      wire.answer = async (_host: string, body: Body) => {
        if (isLead(body)) return call("delegate", { agentId, task: "research" });
        // One finished turn, so that there is a checkpoint to go on from.
        if (!body.messages.some(m => m.role === "tool")) return call("mal05_look", {});
        await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: userId, action: "governance.global_stop", resource: "company", resourceId: seed.companyId, details: {} } });
        return { status: 404 };
      };
      const runId = await begin(true);
      expect((await heldDelegation(runId)).reasoning).toBe("Stopped before its next call: Global stop is engaged (company). What was already done stays done; starting the run again may do parts of it a second time.");
      expect((await ended(runId)).status).toBe("FAILED");
      const shown = await get(`/runs/${runId}`) as unknown as { steps: { name: string; noteReason: unknown }[] };
      expect(shown.steps.find(s => s.name.startsWith("delegate:"))!.noteReason).toEqual({ code: "STOPPED_AFTER_WORK", params: { scope: "company" } });
      const { items } = await get(`/runs/${runId}/activity`) as unknown as { items: { action: string }[] };
      expect(items.filter(i => i.action === "run.provider_failover")).not.toEqual([]);

      vi.stubEnv("GOVERNANCE_SCOPE_STOP", "false");
      await setLimit(db, seed, 100);
      wire.answer = (_host, body: Body) => isLead(body) && !body.messages.some(m => m.role === "tool" && String(m.content).includes("done by")) ? call("delegate", { agentId, task: "research" }) : undefined;
      const retried = await http(`${base}/runs/${runId}/retry`, { method: "POST", body: "{}", headers: headers() });
      expect(retried.status, await retried.text()).toBeLessThan(300);
      const done = await waitFor(async () => { const r = await db.run.findUniqueOrThrow({ where: { id: runId }, include: { steps: true } }); return r.status === "COMPLETED" && r; }, "the end of the retry", 20_000);
      expect(done.steps.find(s => s.name.startsWith("delegate:"))!.reasoning)
        .toBe(`Resumed from its checkpoint after an interruption (no tool that already ran is repeated). ${[wentOn(LOCAL), gaveUp(LOCAL), wentOn(SECOND)].join(" ")}`);
    } finally {
      vi.stubEnv("GOVERNANCE_SCOPE_STOP", "false");
      vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
      await db.agent.update({ where: { id: agentId }, data: { tools: [] } });
    }
  }, LONG);

  it("names the local model that failed and the one that went on, once each, on every kind of step", async () => {
    await setChain(db, seed.tenantId, [PAID, LOCAL, SECOND]);
    const delegate = (body: Body) => body.messages[0].content.includes("TEAM CONTEXT") && !body.messages.some(m => m.role === "tool")
      ? call("delegate", { agentId, task: "research" }) : undefined;
    const oneAnswers = [wentOn(LOCAL), gaveUp(LOCAL), wentOn(SECOND)].join(" ");
    const noneAnswers = `${oneAnswers} ${gaveUp(SECOND)}`;
    const first404 = (host: string, body: Body) => host === HOME ? { status: 404 } : delegate(body);
    const once = (note: string, said: string) => { expect(note.endsWith(said), note).toBe(true); expect(note.split("The company spend limit")).toHaveLength(3); };

    wire.answer = first404;
    const plain = await run();
    expect(plain.status, JSON.stringify(plain.error)).toBe("COMPLETED");
    once(plain.steps[0].reasoning, oneAnswers);
    const team = await run(true);
    expect(team.status, JSON.stringify(team.error)).toBe("COMPLETED");
    expect(team.steps).toHaveLength(2);
    for (const step of team.steps) once(step.reasoning, oneAnswers);

    wire.answer = () => ({ status: 404 });
    for (const manager of [false, true]) {
      const failed = await run(manager);
      expect(failed.status).toBe("FAILED");
      once(failed.steps[0].reasoning, noneAnswers);
    }
    // Only the delegation finds no local model: it says so, its manager goes on.
    wire.answer = (host: string, body: Body) => body.messages[0].content.includes("TEAM CONTEXT") ? first404(host, body) : { status: 404 };
    const half = await run(true);
    expect(half.steps).toHaveLength(2);
    once(half.steps[0].reasoning, oneAnswers);
    once(half.steps[1].reasoning, noneAnswers);
  }, LONG);
});
