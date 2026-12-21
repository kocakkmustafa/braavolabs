// MAL-01 b: usage_reports store (schema batch 1) through the production Prisma
// client (runtime role when TEST_RUNTIME_DATABASE_URL is set), and the
// tenant-key ProviderAuthority counting client-reported spend against a
// customer budget. Synthetic provider only: fetch is mocked, no key is read.
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { settledMicros } from "../../modules/spend-cap/route-policy";

bindEnvToTestDb();
const dispatch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: dispatch,
}));

const report = (seed: Seed, extra: Record<string, unknown> = {}, scope: Record<string, unknown> = {}) => ({
  version: "client-usage-report.v1", callId: "cli:call-1", route: "tenant-key", provider: "DEEPSEEK", model: "deepseek-chat",
  inputTokens: 1000, outputTokens: 200, reportedAt: "2026-12-21T09:00:00.000Z",
  scope: { companyId: seed.companyId, projectId: seed.pipelineId, ...scope }, ...extra,
});

async function record(tenantId: string, body: unknown) {
  const { tenantTx } = await import("../../lib/db");
  const { recordUsageReport } = await import("../../lib/usage-report-store");
  return runWithTenant(tenantId, () => tenantTx(tx => recordUsageReport(tx, tenantId, body)));
}

const reply = (model = "deepseek-chat") => async () =>
  new Response(JSON.stringify({ model, choices: [{ message: { content: "done" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 30, completion_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } });

async function loop(companyBudgetUsd?: number, more: { tenantBudgetUsd?: number } = {}) {
  const db = makeClient();
  const seed = await seedTenant(db, "mal01b");
  const { tenantId, companyId } = seed;
  if (companyBudgetUsd !== undefined) {
    await db.company.update({ where: { id: companyId }, data: { config: { monthlyBudgetUsd: companyBudgetUsd } } });
  }
  if (more.tenantBudgetUsd !== undefined) {
    await db.tenant.update({ where: { id: tenantId }, data: { monthlyBudgetUsd: more.tenantBudgetUsd } });
  }
  await db.userAIConfig.create({ data: { tenantId, provider: "DEEPSEEK", model: "deepseek-chat",
    encryptedApiKey: "synthetic-not-a-key", isDefault: true } });
  const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
  const claimAt = new Date();
  const runId = await seedRun(db, seed, "RUNNING");
  const step = await db.runStep.create({ data: { runId, agentId: agent.id, name: "synthetic", stepIndex: 0,
    reasoning: "", status: "RUNNING", startedAt: claimAt } });
  const { runProviderAgentLoop } = await import("../../modules/agent/claude");
  const { tenantKeyProviderAuthority } = await import("../../lib/provider-authority");
  const providerAuthority = tenantKeyProviderAuthority();
  const attempt = () => runWithoutTenant("worker:pipeline-runs", () => runProviderAgentLoop({
    systemPrompt: "test", userMessage: "hello", toolNames: [], tenantId, maxTurns: 1, maxTokens: 20_000, budgetUsd: 1,
    govContext: { tenantId, companyId, runId, runStepId: step.id, claimStartedAt: claimAt, providerAuthority },
  }, { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "synthetic" }, { source: "byok-default" }));
  return { db, seed, agentId: agent.id, attempt,
    holds: () => db.spendHold.findMany({ where: { tenantId } }),
    dispose: async () => { await dropTenants(db, [tenantId]); await db.$disconnect(); } };
}

describe.skipIf(!hasTestDb)("MAL-01 b usage_reports store", () => {
  it("records once with the server's price, then duplicate, conflict, and refuses update and delete", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01b-a");
    try {
      const first = await record(a.tenantId, report(a));
      const price = settledMicros("deepseek-chat", 1000, 200)!;
      expect(first).toEqual({ status: "recorded", costMicros: price.toString() });
      expect(await record(a.tenantId, report(a))).toEqual({ status: "duplicate", costMicros: price.toString() });
      expect(await record(a.tenantId, report(a, { outputTokens: 1 }))).toEqual({ status: "conflict" });
      const rows = await db.usageReport.findMany({ where: { tenantId: a.tenantId } });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ costMicros: price, inputTokens: 1000n, outputTokens: 200n, route: "tenant-key" });
      expect(rows[0].binding).toMatch(/^ur1:[0-9a-f]{64}$/);
      await expect(db.usageReport.updateMany({ where: { tenantId: a.tenantId }, data: { costMicros: 0n } })).rejects.toThrow(/immutable/);
      const { tenantTx } = await import("../../lib/db");
      await expect(runWithTenant(a.tenantId, () => tenantTx(tx =>
        tx.usageReport.deleteMany({ where: { tenantId: a.tenantId } })))).rejects.toThrow(/retained ledger row/);
      expect(await db.usageReport.count({ where: { tenantId: a.tenantId } })).toBe(1);
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 30000);

  it("stores unknown cost as null, never zero, and local or subscription routes unmetered", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01b-u");
    try {
      expect(await record(a.tenantId, report(a, { callId: "u1", model: "deepseek-v9-preview" })))
        .toEqual({ status: "recorded", costMicros: null });
      expect(await record(a.tenantId, report(a, { callId: "u2", inputTokens: null, outputTokens: null })))
        .toEqual({ status: "recorded", costMicros: null });
      expect(await record(a.tenantId, report(a, { callId: "u3", route: "local", provider: "OLLAMA", model: "llama3" })))
        .toEqual({ status: "recorded", costMicros: null });
      const rows = await db.usageReport.findMany({ where: { tenantId: a.tenantId } });
      expect(rows.map(r => r.costMicros)).toEqual([null, null, null]);
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 30000);

  it("refuses content, client cost, route mismatch and scope ids outside the tenant", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01b-s");
    const b = await seedTenant(db, "mal01b-t");
    try {
      expect(await record(a.tenantId, report(a, { messages: [{ role: "user", content: "x" }] }))).toEqual({ status: "invalid" });
      expect(await record(a.tenantId, report(a, { costMicros: "1" }))).toEqual({ status: "invalid" });
      expect(await record(a.tenantId, report(a, { apiKey: "sk-x" }))).toEqual({ status: "invalid" });
      expect(await record(a.tenantId, report(a, { route: "local" }))).toEqual({ status: "invalid" });
      expect(await record(a.tenantId, report(a, { route: "tenant-key", provider: "OLLAMA" }))).toEqual({ status: "invalid" });
      expect(await record(a.tenantId, report(a, { inputTokens: null }))).toEqual({ status: "invalid" });
      expect(await record(a.tenantId, report(b))).toEqual({ status: "unknown-scope" });
      expect(await record(a.tenantId, report(a, {}, { projectId: b.pipelineId }))).toEqual({ status: "unknown-scope" });
      const runB = await seedRun(db, b, "RUNNING");
      expect(await record(a.tenantId, report(a, {}, { runId: runB }))).toEqual({ status: "unknown-scope" });
      expect(await record(a.tenantId, report(a, {}, { projectId: undefined, runId: await seedRun(db, a, "RUNNING") })))
        .toEqual({ status: "unknown-scope" });
      expect(await db.usageReport.count({ where: { tenantId: { in: [a.tenantId, b.tenantId] } } })).toBe(0);
    } finally { await dropTenants(db, [a.tenantId, b.tenantId]); await db.$disconnect(); }
  }, 30000);

  it("keeps the same callId separate per tenant and hides other tenants' rows", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01b-x");
    const b = await seedTenant(db, "mal01b-y");
    try {
      expect((await record(a.tenantId, report(a))).status).toBe("recorded");
      expect((await record(b.tenantId, report(b))).status).toBe("recorded");
      const { tenantTx } = await import("../../lib/db");
      const seen = await runWithTenant(b.tenantId, () => tenantTx(tx => tx.usageReport.findMany({ select: { tenantId: true } })));
      // Under the runtime role RLS hides tenant A; as owner the app-layer filter is what isolates.
      if (process.env.TEST_RUNTIME_DATABASE_URL) expect(seen).toEqual([{ tenantId: b.tenantId }]);
    } finally { await dropTenants(db, [a.tenantId, b.tenantId]); await db.$disconnect(); }
  }, 30000);
});

describe.skipIf(!hasTestDb)("MAL-01 b client usage counts against the customer's budget", () => {
  it("stops a tenant-key call once client-reported spend fills the company budget", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await loop(1);
    try {
      // 100M input tokens at the deepseek-chat price is far above 1 USD.
      expect((await record(f.seed.tenantId, report(f.seed, { inputTokens: 100_000_000 }))).status).toBe("recorded");
      dispatch.mockReset().mockImplementation(reply());
      await expect(f.attempt()).rejects.toThrow(/spend blocked: company/i);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await f.holds()).toHaveLength(0);
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("stops at a tenant budget filled by client spend in another company", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    // (A project budget needs AJS-03's audited setter; a raw one fails closed before this check.)
    const f = await loop(undefined, { tenantBudgetUsd: 1 });
    try {
      const other = await f.db.company.create({ data: { tenantId: f.seed.tenantId, name: "Other",
        slug: `other-${f.seed.tenantId.slice(0, 8)}`, status: "ACTIVE" } });
      const r = report(f.seed, { inputTokens: 100_000_000 }, { companyId: other.id, projectId: undefined });
      expect((await record(f.seed.tenantId, r)).status).toBe("recorded");
      dispatch.mockReset().mockImplementation(reply());
      await expect(f.attempt()).rejects.toThrow(/spend blocked: tenant/i);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("refuses a new report past the tenant's daily quota but still answers a redelivery", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01b-q");
    try {
      expect((await record(a.tenantId, report(a))).status).toBe("recorded");
      const { DAILY_REPORT_QUOTA } = await import("../../lib/usage-report-store");
      await db.usageReport.createMany({ data: Array.from({ length: DAILY_REPORT_QUOTA }, (_, i) => ({
        tenantId: a.tenantId, callId: `fill-${i}`, binding: "x", companyId: a.companyId, route: "local", provider: "OLLAMA",
        model: "llama3", reportedAt: new Date() })) });
      expect(await record(a.tenantId, report(a, { callId: "over" }))).toEqual({ status: "quota" });
      expect((await record(a.tenantId, report(a))).status).toBe("duplicate");
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 60000);

  it("still sends when the client spend fits the budget (positive control)", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await loop(1);
    try {
      expect((await record(f.seed.tenantId, report(f.seed))).status).toBe("recorded");
      dispatch.mockReset().mockImplementation(reply());
      await f.attempt();
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect((await f.holds())[0]).toMatchObject({ state: "settled" });
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("refuses while a client call of unknown cost is in the period and a budget is set; no budget, it proceeds", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const capped = await loop(50);
    try {
      await record(capped.seed.tenantId, report(capped.seed, { model: "deepseek-v9-preview" }));
      dispatch.mockReset().mockImplementation(reply());
      await expect(capped.attempt()).rejects.toThrow(/spend blocked/i);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { await capped.dispose(); }
    const free = await loop();
    try {
      await record(free.seed.tenantId, report(free.seed, { model: "deepseek-v9-preview" }));
      dispatch.mockReset().mockImplementation(reply());
      await free.attempt();
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); await free.dispose(); }
  }, 30000);

  it("counts an unknown-cost report in another company against a tenant budget", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await loop(undefined, { tenantBudgetUsd: 50 });
    try {
      const other = await f.db.company.create({ data: { tenantId: f.seed.tenantId, name: "Other", slug: `other-${f.seed.tenantId.slice(0, 8)}`,
        status: "ACTIVE" } });
      const r = report(f.seed, { model: "deepseek-v9-preview" }, { companyId: other.id, projectId: undefined });
      expect((await record(f.seed.tenantId, r)).status).toBe("recorded");
      dispatch.mockReset().mockImplementation(reply());
      await expect(f.attempt()).rejects.toThrow(/spend blocked/i);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("never blocks on a local report, whose cost is not metered", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await loop(50);
    try {
      await record(f.seed.tenantId, report(f.seed, { route: "local", provider: "OLLAMA", model: "llama3" }));
      dispatch.mockReset().mockImplementation(reply());
      await f.attempt();
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);
});
