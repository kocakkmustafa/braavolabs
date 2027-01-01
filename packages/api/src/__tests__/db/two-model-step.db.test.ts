/**
 * A pipeline step that asks a second model (CASCADE, COMPARE) under PROVIDER_SPEND_CAP: every model is reserved and settled as a turn of
 * its own, no turn is sent twice, and an answer that is paid for stays with the step when a later model does not answer. Real
 * PostgreSQL, runner, executor, agent loop, provider client and ledger; stand-ins: the socket of the providers, the queue and the push.
 * Runs as the schema owner and as aicos_app.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, decider, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

import { refusalReason } from "../../modules/spend-cap/refusal-reason";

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
const TOOL = "two_model_note", ASKS = "two_model_send";
const CASCADE = { model: STRONG, modelMode: "CASCADE", modelModeConfig: { cheapModel: CHEAP } };
const kept = (model: string, failed?: true) => ({ stoppedAnswer: { text: LOW, provider: "DEEPSEEK", model, ...(failed ? { failed } : {}) } });

describe.skipIf(!hasTestDb)("a step that asks a second model, spend limits on (real PostgreSQL)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let agentId: string;
  let sent = 0;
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
    registerTool({ name: ASKS, description: "Send it (test)", inputSchema: { type: "object", properties: {} }, handler: async () => { sent++; return { ok: true }; },
      meta: { requiresApproval: true, riskLevel: "high", moneyTouching: true } });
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

  describe("the run is paused, and goes on later", () => {
    /** Pauses the run while the nth call of it is under way; `reply` is what that call and the others answer. */
    const pausedAt = async (nths: number[], agent: object, reply: (nth: number) => Reply | undefined, budgetUsd?: number | null) => {
      const runId = await begin(agent, budgetUsd);
      wire.answer = async (_body, nth) => {
        if (nths.includes(nth)) await db.run.update({ where: { id: runId }, data: { status: "PAUSED" } });
        return reply(nth);
      };
      await pass(runId);
      return runId;
    };
    const goOn = async (runId: string) => { await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } }); await pass(runId); return look(runId); };
    const capAt = (budgetUsdCap: number, config: object = { cheapModel: CHEAP }) => db.agent.update({ where: { id: agentId }, data: { modelModeConfig: { ...config, budgetUsdCap } } });
    const after = (nth: number) => (n: number): Reply | undefined => n > nth ? { text: GOOD } : undefined;

    it.each([["on", "true", "on", "true"], ["on", "true", "off", ""], ["off", "false", "on", "true"], ["off", "false", "off", ""]])(
      "between the models, spend limits %s (%s), tool guard %s (%s): the first answer is kept and only the second model is asked", async (_a, cap, _b, guard) => {
        vi.stubEnv("PROVIDER_SPEND_CAP", cap);
        vi.stubEnv("RUN_TOOL_LOOP", guard);
        const expected = (...models: string[]) => cap === "true" ? models.map(m => [m, "settled"]) : [];
        const runId = await pausedAt([1], CASCADE, after(1));
        const waiting = await look(runId);
        expect([waiting.run.status, waiting.step.status, waiting.held, asked()]).toEqual(["PAUSED", "PENDING", expected(CHEAP), [CHEAP]]);
        const { run, step, held, paid } = await goOn(runId);
        expect(asked()).toEqual([CHEAP, STRONG]);
        expect([run.status, step.status, run.steps.length], String(step.error)).toEqual(["COMPLETED", "COMPLETED", 1]);
        expect(held).toEqual(expected(CHEAP, STRONG));
        // The second model starts from the prompt of the step, as it does without a pause.
        expect(wire.asked[1]!.messages).toEqual(wire.asked[0]!.messages);
        expect(step).toMatchObject({ modelMode: "CASCADE", output: { content: GOOD, model: STRONG }, transcript: null, promptTokens: 2000, completionTokens: 2000,
          modeDetail: { escalated: true, attempts: [{ role: "cheap", actualModel: CHEAP }, { role: "strong", actualModel: STRONG }] } });
        const { cheapCostUsd, strongCostUsd } = step.modeDetail as { cheapCostUsd: number; strongCostUsd: number };
        expect(cheapCostUsd).toBeGreaterThan(0);
        expect(Number(step.costUsd)).toBeCloseTo(cheapCostUsd + strongCostUsd, 6);
        expect(Number(run.costUsd)).toBeCloseTo(Number(step.costUsd), 6);
        if (cap === "true") expect(Number(step.costUsd)).toBeCloseTo(paid, 6);
      }, LONG);

    it("twice before the second model was asked: the first one is still asked once", async () => {
      const runId = await pausedAt([1], CASCADE, after(1));
      const { runWithoutTenant } = await import("../../lib/tenant-context");
      const mode = await import("../../modules/pipeline/model-mode-runner");
      const real = mode.runStepWithModelMode;
      const again = vi.spyOn(mode, "runStepWithModelMode").mockImplementationOnce(async (o) => {
        await runWithoutTenant("test", () => db.run.update({ where: { id: runId }, data: { status: "PAUSED" } }));
        return real(o);
      });
      try { expect((await goOn(runId)).step.status).toBe("PENDING"); } finally { again.mockRestore(); }
      const { step, held } = await goOn(runId);
      expect([asked(), step.status], String(step.error)).toEqual([[CHEAP, STRONG], "COMPLETED"]);
      expect(held).toEqual([[CHEAP, "settled"], [STRONG, "settled"]]);
    }, LONG);

    it.each([["on", "true"], ["off", "false"]])("while the second model works with a tool, spend limits %s: it goes on, and the first model is not asked again", async (_a, cap) => {
      vi.stubEnv("PROVIDER_SPEND_CAP", cap);
      const runId = await pausedAt([2], { ...CASCADE, tools: [TOOL] }, nth => nth === 2 ? { tool: TOOL } : nth > 2 ? { text: GOOD } : undefined);
      const { run, step } = await goOn(runId);
      expect([asked(), step.status, run.steps.length], String(step.error)).toEqual([[CHEAP, STRONG, STRONG], "COMPLETED", 1]);
      expect(wire.asked[2]!.messages.map(m => m.role).slice(0, wire.asked[1]!.messages.length + 2)).toEqual([...wire.asked[1]!.messages.map(m => m.role), "assistant", "tool"]);
      expect(wire.asked[2]!.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("The run was interrupted between two turns") });
      const detail = step.modeDetail as { cheapCostUsd: number; strongCostUsd: number };
      expect(Number(step.costUsd)).toBeCloseTo(detail.cheapCostUsd + detail.strongCostUsd, 6);
    }, LONG);

    it.each([["on", "true"], ["off", "false"]])("the second model asks a person, spend limits %s: after the yes it goes on, and the first model is not asked again", async (_a, cap) => {
      vi.stubEnv("PROVIDER_SPEND_CAP", cap);
      vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
      sent = 0;
      const runId = await begin({ ...CASCADE, tools: [ASKS] });
      wire.answer = (_body, nth) => nth === 2 ? { tool: ASKS } : nth > 2 ? { text: GOOD } : undefined;
      await pass(runId);
      const waiting = await look(runId);
      expect([asked(), waiting.run.status, waiting.step.status, sent]).toEqual([[CHEAP, STRONG], "WAITING_APPROVAL", "PENDING", 0]);
      await db.approval.updateMany({ where: { runId, status: "PENDING" }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
      const { run, step } = await goOn(runId);
      expect([asked(), sent, step.status, run.steps.length], String(step.error)).toEqual([[CHEAP, STRONG, STRONG], 1, "COMPLETED", 1]);
      expect(step.modeDetail).toMatchObject({ escalated: true, attempts: [{ actualModel: CHEAP }, { actualModel: STRONG }] });
    }, LONG);

    it.each([["on", "true"], ["off", "false"]])("the second model asked a person and the agent's own cap is used up by then, spend limits %s: the record names it, and the step says that its work stays done", async (_a, cap) => {
      vi.stubEnv("PROVIDER_SPEND_CAP", cap);
      vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
      sent = 0;
      const runId = await begin({ ...CASCADE, tools: [ASKS] }, null);
      wire.answer = (_body, nth) => nth === 2 ? { tool: ASKS } : undefined;
      await pass(runId);
      await db.approval.updateMany({ where: { runId, status: "PENDING" }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
      await capAt(Number((await look(runId)).step.costUsd));
      const { step } = await goOn(runId);
      expect([asked(), sent, step.status, (step.output as { content: string }).content], String(step.error)).toEqual([[CHEAP, STRONG], 1, "COMPLETED", LOW]);
      const detail = step.modeDetail as { cheapCostUsd: number; strongCostUsd: number };
      expect(detail).toMatchObject({ escalated: true, escalation: "skipped_budget_cap", attempts: [{ role: "cheap", model: CHEAP }, { role: "strong", model: STRONG }] });
      expect(detail.strongCostUsd).toBeGreaterThan(0);
      expect(detail.cheapCostUsd + detail.strongCostUsd).toBeCloseTo(Number(step.costUsd), 6);
      expect(step.reasoning).toContain("What that model already did stays done.");
    }, LONG);

    it.each([["on", "true", 50], ["off", "false", 50], ["on", "true", null], ["off", "false", null]] as const)(
      "the compared models were all exchanged and the agent's own cap is used up by then, spend limits %s (%s), run limit %s: the step stops at the limit and says so", async (_a, cap, budget) => {
        vi.stubEnv("PROVIDER_SPEND_CAP", cap);
        const runId = await pausedAt([1], { model: STRONG, modelMode: "COMPARE", modelModeConfig: { compareModels: [CHEAP, STRONG] } }, () => undefined, budget);
        await capAt(0.00001, { compareModels: ["deepseek-v4-flash", UNLISTED] });
        const { run, step } = await goOn(runId);
        expect([asked(), run.status, step.status]).toEqual([[CHEAP], "FAILED", "FAILED"]);
        expect(step.error).toBe("The spending limit of this step is used up. The next model was not asked.");
        expect(step.output).toEqual(kept(CHEAP));
        expect(Number(step.costUsd)).toBeGreaterThan(0);
      }, LONG);

    /** Every model that was paid, with what it cost; together it is the cost of the step. */
    const record = (step: { modeDetail: unknown; costUsd: unknown }) => {
      const d = step.modeDetail as Record<"attempts" | "candidates" | "otherModels", { model: string | null; costUsd: number; skipped?: string }[] | undefined>;
      const rows = [...d.attempts ?? [], ...d.candidates ?? [], ...d.otherModels ?? []].filter(r => !r.skipped);
      expect(rows.reduce((sum, r) => sum + r.costUsd, 0), JSON.stringify(rows)).toBeCloseTo(Number(step.costUsd), 6);
      return rows.map(r => r.model);
    };
    const NEWER = "deepseek-chat", BOTH = { cheapModel: CHEAP, compareModels: [CHEAP, STRONG] };
    const change = (data: object) => db.agent.update({ where: { id: agentId }, data });
    describe.each([["on", "true"], ["off", "false"]])("the agent is changed during the pause, spend limits %s: the record names every model that was paid", (_a, cap) => {
      beforeEach(() => { vi.stubEnv("PROVIDER_SPEND_CAP", cap); });
      it.each([
        ["one compared model is exchanged", "COMPARE", { modelModeConfig: { compareModels: [NEWER, STRONG] } }, [NEWER, STRONG, CHEAP]],
        ["the list is shorter by the one that answered", "COMPARE", { modelModeConfig: { compareModels: [STRONG, NEWER] } }, [STRONG, NEWER, CHEAP]],
        ["from a comparison to a cascade", "COMPARE", { modelMode: "CASCADE", modelModeConfig: { ...BOTH, cheapModel: NEWER } }, [NEWER, STRONG, CHEAP]],
        ["from a cascade to a comparison", "CASCADE", { modelMode: "COMPARE", modelModeConfig: { compareModels: [NEWER, STRONG] } }, [NEWER, STRONG, CHEAP]],
        ["from a comparison to one model", "COMPARE", { modelMode: "DIRECT" }, [STRONG, CHEAP]],
        ["from a cascade to one model", "CASCADE", { modelMode: "DIRECT" }, [STRONG, CHEAP]],
        ["the same model in another mode", "COMPARE", { modelMode: "CASCADE" }, [CHEAP, STRONG]],
      ] as const)("%s", async (_what, modelMode, data, names) => {
        const runId = await pausedAt([1], { model: STRONG, modelMode, modelModeConfig: BOTH }, () => undefined);
        await change(data);
        const { step } = await goOn(runId);
        expect(step.status, String(step.error)).toBe("COMPLETED");
        expect(record(step)).toEqual(names);
      }, LONG);

      it("in every leg of several pauses, in the middle of a model's work too", async () => {
        // One model with a tool, then a cascade whose first model works with the tool, then another further model.
        const runId = await pausedAt([1, 2, 3, 4], { model: STRONG, modelMode: "DIRECT", modelModeConfig: BOTH, tools: [TOOL] },
          nth => nth === 3 ? undefined : nth === 5 ? { text: GOOD } : { tool: TOOL });
        await change({ modelMode: "CASCADE" });
        await goOn(runId);
        await change({ modelModeConfig: { cheapModel: NEWER } });
        await goOn(runId);
        await goOn(runId);
        await change({ model: NEWER });
        const { step, run } = await goOn(runId);
        expect([asked(), step.status], String(step.error)).toEqual([[STRONG, CHEAP, NEWER, STRONG, NEWER], "COMPLETED"]);
        expect(new Set(record(step))).toEqual(new Set([STRONG, CHEAP, NEWER]));
        expect(Number(run.costUsd)).toBeCloseTo(Number(step.costUsd), 6);
      }, LONG);

      it("a pause again before the next model is asked: the answer that was paid stays with the step", async () => {
        const runId = await pausedAt([1, 2], { model: STRONG, modelMode: "COMPARE", modelModeConfig: BOTH, tools: [] }, () => undefined);
        await change({ modelMode: "CASCADE", modelModeConfig: { cheapModel: NEWER } });
        await goOn(runId);
        await change({ modelMode: "DIRECT" });
        const { step, run } = await goOn(runId);
        expect([asked(), step.status, run.steps.length], String(step.error)).toEqual([[CHEAP, NEWER, STRONG], "COMPLETED", 1]);
        expect(record(step)).toEqual([STRONG, CHEAP, NEWER]);
      }, LONG);
    });

    it("an answer without a list price stays accounted for when the mode is changed and the run is paused again", async () => {
      const runId = await pausedAt([1, 2], { model: STRONG, modelMode: "COMPARE", modelModeConfig: { compareModels: [UNLISTED, STRONG] }, tools: [] },
        nth => nth === 2 ? { tool: TOOL } : undefined, null);
      await change({ modelMode: "DIRECT", tools: [TOOL] });
      await goOn(runId);
      const { step } = await goOn(runId);
      expect([asked(), step.status], String(step.error)).toEqual([[UNLISTED, STRONG, STRONG], "COMPLETED"]);
      expect(record(step)).toEqual([STRONG, UNLISTED]);
    }, LONG);

    it.each([["on", "true"], ["off", "false"]])("the first model's approved action was sent and the agent's own cap is used up by then, spend limits %s: the step says both", async (_a, cap) => {
      vi.stubEnv("PROVIDER_SPEND_CAP", cap);
      vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
      sent = 0;
      const runId = await begin({ ...CASCADE, tools: [ASKS] }, null);
      wire.answer = (_body, nth) => nth === 1 ? { tool: ASKS } : undefined;
      await pass(runId);
      await db.approval.updateMany({ where: { runId, status: "PENDING" }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
      await capAt(Number((await look(runId)).step.costUsd));
      const { step } = await goOn(runId);
      expect([asked(), sent, step.status, step.error]).toEqual([[CHEAP], 1, "FAILED",
        "The spending limit of this step is used up. An approved action was already sent; the next model was not asked."]);
      expect(refusalReason(step.error)?.code).toBe("RUN_BUDGET_EXHAUSTED_AFTER_ACTION");
    }, LONG);

    it("the first model had used a tool and the agent's own cap is used up by then: the step says that what was done stays done", async () => {
      vi.stubEnv("RUN_TOOL_LOOP", "true");
      const runId = await pausedAt([1], { ...CASCADE, tools: [TOOL] }, () => ({ tool: TOOL }), null);
      await capAt(0.00001);
      const { step } = await goOn(runId);
      expect([asked(), step.status, step.error]).toEqual([[CHEAP], "FAILED", "The spending limit of this step is used up. The next model was not asked. What was already done stays done."]);
    }, LONG);

    it("the compared models were all exchanged and the new one fails: the answer from before the pause stays with the failed step", async () => {
      const runId = await pausedAt([1], { model: STRONG, modelMode: "COMPARE", modelModeConfig: { compareModels: [CHEAP, STRONG] } }, nth => nth > 1 ? { status: 500 } : undefined);
      await db.agent.update({ where: { id: agentId }, data: { modelModeConfig: { compareModels: ["deepseek-v4-flash", UNLISTED] } } });
      const { step } = await goOn(runId);
      expect([step.status, step.output]).toEqual(["FAILED", kept(CHEAP, true)]);
    }, LONG);

    it("while the first model works with a tool: that one goes on, and then the second is asked", async () => {
      vi.stubEnv("RUN_TOOL_LOOP", "true");
      const runId = await pausedAt([1], { ...CASCADE, tools: [TOOL] }, nth => nth === 1 ? { tool: TOOL } : nth === 3 ? { text: GOOD } : undefined);
      const { step, held, holds } = await goOn(runId);
      expect([asked(), step.status], String(step.error)).toEqual([[CHEAP, CHEAP, STRONG], "COMPLETED"]);
      expect(held).toEqual([[CHEAP, "settled"], [CHEAP, "settled"], [STRONG, "settled"]]);
      // Both calls of the first model stand in the record of the step, the one before the pause too.
      const { cheapCostUsd, strongCostUsd } = step.modeDetail as { cheapCostUsd: number; strongCostUsd: number };
      expect(cheapCostUsd).toBeCloseTo((Number(holds[0]!.actual) + Number(holds[1]!.actual)) / 1e6, 5);
      expect(cheapCostUsd + strongCostUsd).toBeCloseTo(Number(step.costUsd), 6);
    }, LONG);

    it("the second model fails after that: the first answer stays with the failed step", async () => {
      const runId = await pausedAt([1], CASCADE, nth => nth > 1 ? { status: 500 } : undefined);
      const { step } = await goOn(runId);
      expect([asked(), step.status, step.output]).toEqual([[CHEAP, STRONG], "FAILED", kept(CHEAP, true)]);
    }, LONG);

    it("a first model without a list price: its answer is kept, and the second model is asked", async () => {
      const runId = await pausedAt([1], { ...CASCADE, modelModeConfig: { cheapModel: UNLISTED } }, after(1), null);
      const { step, held } = await goOn(runId);
      expect([asked(), step.status], String(step.error)).toEqual([[UNLISTED, STRONG], "COMPLETED"]);
      expect(held).toEqual([[STRONG, "settled"]]);
    }, LONG);

    it("a call of unknown price that no kept answer stands for still ends the step, with the first answer", async () => {
      const runId = await pausedAt([1], { ...CASCADE, modelModeConfig: { cheapModel: UNLISTED } }, after(1), null);
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", resource: "run", resourceId: runId, action: "model.cost.unknown",
        details: { runStepId: (await look(runId)).step.id } } });
      const { step } = await goOn(runId);
      expect([asked(), step.status]).toEqual([[UNLISTED], "FAILED"]);
      expect(step.error).toContain("unverified checkpoint");
      expect(step.output).toMatchObject(kept(UNLISTED));
    }, LONG);

    it("between compared models: each one is asked once, and an answer from before the pause can win", async () => {
      const agent = { model: STRONG, modelMode: "COMPARE", modelModeConfig: { compareModels: [CHEAP, UNLISTED, STRONG] } };
      const runId = await pausedAt([2], agent, nth => nth === 2 ? { text: GOOD } : undefined, null);
      const { run, step, held } = await goOn(runId);
      expect([asked(), step.status], String(step.error)).toEqual([[CHEAP, UNLISTED, STRONG], "COMPLETED"]);
      expect(held).toEqual([[CHEAP, "settled"], [STRONG, "settled"]]);
      expect(step).toMatchObject({ output: { content: GOOD, model: UNLISTED, turns: 1 }, promptTokens: 3000 });
      const { candidates } = step.modeDetail as { candidates: { model: string; selected: boolean; costUsd: number }[] };
      expect(candidates.map(c => [c.model, c.selected])).toEqual([[CHEAP, false], [UNLISTED, true], [STRONG, false]]);
      expect(Number(step.costUsd)).toBeCloseTo(candidates.reduce((sum, c) => sum + c.costUsd, 0), 6);
      expect(Number(run.costUsd)).toBeCloseTo(Number(step.costUsd), 6);
    }, LONG);
  });

  it.each([["the tool guard on", { RUN_TOOL_LOOP: "true" }, "PENDING"], ["the tool guard off", {}, "FAILED"],
    ["the loop limits on", { RUN_LOOP_BUDGET: "true", RUN_MAX_TURNS: "9", RUN_MAX_AGENT_MESSAGES: "9" }, "FAILED"],
  ] as const)("the run ended between the models, %s: nothing is sent, and the first answer does not say that a further model failed", async (_what, switches, status) => {
    for (const [name, value] of Object.entries(switches)) vi.stubEnv(name, value);
    const runId = await begin(CASCADE);
    wire.answer = async () => { await db.run.update({ where: { id: runId }, data: { status: "FAILED", error: "stopped", completedAt: new Date() } }); return undefined; };
    await pass(runId);
    const { step, held } = await look(runId);
    expect([asked(), held, step.status]).toEqual([[CHEAP], [[CHEAP, "settled"]], status]);
    expect(step.output).toEqual(kept(CHEAP));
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
