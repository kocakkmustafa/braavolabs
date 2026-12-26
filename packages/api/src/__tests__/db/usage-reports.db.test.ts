// MAL-01 b: usage_reports store (schema batch 1) through the production Prisma
// client (runtime role when TEST_RUNTIME_DATABASE_URL is set), and the
// tenant-key ProviderAuthority counting client-reported spend against a
// customer budget. Synthetic provider only: fetch is mocked, no key is read.
import { randomUUID } from "node:crypto";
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

const ADMIN = { userId: "admin", reach: "tenant" as const };
async function record(tenantId: string, body: unknown, reporter: { userId: string; reach: "tenant" | "own" } = ADMIN) {
  const { tenantTx } = await import("../../lib/db");
  const { recordUsageReport } = await import("../../lib/usage-report-store");
  return runWithTenant(tenantId, () => tenantTx(tx => recordUsageReport(tx, tenantId, reporter, body)));
}

const own = (userId: string) => ({ userId, reach: "own" as const });

async function settle(tenantId: string, callId: string, costMicros: string, over: Record<string, unknown> = {}) {
  const { tenantTx } = await import("../../lib/db");
  const { settleUsageReport } = await import("../../lib/usage-report-store");
  return runWithTenant(tenantId, () => tenantTx(tx => settleUsageReport(tx, tenantId, "admin", callId,
    { version: "usage-report-settlement.v1", costMicros, reason: "read from the provider bill", ...over })));
}

/** A MEMBER user who belongs to the seed's company. */
async function member(db: ReturnType<typeof makeClient>, seed: Seed) {
  const id = randomUUID();
  await db.user.create({ data: { id, tenantId: seed.tenantId, email: `${id}@example.invalid`, role: "MEMBER" } });
  const m = await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id } });
  return { userId: id, membershipId: m.id };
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
      expect(await record(a.tenantId, report(a, { callId: "over" }))).toEqual({ status: "quota", reason: "tenant-daily", traced: true });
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

