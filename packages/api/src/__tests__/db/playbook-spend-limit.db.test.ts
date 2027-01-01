/**
 * A playbook under the spending limit, with PLAYBOOK_CAPTURE and PROVIDER_SPEND_CAP both on: a saved run gives the
 * replay the limits a person set and no other, and the limits of the company hold for it. Real capture, replay budget,
 * agent loop and spend store; synthetic key and a mocked network, no request leaves the process.
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";
import { runWithoutTenant, runWithTenant } from "../../lib/tenant-context";

bindEnvToTestDb();
const dispatch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async (original) => ({ ...(await original<typeof import("../../lib/ssrf")>()), safeExternalFetch: dispatch }));

/** What the source run cost. The highest possible price of one call of `step` is far above it. */
const COST = 0.001;

async function setup(limitUsd?: number, companyBudgetUsd?: number) {
  vi.stubEnv("PROVIDER_SPEND_CAP", "true");
  vi.stubEnv("PLAYBOOK_CAPTURE", "true");
  dispatch.mockReset().mockImplementation(async () => new Response(JSON.stringify({ model: "deepseek-chat",
    choices: [{ message: { content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 10 } }),
  { status: 200, headers: { "content-type": "application/json" } }));
  const db = makeClient();
  const seed = await seedTenant(db, "playbook-limit");
  const { tenantId, companyId, pipelineId } = seed;
  const { capturePlaybook, playbookReplayBudget } = await import("../../modules/templates/playbook");
  const { runLimitOf, stepAllowanceMicros } = await import("../../modules/pipeline/loop-budget");
  const { runAgentLoop } = await import("../../modules/agent/claude");
  const { tenantKeyProviderAuthority } = await import("../../lib/provider-authority");
  const owner = randomUUID();
  await db.user.create({ data: { id: owner, tenantId, email: `${owner}@example.invalid`, role: "OWNER" } });
  await db.companyMember.create({ data: { userId: owner, tenantId, companyId } });
  await db.userAIConfig.create({ data: { tenantId, provider: "DEEPSEEK", model: "deepseek-chat", encryptedApiKey: "synthetic", isDefault: true } });
  if (companyBudgetUsd !== undefined) await db.company.update({ where: { id: companyId }, data: { config: { monthlyBudgetUsd: companyBudgetUsd } } });
  const agent = await db.agent.create({ data: { companyId, name: "Writer", role: "writer", systemPrompt: "" } });
  await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [{ name: "Draft", order: 0, agentRole: "writer" }] } });
  await new Promise((r) => setTimeout(r, 5));
  const source = await db.run.create({ data: { pipelineId, tenantId, workspaceId: companyId, status: "COMPLETED", trigger: "manual", ownerUserId: owner,
    costUsd: COST, deliveryApprovedAt: new Date(), deliveryApprovedById: owner, ...(limitUsd === undefined ? {} : { jobBudget: { maxUsd: limitUsd, warnRatio: 0.8 } }) } });
  await db.runStep.create({ data: { runId: source.id, agentId: agent.id, stepIndex: 0, name: "Draft", reasoning: "", status: "COMPLETED", promptTokens: 30, completionTokens: 10 } });
  const capture = () => runWithTenant(tenantId, () => capturePlaybook({ tenantId, userId: owner, role: "OWNER" }, { runId: source.id }));
  // Beside other suites PostgreSQL may refuse the serializable save ("Try again"): that answer alone is tried again.
  const again = (left: number) => (err: { code?: string }): ReturnType<typeof capture> => {
    if (!left || err.code !== "playbook_capture_busy") throw err;
    return capture().catch(again(left - 1));
  };
  const saved = await capture().catch(again(4));
  const playbook = await db.pipeline.findUniqueOrThrow({ where: { id: saved.pipelineId } });
  const budget = (requested: { maxUsd: number; warnRatio: number } | null) => playbookReplayBudget(playbook, requested, tenantId);
  /** The first step of a new replay, with the allowance the executor gives it. */
  const step = async (jobBudget: object | null, beside = 0, capUsd = Infinity) => {
    const run = await db.run.create({ data: { pipelineId: playbook.id, tenantId, workspaceId: companyId, status: "RUNNING", trigger: "manual", ownerUserId: owner,
      ...(jobBudget ? { jobBudget } : {}) } });
    const startedAt = new Date();
    const row = (stepIndex: number) => db.runStep.create({ data: { runId: run.id, agentId: agent.id, stepIndex, name: "Draft", reasoning: "", status: "RUNNING", startedAt } });
    const { id } = await row(0); // the steps beside it need not run yet: they have their part already
    const group = beside ? { spentUsd: 0, counted: new Map<string, number>(), activeSteps: beside + 1 } : undefined;
    const allowance = stepAllowanceMicros(run, group, id, 0) / 1e6;
    return runWithoutTenant("worker:pipeline-runs", () => runAgentLoop({
      systemPrompt: "test", userMessage: "hello", toolNames: [], tenantId, maxTurns: 1, maxTokens: 20_000,
      budgetUsd: Math.min(allowance, capUsd),
      aiConfigOverride: { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "synthetic" }, overrideSource: "byok-default",
      govContext: { tenantId, companyId, runId: run.id, runStepId: id, claimStartedAt: startedAt, providerAuthority: tenantKeyProviderAuthority(),
        runLimit: runLimitOf(run, group, allowance) },
    }));
  };
  return { db, saved, budget, step, holds: () => db.spendHold.count({ where: { tenantId } }),
    dispose: async () => { await dropTenants(db, [tenantId]); await db.$disconnect(); } };
}

