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
    expect((await options()).body.options).toContainEqual({ model: A, refusal: "budget" });

    expect((await call("PATCH", `/companies/${seed.companyId}/budget`, admin, { monthlyBudgetUsd: 25, expectedMonthlyBudgetUsd: 10 })).status).toBe(200);
    expect((await options()).body.options).toContainEqual({ model: A, refusal: null });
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
    expect(body).toMatchObject({ provider: "OLLAMA", source: "local", options: [{ model: "gemma3:4b", refusal: null }] });
    expect(body.agents).toEqual([{ id: agentId, name: "writer", model: OLD, runsOn: "gemma3:4b" }]);
    expect((await setModel(admin, "gemma3:4b")).status).toBe(200);
  });

  it("the team policy bounds the choice, and an unreadable policy allows nothing", async () => {
    const rule = { tenantId: seed.tenantId, companyId: seed.companyId, allowed: [{ provider: "ANTHROPIC", model: A }] };
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([rule]));
    expect(await setModel(admin, B)).toMatchObject({ status: 422, body: { details: { reason: "policy" } } });
    expect((await options()).body.options).toEqual(expect.arrayContaining([{ model: A, refusal: null }, { model: B, refusal: "policy" }]));
    expect((await setModel(admin, A)).status).toBe(200);
    vi.stubEnv("TEAM_MODEL_POLICIES", "not json");
    expect(await setModel(admin, B)).toMatchObject({ status: 422, body: { details: { reason: "policy" } } });
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ ...rule, companyId: "another" }]));
    expect(await setModel(admin, B)).toMatchObject({ status: 422, body: { details: { reason: "policy" } } });
  });

  it("with the spend cap on, a model without a known price cannot be chosen", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    expect(await setModel(admin, "claude-unpriced-model")).toMatchObject({ status: 422, body: { details: { reason: "no-price" } } });
    vi.stubEnv("PROVIDER_SPEND_CAP", undefined);
    expect((await setModel(admin, "claude-unpriced-model")).status).toBe(200);
  });

  it("the side doors are the same door: model mode, edit in words, new agent, rollback and test winner", async () => {
    const mode = { modelMode: "CASCADE", modelModeConfig: { cheapModel: A } };
    expect((await call("PATCH", agentPath(), member, mode)).status).toBe(403);
    expect((await call("PATCH", agentPath(), admin, { modelModeConfig: { compareModels: [A, "gpt-4o"] } })).status).toBe(422);
    expect((await call("POST", `/companies/${seed.companyId}/agents`, member, { name: "n", role: "r", ...mode })).status).toBe(403);
    expect((await call("POST", `/companies/${seed.companyId}/agents`, member, { name: "n", role: "r" })).status).toBe(201);

    // The administrator moves on to A; version 1 holds the old model.
    expect((await setModel(admin, A)).status).toBe(200);
    expect((await call("POST", `/agents/${agentId}/rollback`, member, { targetVersion: 1 })).status).toBe(403);
    expect(await stored()).toBe(A);
    expect((await call("POST", `/agents/${agentId}/rollback`, admin, { targetVersion: 1 })).status).toBe(200);
    expect(await stored()).toBe(OLD);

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