describe.skipIf(!hasTestDb)("MAL-01 c a member reports only their own calls", () => {
  it("accepts the member's own run, with an agent that worked in it, and names the reporter", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01c-m");
    try {
      const me = await member(db, a);
      const peer = await member(db, a);
      const agent = await db.agent.create({ data: { companyId: a.companyId, name: "in", role: "t", systemPrompt: "" } });
      const other = await db.agent.create({ data: { companyId: a.companyId, name: "out", role: "t", systemPrompt: "" } });
      const mine = await seedRun(db, a, "RUNNING");
      await db.run.update({ where: { id: mine }, data: { ownerUserId: me.userId } });
      await db.runStep.create({ data: { runId: mine, agentId: agent.id, name: "s", stepIndex: 0, reasoning: "" } });
      const theirs = await seedRun(db, a, "RUNNING");
      await db.run.update({ where: { id: theirs }, data: { ownerUserId: peer.userId } });
      const ownerless = await seedRun(db, a, "RUNNING");

      const send = (callId: string, scope: Record<string, unknown>) => record(a.tenantId, report(a, { callId }, scope), own(me.userId));
      expect((await send("m1", { runId: mine, agentId: agent.id })).status).toBe("recorded");
      expect((await send("m1", { runId: mine, agentId: agent.id })).status).toBe("duplicate");
      expect((await send("m2", { runId: mine })).status).toBe("recorded");
      // Another agent of the company, another member's run, a run without an owner, no run at all.
      expect(await send("m3", { runId: mine, agentId: other.id })).toEqual({ status: "unknown-scope" });
      expect(await send("m4", { runId: theirs })).toEqual({ status: "unknown-scope" });
      expect(await send("m5", { runId: ownerless })).toEqual({ status: "unknown-scope" });
      expect(await send("m6", {})).toEqual({ status: "unknown-scope" });
      // An administrator still reports for the whole tenant.
      expect((await record(a.tenantId, report(a, { callId: "m4" }, { runId: theirs }))).status).toBe("recorded");
      const logs = await db.activityLog.findMany({ where: { tenantId: a.tenantId, action: "usage.report.record" }, orderBy: { resourceId: "asc" } });
      expect(logs.map(l => [l.resourceId, l.actor])).toEqual([["usage-report:m1", me.userId],
        ["usage-report:m2", me.userId], ["usage-report:m4", "admin"]]);
      // Leaving the company ends it, even for a run they own.
      await db.companyMember.delete({ where: { id: me.membershipId } });
      expect(await send("m7", { runId: mine })).toEqual({ status: "unknown-scope" });
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 30000);

  it("accepts a member's run-less call whether or not the key is registered here, on no project or agent, and says which", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01c-k");
    try {
      const me = await member(db, a);
      const peer = await member(db, a);
      const { encryptForTenant } = await import("../../lib/encryption");
      await db.memberProviderKey.create({ data: { tenantId: a.tenantId, membershipId: me.membershipId, provider: "DEEPSEEK",
        ciphertext: encryptForTenant("synthetic-not-a-key", a.tenantId, "test") } });
      const bare = { projectId: undefined };
      const send = (callId: string, extra: Record<string, unknown>, scope: Record<string, unknown>, who = me.userId) =>
        record(a.tenantId, report(a, { callId, ...extra }, scope), own(who));
      expect((await send("k1", {}, bare)).status).toBe("recorded");
      expect(await send("k2", {}, {})).toEqual({ status: "unknown-scope" });
      // MAL-01: a key that lives only on the member's own machine is spent just the same.
      expect((await send("k3", { provider: "OPENAI", model: "gpt-4o" }, bare)).status).toBe("recorded");
      expect((await send("k4", {}, bare, peer.userId)).status).toBe("recorded");
      expect(await send("k5", { route: "subscription" }, bare)).toEqual({ status: "unknown-scope" });
      const agent = await db.agent.create({ data: { companyId: a.companyId, name: "x", role: "t", systemPrompt: "" } });
      expect(await send("k6", {}, { ...bare, agentId: agent.id }, peer.userId)).toEqual({ status: "unknown-scope" });
      // Somebody outside the company still cannot report for it.
      const outsider = randomUUID();
      await db.user.create({ data: { id: outsider, tenantId: a.tenantId, email: `${outsider}@example.invalid`, role: "MEMBER" } });
      expect(await send("k7", {}, bare, outsider)).toEqual({ status: "unknown-scope" });
      const logs = await db.activityLog.findMany({ where: { tenantId: a.tenantId, action: "usage.report.record" }, orderBy: { resourceId: "asc" } });
      expect(logs.map(l => (l.details as { keyRegistered?: boolean }).keyRegistered)).toEqual([true, false, false]);
      expect(await db.usageReport.count({ where: { tenantId: a.tenantId } })).toBe(3);
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 30000);

  it("holds a member to 20 open unknown-cost reports until one is settled, and to a real call's size", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01c-o");
    try {
      const { MEMBER_MAX_TOKENS, MEMBER_OPEN_UNKNOWN } = await import("../../lib/usage-report-store");
      const me = await member(db, a);
      const run = await seedRun(db, a, "RUNNING");
      await db.run.update({ where: { id: run }, data: { ownerUserId: me.userId } });
      const send = (callId: string, extra: Record<string, unknown> = {}) =>
        record(a.tenantId, report(a, { callId, ...extra }, { runId: run }), own(me.userId));
      const unknown = { model: "deepseek-v9-preview" };
      for (let i = 0; i < MEMBER_OPEN_UNKNOWN; i++) expect((await send(`o${i}`, unknown)).status).toBe("recorded");
      expect(await send("more", unknown)).toEqual({ status: "quota", reason: "open-unknown", traced: true });
      expect((await send("o0", unknown)).status).toBe("duplicate");
      expect((await send("priced")).status).toBe("recorded");
      await settle(a.tenantId, "o0", "1");
      expect((await send("more", unknown)).status).toBe("recorded");
      expect(await send("more2", unknown)).toEqual({ status: "quota", reason: "open-unknown", traced: true });
      expect((await send("big", { inputTokens: MEMBER_MAX_TOKENS })).status).toBe("recorded");
      expect(await send("big2", { inputTokens: MEMBER_MAX_TOKENS + 1 })).toEqual({ status: "too-large", reason: "token-cap", traced: true });
      expect(await send("big3", { outputTokens: MEMBER_MAX_TOKENS + 1 })).toEqual({ status: "too-large", reason: "token-cap", traced: true });
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 60000);

  // Both sizes stay under the member's daily share of 2,000, so only the open-report limit can refuse.
  it.each([1_000, 1_900])("counts the member's old open reports behind %i newer settled ones", async newer => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01c-h");
    try {
      const { MEMBER_OPEN_UNKNOWN } = await import("../../lib/usage-report-store");
      const me = await member(db, a);
      const run = await seedRun(db, a, "RUNNING");
      await db.run.update({ where: { id: run }, data: { ownerUserId: me.userId } });
      const now = new Date();
      const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const row = (callId: string, createdAt: Date) => ({ tenantId: a.tenantId, actor: me.userId, action: "usage.report.record",
        resource: "usage-report", resourceId: `usage-report:${callId}`, createdAt, details: { unknownCost: true } });
      const settled = Array.from({ length: newer }, (_, i) => `new-${i}`);
      await db.activityLog.createMany({ data: [
        ...Array.from({ length: MEMBER_OPEN_UNKNOWN - 1 }, (_, i) => row(`old-${i}`, month)),
        ...settled.map(callId => row(callId, now)),
        ...settled.map(callId => ({ ...row(callId, now), actor: "admin", action: "usage.report.settle",
          details: { binding: "b", costMicros: "1" } })),
      ] });
      const send = (callId: string) =>
        record(a.tenantId, report(a, { callId, model: "deepseek-v9-preview" }, { runId: run }), own(me.userId));
      expect((await send("last")).status).toBe("recorded");
      expect(await send("over")).toEqual({ status: "quota", reason: "open-unknown", traced: true });
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 60000);

  it("stops one member at their own share of the quota while others still report", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01c-s");
    try {
      const { MEMBER_DAILY_REPORT_QUOTA } = await import("../../lib/usage-report-store");
      const me = await member(db, a);
      const run = await seedRun(db, a, "RUNNING");
      await db.run.update({ where: { id: run }, data: { ownerUserId: me.userId } });
      await db.activityLog.createMany({ data: Array.from({ length: MEMBER_DAILY_REPORT_QUOTA - 1 }, (_, i) => ({ tenantId: a.tenantId,
        actor: me.userId, action: "usage.report.record", resource: "usage-report", resourceId: `old-${i}` })) });
      const send = (callId: string) => record(a.tenantId, report(a, { callId }, { runId: run }), own(me.userId));
      expect((await send("s1")).status).toBe("recorded");
      expect(await send("s2")).toEqual({ status: "quota", reason: "member-daily", traced: true });
      expect((await send("s1")).status).toBe("duplicate");
      expect((await record(a.tenantId, report(a, { callId: "s2" }))).status).toBe("recorded");
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 60000);
});

describe.skipIf(!hasTestDb)("MAL-01 c daily quota is exact under concurrency", () => {
  it("lets exactly one of many parallel new reports take the last place", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01c-q");
    try {
      const { DAILY_REPORT_QUOTA } = await import("../../lib/usage-report-store");
      await db.usageReport.createMany({ data: Array.from({ length: DAILY_REPORT_QUOTA - 1 }, (_, i) => ({
        tenantId: a.tenantId, callId: `fill-${i}`, binding: "x", companyId: a.companyId, route: "local", provider: "OLLAMA",
        model: "llama3", reportedAt: new Date() })) });
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => record(a.tenantId, report(a, { callId: `last-${i}` }))));
      expect(results.map(x => x.status).sort()).toEqual(["quota", "quota", "quota", "quota", "quota", "recorded"]);
      expect(await db.usageReport.count({ where: { tenantId: a.tenantId } })).toBe(DAILY_REPORT_QUOTA);
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 60000);
});

describe.skipIf(!hasTestDb)("a report that says the whole prompt was read from the cache", () => {
  it("is stored at its price, marked once and listed for this tenant only; a usual one and one without parts are not", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "n2a"), b = await seedTenant(db, "n2b");
    const { tenantTx } = await import("../../lib/db");
    const { listUnusualCache } = await import("../../lib/usage-report-store");
    const list = (tenantId: string, after?: string) => runWithTenant(tenantId, () => tenantTx(tx => listUnusualCache(tx, tenantId, after)));
    try {
      const sol = { provider: "OPENAI", model: "gpt-6-sol", inputTokens: 10_000, outputTokens: 0 };
      const whole = report(a, { ...sol, callId: "n2:1", cacheReadTokens: 10_000 });
      expect(await record(a.tenantId, whole)).toEqual({ status: "recorded", costMicros: "2000" });
      expect(await record(a.tenantId, whole)).toEqual({ status: "duplicate", costMicros: "2000" });
      expect(await record(a.tenantId, report(a, { ...sol, callId: "n2:2", cacheReadTokens: 9_856 }))).toMatchObject({ status: "recorded" });
      expect(await record(a.tenantId, report(a, { ...sol, callId: "n2:3" }))).toEqual({ status: "recorded", costMicros: "20000" });
      expect(await record(a.tenantId, report(a, { ...sol, callId: "n2:4", cacheReadTokens: 9_999 }))).toMatchObject({ status: "recorded" });
      const { calls, next } = await list(a.tenantId);
      expect(next).toBeNull();
      expect(calls.map(c => [c.callId, c.source, c.reportedBy, c.costMicros, c.withoutCacheMicros])).toEqual([
        ["n2:4", "report", "admin", "2002", "20000"], ["n2:1", "report", "admin", "2000", "20000"]]);
      expect((await list(a.tenantId, calls[0].id)).calls.map(c => c.callId)).toEqual(["n2:1"]);
      expect(await list(b.tenantId)).toEqual({ calls: [], next: null });
      expect(await list(b.tenantId, calls[0].id)).toEqual({ calls: [], next: null });
      expect(await db.activityLog.count({ where: { tenantId: a.tenantId, action: "usage.report.record" } })).toBe(4);
    } finally { await dropTenants(db, [a.tenantId, b.tenantId]); await db.$disconnect(); }
  }, 60_000);
});

describe.skipIf(!hasTestDb)("MAL-01 c an administrator settles one unknown-cost report", () => {
  it("writes one audited statement, leaves the report as it is, and refuses the rest", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01c-a");
    const b = await seedTenant(db, "mal01c-b");
    try {
      await record(a.tenantId, report(a, { callId: "u1", model: "deepseek-v9-preview" }));
      await record(a.tenantId, report(a, { callId: "known" }));
      await record(a.tenantId, report(a, { callId: "local", route: "local", provider: "OLLAMA", model: "llama3" }));
      await record(b.tenantId, report(b, { callId: "b1", model: "deepseek-v9-preview" }));
      expect(await settle(a.tenantId, "u1", "-1")).toEqual({ status: "invalid" });
      expect(await settle(a.tenantId, "u1", "1000000000001")).toEqual({ status: "invalid" });
      expect(await settle(a.tenantId, "u1", "5", { reason: " " })).toEqual({ status: "invalid" });
      expect(await settle(a.tenantId, "u1", "5", { prompt: "x" })).toEqual({ status: "invalid" });
      expect(await settle(a.tenantId, "known", "5")).toEqual({ status: "cost-known" });
      expect(await settle(a.tenantId, "local", "5")).toEqual({ status: "unknown-report" });
      expect(await settle(a.tenantId, "b1", "5")).toEqual({ status: "unknown-report" });

      const { tenantTx } = await import("../../lib/db");
      const { listUnknownReports } = await import("../../lib/usage-report-store");
      const list = () => runWithTenant(a.tenantId, () => tenantTx(tx => listUnknownReports(tx, a.tenantId)));
      expect(await list()).toMatchObject({ next: null, reports: [{ callId: "u1", reportedBy: "admin", settledCostMicros: null }] });
      const both = await Promise.all([settle(a.tenantId, "u1", "250000"), settle(a.tenantId, "u1", "250000")]);
      expect(both.map(x => x.status).sort()).toEqual(["duplicate", "settled"]);
      expect(await settle(a.tenantId, "u1", "1")).toEqual({ status: "conflict" });
      expect((await list()).reports).toMatchObject([{ callId: "u1", settledCostMicros: "250000" }]);
      expect((await db.usageReport.findFirstOrThrow({ where: { tenantId: a.tenantId, callId: "u1" } })).costMicros).toBeNull();
      const logs = await db.activityLog.findMany({ where: { tenantId: a.tenantId, action: "usage.report.settle" } });
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ actor: "admin", resource: "usage-report", resourceId: "usage-report:u1",
        details: { costMicros: "250000", reason: "read from the provider bill", companyId: a.companyId } });
    } finally { await dropTenants(db, [a.tenantId, b.tenantId]); await db.$disconnect(); }
  }, 30000);

  it("unblocks metered calls once every unknown report is settled, and counts the settled cost", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await loop(50);
    try {
      const { tenantId } = f.seed;
      await record(tenantId, report(f.seed, { callId: "u1", model: "deepseek-v9-preview" }));
      await record(tenantId, report(f.seed, { callId: "u2", model: "deepseek-v9-preview" }));
      dispatch.mockReset().mockImplementation(reply());
      await settle(tenantId, "u1", "1000000");
      await expect(f.attempt()).rejects.toThrow(/spend blocked/i);
      await settle(tenantId, "u2", "2000000");
      const { tenantTx } = await import("../../lib/db");
      const { clientUsage } = await import("../../lib/usage-report-store");
      const usage = (start: Date) => runWithTenant(tenantId, () => tenantTx(tx => clientUsage(tx, tenantId,
        { companyId: f.seed.companyId, projectId: f.seed.pipelineId, agentId: f.agentId, runId: "none" }, start)));
      expect(await usage(new Date(Date.now() - 3_600_000))).toEqual({ tenant: 3_000_000n, company: 3_000_000n, project: 3_000_000n,
        agent: 0n, run: 0n, unknownCostCalls: 0 });
      // A later period: neither the reports nor their settlements count any more.
      expect(await usage(new Date(Date.now() + 3_600_000))).toMatchObject({ tenant: 0n, unknownCostCalls: 0 });
      expect(dispatch).not.toHaveBeenCalled();
      await f.attempt();
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);

  it("stops at the budget when the settled cost fills it, and on a settlement it cannot read", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await loop(50);
    const g = await loop(50);
    try {
      dispatch.mockReset().mockImplementation(reply());
      await record(f.seed.tenantId, report(f.seed, { model: "deepseek-v9-preview" }));
      await settle(f.seed.tenantId, "cli:call-1", "50000000");
      await expect(f.attempt()).rejects.toThrow(/spend blocked: company/i);
      await record(g.seed.tenantId, report(g.seed, { model: "deepseek-v9-preview" }));
      await g.db.activityLog.create({ data: { tenantId: g.seed.tenantId, actor: "admin", action: "usage.report.settle",
        resource: "usage-report", resourceId: "usage-report:cli:call-1", details: { binding: "ur1:other", costMicros: "0" } } });
      await expect(g.attempt()).rejects.toThrow(/spend blocked/i);
      expect(dispatch).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); await f.dispose(); await g.dispose(); }
  }, 30000);

  it("counts a settled report of an earlier month on its own run only", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01c-r");
    try {
      const run = await seedRun(db, a, "RUNNING");
      await record(a.tenantId, report(a, { model: "deepseek-v9-preview" }, { runId: run }));
      await settle(a.tenantId, "cli:call-1", "7");
      const { tenantTx } = await import("../../lib/db");
      const { clientUsage } = await import("../../lib/usage-report-store");
      const usage = (runId: string) => runWithTenant(a.tenantId, () => tenantTx(tx => clientUsage(tx, a.tenantId,
        { companyId: a.companyId, projectId: a.pipelineId, agentId: "x", runId }, new Date(Date.now() + 3_600_000))));
      expect(await usage(run)).toEqual({ tenant: 0n, company: 0n, project: 0n, agent: 0n, run: 7n, unknownCostCalls: 0 });
      expect(await usage("other")).toEqual({ tenant: 0n, company: 0n, project: 0n, agent: 0n, run: 0n, unknownCostCalls: 0 });
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 30000);

  it("counts by the month the report was received, not the month it was settled", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01c-p");
    try {
      const run = await seedRun(db, a, "RUNNING");
      await record(a.tenantId, report(a, { model: "deepseek-v9-preview" }, { runId: run }));
      const { receivedAt } = await db.usageReport.findFirstOrThrow({ where: { tenantId: a.tenantId } });
      const start = new Date(receivedAt.getTime() + 1);
      await new Promise(done => setTimeout(done, 20));
      await settle(a.tenantId, "cli:call-1", "9");
      const { tenantTx } = await import("../../lib/db");
      const { clientUsage } = await import("../../lib/usage-report-store");
      const usage = (runId: string, from: Date) => runWithTenant(a.tenantId, () => tenantTx(tx => clientUsage(tx, a.tenantId,
        { companyId: a.companyId, projectId: a.pipelineId, agentId: "x", runId }, from)));
      expect(await usage(run, start)).toEqual({ tenant: 0n, company: 0n, project: 0n, agent: 0n, run: 9n, unknownCostCalls: 0 });
      expect(await usage(run, receivedAt)).toMatchObject({ tenant: 9n, company: 9n, project: 9n, run: 9n, unknownCostCalls: 0 });
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 30000);

  it("sums more settlements than one page, per agent", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01c-g");
    try {
      const n = 2_050;
      await db.usageReport.createMany({ data: Array.from({ length: n }, (_, i) => ({ tenantId: a.tenantId, callId: `p${i}`, binding: `b${i}`,
        companyId: a.companyId, projectId: a.pipelineId, agentId: i % 2 ? "odd" : "even", route: "tenant-key", provider: "DEEPSEEK",
        model: "deepseek-v9-preview", reportedAt: new Date() })) });
      await db.activityLog.createMany({ data: Array.from({ length: n }, (_, i) => ({ tenantId: a.tenantId, actor: "admin",
        action: "usage.report.settle", resource: "usage-report", resourceId: `usage-report:p${i}`,
        details: { binding: `b${i}`, costMicros: i % 2 ? "3" : "2" } })) });
      const { tenantTx } = await import("../../lib/db");
      const { clientUsage } = await import("../../lib/usage-report-store");
      expect(await runWithTenant(a.tenantId, () => tenantTx(tx => clientUsage(tx, a.tenantId,
        { companyId: a.companyId, projectId: a.pipelineId, agentId: "odd", runId: "none" }, new Date(Date.now() - 3_600_000)))))
        .toEqual({ tenant: 5125n, company: 5125n, project: 5125n, agent: 3075n, run: 0n, unknownCostCalls: 0 });
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 60000);

  it("an agent budget alone also refuses while an unknown-cost report is unsettled", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const f = await loop();
    try {
      await f.db.agent.update({ where: { id: f.agentId }, data: { monthlyBudgetUsd: "50.00" } });
      await f.db.activityLog.create({ data: { tenantId: f.seed.tenantId, actor: "admin", action: "agent.budget.update", resource: "agent",
        resourceId: f.agentId, details: { monthlyBudgetUsd: 50 } } });
      await record(f.seed.tenantId, report(f.seed, { model: "deepseek-v9-preview" }));
      dispatch.mockReset().mockImplementation(reply());
      await expect(f.attempt()).rejects.toThrow(/spend blocked/i);
      expect(dispatch).not.toHaveBeenCalled();
      await settle(f.seed.tenantId, "cli:call-1", "0");
      await f.attempt();
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); await f.dispose(); }
  }, 30000);
});

describe.skipIf(!hasTestDb)("MAL-01 c run-less calls and client usage", () => {
  it("refuses under any tenant or company budget whatever was reported, and is not stopped by reports without one", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "mal01c-t");
    try {
      const { tenantTx } = await import("../../lib/db");
      const { tenantBudgetSet } = await import("../../lib/provider-authority");
      const set = () => runWithTenant(a.tenantId, () => tenantTx(tx => tenantBudgetSet(tx, a.tenantId)));
      await record(a.tenantId, report(a, { model: "deepseek-v9-preview" }));
      expect(await set()).toBe(false);
      await db.company.update({ where: { id: a.companyId }, data: { config: { monthlyBudgetUsd: 1000 } } });
      expect(await set()).toBe(true);
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 30000);
});
