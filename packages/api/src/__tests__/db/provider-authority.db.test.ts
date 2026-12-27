// MAL-01: the production tenant-key ProviderAuthority through the real agent
// loop, the real transport gate and the real spend store. Synthetic provider
// only: the network fetch is mocked, no request leaves the process and no key
// is decrypted.
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";
import { runWithoutTenant } from "../../lib/tenant-context";
import { settledMicros, worstCaseMicros } from "../../modules/spend-cap/route-policy";

bindEnvToTestDb();
const dispatch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: dispatch,
}));

/** Runs once between what the authority reads and what the spend store checks. */
const between = vi.hoisted(() => ({ run: undefined as (() => Promise<unknown>) | undefined, times: 0 }));
vi.mock("../../modules/spend-cap/scope-limits", async original => {
  const real = await original<typeof import("../../modules/spend-cap/scope-limits")>();
  return { ...real, authorizedScopeLimits: async (...a: Parameters<typeof real.authorizedScopeLimits>) => {
    if (between.times > 0) { between.times--; await between.run?.(); }
    return real.authorizedScopeLimits(...a);
  } };
});

type Mode = { provider?: "DEEPSEEK" | "OLLAMA"; model?: string; source?: "byok-default" | "system" | "trial";
  companyBudgetUsd?: number; credential?: boolean; baseUrl?: string };

async function setup(mode: Mode = {}) {
  const db = makeClient();
  const seed = await seedTenant(db, "mal01");
  const { tenantId, companyId } = seed;
  if (mode.companyBudgetUsd !== undefined) {
    await db.company.update({ where: { id: companyId }, data: { config: { monthlyBudgetUsd: mode.companyBudgetUsd } } });
  }
  if (mode.credential !== false) {
    await db.userAIConfig.create({ data: { tenantId, provider: mode.provider ?? "DEEPSEEK", model: mode.model ?? "deepseek-chat",
      encryptedApiKey: "synthetic-not-a-key", isDefault: true } });
  }
  const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
  const claimAt = new Date();
  const runId = await seedRun(db, seed, "RUNNING");
  const step = await db.runStep.create({ data: { runId, agentId: agent.id, name: "synthetic", stepIndex: 0,
    reasoning: "", status: "RUNNING", startedAt: claimAt } });
  const { runProviderAgentLoop } = await import("../../modules/agent/claude");
  const { tenantKeyProviderAuthority } = await import("../../lib/provider-authority");
  const providerAuthority = tenantKeyProviderAuthority();
  const provider = mode.provider ?? "DEEPSEEK";
  const model = mode.model ?? "deepseek-chat";
  const attempt = (claim = claimAt, resume = false) => runWithoutTenant("worker:pipeline-runs", () => runProviderAgentLoop({
    ...(resume ? { resumeMessages: [{ role: "user" as const, content: "go on" }] } : {}),
    systemPrompt: "test", userMessage: "hello", toolNames: [], tenantId, maxTurns: 1, maxTokens: 20_000, budgetUsd: 1,
    govContext: { tenantId, companyId, runId, runStepId: step.id, claimStartedAt: claim, providerAuthority },
  }, { provider, model, apiKey: "synthetic", ...(mode.baseUrl ? { baseUrl: mode.baseUrl } : {}) }, { source: mode.source ?? "byok-default" }));
  return {
    db, seed, tenantId, runId, attempt,
    /** A pause and a resume: a later claim of the step that stands at `turn`. */
    async resume(turn: number, later: number) {
      const claim = new Date(claimAt.getTime() + later);
      await db.runStep.update({ where: { id: step.id }, data: { startedAt: claim, transcript: { turn } } });
      return attempt(claim, true);
    },
    stepId: step.id,
    holds: () => db.spendHold.findMany({ where: { tenantId } }),
    events: (action: string) => db.activityLog.findMany({ where: { tenantId, action } }),
    dispose: async () => { await dropTenants(db, [tenantId]); await db.$disconnect(); },
  };
}

