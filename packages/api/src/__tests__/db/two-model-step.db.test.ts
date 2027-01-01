/**
 * A pipeline step that asks a second model (CASCADE, COMPARE) under PROVIDER_SPEND_CAP: every model is reserved and settled as a turn of
 * its own, no turn is sent twice, and an answer that is paid for stays with the step when a later model does not answer. Real
 * PostgreSQL, runner, executor, agent loop, provider client and ledger; stand-ins: the socket of the providers, the queue and the push.
 * Runs as the schema owner and as aicos_app.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
type Body = { model: string; messages: { role: string; content: string }[] };
type Reply = { text?: string; tool?: string; status?: number; tokens?: number };
const wire = vi.hoisted(() => ({ asked: [] as { model: string; messages: { role: string; content: string }[] }[],
  answer: undefined as undefined | ((body: never, nth: number) => object | undefined | Promise<object | undefined>) }));
const h = vi.hoisted(() => ({ processor: null as null | ((job: unknown, lock?: string) => Promise<void>) }));
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(),
  safeExternalFetch: async (_url: string, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as Body;
    wire.asked.push(body);
    const { text = LOW, tool, status = 200, tokens = 1000 } = (await wire.answer?.(body as never, wire.asked.length) ?? {}) as Reply;
    if (status !== 200) return new Response("synthetic failure", { status });
    return new Response(JSON.stringify({ model: body.model, usage: { prompt_tokens: 1000, completion_tokens: tokens },
      choices: [{ message: tool ? { content: "", tool_calls: [{ id: "c1", type: "function", function: { name: tool, arguments: "{}" } }] } : { content: text },
        finish_reason: tool ? "tool_calls" : "stop" }] }), { status: 200, headers: { "content-type": "application/json" } });
  },
}));
vi.mock("../../lib/queue", () => ({
  runQueue: { add: vi.fn() }, scheduleQueue: { add: vi.fn() },
  createWorker: (_q: string, p: (job: unknown) => Promise<void>) => { h.processor = p; return { close: async () => undefined }; },
  closeWorkers: async () => undefined,
}));
vi.mock("../../services/push", () => ({ notifyUser: vi.fn(), notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

const LONG = 60_000;
const LOW = "I cannot answer that, insufficient information.";
const GOOD = `## Reasoning\nThe numbers were added up.\n\n## Result\n${"The answer is complete and covers every part. ".repeat(8)}`;
const CHEAP = "deepseek-flash", STRONG = "deepseek-v4-pro";
/** Compatible with the provider, in no price list. */
const UNLISTED = "deepseek-v4-pro-trial";
const TOOL = "two_model_note";
const CASCADE = { model: STRONG, modelMode: "CASCADE", modelModeConfig: { cheapModel: CHEAP } };
const kept = (model: string, failed?: true) => ({ stoppedAnswer: { text: LOW, provider: "DEEPSEEK", model, ...(failed ? { failed } : {}) } });

