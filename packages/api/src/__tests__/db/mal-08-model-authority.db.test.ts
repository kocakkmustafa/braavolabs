// MAL-08: choosing an agent's model through the real routes on a real PostgreSQL (owner and the restricted aicos_app
// role), with AGENT_MODEL_AUTHORITY on and off. No provider is called and no key is read: the stored key is synthetic.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
vi.mock("../../lib/queue", () => ({
  runQueue: { add: vi.fn() }, createWorker: vi.fn(),
  scheduleQueue: { getJobSchedulers: vi.fn(async () => []), upsertJobScheduler: vi.fn(), removeJobScheduler: vi.fn() },
}));

// Ask answers without a provider: the question here is only whether it gets that far.
const ask = vi.hoisted(() => ({ automatic: vi.fn(), selected: vi.fn() }));
vi.mock("../../modules/research/cascade.service", () => ({ runTenantCascade: ask.automatic, runTenantSelectedCascade: ask.selected }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const wire = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({ ...(await original<typeof import("../../lib/ssrf")>()), safeExternalFetch: wire }));

const A = "claude-opus-5-5", B = "claude-sonnet-5-5", OLD = "claude-haiku-5-5";

describe.skipIf(!hasTestDb)("MAL-08 model of an agent: role, provider, policy and company limit", () => {
  const db = hasTestDb ? makeClient() : (undefined as never);
  const tenants: string[] = [];
  let server: Server, url: string, seed: Seed, admin: string, member: string, agentId: string;

  beforeAll(async () => {
    const { companyRouter } = await import("../../modules/company/router");
    const { agentVersionRouter } = await import("../../modules/agent/version-router");
    const { abTestRouter } = await import("../../modules/ab-test/router");
    const { researchRouter } = await import("../../modules/research/research.router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/companies", companyRouter);
    app.use("/agents", agentVersionRouter);
    app.use("/ab-tests", abTestRouter);
    app.use("/research", researchRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  }, 120_000);
  afterAll(async () => {
    server?.close();
    if (tenants.length) await dropTenants(db, tenants);
    await db?.$disconnect();
  });
  afterEach(() => vi.unstubAllEnvs());

  const user = async (s: Seed, role: "OWNER" | "ADMIN" | "MEMBER") => {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId: s.tenantId, email: id + "@example.invalid", role } });
    await db.companyMember.create({ data: { tenantId: s.tenantId, userId: id, companyId: s.companyId, role: "MEMBER" } });
    return id;
  };
  beforeEach(async () => {
    vi.stubEnv("AGENT_MODEL_AUTHORITY", "true");
    vi.stubEnv("TEAM_MODEL_POLICIES", undefined);
    vi.stubEnv("PROVIDER_SPEND_CAP", undefined);
    for (const fn of [ask.automatic, ask.selected]) fn.mockReset().mockResolvedValue({ answer: "synthetic" });
    seed = await seedTenant(db, "mal08");
    tenants.push(seed.tenantId);
    admin = await user(seed, "ADMIN");
    member = await user(seed, "MEMBER");
    await provider("ANTHROPIC", B);
    agentId = (await db.agent.create({ data: { companyId: seed.companyId, name: "writer", role: "writer", systemPrompt: "", model: OLD } })).id;
  });

  const provider = (name: string, model: string, over: Record<string, unknown> = {}) => db.userAIConfig.create({
    data: { tenantId: seed.tenantId, provider: name as never, model, encryptedApiKey: "synthetic-not-a-key", isDefault: true, ...over },
  });
  const call = async (method: string, path: string, actor: string, body?: unknown, tenantId = seed.tenantId) => {
    const res = await fetch(url + path, {
      method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + jwt.sign({ tenantId, userId: actor, role: "OWNER" }, process.env.JWT_SECRET!),
      },
    });
    return { status: res.status, body: await res.json() as any };
  };
  const agentPath = () => `/companies/${seed.companyId}/agents/${agentId}`;
  const setModel = (actor: string, model: string) => call("PATCH", agentPath(), actor, { model });
  const stored = async () => (await db.agent.findUniqueOrThrow({ where: { id: agentId } })).model;
  const versions = () => db.agentVersion.count({ where: { agentId } });
  const options = (actor = admin) => call("GET", `/companies/${seed.companyId}/models/options`, actor);
  const limit = (usd: unknown) => db.company.update({ where: { id: seed.companyId }, data: { config: { monthlyBudgetUsd: usd } as never } });
  const spend = async (usd: string) => {
    await db.run.create({ data: { pipelineId: seed.pipelineId, status: "COMPLETED", costUsd: usd } as never });
  };

  it("an administrator changes the model; the audit names both and a member is refused without a trace", async () => {
    const refused = await setModel(member, A);
    expect(refused).toMatchObject({ status: 403, body: { code: "MODEL_CHANGE_FORBIDDEN" } });
    expect([await stored(), await versions()]).toEqual([OLD, 0]);

    expect((await setModel(admin, A)).status).toBe(200);
    expect(await stored()).toBe(A);
    const log = await db.activityLog.findFirstOrThrow({ where: { tenantId: seed.tenantId, resourceId: agentId, action: "agent.update" } });
    expect(log).toMatchObject({ actor: admin, details: { model: { from: OLD, to: A } } });
  });

  it("a member still edits everything else, also when the same model is sent back", async () => {
    expect((await call("PATCH", agentPath(), member, { name: "editor", model: OLD })).status).toBe(200);
    expect(await db.agent.findUniqueOrThrow({ where: { id: agentId } })).toMatchObject({ name: "editor", model: OLD });
  });

  it.each([
    ["another provider's model", "gpt-4o"],
    ["something shaped like a key", "claude-sk-ant-abcdefghijklmnopqrstuvwxyz0123456789"],
    ["an address", "claude-https://example.invalid/x"],
  ])("%s is not served here", async (_name, model) => {
    expect(await setModel(admin, model)).toMatchObject({ status: 422, body: { code: "MODEL_NOT_AVAILABLE", details: { reason: "not-served" } } });
    expect(await stored()).toBe(OLD);
  });

  it("without a provider of the tenant nothing can be chosen", async () => {
    await db.userAIConfig.deleteMany({ where: { tenantId: seed.tenantId } });
    expect(await setModel(admin, A)).toMatchObject({ status: 422, body: { details: { reason: "no-provider" } } });
    expect((await options()).body).toMatchObject({ provider: null, source: null, options: [], agents: [{ id: agentId, model: OLD, runsOn: null }] });
  });

  it("a reached company limit answers with the spend-stop code, a raised limit lets the same change through", async () => {
    await limit(10);
    await spend("10.000000");
    expect(await setModel(admin, A)).toMatchObject({
      status: 402, body: { code: "SPEND_STOPPED", details: { scope: "company", raiseCompanyId: seed.companyId } },
    });
    expect([await stored(), await versions()]).toEqual([OLD, 0]);
    expect((await options()).body.options).toContainEqual({ model: A, refusal: "budget", reasoningEfforts: [] });

    expect((await call("PATCH", `/companies/${seed.companyId}/budget`, admin, { monthlyBudgetUsd: 25, expectedMonthlyBudgetUsd: 10 })).status).toBe(200);
    expect((await options()).body.options).toContainEqual({ model: A, refusal: null, reasoningEfforts: [] });
    expect((await setModel(admin, A)).status).toBe(200);
    expect(await stored()).toBe(A);
  });

  it("a limit of zero means paid models are off, an unreadable one is not read as no limit", async () => {
    await limit(0);
    expect(await setModel(admin, A)).toMatchObject({ status: 402, body: { code: "SPEND_STOPPED" } });
    await limit("ten");
    expect(await setModel(admin, A)).toMatchObject({ status: 422, body: { details: { reason: "budget-unreadable" } } });
    await limit(null);
    expect((await setModel(admin, A)).status).toBe(200);
  });

  it("a local model has no limit", async () => {
    await db.userAIConfig.deleteMany({ where: { tenantId: seed.tenantId } });
    await provider("OLLAMA", "gemma3:4b", { encryptedApiKey: null, baseUrl: "http://localhost:11434/v1" });
    await limit(0);
    const { body } = await options();
    expect(body).toMatchObject({ provider: "OLLAMA", source: "local", options: [{ model: "gemma3:4b", refusal: null, reasoningEfforts: [] }] });
    expect(body.agents).toEqual([{ id: agentId, name: "writer", model: OLD, runsOn: "gemma3:4b", reasoningEffort: null }]);
    expect((await setModel(admin, "gemma3:4b")).status).toBe(200);
  });

  it("the team policy bounds the choice, and an unreadable policy allows nothing", async () => {
    const rule = { tenantId: seed.tenantId, companyId: seed.companyId, allowed: [{ provider: "ANTHROPIC", model: A }] };
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([rule]));
    expect(await setModel(admin, B)).toMatchObject({ status: 422, body: { details: { reason: "policy" } } });
    expect((await options()).body.options).toEqual(expect.arrayContaining([{ model: A, refusal: null, reasoningEfforts: [] }, { model: B, refusal: "policy", reasoningEfforts: [] }]));
    // Under a ceiling the dispatch sends a level; this model has none, so it would be refused there and is not offered here.
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ ...rule, maxEffort: "low" }]));
    expect(await setModel(admin, A)).toMatchObject({ status: 422, body: { details: { reason: "policy" } } });
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([rule]));
    expect((await setModel(admin, A)).status).toBe(200);
    vi.stubEnv("TEAM_MODEL_POLICIES", "not json");
    expect(await setModel(admin, B)).toMatchObject({ status: 422, body: { details: { reason: "policy" } } });
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ ...rule, companyId: "another" }]));
    expect(await setModel(admin, B)).toMatchObject({ status: 422, body: { details: { reason: "policy" } } });
  });

  it("with the spend cap on and a budget set, a model without a known price cannot be chosen", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    expect((await setModel(admin, "claude-unpriced-model")).status).toBe(200);
    await limit(10);
    expect(await setModel(admin, "claude-unpriced-other")).toMatchObject({ status: 422, body: { details: { reason: "no-price" } } });
    vi.stubEnv("PROVIDER_SPEND_CAP", undefined);
    expect((await setModel(admin, "claude-unpriced-other")).status).toBe(200);
  });

  describe("with the spend cap on, the company's month is the one each call is measured against", () => {
    const key = () => ({ tenantId: seed.tenantId, callId: randomUUID() });
    /** One call of a chat, research or comparison, as the server holds it. */
    const session = async (kind: "cascade" | "research" | "compare", maximum: bigint, actual: bigint | null, companyId: string | null = seed.companyId) => {
      const id = key();
      await db.spendSessionHold.create({ data: { ...id, binding: "b", companyId, sessionKind: kind, sessionId: "s", model: A,
        keySource: "tenant", payer: "tenant", maximum, state: "open" } });
      if (actual !== null) await db.spendSessionHold.update({ where: { tenantId_callId: id }, data: { state: "settled", actual, closedAt: new Date() } });
    };
    const report = (costMicros: bigint | null) => db.usageReport.create({ data: { ...key(), binding: "b", companyId: seed.companyId,
      route: "tenant-key", provider: "ANTHROPIC", model: A, costMicros, reportedAt: new Date() } });
    const offered = async () => {
      const { body } = await options();
      return { ...body.budget, refusal: body.options.find((o: { model: string }) => o.model === A)?.refusal };
    };
    /** Asks both ways; each question gets as far as the hold of its call. */
    const questions = async () => {
      const { holdSessionCall } = await import("../../lib/session-call-hold");
      const held = async () => {
        await holdSessionCall(seed.tenantId, { kind: "cascade", id: "s", companyId: seed.companyId, userId: admin },
          { provider: "ANTHROPIC", model: A, bound: { inputBytes: 10, messageCount: 1, maxOutputTokens: 10 } as never });
        return { answer: "sent" };
      };
      for (const fn of [ask.automatic, ask.selected]) fn.mockImplementation(held);
      const question = { prompt: "invented question", companyId: seed.companyId };
      return async () => [
        await call("POST", "/research/cascade", admin, question),
        await call("POST", "/research/cascade/selected", admin, { ...question, selection: { provider: "ANTHROPIC", model: A } }),
      ];
    };
    beforeEach(async () => {
      vi.stubEnv("PROVIDER_SPEND_CAP", "true");
      await limit(10);
    });

    it("chat, research and comparisons count beside the runs, and what is still open counts at its most", async () => {
      await spend("4.000000");
      await session("cascade", 2_000_000n, 1_500_000n);
      await session("research", 2_000_000n, 1_000_000n);
      await session("compare", 3_499_999n, null);
      expect(await offered()).toEqual({ state: "warn", limitUsd: 10, spentUsd: 9.999999, refusal: null });
      expect((await setModel(admin, A)).status).toBe(200);

      await session("cascade", 1n, null);
      expect(await offered()).toEqual({ state: "over", limitUsd: 10, spentUsd: 10, refusal: "budget" });
      expect(await setModel(admin, B)).toMatchObject({ status: 402, body: { code: "SPEND_STOPPED", details: { scope: "company", raiseCompanyId: seed.companyId } } });
      expect(await stored()).toBe(A);
      // The call itself says the same.
      const { holdSessionCall } = await import("../../lib/session-call-hold");
      await expect(holdSessionCall(seed.tenantId, { kind: "cascade", id: "s", companyId: seed.companyId, userId: admin },
        { provider: "ANTHROPIC", model: A, bound: { inputBytes: 10, messageCount: 1, maxOutputTokens: 10 } as never })).rejects.toThrow("Provider spend blocked: company");
    });

    it("what an app with its own key reported counts; a reported call of unknown cost leaves the month unknown", async () => {
      await report(10_000_000n);
      expect(await offered()).toEqual({ state: "over", limitUsd: 10, spentUsd: 10, refusal: "budget" });
      await limit(25);
      expect(await offered()).toMatchObject({ state: "ok", refusal: null });
      await report(null);
      expect(await offered()).toEqual({ state: "none", limitUsd: 25, spentUsd: null, refusal: "budget-unreadable" });
      expect(await setModel(admin, A)).toMatchObject({ status: 422, body: { details: { reason: "budget-unreadable" } } });
      await limit(0);
      expect((await offered()).refusal).toBe("budget");
      await limit(null);
      expect((await offered()).refusal).toBeNull();
    });

    it("the Ask choices tell a month that is not known from a limit that cannot be read", async () => {
      const ask = async () => (await call("GET", `/research/cascade/options?companyId=${seed.companyId}`, member)).body;
      const month = async () => {
        const body = await ask();
        return { budget: body.budget, refusal: body.selections.find((s: any) => s.provider === "ANTHROPIC")?.refusal };
      };
      await limit(25);
      await report(null);
      expect(await month()).toEqual({ budget: { state: "none", limitUsd: 25, spentUsd: null }, refusal: "budget-unreadable" });
      // A stored limit that does not parse has no amount, so it is not taken for an unknown month.
      await limit("ten");
      expect(await month()).toMatchObject({ budget: { limitUsd: null }, refusal: "budget-unreadable" });
    });

    it("a month that cannot be read is not an empty one", async () => {
      const { HOLD_ACTION, HOLD_RESOURCE } = await import("../../lib/session-hold-ledger");
      await session("cascade", 2_000_000n, 1_000_000n);
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: admin, action: HOLD_ACTION.superseded, resource: HOLD_RESOURCE, details: { actualMicros: "much" } } });
      expect(await offered()).toEqual({ state: "none", limitUsd: 10, spentUsd: null, refusal: "budget-unreadable" });
      await limit(null);
      expect((await offered()).refusal).toBeNull();
    });

    it("a question in a month that cannot be told gets the call's own answer, which says what is missing", async () => {
      const both = await questions();
      await report(1_000_000n);
      for (const said of await both()) expect(said).toMatchObject({ status: 200, body: { answer: "sent" } });
      await report(null);
      for (const said of await both()) expect(said).toMatchObject({ status: 409, body: { code: "SPEND_COST_WAITING" } });
      // A limit that refuses whatever the month holds goes on refusing before any model is asked.
      const asked = ask.automatic.mock.calls.length + ask.selected.mock.calls.length;
      await limit(0);
      for (const said of await both()) expect(said).toMatchObject({ status: 402, body: { code: "SPEND_STOPPED" } });
      await limit("a lot");
      for (const said of await both()) expect(said).toMatchObject({ status: 422, body: { details: { reason: "budget-unreadable" } } });
      expect(ask.automatic.mock.calls.length + ask.selected.mock.calls.length).toBe(asked);
    });

    it("a question while the ledger cannot be read: the call says so", async () => {
      const both = await questions();
      const { HOLD_ACTION, HOLD_RESOURCE } = await import("../../lib/session-hold-ledger");
      await session("cascade", 2_000_000n, 1_000_000n);
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: admin, action: HOLD_ACTION.superseded, resource: HOLD_RESOURCE, details: { actualMicros: "much" } } });
      for (const said of await both()) expect(said).toMatchObject({ status: 503, body: { code: "SPEND_UNAVAILABLE" } });
    });

    it("another company, another tenant and the month before do not count", async () => {
      const beside = await db.company.create({ data: { tenantId: seed.tenantId, name: "beside", status: "ACTIVE", slug: "beside-" + randomUUID() } });
      await session("cascade", 20_000_000n, 20_000_000n, beside.id);
      await session("cascade", 20_000_000n, 20_000_000n, null);
      const other = await seedTenant(db, "mal08-other");
      tenants.push(other.tenantId);
      await db.run.create({ data: { pipelineId: other.pipelineId, status: "COMPLETED", costUsd: "20.000000" } as never });
      const before = new Date();
      before.setUTCDate(0);
      await db.run.create({ data: { pipelineId: seed.pipelineId, status: "COMPLETED", costUsd: "20.000000", createdAt: before } as never });
      expect(await offered()).toEqual({ state: "ok", limitUsd: 10, spentUsd: 0, refusal: null });
    });

    it("with the cap off the runs count alone, as before", async () => {
      await session("cascade", 20_000_000n, 20_000_000n);
      await report(null);
      await spend("4.000000");
      vi.stubEnv("PROVIDER_SPEND_CAP", undefined);
      expect(await offered()).toEqual({ state: "ok", limitUsd: 10, spentUsd: 4, refusal: null });
    });
  });

  it("a model that only stood in the mode list before the switch is judged when it comes into use", async () => {
    await db.agent.update({ where: { id: agentId }, data: { modelMode: "DIRECT", modelModeConfig: { compareModels: [A, B] } } });
    expect((await setModel(member, A)).status).toBe(403);
    expect((await call("PATCH", agentPath(), member, { modelMode: "COMPARE" })).status).toBe(403);
    expect((await call("PATCH", agentPath(), member, { modelMode: "DIRECT", name: "same" })).status).toBe(200);
    await limit(0);
    expect((await setModel(admin, A)).status).toBe(402);
    expect((await call("PATCH", agentPath(), admin, { modelMode: "COMPARE" })).status).toBe(402);
    expect(await stored()).toBe(OLD);
  });

  it("the mode of the company does not take an unjudged list into use, but stays with every member", async () => {
    const mode = (actor: string, body: unknown) => call("PATCH", `/companies/${seed.companyId}/model-mode`, actor, body);
    expect((await mode(member, { modelMode: "COMPARE" })).status).toBe(200);
    expect((await mode(member, { modelMode: null })).status).toBe(200);
    await db.agent.update({ where: { id: agentId }, data: { modelModeConfig: { cheapModel: "gpt-4o" } } });
    expect(await mode(member, { modelMode: "CASCADE" })).toMatchObject({ status: 403, body: { code: "MODEL_CHANGE_FORBIDDEN" } });
    expect(await mode(admin, { modelMode: "CASCADE" })).toMatchObject({ status: 422 });
    expect((await db.company.findUniqueOrThrow({ where: { id: seed.companyId } })).config).not.toHaveProperty("modelMode", "CASCADE");
    // An agent with its own mode does not follow the company.
    await db.agent.update({ where: { id: agentId }, data: { modelMode: "DIRECT" } });
    expect((await mode(member, { modelMode: "CASCADE" })).status).toBe(200);
    vi.stubEnv("AGENT_MODEL_AUTHORITY", undefined);
    await db.agent.update({ where: { id: agentId }, data: { modelMode: null } });
    expect((await mode(member, { modelMode: "COMPARE" })).status).toBe(200);
  });

  it("CASCADE without a named cheap model is refused where the policy would refuse the derived one", async () => {
    await db.agent.update({ where: { id: agentId }, data: { model: A } });
    const policy = (models: string[]) => vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([
      { tenantId: seed.tenantId, companyId: seed.companyId, allowed: models.map(model => ({ provider: "ANTHROPIC", model })) }]));
    policy([A]);
    const on = () => call("PATCH", agentPath(), member, { modelMode: "CASCADE" });
    expect(await on()).toMatchObject({ status: 422, body: { details: { reason: "policy" } } });
    const create = () => call("POST", `/companies/${seed.companyId}/agents`, member, { name: "n", role: "r", modelMode: "CASCADE" });
    expect(await create()).toMatchObject({ status: 422, body: { details: { reason: "policy" } } });
    vi.stubEnv("TEAM_MODEL_POLICIES", undefined);
    // The model the route judges a new agent from is the one written with its row.
    expect(await create()).toMatchObject({ status: 201, body: { model: "claude-sonnet-5-5" } });
    expect((await on()).status).toBe(200);
    const log = await db.activityLog.findFirstOrThrow({ where: { resourceId: agentId, action: "agent.update" } });
    expect(log.details).toEqual({ modelMode: { from: null, to: "CASCADE" } });
  });

  it("an agent that goes back to the mode of its company is judged like one that turns CASCADE on", async () => {
    await db.company.update({ where: { id: seed.companyId }, data: { config: { modelMode: "CASCADE" } } });
    await db.agent.update({ where: { id: agentId }, data: { model: A, modelMode: "DIRECT" } });
    const back = () => call("PATCH", agentPath(), member, { modelMode: null });
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([
      { tenantId: seed.tenantId, companyId: seed.companyId, allowed: [{ provider: "ANTHROPIC", model: A }] }]));
    expect(await back()).toMatchObject({ status: 422, body: { details: { reason: "policy" } } });
    expect((await db.agent.findUniqueOrThrow({ where: { id: agentId } })).modelMode).toBe("DIRECT");
    // A company that answers directly derives nothing.
    await db.company.update({ where: { id: seed.companyId }, data: { config: { modelMode: "DIRECT" } } });
    expect((await back()).status).toBe(200);
  });

  it("a change approved against another model or level is refused as a conflict and writes nothing", async () => {
    const change = (expected: unknown) => call("PATCH", agentPath(), admin, { model: A, expected });
    expect(await change({ model: B })).toMatchObject({ status: 409, body: { code: "AGENT_CHANGED" } });
    expect(await change({ model: OLD, reasoningEffort: "low" })).toMatchObject({ status: 409 });
    expect([await stored(), await versions()]).toEqual([OLD, 0]);
    expect((await change({ model: OLD, reasoningEffort: null })).status).toBe(200);
    expect(await stored()).toBe(A);
  });

  it("the side doors are the same door: model mode, edit in words, new agent, rollback and test winner", async () => {
    const mode = { modelMode: "CASCADE", modelModeConfig: { cheapModel: A } };
    expect((await call("PATCH", agentPath(), member, mode)).status).toBe(403);
    expect((await call("PATCH", agentPath(), admin, { modelModeConfig: { compareModels: [A, "gpt-4o"] } })).status).toBe(422);
    expect((await call("POST", `/companies/${seed.companyId}/agents`, member, { name: "n", role: "r", ...mode })).status).toBe(403);
    expect((await call("POST", `/companies/${seed.companyId}/agents`, member, { name: "n", role: "r" })).status).toBe(201);
    const plain = await call("POST", `/companies/${seed.companyId}/agents`, member, { name: "n2", role: "r", modelMode: "CASCADE", modelModeConfig: null });
    expect(plain.status).toBe(201);
    expect((await db.activityLog.findFirstOrThrow({ where: { resourceId: plain.body.id, action: "agent.create" } })).details)
      .toMatchObject({ modelMode: "CASCADE", modelModeConfig: null });

    // The administrator moves on to A; version 1 holds the old model.
    expect((await setModel(admin, A)).status).toBe(200);
    expect((await call("POST", `/agents/${agentId}/rollback`, member, { targetVersion: 1 })).status).toBe(403);
    expect(await stored()).toBe(A);
    expect((await call("POST", `/agents/${agentId}/rollback`, admin, { targetVersion: 1 })).status).toBe(200);
    expect(await stored()).toBe(OLD);
    const audit = (action: string) => db.activityLog.findFirstOrThrow({ where: { tenantId: seed.tenantId, resourceId: agentId, action } });
    expect((await audit("agent_version.rollback")).details).toMatchObject({ model: { from: A, to: OLD } });

    const test = await db.abTest.create({
      data: {
        tenantId: seed.tenantId, companyId: seed.companyId, agentId, name: "t", status: "COMPLETED",
        variants: { create: [{ name: "v", config: { model: B, systemPrompt: "p" } }] },
      } as never, include: { variants: true },
    }) as any;
    await db.abTest.update({ where: { id: test.id }, data: { winnerVariantId: test.variants[0].id } });
    const before = await versions();
    expect((await call("POST", `/ab-tests/${test.id}/promote-winner`, member)).status).toBe(403);
    expect([await stored(), await versions()]).toEqual([OLD, before]);
    expect((await call("POST", `/ab-tests/${test.id}/promote-winner`, admin)).status).toBe(200);
    expect(await stored()).toBe(B);
    expect((await audit("ab_test.promote_winner")).details).toMatchObject({ model: { from: OLD, to: B } });
  });

  describe("Ask for one company", () => {
    const automatic = (actor: string, companyId?: string, tenantId?: string) =>
      call("POST", "/research/cascade", actor, { prompt: "q", companyId }, tenantId);
    const chosen = (provider: string, model: string, companyId: string | undefined = seed.companyId) =>
      call("POST", "/research/cascade/selected", member, { prompt: "q", companyId, selection: { provider, model } });
    const choices = async (actor = member) => (await call("GET", `/research/cascade/options?companyId=${seed.companyId}`, actor));

    it("a reached company limit refuses it before any model is asked; a local model still answers", async () => {
      await provider("OLLAMA", "gemma3:4b", { encryptedApiKey: null, baseUrl: "http://localhost:11434/v1", isDefault: false });
      expect((await automatic(member, seed.companyId)).status).toBe(200);
      await limit(10);
      await spend("10.000000");
      ask.automatic.mockClear();
      const stop = { status: 402, body: { code: "SPEND_STOPPED", details: { scope: "company", raiseCompanyId: seed.companyId } } };
      expect(await automatic(member, seed.companyId)).toMatchObject(stop);
      expect(await chosen("ANTHROPIC", B)).toMatchObject(stop);
      expect([ask.automatic, ask.selected].map(fn => fn.mock.calls.length)).toEqual([0, 0]);
      expect((await chosen("OLLAMA", "gemma3:4b")).status).toBe(200);
      const { body } = await choices();
      expect(body).toMatchObject({ selectionContract: "exact-single-v1", companyId: seed.companyId });
      expect(Object.fromEntries(body.selections.map((s: any) => [s.provider, s.refusal]))).toEqual({ ANTHROPIC: "budget", OLLAMA: null });
      expect(body.budget).toEqual({ state: "over", limitUsd: 10, spentUsd: 10 });
    });

    it("research and the comparison of models are refused at the limit before a session is made", async () => {
      await limit(0);
      for (const path of ["/research", "/research/compare"]) {
        expect(await call("POST", path, member, { companyId: seed.companyId, query: "a question" })).toMatchObject({ status: 402, body: { code: "SPEND_STOPPED" } });
      }
      expect(await db.webResearchSession.count({ where: { companyId: seed.companyId } })).toBe(0);
    });

    it("a cloud provider behind a local head still counts as paid", async () => {
      // The default row is a cloud one without a key, so the chain starts at the local model; the third may still answer.
      await db.userAIConfig.updateMany({ where: { tenantId: seed.tenantId }, data: { encryptedApiKey: null } });
      await provider("OLLAMA", "gemma3:4b", { encryptedApiKey: null, baseUrl: "http://localhost:11434/v1", isDefault: false, fallbackOrder: 1 });
      await provider("OPENAI", "gpt-4o", { isDefault: false, fallbackOrder: 2 });
      await limit(0);
      expect((await automatic(member, seed.companyId)).status).toBe(402);
      expect(ask.automatic).not.toHaveBeenCalled();
    });

    it("only a member of the company may ask for it", async () => {
      const outsider = randomUUID();
      await db.user.create({ data: { id: outsider, tenantId: seed.tenantId, email: outsider + "@example.invalid", role: "MEMBER" } });
      expect((await automatic(outsider, seed.companyId)).status).toBe(404);
      expect((await choices(outsider)).status).toBe(404);
      expect(ask.automatic).not.toHaveBeenCalled();
    });

    it("without a company, or with the switch off, it is the question it was", async () => {
      await limit(0);
      expect((await automatic(member)).status).toBe(200);
      vi.stubEnv("AGENT_MODEL_AUTHORITY", undefined);
      expect((await automatic(member, seed.companyId)).status).toBe(200);
      const { body } = await choices();
      expect(Object.keys(body).sort()).toEqual(["selectionContract", "selections"]);
      expect(body.selections[0]).not.toHaveProperty("refusal");
    });
  });

  describe("effort", () => {
    const FAST = "gpt-oss-120b", PLAIN = "glm-4.7";
    beforeEach(async () => {
      const { encryptForTenant } = await import("../../lib/encryption");
      await db.userAIConfig.deleteMany({ where: { tenantId: seed.tenantId } });
      await provider("CEREBRAS", FAST, { encryptedApiKey: encryptForTenant("synthetic-not-a-key", seed.tenantId) });
      wire.mockReset().mockImplementation(async (_url: unknown, init: any) => new Response(JSON.stringify({
        model: JSON.parse(init.body).model, choices: [{ message: { content: "done" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
      }), { status: 200, headers: { "content-type": "application/json" } }));
    });
    const effort = async () => (await db.agent.findUniqueOrThrow({ where: { id: agentId } })).reasoningEffort;
    const set = (actor: string, body: unknown) => call("PATCH", agentPath(), actor, body);
    /** One real pipeline step of the agent; returns what went to the provider. */
    const step = async (index = 0) => {
      const { executeStep } = await import("../../modules/pipeline/executor");
      const { runWithTenant } = await import("../../lib/tenant-context");
      const { withTeamActor } = await import("../../services/team-model-policy");
      const run = await db.run.create({ data: { pipelineId: seed.pipelineId, status: "RUNNING", tenantId: seed.tenantId, workspaceId: seed.companyId } });
      wire.mockClear();
      const result = await runWithTenant(seed.tenantId, () => withTeamActor({ tenantId: seed.tenantId, userId: admin, role: "ADMIN" }, seed.companyId,
        () => executeStep(run.id, { name: "s", agentRole: "writer", order: index }, index, {})));
      expect(result).toMatchObject({ status: "COMPLETED" });
      expect(wire).toHaveBeenCalledTimes(1);
      return JSON.parse(wire.mock.calls[0]![1].body);
    };

    it("set by an administrator, it reaches the provider; a model without levels runs at its default", async () => {
      expect((await set(member, { reasoningEffort: "high" })).status).toBe(403);
      expect((await set(admin, { model: FAST, reasoningEffort: "high" })).status).toBe(200);
      expect((await options()).body).toMatchObject({
        options: [{ model: FAST, refusal: null, reasoningEfforts: ["low", "medium", "high"] }], // PLAIN is stored only
        agents: [{ id: agentId, model: FAST, reasoningEffort: "high" }],
      });
      expect(await step()).toMatchObject({ model: FAST, reasoning_effort: "high" });

      expect(await set(admin, { model: PLAIN, reasoningEffort: "low" })).toMatchObject({ status: 422, body: { details: { reason: "effort" } } });
      expect((await set(admin, { model: PLAIN })).status).toBe(200);
      expect(await effort()).toBe("high");
      const sent = await step();
      expect(sent.model).toBe(PLAIN);
      expect(sent).not.toHaveProperty("reasoning_effort");
    });

    it("no level is no setting, an unknown one is a bad request, and the switch off sends nothing", async () => {
      expect((await set(admin, { model: FAST, reasoningEffort: "extreme" })).status).toBe(400);
      expect((await set(admin, { model: FAST, reasoningEffort: "low" })).status).toBe(200);
      vi.stubEnv("AGENT_MODEL_AUTHORITY", undefined);
      expect(await step()).not.toHaveProperty("reasoning_effort");
      expect((await set(admin, { reasoningEffort: "high" })).status).toBe(200);
      expect(await effort()).toBe("low");
      vi.stubEnv("AGENT_MODEL_AUTHORITY", "true");
      expect((await set(admin, { reasoningEffort: null })).status).toBe(200);
      expect(await effort()).toBeNull();
      expect(await step()).not.toHaveProperty("reasoning_effort");
    });

    it("the team ceiling bounds the choice and still lowers a level stored before it", async () => {
      expect((await set(admin, { model: FAST, reasoningEffort: "high" })).status).toBe(200);
      vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{
        tenantId: seed.tenantId, companyId: seed.companyId, allowed: [{ provider: "CEREBRAS", model: FAST }], maxEffort: "medium" }]));
      expect(await step()).toMatchObject({ reasoning_effort: "medium" });
      expect((await set(admin, { reasoningEffort: "low" })).status).toBe(200);
      expect(await set(admin, { reasoningEffort: "high" })).toMatchObject({ status: 422, body: { details: { reason: "effort" } } });
      expect(await step()).toMatchObject({ reasoning_effort: "low" });
    });

    it("a reached limit does not let it be turned up, but always back to the default", async () => {
      expect((await set(admin, { model: FAST, reasoningEffort: "low" })).status).toBe(200);
      await limit(0);
      expect(await set(admin, { reasoningEffort: "high" })).toMatchObject({ status: 402, body: { code: "SPEND_STOPPED" } });
      expect((await set(admin, { reasoningEffort: null })).status).toBe(200);
    });

    it("versions keep it, and a rollback brings it back only for somebody who may choose it", async () => {
      await set(admin, { model: FAST, reasoningEffort: "high" });
      await set(admin, { reasoningEffort: "low" });
      const log = await db.activityLog.findFirstOrThrow({ where: { resourceId: agentId, action: "agent.update" }, orderBy: { createdAt: "desc" } });
      expect(log.details).toEqual({ reasoningEffort: { from: "high", to: "low" } });
      expect((await call("POST", `/agents/${agentId}/rollback`, member, { targetVersion: 2 })).status).toBe(403);
      expect((await call("POST", `/agents/${agentId}/rollback`, admin, { targetVersion: 2 })).status).toBe(200);
      expect(await effort()).toBe("high");
      // A version from before the field says nothing about it.
      await db.agentVersion.update({
        where: { agentId_version: { agentId, version: 1 } },
        data: { snapshot: { name: "writer", role: "writer", systemPrompt: "", model: FAST, tools: [], maxTokens: 4096 } },
      });
      expect((await call("POST", `/agents/${agentId}/rollback`, admin, { targetVersion: 1 })).status).toBe(200);
      expect(await effort()).toBe("high");
    });

    it("a version whose level its model does not have comes back without the level, and says so", async () => {
      await db.agent.update({ where: { id: agentId }, data: { model: FAST } });
      await db.agentVersion.create({ data: { agentId, version: 1, snapshot: {
        name: "writer", role: "writer", systemPrompt: "older", model: PLAIN, tools: [], maxTokens: 4096, reasoningEffort: "high" } } });
      const back = await call("POST", `/agents/${agentId}/rollback`, admin, { targetVersion: 1 });
      expect(back).toMatchObject({ status: 200, body: { droppedEffort: "high", agent: { model: PLAIN, systemPrompt: "older", reasoningEffort: null } } });
      const log = await db.activityLog.findFirstOrThrow({ where: { resourceId: agentId, action: "agent_version.rollback" } });
      expect(log.details).toMatchObject({ model: { from: FAST, to: PLAIN }, droppedEffort: "high" });
    });

    it("an ordered review signs a set level; without one its hash is the one of before", async () => {
      const { reviewHash, reviewHashV3 } = await import("../../modules/pipeline/ordered-review");
      const row = await db.agent.findUniqueOrThrow({ where: { id: agentId } });
      const { reasoningEffort: _none, ...before } = row;
      for (const version of [reviewHash, reviewHashV3]) {
        const hash = (agent: unknown) => version({ runId: "r", stepIndex: 0, plan: [], agent: agent as typeof row, attempt: 1,
          received: { input: {}, memory: {}, companyName: "Acme", memberInput: false },
          models: { mode: null, autoSelection: false, localEngine: false, ownerKeys: null, providers: [] }, connectors: [] });
        expect(hash(row)).toBe(hash(before));
        const levels = (["low", "high"] as const).map(level => hash({ ...row, reasoningEffort: level }));
        expect(new Set([hash(row), ...levels]).size).toBe(3);
      }
    });
  });

  it("the overview reports the access and never another tenant's company", async () => {
    const mode = async (actor: string) => (await call("GET", `/companies/${seed.companyId}/models`, actor)).body.models[0].access;
    expect(await mode(admin)).toEqual({ scope: "agent", mode: "read_write" });
    expect(await mode(member)).toEqual({ scope: "agent", mode: "read" });
    expect((await options(member)).body).toMatchObject({ contract: "model-options-v1", canChange: false, provider: "ANTHROPIC", source: "byok" });

    const other = await seedTenant(db, "mal08x");
    tenants.push(other.tenantId);
    const stranger = await user(other, "ADMIN");
    expect((await call("GET", `/companies/${seed.companyId}/models/options`, stranger, undefined, other.tenantId)).status).toBe(404);
    expect((await call("PATCH", agentPath(), stranger, { model: A }, other.tenantId)).status).toBe(404);
    expect(JSON.stringify((await options()).body)).not.toContain("synthetic");
  });

  it("with the switch off everything is as before", async () => {
    vi.stubEnv("AGENT_MODEL_AUTHORITY", undefined);
    await limit(0);
    expect((await options()).status).toBe(404);
    expect((await setModel(member, "gpt-4o")).status).toBe(200);
    expect(await stored()).toBe("gpt-4o");
    expect((await call("GET", `/companies/${seed.companyId}/models`, admin)).body.models[0].access).toEqual({ scope: "agent", mode: null });
    const log = await db.activityLog.findFirstOrThrow({ where: { tenantId: seed.tenantId, resourceId: agentId, action: "agent.update" } });
    expect(log.details).toEqual({});
  });
});
