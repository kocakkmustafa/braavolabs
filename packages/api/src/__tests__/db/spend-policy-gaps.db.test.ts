// MAL-01 remaining gaps (founder spending policy 2026-12-20) through the real
// agent loop, transport gate and PostgreSQL spend store. Synthetic providers
// only: the network fetch and the Anthropic SDK are mocked, no request leaves
// the process and no key is decrypted.
import { describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";
import { runWithoutTenant } from "../../lib/tenant-context";

bindEnvToTestDb();
const dispatch = vi.hoisted(() => vi.fn());
const anthropicCreate = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: dispatch,
}));
vi.mock("@anthropic-ai/sdk", () => ({
  default: class { messages = { create: anthropicCreate }; },
}));

const reply = (model = "deepseek-chat", status = 200) => async () => status === 200
  ? new Response(JSON.stringify({ model, choices: [{ message: { content: "done" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 30, completion_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } })
  : new Response("busy", { status });

type Mode = { provider?: "DEEPSEEK" | "ANTHROPIC"; model?: string; tenantBudgetUsd?: number; companyBudgetUsd?: number };

async function setup(mode: Mode = {}) {
  const db = makeClient();
  const seed = await seedTenant(db, "mal01b");
  const { tenantId, companyId } = seed;
  const provider = mode.provider ?? "DEEPSEEK";
  const model = mode.model ?? "deepseek-chat";
  if (mode.tenantBudgetUsd !== undefined) {
    await db.tenant.update({ where: { id: tenantId }, data: { monthlyBudgetUsd: mode.tenantBudgetUsd } });
  }
  if (mode.companyBudgetUsd !== undefined) {
    await db.company.update({ where: { id: companyId }, data: { config: { monthlyBudgetUsd: mode.companyBudgetUsd } } });
  }
  await db.userAIConfig.create({ data: { tenantId, provider, model, encryptedApiKey: "synthetic-not-a-key", isDefault: true } });
  const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
  const claimAt = new Date();
  const runId = await seedRun(db, seed, "RUNNING");
  const step = await db.runStep.create({ data: { runId, agentId: agent.id, name: "synthetic", stepIndex: 0,
    reasoning: "", status: "RUNNING", startedAt: claimAt } });
  const { runAgentLoop } = await import("../../modules/agent/claude");
  const { tenantKeyProviderAuthority } = await import("../../lib/provider-authority");
  const providerAuthority = tenantKeyProviderAuthority();
  const config = { provider, model, apiKey: "synthetic" } as const;
  const gov = { tenantId, companyId, runId, runStepId: step.id, claimStartedAt: claimAt, providerAuthority };
  /** A governed override loop (the takeover leg shape) on the given source. */
  const governedOverride = (opts: { source?: "byok-default" | "byok-fallback"; budgetUsd?: number } = {}) =>
    runWithoutTenant("worker:pipeline-runs", () => runAgentLoop({
      systemPrompt: "test", userMessage: "hello", toolNames: [], tenantId, maxTurns: 1, maxTokens: 20_000,
      budgetUsd: opts.budgetUsd ?? 1, aiConfigOverride: config, ...(opts.source ? { overrideSource: opts.source } : {}),
      govContext: gov,
    }));
  /** An ungoverned override loop (research compare / cascade shape). */
  const ungoverned = (opts: { source?: "byok-default"; tenant?: boolean } = {}) => runAgentLoop({
    systemPrompt: "test", userMessage: "hello", toolNames: [], maxTurns: 1, maxTokens: 1_000,
    aiConfigOverride: config, ...(opts.source ? { overrideSource: opts.source } : {}),
    ...(opts.tenant === false ? {} : { tenantId }),
  });
  return {
    db, seed, tenantId, runId, governedOverride, ungoverned,
    holds: () => db.spendHold.findMany({ where: { tenantId } }),
    events: (action: string) => db.activityLog.findMany({ where: { tenantId, action } }),
    dispose: async () => { await dropTenants(db, [tenantId]); await db.$disconnect(); },
  };
}

describe.skipIf(!hasTestDb)("MAL-01 remaining gaps (founder spending policy)", () => {
  it("meters a governed override (takeover leg) carrying its tenant link source", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup();
    try {
      dispatch.mockReset().mockImplementation(reply());
      await f.governedOverride({ source: "byok-default" });
      expect(dispatch).toHaveBeenCalledTimes(1);
      const [hold] = await f.holds();
      expect(hold).toMatchObject({ state: "settled", keySource: "tenant", payer: "tenant" });
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("still refuses an override with no source under the cap (platform-off), before sending", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup();
    try {
      dispatch.mockReset().mockImplementation(reply());
      await expect(f.governedOverride()).rejects.toThrow(/platform-off/);
      await expect(f.ungoverned()).rejects.toThrow(/platform-off/);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await f.holds()).toHaveLength(0);
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("meters a step with no customer task budget (allowance +Infinity, no $1 default)", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup();
    try {
      dispatch.mockReset().mockImplementation(reply());
      await f.governedOverride({ source: "byok-default", budgetUsd: Infinity });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect((await f.holds())[0]).toMatchObject({ state: "settled" });
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("sends an ungoverned customer-key call once when no budget is set, and stops when one is", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const free = await setup();
    try {
      dispatch.mockReset().mockImplementation(reply());
      const result = await free.ungoverned({ source: "byok-default" });
      expect(result.finalContent).toBe("done");
      expect(dispatch).toHaveBeenCalledTimes(1);
      // One wire request even when the provider fails: no transport retry.
      dispatch.mockReset().mockImplementation(reply("deepseek-chat", 503));
      await expect(free.ungoverned({ source: "byok-default" })).rejects.toThrow();
      expect(dispatch).toHaveBeenCalledTimes(1);
      // No tenant to check budgets against: refused.
      dispatch.mockReset().mockImplementation(reply());
      await expect(free.ungoverned({ source: "byok-default", tenant: false })).rejects.toThrow(/governed run/);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { await free.dispose(); }
    try {
      for (const budget of [{ tenantBudgetUsd: 50 }, { companyBudgetUsd: 50 }]) {
        const capped = await setup(budget);
        try {
          dispatch.mockReset().mockImplementation(reply());
          await expect(capped.ungoverned({ source: "byok-default" })).rejects.toThrow(/governed run/);
          expect(dispatch).not.toHaveBeenCalled();
        } finally { await capped.dispose(); }
      }
    } finally { vi.unstubAllEnvs(); }
  }, 30000);

  it("keeps ungoverned customer-key calls unchanged with the cap flag off", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    const f = await setup({ tenantBudgetUsd: 50 });
    try {
      dispatch.mockReset().mockImplementation(reply());
      await f.ungoverned({ source: "byok-default" });
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("settles an Anthropic alias answered with its dated snapshot instead of leaving the hold open", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup({ provider: "ANTHROPIC", model: "claude-haiku-5-5" });
    try {
      const answer = (model: string) => async () => ({ model, content: [{ type: "text", text: "done" }],
        stop_reason: "end_turn", usage: { input_tokens: 30, output_tokens: 10 } });
      anthropicCreate.mockReset().mockImplementation(answer("claude-haiku-5-5-20261001"));
      await f.governedOverride({ source: "byok-default" });
      expect(anthropicCreate).toHaveBeenCalledTimes(1);
      expect((await f.holds())[0]).toMatchObject({ state: "settled", model: "claude-haiku-5-5" });
    } catch (err) { vi.unstubAllEnvs(); throw err; } finally { await f.dispose(); }
    // A sibling model is still a mismatch: refused after send, hold kept open, marked, and never auto-settled.
    const g = await setup({ provider: "ANTHROPIC", model: "claude-haiku-5-5" });
    try {
      anthropicCreate.mockReset().mockImplementation(async () => ({ model: "claude-sonnet-5-5", content: [{ type: "text", text: "x" }],
        stop_reason: "end_turn", usage: { input_tokens: 30, output_tokens: 10 } }));
      await expect(g.governedOverride({ source: "byok-default" })).rejects.toThrow(/model mismatch/i);
      const [open] = await g.holds();
      expect(open).toMatchObject({ state: "open", actual: null });
      expect((await g.events("model.hold.identity-mismatch"))[0].details).toMatchObject({ callId: open.callId, reason: "model mismatch" });
      const { settleTenantHolds, HOLD_SETTLEMENT_GRACE_MS } = await import("../../lib/hold-settlement");
      expect(await settleTenantHolds(g.tenantId, { now: Date.now() + HOLD_SETTLEMENT_GRACE_MS + 60_000 })).toEqual({ settled: 0, skipped: 1 });
      expect((await g.holds())[0]).toMatchObject({ state: "open", actual: null });
    } finally { vi.unstubAllEnvs(); await g.dispose(); }
  }, 30000);

  it("settles a stale open hold at its worst case once, and leaves a fresh one open", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup();
    try {
      dispatch.mockReset().mockImplementation(reply("deepseek-chat", 503));
      await expect(f.governedOverride({ source: "byok-default" })).rejects.toThrow();
      const [open] = await f.holds();
      expect(open).toMatchObject({ state: "open", actual: null });
      const { settleTenantHolds, HOLD_SETTLEMENT_GRACE_MS } = await import("../../lib/hold-settlement");
      // Within the grace window: untouched.
      expect(await settleTenantHolds(f.tenantId)).toEqual({ settled: 0, skipped: 0 });
      expect((await f.holds())[0].state).toBe("open");
      const later = Date.now() + HOLD_SETTLEMENT_GRACE_MS + 60_000;
      const costs = () => Promise.all([f.db.run.findUnique({ where: { id: f.runId }, select: { costUsd: true } }),
        f.db.runStep.findFirst({ where: { runId: f.runId }, select: { costUsd: true } })]);
      const [runBefore, stepBefore] = await costs();
      // Only this tenant (the cron entry walks every tenant; a shared test DB runs other files in parallel).
      expect(await settleTenantHolds(f.tenantId, { now: later })).toEqual({ settled: 1, skipped: 0 });
      const [closed] = await f.holds();
      expect(closed).toMatchObject({ state: "settled", actual: open.maximum });
      // The settled amount is also inside the run and step cost, so budgets count it exactly once.
      const [runAfter, stepAfter] = await costs();
      const add = Number(open.maximum) / 1e6;
      expect(Number(runAfter?.costUsd ?? 0) - Number(runBefore?.costUsd ?? 0)).toBeCloseTo(add, 6);
      expect(Number(stepAfter?.costUsd ?? 0) - Number(stepBefore?.costUsd ?? 0)).toBeCloseTo(add, 6);
      const [event] = await f.events("model.hold.settled-worst-case");
      expect(event.details).toMatchObject({ callId: open.callId, maximumMicros: open.maximum.toString() });
      expect(await f.events("model.spend")).toHaveLength(1);
      expect(await f.events("budget.overrun")).toHaveLength(0);
      // Idempotent.
      expect(await settleTenantHolds(f.tenantId, { now: later })).toEqual({ settled: 0, skipped: 0 });
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 60000);

  // The last state: a turn that ended, a step row a crashed worker left behind, and a run nobody picked up again.
  it.each([["PAUSED", "FAILED", true], ["COMPLETED", "RUNNING", false], ["RUNNING", "RUNNING", false]] as const)(
  "with the per-model record on, waits while the run or any of its steps is still paying, then settles (%s, %s)", async (lastRun, lastStep, recent) => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    vi.stubEnv("RUN_RECEIPT_USAGE", "true");
    const f = await setup();
    try {
      dispatch.mockReset().mockImplementation(reply("deepseek-chat", 503));
      await expect(f.governedOverride({ source: "byok-default" })).rejects.toThrow();
      const { settleTenantHolds, HOLD_SETTLEMENT_GRACE_MS } = await import("../../lib/hold-settlement");
      const sweep = () => settleTenantHolds(f.tenantId, { now: Date.now() + HOLD_SETTLEMENT_GRACE_MS + 60_000 });
      // The sweep's clock is a day ahead: "recent" is a leg that began within the day before it.
      const at = (run: "RUNNING" | "PAUSED" | "COMPLETED", step: "RUNNING" | "FAILED", began = true) => Promise.all([
        f.db.run.update({ where: { id: f.runId }, data: { status: run } }),
        f.db.runStep.updateMany({ where: { runId: f.runId }, data: { status: step, startedAt: new Date(Date.now() + (began ? 3_600_000 : -1_000)) } })]);
      // A paused run's current turn goes on, and a live manager writes the run while its worker's step has ended.
      for (const [run, step] of [["RUNNING", "RUNNING"], ["PAUSED", "RUNNING"], ["RUNNING", "FAILED"]] as const) {
        await at(run, step);
        expect(await sweep(), `${run} ${step}`).toEqual({ settled: 0, skipped: 1 });
      }
      // Just picked up again after a long pause: only the run itself began lately, or a new step row that has not started.
      const old = new Date(Date.now() - 1_000), soon = new Date(Date.now() + 3_600_000);
      await at("RUNNING", "FAILED", false);
      const [step] = await f.db.runStep.findMany({ where: { runId: f.runId }, select: { id: true, createdAt: true } });
      for (const [startedAt, createdAt] of [[soon, old], [old, soon]]) {
        await f.db.run.update({ where: { id: f.runId }, data: { startedAt } });
        await f.db.runStep.update({ where: { id: step.id }, data: { createdAt } });
        expect(await sweep()).toEqual({ settled: 0, skipped: 1 });
      }
      await f.db.runStep.update({ where: { id: step.id }, data: { createdAt: step.createdAt } });
      expect((await f.holds())[0].state).toBe("open");
      await at(lastRun, lastStep, recent);
      expect(await sweep()).toEqual({ settled: 1, skipped: 0 });
      const [hold] = await f.holds();
      const rows = await f.db.runModelCost.findMany({ where: { tenantId: f.tenantId, runId: f.runId } });
      expect(rows.map(r => [r.model, Math.round(Number(r.costUsd) * 1e6)])).toEqual([[hold.model, Number(hold.maximum)]]);
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 60000);

  it("covers more than 5,000 runs this period instead of failing closed", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await setup();
    try {
      const rows = Array.from({ length: 5_050 }, () => ({ id: randomUUID(), pipelineId: f.seed.pipelineId, status: "COMPLETED" as const,
        tenantId: f.tenantId, workspaceId: f.seed.companyId, costUsd: 0.000001 }));
      for (let i = 0; i < rows.length; i += 1_000) await f.db.run.createMany({ data: rows.slice(i, i + 1_000) });
      dispatch.mockReset().mockImplementation(reply());
      await f.governedOverride({ source: "byok-default" });
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect((await f.holds())[0]).toMatchObject({ state: "settled" });
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 120000);
});