describe.skipIf(!hasTestDb)("a step that asks a second model, spend limits on (real PostgreSQL)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let agentId: string;
  beforeAll(async () => {
    db = makeClient();
    seed = await seedTenant(db, "twomodel");
    const { tenantId, companyId } = seed;
    ({ id: agentId } = await db.agent.create({ data: { companyId, name: "Writer", role: "writer", systemPrompt: "s", tools: [], autonomy: "AUTONOMOUS" } }));
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [{ name: "write", agentRole: "writer", order: 0 }] } });
    const { encryptForTenant } = await import("../../lib/encryption");
    await db.userAIConfig.create({ data: { tenantId, provider: "DEEPSEEK", model: CHEAP, isDefault: true, encryptedApiKey: encryptForTenant(randomUUID(), tenantId) } });
    const { registerTool } = await import("../../modules/agent/registry");
    registerTool({ name: TOOL, description: "Take a note (test)", inputSchema: { type: "object", properties: {} }, handler: async () => ({ ok: true }), meta: { requiresApproval: false } });
    (await import("../../modules/pipeline/runner")).initPipelineRunner();
  }, LONG);
  afterAll(async () => { await dropTenants(db, [seed.tenantId]); await db.$disconnect(); });
  beforeEach(async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    wire.asked = [];
    wire.answer = undefined;
    (await import("../../services/provider-chain")).resetProviderCircuits();
    await limit(null);
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  const limit = (usd: number | null) => db.company.update({ where: { id: seed.companyId }, data: { config: usd === null ? {} : { monthlyBudgetUsd: usd } } });
  const begin = async (agent: object, budgetUsd: number | null = 50) => {
    await db.agent.update({ where: { id: agentId }, data: { tools: [], ...agent } });
    const runId = await seedRun(db, seed, "RUNNING");
    await db.run.update({ where: { id: runId }, data: { input: { task: "t" }, budgetUsd } });
    return runId;
  };
  const pass = async (runId: string, id = `j-${randomUUID()}`) => {
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    await runWithoutTenant("worker:pipeline-runs", () => h.processor!({ id, data: { runId, tenantId: seed.tenantId }, attemptsMade: 0, attemptsStarted: 1,
      stalledCounter: 0, updateData: async () => undefined, moveToDelayed: async () => undefined }, "lock")).catch((e: Error) => { if (e.name !== "DelayedError") throw e; });
  };
  const look = async (runId: string) => {
    const run = await db.run.findUniqueOrThrow({ where: { id: runId }, include: { steps: { orderBy: { createdAt: "asc" } } } });
    const holds = await db.spendHold.findMany({ where: { tenantId: seed.tenantId, runId }, orderBy: { createdAt: "asc" } });
    return { run, step: run.steps[0]!, holds, held: holds.map(r => [r.model, r.state]), paid: holds.reduce((sum, r) => sum + Number(r.actual ?? 0), 0) / 1e6 };
  };
  const done = async (agent: object, budgetUsd?: number | null) => { const runId = await begin(agent, budgetUsd); await pass(runId); return look(runId); };
  const asked = () => wire.asked.map(b => b.model);
  const second = (reply: Reply) => { wire.answer = (_body, nth) => nth > 1 ? reply : undefined; };

  it("both models have a list price: each is held and settled once, and the step ends with the second answer", async () => {
    second({ text: GOOD });
    const { run, step, held, holds, paid } = await done(CASCADE);
    expect(asked()).toEqual([CHEAP, STRONG]);
    expect(held).toEqual([[CHEAP, "settled"], [STRONG, "settled"]]);
    expect(new Set(holds.map(r => r.callId)).size).toBe(2);
    expect(run.status, String(step.error)).toBe("COMPLETED");
    expect(step).toMatchObject({ status: "COMPLETED", modelMode: "CASCADE", output: { content: GOOD, model: STRONG }, modeDetail: { escalated: true } });
    expect(Number(step.costUsd)).toBeCloseTo(paid, 6);
    expect(Number(run.costUsd)).toBeCloseTo(paid, 6);
    // The second model starts from the prompt of the step, as without the limits.
    expect(wire.asked[1]!.messages).toEqual(wire.asked[0]!.messages);
  }, LONG);

  it("with the limits off both models are asked as before, and nothing is held", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    second({ text: GOOD });
    const { step, held } = await done(CASCADE);
    expect([asked(), held, step.status, (step.output as { content: string }).content]).toEqual([[CHEAP, STRONG], [], "COMPLETED", GOOD]);
  }, LONG);

  it.each([
    ["the first", { ...CASCADE, modelModeConfig: { cheapModel: UNLISTED } }, [UNLISTED, STRONG], [[STRONG, "settled"]]],
    ["the second", { ...CASCADE, model: UNLISTED }, [CHEAP, UNLISTED], [[CHEAP, "settled"]]],
  ] as const)("%s model has no list price and no budget is set: both are asked, the other one is held", async (_which, agent, models, expected) => {
    second({ text: GOOD });
    const { step, held } = await done(agent, null);
    expect([asked(), held, step.status]).toEqual([models, expected, "COMPLETED"]);
  }, LONG);

  it("the loop limits count both models as turns of one step", async () => {
    for (const [name, value] of [["RUN_LOOP_BUDGET", "true"], ["RUN_MAX_TURNS", "2"], ["RUN_MAX_AGENT_MESSAGES", "9"]] as const) vi.stubEnv(name, value);
    second({ text: GOOD });
    expect(await done(CASCADE)).toMatchObject({ step: { status: "COMPLETED" }, held: [[CHEAP, "settled"], [STRONG, "settled"]] });
    wire.asked = [];
    vi.stubEnv("RUN_MAX_TURNS", "1");
    const over = await done(CASCADE);
    expect([asked(), over.held, over.step.status]).toEqual([[CHEAP], [[CHEAP, "settled"]], "FAILED"]);
    expect(over.step.output).toEqual(kept(CHEAP));
  }, LONG);

  it("a second model with tools goes on with turns of its own", async () => {
    wire.answer = (_body, nth) => nth === 2 ? { tool: TOOL } : nth === 3 ? { text: GOOD } : undefined;
    const { step, held } = await done({ ...CASCADE, tools: [TOOL] });
    expect([asked(), step.status]).toEqual([[CHEAP, STRONG, STRONG], "COMPLETED"]);
    expect(held).toEqual([[CHEAP, "settled"], [STRONG, "settled"], [STRONG, "settled"]]);
  }, LONG);

  describe("the second model does not answer", () => {
    it("its provider fails: the first answer stays with the failed step, its cost is counted once, and the same job sends nothing again", async () => {
      second({ status: 500 });
      const runId = await begin(CASCADE);
      await pass(runId, "same");
      const { run, step, held, paid } = await look(runId);
      expect([asked(), run.status, step.status]).toEqual([[CHEAP, STRONG], "FAILED", "FAILED"]);
      expect(step.output).toEqual(kept(CHEAP, true));
      expect(held).toEqual([[CHEAP, "settled"], [STRONG, "open"]]);
      expect(Number(step.costUsd)).toBeCloseTo(paid, 6);
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING", error: null, completedAt: null } });
      await pass(runId, "same");
      const again = await look(runId);
      expect(asked()).toEqual([CHEAP, STRONG]);
      expect(again.run.steps).toHaveLength(1);
      expect([again.held, again.step.output, again.step.costUsd]).toEqual([held, step.output, step.costUsd]);
    }, LONG);

    it.each([
      ["the monthly limit of the company is full", () => limit(0.01), {}, /: company$/],
      ["it has no list price and a budget was set meanwhile", () => limit(40), { model: UNLISTED }, /: price-unknown$/],
    ] as const)("%s: it is not sent, and the first answer stays with the failed step", async (_why, meanwhile, agent, reason) => {
      wire.answer = async () => { await meanwhile(); return undefined; };
      const { run, step, held, paid } = await done({ ...CASCADE, ...agent }, null);
      expect([asked(), held, run.status, step.status]).toEqual([[CHEAP], [[CHEAP, "settled"]], "FAILED", "FAILED"]);
      expect(step.error).toMatch(reason);
      expect(step.output).toEqual(kept(CHEAP));
      expect(Number(step.costUsd)).toBeCloseTo(paid, 6);
    }, LONG);

    it("the agent's own cap does not cover it: not sent, and the first answer stays", async () => {
      const { step, held } = await done({ ...CASCADE, modelModeConfig: { cheapModel: CHEAP, budgetUsdCap: 0.012 } }, null);
      expect([asked(), held, step.status]).toEqual([[CHEAP], [[CHEAP, "settled"]], "FAILED"]);
      expect(step.error).not.toContain("limit of");
      expect(step.output).toEqual(kept(CHEAP));
    }, LONG);

    it("the limit of the run does not cover it: the step says how much is needed and keeps the first answer", async () => {
      // Enough for the first model, and more than the share below which a second one is not tried at all.
      const { step, held } = await done(CASCADE, 0.012);
      expect([asked(), held, step.status]).toEqual([[CHEAP], [[CHEAP, "settled"]], "FAILED"]);
      const left = 0.012 - Number(step.costUsd);
      expect(step.error).toMatch(new RegExp(`limit of 0\\.012 USD is too small.* and ${String(left.toFixed(6)).replace(/0+$/, "").replace(".", "\\.")} USD is left for it`));
      expect(step.output).toEqual(kept(CHEAP));
    }, LONG);
  });

  it("paused between the models with the tool guard on: the step is taken up again on its own row and no turn is sent twice", async () => {
    vi.stubEnv("RUN_TOOL_LOOP", "true");
    let runId = "";
    wire.answer = async (_body, nth) => {
      if (nth === 1) await db.run.update({ where: { id: runId }, data: { status: "PAUSED" } });
      return nth > 1 ? { text: GOOD } : undefined;
    };
    runId = await begin(CASCADE);
    await pass(runId);
    expect(await look(runId)).toMatchObject({ run: { status: "PAUSED" }, step: { status: "PENDING", transcript: { turn: 1 } }, held: [[CHEAP, "settled"]] });
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    await pass(runId);
    const { run, step, holds } = await look(runId);
    expect([run.status, step.status, run.steps.length], String(step.error)).toEqual(["COMPLETED", "COMPLETED", 1]);
    expect(holds.every(r => r.state === "settled")).toBe(true);
    expect(holds).toHaveLength(wire.asked.length);
  }, LONG);

  it("a step that was taken up again asks the second model too", async () => {
    vi.stubEnv("RUN_TOOL_LOOP", "true");
    let runId = "";
    wire.answer = async (_body, nth) => {
      if (nth === 1) { await db.run.update({ where: { id: runId }, data: { status: "PAUSED" } }); return { tool: TOOL }; }
      return nth === 3 ? { text: GOOD } : undefined;
    };
    runId = await begin({ ...CASCADE, tools: [TOOL] });
    await pass(runId);
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    await pass(runId);
    const { step, held } = await look(runId);
    expect([asked(), step.status], String(step.error)).toEqual([[CHEAP, CHEAP, STRONG], "COMPLETED"]);
    expect(held).toEqual([[CHEAP, "settled"], [CHEAP, "settled"], [STRONG, "settled"]]);
  }, LONG);

  describe("several models are compared", () => {
    const COMPARE = { model: STRONG, modelMode: "COMPARE", modelModeConfig: { compareModels: [CHEAP, UNLISTED, STRONG] } };
    it("each one with a list price is held once, the one without is asked too", async () => {
      wire.answer = (_body, nth) => nth === 3 ? { text: GOOD } : undefined;
      const { step, held, paid } = await done(COMPARE, null);
      expect([asked(), step.status], String(step.error)).toEqual([[CHEAP, UNLISTED, STRONG], "COMPLETED"]);
      expect(held).toEqual([[CHEAP, "settled"], [STRONG, "settled"]]);
      expect(step.output).toMatchObject({ content: GOOD, model: STRONG });
      expect(Number(step.costUsd)).toBeGreaterThanOrEqual(paid);
    }, LONG);
    it.each([["on", "true"], ["off", "false"]])("a later one fails, spend limits %s: the best answer so far stays with the failed step", async (_what, cap) => {
      vi.stubEnv("PROVIDER_SPEND_CAP", cap);
      second({ status: 500 });
      const { step } = await done({ ...COMPARE, modelModeConfig: { compareModels: [CHEAP, STRONG] } });
      expect([asked(), step.status, step.output]).toEqual([[CHEAP, STRONG], "FAILED", kept(CHEAP, true)]);
    }, LONG);
  });
});
