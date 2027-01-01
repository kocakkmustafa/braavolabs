// KOD-10: naming the second model through the real company and workflow routes on a real PostgreSQL (owner and aicos_app), with
// SECOND_MODEL_READ on and off. No provider is called; the stored keys are synthetic.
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
const built = vi.hoisted(() => ({ plan: {} as object }));
vi.mock("../../services/ai-client", async original => ({ ...await original<object>(),
  chatCompletion: async () => ({ content: JSON.stringify(built.plan), inputTokens: 1, outputTokens: 1, provider: "ANTHROPIC", model: "claude-sonnet-5-5" }) }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const WRITER = "claude-sonnet-5-5", OTHER = "claude-haiku-5-5", READER = "gpt-oss-120b";

describe.skipIf(!hasTestDb)("who may read the results, chosen on a step or an agent", () => {
  const db = hasTestDb ? makeClient() : (undefined as never);
  const tenants: string[] = [];
  let server: Server, url: string, seed: Seed, admin: string, member: string, agentId: string;
  beforeAll(async () => {
    const { companyRouter } = await import("../../modules/company/router");
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/companies", companyRouter);
    app.use("/pipelines", pipelineRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  }, 120_000);
  afterAll(async () => { server?.close(); if (tenants.length) await dropTenants(db, tenants); await db?.$disconnect(); });
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(async () => {
    vi.stubEnv("SECOND_MODEL_READ", "true");
    vi.stubEnv("TEAM_MODEL_POLICIES", undefined);
    seed = await seedTenant(db, "readchoice");
    tenants.push(seed.tenantId);
    [admin, member] = [await user("ADMIN"), await user("MEMBER")];
    for (const [provider, model, isDefault] of [["ANTHROPIC", WRITER, true], ["CEREBRAS", READER, false]] as const) {
      await db.userAIConfig.create({ data: { tenantId: seed.tenantId, provider, model, isDefault, encryptedApiKey: "synthetic-not-a-key" } });
    }
    agentId = (await db.agent.create({ data: { companyId: seed.companyId, name: "writer", role: "writer", systemPrompt: "", model: WRITER } })).id;
  });
  const user = async (role: "ADMIN" | "MEMBER") => {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId: seed.tenantId, email: id + "@example.invalid", role } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, userId: id, companyId: seed.companyId, role: "MEMBER" } });
    return id;
  };
  const call = async (method: string, path: string, body?: unknown, actor = admin, tenantId = seed.tenantId) => {
    const res = await fetch(url + path, { method, ...(body ? { body: JSON.stringify(body) } : {}), headers: { "content-type": "application/json",
      authorization: `Bearer ${jwt.sign({ userId: actor, tenantId, role: actor === member ? "MEMBER" : "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" })}` } });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const step = (config?: object, more: object = {}) => ({ name: "write", agentRole: "writer", order: 0, ...(config ? { config } : {}), ...more });
  const saveSteps = (steps: object[], actor?: string) => call("PATCH", `/pipelines/${seed.pipelineId}`, { steps }, actor);
  const saveAgent = (data: object, actor?: string) => call("PATCH", `/companies/${seed.companyId}/agents/${agentId}`, data, actor);
  const storedAgent = async () => (await db.agent.findUniqueOrThrow({ where: { id: agentId } })).modelModeConfig;

  it("a step keeps its reader, and the workflow and the company say that one can be chosen", async () => {
    const saved = await saveSteps([step({ reviewModel: READER, reviewWait: true })]);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const shown = (await call("GET", `/pipelines/${seed.pipelineId}`)).body;
    expect(shown.steps[0].config).toEqual({ reviewModel: READER, reviewWait: true });
    expect(shown.secondRead).toBe(true);
    expect((await call("GET", `/companies/${seed.companyId}`)).body.secondRead).toBe(true);
    const { models } = (await call("GET", `/companies/${seed.companyId}/second-readers`)).body;
    expect(models).toContainEqual({ model: READER, provider: "CEREBRAS", priced: true });
    expect(models).toContainEqual({ model: WRITER, provider: "ANTHROPIC", priced: true });
  });

  it("switch off: no field, no list, the agent's setting is refused as before and a step is saved unchecked", async () => {
    vi.stubEnv("SECOND_MODEL_READ", "false");
    expect((await call("GET", `/pipelines/${seed.pipelineId}`)).body).not.toHaveProperty("secondRead");
    expect((await call("GET", `/companies/${seed.companyId}`)).body).not.toHaveProperty("secondRead");
    expect((await call("GET", `/companies/${seed.companyId}/second-readers`)).status).toBe(404);
    expect(await saveAgent({ modelModeConfig: { reviewModel: READER } })).toMatchObject({ status: 400, body: { error: expect.stringContaining("unknown field: reviewModel") } });
    expect((await saveSteps([step({ reviewModel: WRITER })])).status).toBe(200);
  });

  it.each([
    ["the agent's own model", { reviewModel: WRITER }, {}, "review_model_same"],
    ["the same model through a router", { reviewModel: `anthropic/${WRITER}` }, {}, "review_model_same"],
    ["a dated name of the same model", { reviewModel: `${WRITER}-20260901` }, {}, "review_model_same"],
    ["a model that no provider serves", { reviewModel: "mistral-large-latest" }, {}, "review_model_not_served"],
    ["something that is no model name", { reviewModel: "https://x.invalid/m" }, {}, "review_model_invalid"],
    ["a model for a step of a computer", { reviewModel: READER, executionHost: "computer" }, {}, "review_model_step"],
    ["a model for a step that people sign for", { reviewModel: READER, orderedApprovers: ["somebody"] }, {}, "review_model_step"],
  ])("a step cannot name %s", async (_what, config, more, code) => {
    const refused = await saveSteps([step(config, more)]);
    expect([refused.status, refused.body.code], JSON.stringify(refused.body)).toEqual([422, code]);
    expect((await call("GET", `/pipelines/${seed.pipelineId}`)).body.steps[0]?.config).toBeUndefined();
  });

  it("the cheap and the compared models write too, so none of them reads", async () => {
    expect((await saveAgent({ modelMode: "CASCADE", modelModeConfig: { cheapModel: OTHER } })).status).toBe(200);
    expect((await saveSteps([step({ reviewModel: OTHER })])).body.code).toBe("review_model_same");
    expect((await saveAgent({ modelModeConfig: { compareModels: [OTHER, WRITER], reviewModel: OTHER } })).body.code).toBe("review_model_same");
  });

  it("a new workflow is checked as well, and a manager's workflow has no reader", async () => {
    const make = (more: object) => call("POST", "/pipelines", { companyId: seed.companyId, name: "n", trigger: "MANUAL", steps: [step({ reviewModel: READER })], ...more });
    expect((await make({})).status).toBe(201);
    expect((await make({ steps: [step({ reviewModel: WRITER })] })).body.code).toBe("review_model_same");
    expect((await make({ pipelineType: "HIERARCHICAL", managerAgentId: agentId })).body.code).toBe("review_model_step");
  });

  it("a workflow that a model writes from a description is checked too", async () => {
    const make = (reviewModel: string) => {
      built.plan = { name: "n", trigger: "MANUAL", steps: [step({ reviewModel })] };
      return call("POST", "/pipelines/from-natural-language", { companyId: seed.companyId, description: "Write a report about the week" });
    };
    expect((await make(WRITER)).body.code).toBe("review_model_same");
    const made = await make(READER);
    expect(made.status, JSON.stringify(made.body)).toBe(201);
  });

  it("an earlier version of the steps is checked when it comes back", async () => {
    await saveSteps([step({ reviewModel: READER })]);
    await saveSteps([step({ topic: "x" })]);
    await db.userAIConfig.deleteMany({ where: { tenantId: seed.tenantId, provider: "CEREBRAS" } });
    expect((await call("POST", `/pipelines/${seed.pipelineId}/revisions/restore`, { index: 0 })).body.code).toBe("review_model_not_served");
  });

  it("a saved reader whose provider was removed does not block another edit", async () => {
    await saveSteps([step({ reviewModel: READER })]);
    await db.userAIConfig.deleteMany({ where: { tenantId: seed.tenantId, provider: "CEREBRAS" } });
    expect((await saveSteps([step({ reviewModel: READER, topic: "new" })])).status).toBe(200);
    expect((await saveSteps([step({ reviewModel: READER }, { agentRole: "other" })])).status).toBe(200);
  });

  describe("the workspace's first provider became the one of the reader", () => {
    const turn = async () => {
      await db.userAIConfig.updateMany({ where: { tenantId: seed.tenantId, provider: "ANTHROPIC" }, data: { isDefault: false } });
      await db.userAIConfig.updateMany({ where: { tenantId: seed.tenantId, provider: "CEREBRAS" }, data: { isDefault: true } });
    };
    it("an agent can still be renamed, restricted and saved with the same models; only a change of them is judged", async () => {
      expect((await saveAgent({ modelModeConfig: { reviewModel: READER } })).status).toBe(200);
      await turn();
      for (const edit of [{ name: "Another name" }, { autonomy: "SUPERVISED" }, { tools: [] }, { model: WRITER }, { modelModeConfig: { budgetUsdCap: 1 } }, { modelModeConfig: { reviewModel: READER, reviewWait: true } }]) {
        expect((await saveAgent(edit)).status, JSON.stringify(edit)).toBe(200);
      }
      expect(await storedAgent()).toEqual({ reviewModel: READER, reviewWait: true });
      expect((await saveAgent({ model: OTHER })).body.code).toBe("review_model_same");
      expect((await saveAgent({ modelModeConfig: { compareModels: [OTHER, WRITER] } })).body.code).toBe("review_model_same");
    });
    it("a step that already names it stays editable, a new one is judged", async () => {
      expect((await saveSteps([step({ reviewModel: READER })])).status).toBe(200);
      await turn();
      expect((await saveSteps([step({ reviewModel: READER, topic: "new" })])).status).toBe(200);
      expect((await saveSteps([step({ reviewModel: READER }), step({ reviewModel: READER }, { agentRole: "other", order: 1 })])).status).toBe(200);
      await db.agent.create({ data: { companyId: seed.companyId, name: "third", role: "third", systemPrompt: "", model: WRITER } });
      expect((await saveSteps([step({ reviewModel: READER }, { agentRole: "third" })])).body.code).toBe("review_model_same");
      expect((await saveSteps([step({ reviewModel: READER, executionHost: "computer" })])).body.code).toBe("review_model_step");
    });
  });

  it("the customer's own server beside a cloud provider: each model is offered by the one that has it", async () => {
    await db.userAIConfig.create({ data: { tenantId: seed.tenantId, provider: "CUSTOM", model: "house-model", isDefault: false, baseUrl: "https://own.example.com/v1", encryptedApiKey: "synthetic-not-a-key" } });
    const cloud = await db.userAIConfig.create({ data: { tenantId: seed.tenantId, provider: "MISTRAL", model: "mistral-small-latest", isDefault: false, encryptedApiKey: "synthetic-not-a-key" } });
    const { models } = (await call("GET", `/companies/${seed.companyId}/second-readers`)).body;
    expect(models).toContainEqual({ model: "mistral-large-4-0", provider: "MISTRAL", priced: true });
    expect(models).toContainEqual({ model: "house-model", provider: "CUSTOM", priced: true });
    await db.userAIConfig.delete({ where: { id: cloud.id } });
    expect((await saveSteps([step({ reviewModel: "mistral-large-4-0" })])).body.code).toBe("review_model_not_served");
    expect((await saveSteps([step({ reviewModel: "another-house-model" })])).status).toBe(200);
  });

  it("an agent keeps its reader through an edit of a client that does not know it, and loses it only when asked", async () => {
    expect((await saveAgent({ modelModeConfig: { reviewModel: READER, reviewWait: true } })).status).toBe(200);
    expect(await storedAgent()).toEqual({ reviewModel: READER, reviewWait: true });
    await saveAgent({ modelModeConfig: { budgetUsdCap: 2 } });
    expect(await storedAgent()).toEqual({ budgetUsdCap: 2, reviewModel: READER, reviewWait: true });
    await saveAgent({ modelModeConfig: null });
    expect(await storedAgent()).toEqual({ reviewModel: READER, reviewWait: true });
    await saveAgent({ modelModeConfig: { budgetUsdCap: 2 } });
    await saveAgent({ systemPrompt: "new words" });
    expect(await storedAgent()).toMatchObject({ reviewModel: READER });
    await saveAgent({ modelModeConfig: { budgetUsdCap: 2, reviewModel: null } });
    expect(await storedAgent()).toEqual({ budgetUsdCap: 2 });
    await saveAgent({ modelModeConfig: null });
    expect(await storedAgent()).toBeNull();
    for (const bad of [{ reviewWait: true }, { reviewModel: READER, reviewWait: "yes" }, { reviewModel: 5 }]) expect((await saveAgent({ modelModeConfig: bad })).status).toBe(400);
  });

  it("an agent does not move to the model that reads its results", async () => {
    await saveAgent({ modelModeConfig: { reviewModel: OTHER } });
    expect((await saveAgent({ model: OTHER })).body.code).toBe("review_model_same");
    expect((await call("POST", `/companies/${seed.companyId}/agents`, { name: "n", role: "r", modelModeConfig: { reviewModel: "mistral-large-latest" } })).body.code).toBe("review_model_not_served");
  });

  it("the model an incompatible setting falls back to is the one that writes", async () => {
    await db.agent.update({ where: { id: agentId }, data: { model: "gpt-5.5" } });
    expect((await saveSteps([step({ reviewModel: WRITER })])).body.code).toBe("review_model_same");
  });

  describe("AGENT_MODEL_AUTHORITY on", () => {
    beforeEach(() => vi.stubEnv("AGENT_MODEL_AUTHORITY", "true"));
    it("a new reader needs an administrator, on a step and on an agent; what is saved stays editable", async () => {
      expect(await saveSteps([step({ reviewModel: READER })], member)).toMatchObject({ status: 403, body: { code: "MODEL_CHANGE_FORBIDDEN" } });
      expect(await saveAgent({ modelModeConfig: { reviewModel: READER } }, member)).toMatchObject({ status: 403 });
      expect((await saveSteps([step({ reviewModel: READER })])).status).toBe(200);
      expect((await saveAgent({ modelModeConfig: { reviewModel: READER } })).status).toBe(200);
      expect((await saveSteps([step({ reviewModel: READER, topic: "t" })], member)).status).toBe(200);
      expect((await saveAgent({ systemPrompt: "p" }, member)).status).toBe(200);
    });
    it("the team's rules hold for the reader, in the choice and in the list", async () => {
      vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ tenantId: seed.tenantId, companyId: seed.companyId, allowed: [{ provider: "ANTHROPIC", model: WRITER }, { provider: "ANTHROPIC", model: OTHER }] }]));
      expect((await saveSteps([step({ reviewModel: READER })])).body.code).toBe("review_model_not_allowed");
      expect((await call("GET", `/companies/${seed.companyId}/second-readers`)).body.models.map((m: { model: string }) => m.model).sort()).toEqual([OTHER, WRITER]);
    });
  });

  it("nobody reads the list of another tenant's company", async () => {
    const other = await seedTenant(db, "readother");
    tenants.push(other.tenantId);
    expect((await call("GET", `/companies/${other.companyId}/second-readers`)).status).toBe(404);
  });
});