const messageOf = (p: Promise<unknown>) => p.then(() => { throw new Error("the call was not refused"); }, (e: Error) => e.message);

describe.skipIf(!hasTestDb)("a playbook under the spending limit", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("saved from a run without a limit, replays without one", async () => {
    const f = await setup();
    try {
      expect(f.saved.cap).toEqual({ maxSteps: 1, warnRatio: 0.8 });
      const budget = await f.budget(null);
      expect(budget).toEqual({ maxSteps: 1, warnRatio: 0.8 });
      await f.step(budget);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(await f.holds()).toBe(1);
    } finally { await f.dispose(); }
  }, 120_000);

  it("still stops at the company's own limit", async () => {
    const f = await setup(undefined, 0.01); // whole cents; the source run already used a part
    try {
      expect(await messageOf(f.step(await f.budget(null)))).toBe("Provider spend blocked: company");
      expect(dispatch).not.toHaveBeenCalled();
      expect(await f.holds()).toBe(0);
    } finally { await f.dispose(); }
  }, 120_000);

  it("keeps the limit a person set, and says what is enough when one call does not fit", async () => {
    const f = await setup(0.002);
    try {
      expect(f.saved.cap.maxUsd).toBe(0.002);
      await expect(f.budget({ maxUsd: 5, warnRatio: 0.8 })).rejects.toMatchObject({ statusCode: 409, code: "playbook_over_cap" });
      const enough = async (beside: number) => {
        const said = await messageOf(f.step(await f.budget(null), beside));
        expect(said).toMatch(/^Provider spend blocked: the run's limit of 0\.002 USD is too small\. This call can cost up to [\d.]+ USD and [\d.]+ USD is left for it\./);
        return Number(/at least ([\d.]+) USD\.$/.exec(said)![1]);
      };
      const alone = await enough(0), shared = await enough(1);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await f.holds()).toBe(0);
      // The named amount works, for one step and for two side by side; a cent less does not.
      expect(shared).toBeGreaterThan(alone);
      for (const [amount, beside] of [[alone, 0], [shared, 1]] as const) {
        expect(await messageOf(f.step({ maxUsd: Number((amount - 0.01).toFixed(2)) || 0.001, warnRatio: 0.8 }, beside))).toMatch(/is too small/);
        await f.step({ maxUsd: amount, warnRatio: 0.8 }, beside);
      }
      expect(dispatch).toHaveBeenCalledTimes(2);
      // An agent's own cap is not the run's limit: the refusal does not ask for a higher one.
      expect(await messageOf(f.step({ maxUsd: 50, warnRatio: 0.8 }, 0, 0.001))).toBe("Provider spend blocked: forbidden");
    } finally { await f.dispose(); }
  }, 120_000);
});