const reply = (model = "deepseek-chat", status = 200) => async () => status === 200
  ? new Response(JSON.stringify({ model, choices: [{ message: { content: "done" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 30, completion_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } })
  : new Response("busy", { status });

describe.skipIf(!hasTestDb)("MAL-01 tenant-key provider authority (founder spending policy)", () => {
  it("meters a priced tenant-key call: worst-case hold, one send, settled from usage", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup();
    try {
      let openAtSend: bigint[] = [];
      dispatch.mockReset().mockImplementation(async () => {
        openAtSend = (await f.holds()).map(h => h.state === "open" ? h.maximum : 0n);
        return reply()();
      });
      const result = await f.attempt();
      expect(dispatch).toHaveBeenCalledTimes(1);
      const [hold] = await f.holds();
      const actual = settledMicros("deepseek-chat", 30, 10)!;
      expect(hold).toMatchObject({ state: "settled", keySource: "tenant", payer: "tenant", actual, model: "deepseek-chat" });
      expect(openAtSend).toEqual([hold.maximum]);
      expect(hold.maximum).toBeGreaterThan(actual);
      expect(result.totalCostUsd).toBe(Number(actual) / 1e6);
      expect(await f.events("model.spend")).toHaveLength(1);
      // Redelivery of the same turn is refused before the provider: accepted once.
      await expect(f.attempt()).rejects.toThrow(/spend blocked/i);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(await f.holds()).toHaveLength(1);
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  // GUV-03: a run at work writes its cost while another call is admitted. The sum is only read again, never waved through.
  it.each([
    { times: 1, sent: 1 },
    { times: Infinity, sent: 0 },
  ])("a cost written between the two readings of one admission ($times times): $sent call sent", async ({ times, sent }) => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup();
    try {
      // Another run of the account: the admission itself locks the run it is for.
      const sibling = await seedRun(f.db, f.seed, "RUNNING");
      await f.db.run.update({ where: { id: sibling }, data: { costUsd: 1 } });
      Object.assign(between, { times, run: () => f.db.run.update({ where: { id: sibling }, data: { costUsd: { increment: 0.5 } } }) });
      dispatch.mockReset().mockImplementation(reply());
      const call = f.attempt();
      await (sent ? call : expect(call).rejects.toThrow(/spend blocked/i));
      expect(dispatch).toHaveBeenCalledTimes(sent);
      expect(await f.holds()).toHaveLength(sent);
    } finally { between.times = 0; vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  // SH-MONEY: the ledger went on in the middle of the month, and a run whose call is settled has not written its cost yet
  // (it is at work, or it crashed). That call must not hide what other runs spent before the ledger.
  it.each(["another run", "another step of the same run"])("counts what %s spent without a hold beside a settled call that no cost shows yet", async where => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup({ companyBudgetUsd: 1 });
    try {
      const { seed, db, tenantId } = f;
      const agent = await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId } });
      const step = (runId: string, costUsd: number | null) => db.runStep.create({ data: { runId, agentId: agent.id, name: "synthetic",
        stepIndex: 1, reasoning: "", status: "COMPLETED", costUsd } });
      const old = await seedRun(db, seed, "COMPLETED");
      await db.run.update({ where: { id: old }, data: { costUsd: 0.6 } });
      await step(old, 0.6);
      const paying = where === "another run" ? await seedRun(db, seed, "RUNNING") : old;
      const claimAt = new Date();
      await db.run.update({ where: { id: paying }, data: { status: "RUNNING" } });
      const { id: stepId } = await step(paying, null);
      await db.runStep.update({ where: { id: stepId }, data: { status: "RUNNING", startedAt: claimAt } });
      const callId = randomUUID();
      await db.spendHold.create({ data: { tenantId, callId, binding: randomUUID(), runId: paying, stepId, companyId: seed.companyId, agentId: agent.id,
        projectId: seed.pipelineId, claimAt, model: "deepseek-chat", keySource: "tenant", payer: "tenant", maximum: 500_000n, state: "open" } });
      await db.spendHold.update({ where: { tenantId_callId: { tenantId, callId } }, data: { state: "settled", actual: 500_000n, closedAt: new Date() } });
      dispatch.mockReset().mockImplementation(reply());
      await expect(f.attempt()).rejects.toThrow(/spend blocked: company/i); // 0.6 + 0.5 are over the budget of 1
      expect(dispatch).not.toHaveBeenCalled();
      const { platformExposure } = await import("../../modules/jobs/goal-budget-check");
      const now = new Date(), month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      for (const [companyId, agentId] of [[null], [seed.companyId], [seed.companyId, agent.id]] as const) {
        expect(await db.$transaction(tx => platformExposure(tx, tenantId, companyId, month, agentId))).toBe(1_100_000n);
      }
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  // The larger of run and steps is taken for each run: a manager's cost stands on its run only, a step at work may be ahead of its run.
  it("adds the runs up one by one, and a hold closed before the month hides nothing of it", async () => {
    const f = await setup();
    try {
      const { seed, db, tenantId } = f;
      const { uncoveredCost } = await import("../../lib/uncovered-cost");
      const agent = await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId } });
      const run = async (costUsd: number | null, steps: Array<number | null>) => {
        const id = await seedRun(db, seed, "COMPLETED");
        await db.run.update({ where: { id }, data: { costUsd } });
        const ids: string[] = [];
        for (const [stepIndex, cost] of steps.entries()) ids.push((await db.runStep.create({ data: { runId: id, agentId: agent.id, name: "synthetic",
          stepIndex, reasoning: "", status: "COMPLETED", costUsd: cost } })).id);
        return { id, steps: ids };
      };
      const month = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
      const read = (scope = {}, since: Date | null = month) => db.$transaction(tx => uncoveredCost(tx, tenantId, scope, since));
      const before = await read();
      await run(0.6, [null]); // a manager
      const mixed = await run(0.6, [0.6, null]);
      const callId = randomUUID(), claimAt = new Date();
      await db.run.update({ where: { id: mixed.id }, data: { status: "RUNNING" } });
      await db.runStep.update({ where: { id: mixed.steps[1] }, data: { status: "RUNNING", startedAt: claimAt } });
      await db.spendHold.create({ data: { tenantId, callId, binding: randomUUID(), runId: mixed.id, stepId: mixed.steps[1], companyId: seed.companyId,
        agentId: agent.id, projectId: seed.pipelineId, claimAt, model: "deepseek-chat", keySource: "tenant", payer: "tenant", maximum: 500_000n, state: "open" } });
      const key = { tenantId_callId: { tenantId, callId } };
      await db.spendHold.update({ where: key, data: { state: "settled", actual: 500_000n, closedAt: new Date() } });
      expect(await read() - before).toBe(1_200_000n);
      expect(await read({ projectId: seed.pipelineId }) - before).toBe(1_200_000n);
      expect(await read({ agentId: agent.id })).toBe(600_000n);
      expect(await read({ runId: mixed.id }, null)).toBe(600_000n);
      // Its cost is written now, and the hold counts for the month it was closed in.
      await db.run.update({ where: { id: mixed.id }, data: { costUsd: 1.1 } });
      await db.runStep.update({ where: { id: mixed.steps[1] }, data: { costUsd: 0.5 } });
      expect(await read({ runId: mixed.id })).toBe(600_000n);
      // At the edge of the month, in a session of another zone too.
      expect(await db.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL TIME ZONE 'America/New_York'`;
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`; // the ledger's own guards keep a closed hold as it is
        const seen: bigint[] = [];
        for (const closed of [month, new Date(month.getTime() - 1000)]) {
          await tx.$executeRaw`UPDATE spend_holds SET closed_at = ${closed.toISOString()}::timestamptz WHERE tenant_id = ${tenantId} AND call_id = ${callId}`;
          seen.push(await uncoveredCost(tx, tenantId, { runId: mixed.id }, month));
        }
        return seen;
      })).toEqual([600_000n, 1_100_000n]);
    } finally { await f.dispose(); }
  }, 30000);

  it("sends a governed call once even when the provider answers 503, and keeps the hold open", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup();
    try {
      dispatch.mockReset().mockImplementation(reply("deepseek-chat", 503));
      await expect(f.attempt()).rejects.toThrow(/spend blocked/i);
      expect(dispatch).toHaveBeenCalledTimes(1);
      // The provider may have charged: the hold stays open at its worst case, never settled as zero.
      const [hold] = await f.holds();
      expect(hold).toMatchObject({ state: "open", actual: null });
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  // SH-MONEY: the cap is switched while runs wait. A turn without any reservation was sent while it was off (every governed
  // send reserves first), so the step goes on; what it cost is in the run and step cost.
  it("goes on with a step that waited while the cap was switched on, off and on again", async () => {
    const f = await setup();
    try {
      dispatch.mockReset().mockImplementation(reply());
      vi.stubEnv("PROVIDER_SPEND_CAP", "true");
      await f.resume(2, 10); // turns 0 and 1 without the cap
      await f.resume(3, 20); // turn 2 was reserved
      expect(await f.holds()).toHaveLength(2);
      vi.stubEnv("PROVIDER_SPEND_CAP", "false");
      await f.resume(4, 30); // turn 4 goes out without the cap
      expect(await f.holds()).toHaveLength(2);
      vi.stubEnv("PROVIDER_SPEND_CAP", "true");
      vi.stubEnv("RUN_LOOP_BUDGET", "true");
      vi.stubEnv("RUN_MAX_TURNS", "9");
      vi.stubEnv("RUN_MAX_AGENT_MESSAGES", "9");
      await f.resume(5, 40);
      expect(await f.holds()).toHaveLength(3);
      expect((await f.holds()).every(h => h.state === "settled")).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(4);
      // Still never a turn a second time: a checkpoint that stands before a reserved turn, or the same turn again.
      for (const turn of [0, 2, 3, 5]) await expect(f.resume(turn, 50 + turn)).rejects.toThrow(/unverified checkpoint/);
      expect(dispatch).toHaveBeenCalledTimes(4);
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it.each(["an open reservation", "an answered call of unknown price"])("does not go on after %s", async what => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup();
    try {
      if (what === "an open reservation") {
        dispatch.mockReset().mockImplementation(reply("deepseek-chat", 503));
        await expect(f.attempt()).rejects.toThrow(/spend blocked/i);
      } else await f.db.activityLog.create({ data: { tenantId: f.tenantId, actor: "system", resource: "run", resourceId: f.runId,
        action: "model.cost.unknown", details: { runStepId: f.stepId } } });
      dispatch.mockReset().mockImplementation(reply());
      await expect(f.resume(2, 10)).rejects.toThrow(/unverified checkpoint/);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  // ONY-09 d. The real transport refuses here before DNS; no request leaves the process.
  it("releases the hold of a call the egress rules refused before anything was sent", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    vi.stubEnv("EGRESS_RULES_ENFORCE", "true");
    const f = await setup({ baseUrl: "https://llm.example.invalid/v1" });
    try {
      const { safeExternalFetch } = await vi.importActual<typeof import("../../lib/ssrf")>("../../lib/ssrf");
      dispatch.mockReset().mockImplementation(safeExternalFetch);
      await expect(f.attempt()).rejects.toThrow(/spend blocked/i);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(await f.holds()).toMatchObject([{ state: "cancelled", actual: null }]);
      expect(await f.events("model.hold.cancelled")).toHaveLength(1);
      expect(await f.events("model.spend")).toHaveLength(0);
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("keeps the hold when the rules refused only a redirect hop, after the first request left", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    vi.stubEnv("EGRESS_RULES_ENFORCE", "true");
    const f = await setup();
    try {
      const { SsrfError } = await import("../../lib/ssrf");
      const { EGRESS_RULE_DENIED } = await import("../../lib/egress-rules");
      dispatch.mockReset().mockRejectedValue(new SsrfError(EGRESS_RULE_DENIED));
      await expect(f.attempt()).rejects.toThrow(/spend blocked/i);
      const [hold] = await f.holds();
      expect(hold).toMatchObject({ state: "open", actual: null });
      expect(hold.maximum).toBeGreaterThan(0n);
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it.each(["true", "false"])("refuses platform keys before sending (cap flag %s)", async flag => {
    vi.stubEnv("PROVIDER_SPEND_CAP", flag);
    for (const source of ["system", "trial"] as const) {
      const f = await setup({ source });
      try {
        dispatch.mockReset().mockImplementation(reply());
        await expect(f.attempt()).rejects.toThrow(/platform-off/);
        expect(dispatch).not.toHaveBeenCalled();
        expect(await f.holds()).toHaveLength(0);
      } finally { await f.dispose(); }
    }
    vi.unstubAllEnvs();
  }, 30000);

  it("stops at a customer budget before sending", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    // 0.01 USD company budget, below the worst case of 20k output tokens.
    const f = await setup({ companyBudgetUsd: 0.01 });
    try {
      dispatch.mockReset().mockImplementation(reply());
      await expect(f.attempt()).rejects.toThrow(/spend blocked: company/i);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await f.holds()).toHaveLength(0);
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("refuses a tenant-key call without the tenant's own credential", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup({ credential: false });
    try {
      dispatch.mockReset().mockImplementation(reply());
      await expect(f.attempt()).rejects.toThrow(/spend blocked/i);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("allows an unpriced model on the customer's own key only when no budget is set, recording the cost as unknown", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    expect(worstCaseMicros("deepseek-v9-preview", { inputBytes: 1, messageCount: 1, maxOutputTokens: 1 })).toBeNull();
    const free = await setup({ model: "deepseek-v9-preview" });
    try {
      dispatch.mockReset().mockImplementation(reply("deepseek-v9-preview"));
      await free.attempt();
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(await free.holds()).toHaveLength(0);
      const [unknown] = await free.events("model.cost.unknown");
      expect(unknown.details).toMatchObject({ model: "deepseek-v9-preview", inputTokens: 30, outputTokens: 10 });
      expect(unknown.details).not.toHaveProperty("costUsd");
    } finally { await free.dispose(); }
    const capped = await setup({ model: "deepseek-v9-preview", companyBudgetUsd: 50 });
    try {
      dispatch.mockReset().mockImplementation(reply("deepseek-v9-preview"));
      await expect(capped.attempt()).rejects.toThrow(/price-unknown/);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); await capped.dispose(); }
  }, 30000);

  it("gives local models no token or task limit and no hold, even with a budget set", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup({ provider: "OLLAMA", model: "llama3", companyBudgetUsd: 0.01 });
    try {
      dispatch.mockReset().mockImplementation(reply("llama3"));
      await f.attempt();
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(await f.holds()).toHaveLength(0);
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);
});
