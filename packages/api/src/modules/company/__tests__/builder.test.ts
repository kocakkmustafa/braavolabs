/**
 * company/builder.ts — D-013 honest provider resolution.
 *
 * startBuildSession's API-mode path (callAI) used to resolve its AI config
 * via the raw getTenantAIConfig, which silently fell through to the shared
 * system Anthropic key for ANY tenant without a usable BYOK row — no
 * plan-tier, allowSystemFallback OR counted-trial gate. This suite pins the
 * fix: resolveTenantCompletionLink returns the head of the same D-009 chain
 * the run loop dials (services/provider-chain.ts). An ineligible tenant now
 * gets startBuildSession's existing actionable 400 ("AI provider key
 * required...") instead of a silent system-funded completion; a BYOK or
 * trial-eligible tenant sees the build proceed, and a trial-served build
 * commits the run-based counter.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const envMock = vi.hoisted(() => ({ SCHEDULER_TZ: "UTC", LLM_PROVIDER: "api" as "api" | "local" }));
vi.mock("../../../config/env", () => ({ env: envMock }));

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const tenantFindUnique = vi.hoisted(() => vi.fn());
const queryRaw = vi.hoisted(() => vi.fn());
const companyCount = vi.hoisted(() => vi.fn());
const companyCreate = vi.hoisted(() => vi.fn());
const agentCreate = vi.hoisted(() => vi.fn());
const pipelineCreate = vi.hoisted(() => vi.fn());
const activityLogCreate = vi.hoisted(() => vi.fn());
const entitlementFindMany = vi.hoisted(() => vi.fn());
const memberUpsert = vi.hoisted(() => vi.fn());
const userFindFirst = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({
  prisma: {
    tenant: { findUnique: (...a: unknown[]) => tenantFindUnique(...a) },
    entitlementEvent: { findMany: (...a: unknown[]) => entitlementFindMany(...a) },
  },
  tenantTx: (fn: (tx: unknown) => unknown) => fn({
    $queryRaw: (...a: unknown[]) => queryRaw(...a),
    company: {
      create: (...a: unknown[]) => companyCreate(...a),
      count: (...a: unknown[]) => companyCount(...a),
    },
    agent: { create: (...a: unknown[]) => agentCreate(...a) },
    pipeline: { create: (...a: unknown[]) => pipelineCreate(...a) },
    activityLog: { create: (...a: unknown[]) => activityLogCreate(...a) },
    companyMember: { upsert: (...a: unknown[]) => memberUpsert(...a) },
    user: { findFirst: (...a: unknown[]) => userFindFirst(...a) },
    entitlementEvent: { findMany: (...a: unknown[]) => entitlementFindMany(...a) },
  }),
}));

const chatCompletionMock = vi.hoisted(() => vi.fn());
vi.mock("../../../services/ai-client", () => ({
  chatCompletion: (...a: unknown[]) => chatCompletionMock(...a),
}));

const resolveTenantCompletionLinkMock = vi.hoisted(() => vi.fn());
const commitTrialCompletionMock = vi.hoisted(() => vi.fn());
const refundTrialCompletionMock = vi.hoisted(() => vi.fn());
vi.mock("../../../services/provider-chain", () => ({
  resolveTenantCompletionLink: (...a: unknown[]) => resolveTenantCompletionLinkMock(...a),
  commitTrialCompletion: (...a: unknown[]) => commitTrialCompletionMock(...a),
  refundTrialCompletion: (...a: unknown[]) => refundTrialCompletionMock(...a),
}));

import { startBuildSession, continueBuildSession, confirmBuild } from "../builder";
import { ScopeStopError } from "../../pipeline/scope-stop-guard";
import { AppError } from "../../../middleware/error";

describe("startBuildSession — provider resolution honesty (D-013)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envMock.LLM_PROVIDER = "api";
    // Provider-resolution cases use a valid, empty-ledger tenant below capacity.
    tenantFindUnique.mockResolvedValue({ plan: "INDIVIDUAL", companies: [] });
    entitlementFindMany.mockResolvedValue([]);
  });

  it("rejects an expired paid ledger before spending on a builder completion despite stale tenant.plan", async () => {
    resolveTenantCompletionLinkMock.mockResolvedValue({ provider: "GROQ", source: "byok-default", config: { provider: "GROQ", model: "local-model", apiKey: "local-test-key" } });
    chatCompletionMock.mockResolvedValue({ content: JSON.stringify({ ready: false, questions: ["local question"] }), provider: "GROQ", inputTokens: 1, outputTokens: 1 });
    tenantFindUnique.mockResolvedValue({ plan: "INDIVIDUAL", companies: [] });
    entitlementFindMany.mockResolvedValue([{
      id: "local-expired-grant", source: "google", streamId: "local-google-stream",
      sourceTimestamp: new Date("2026-08-01T00:00:00Z"), type: "purchase", planTier: "INDIVIDUAL",
      expiresAt: new Date(Date.now() - 1_000), autoRenew: true,
    }]);

    await expect(startBuildSession("tenant-1", "local builder test")).resolves.toMatchObject({ status: "error", turn: 0, messages: [] });
    expect(chatCompletionMock).not.toHaveBeenCalled();
    expect(resolveTenantCompletionLinkMock).not.toHaveBeenCalled();
  });

  it.each(["INDIVIDUAL", "TEAM", "CREATOR", "PRO"])("preserves the empty-ledger %s builder baseline", async (plan) => {
    tenantFindUnique.mockResolvedValue({ plan, companies: [] });
    resolveTenantCompletionLinkMock.mockResolvedValue({ provider: "GROQ", source: "byok-default", config: { provider: "GROQ", model: "local-model", apiKey: "local-test-key" } });
    chatCompletionMock.mockResolvedValue({ content: JSON.stringify({ ready: false, questions: ["local question"] }), provider: "GROQ", inputTokens: 1, outputTokens: 1 });
    await expect(startBuildSession(`tenant-empty-${plan}`, "local builder test")).resolves.toMatchObject({ status: "clarifying" });
    expect(chatCompletionMock).toHaveBeenCalledOnce();
  });

  it("fails closed for a missing tenant before a first completion", async () => {
    tenantFindUnique.mockResolvedValue(null);
    resolveTenantCompletionLinkMock.mockResolvedValue({ provider: "GROQ", source: "byok-default", config: { provider: "GROQ", model: "local-model", apiKey: "local-test-key" } });
    chatCompletionMock.mockResolvedValue({ content: JSON.stringify({ ready: false, questions: ["local question"] }), provider: "GROQ", inputTokens: 1, outputTokens: 1 });
    await expect(startBuildSession("tenant-missing", "local builder test")).rejects.toMatchObject({ statusCode: 401 });
    expect(resolveTenantCompletionLinkMock).not.toHaveBeenCalled();
    expect(chatCompletionMock).not.toHaveBeenCalled();
  });

  it("passes a global Stop on instead of blaming the provider", async () => {
    resolveTenantCompletionLinkMock.mockResolvedValue({ provider: "GROQ", source: "trial", config: { provider: "GROQ", model: "m" } });
    const stop = new ScopeStopError("Global stop is engaged (tenant)");
    chatCompletionMock.mockRejectedValue(stop);
    await expect(startBuildSession("tenant-stopped", "local builder test")).rejects.toBe(stop);
    expect(refundTrialCompletionMock).toHaveBeenCalledWith("tenant-stopped", "trial");
  });

  it("an answer refused by the Stop uses no turn and is not kept twice", async () => {
    resolveTenantCompletionLinkMock.mockResolvedValue({ provider: "GROQ", source: "byok-default", config: { provider: "GROQ", model: "m" } });
    const question = { content: JSON.stringify({ ready: false, questions: ["which one?"] }), provider: "GROQ", inputTokens: 1, outputTokens: 1 };
    chatCompletionMock.mockReset();
    chatCompletionMock.mockResolvedValueOnce(question);
    const started = await startBuildSession("tenant-stopped", "local builder test");
    const [turn, kept] = [started.turn, started.messages.length];
    const stop = new ScopeStopError("Global stop is engaged (tenant)");
    chatCompletionMock.mockRejectedValueOnce(stop);
    await expect(continueBuildSession(started.sessionId, "tenant-stopped", "my answer")).rejects.toBe(stop);
    expect([started.turn, started.messages.length]).toEqual([turn, kept]);
    chatCompletionMock.mockResolvedValueOnce(question);
    const next = await continueBuildSession(started.sessionId, "tenant-stopped", "my answer");
    expect(next.turn).toBe(turn + 1);
    expect(next.messages.filter((m) => m.content === "my answer")).toHaveLength(1);

  });

  it("two answers at once: a refused one takes away only what it added", async () => {
    resolveTenantCompletionLinkMock.mockResolvedValue({ provider: "GROQ", source: "byok-default", config: { provider: "GROQ", model: "m" } });
    const question = { content: JSON.stringify({ ready: false, questions: ["which one?"] }), provider: "GROQ", inputTokens: 1, outputTokens: 1 };
    const stop = new ScopeStopError("Global stop is engaged (tenant)");
    chatCompletionMock.mockReset();
    chatCompletionMock.mockResolvedValueOnce(question);
    const started = await startBuildSession("tenant-stopped", "local builder test");
    const answer = (text: string) => continueBuildSession(started.sessionId, "tenant-stopped", text);
    const [turn, messages] = [started.turn, [...started.messages]];

    chatCompletionMock.mockRejectedValueOnce(stop).mockRejectedValueOnce(stop);
    const both = await Promise.allSettled([answer("one"), answer("two")]);
    expect(both.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect([started.turn, started.messages]).toEqual([turn, messages]);

    // One answered, the other refused after it: the paid reply stays.
    let refuse!: (err: Error) => void;
    chatCompletionMock.mockResolvedValueOnce(question).mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
    const [answered, refused] = [answer("one"), answer("two")];
    await answered;
    refuse(stop);
    await expect(refused).rejects.toBe(stop);
    expect([started.turn, started.messages.length]).toEqual([turn + 1, messages.length + 2]);
    expect(started.messages.some((m) => m.content === "two")).toBe(false);

    // The forced last question refused: the whole answer can be sent again.
    chatCompletionMock.mockResolvedValueOnce(question).mockRejectedValueOnce(stop);
    const [turnLast, messagesLast] = [started.turn, [...started.messages]];
    await expect(answer("last")).rejects.toBe(stop);
    expect([started.turn, started.messages]).toEqual([turnLast, messagesLast]);
  });

  it("preserves the existing error response at the company cap before a first completion", async () => {
    tenantFindUnique.mockResolvedValue({ plan: "INDIVIDUAL", companies: Array.from({ length: 5 }, (_, index) => ({ id: `co-${index}` })) });
    await expect(startBuildSession("tenant-full", "local builder test")).resolves.toMatchObject({ status: "error", turn: 0, messages: [] });
    expect(resolveTenantCompletionLinkMock).not.toHaveBeenCalled();
    expect(chatCompletionMock).not.toHaveBeenCalled();
  });

  it.each(["INDIVIDUAL", "TEAM"])("denies %s expiry between turns inside the one-hour session before completion or session mutation", async (plan) => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-10-01T22:00:00Z"));
      tenantFindUnique.mockResolvedValue({ plan, companies: [] });
      entitlementFindMany.mockResolvedValue([{
        id: "expiring", source: "google", streamId: "mobile", sourceTimestamp: new Date("2026-10-01T21:00:00Z"),
        type: "purchase", planTier: plan, expiresAt: new Date("2026-10-01T22:01:00Z"), autoRenew: true,
      }]);
      resolveTenantCompletionLinkMock.mockResolvedValue({ provider: "GROQ", source: "byok-default", config: { provider: "GROQ", model: "local-model", apiKey: "local-test-key" } });
      chatCompletionMock.mockResolvedValue({ content: JSON.stringify({ ready: false, questions: ["local question"] }), provider: "GROQ", inputTokens: 1, outputTokens: 1 });
      const tenantId = `tenant-expiring-${plan}`;
      const session = await startBuildSession(tenantId, "local builder test");
      const previousMessages = session.messages.map((message) => ({ ...message }));
      const previousTurn = session.turn;
      vi.setSystemTime(new Date("2026-10-01T22:02:00Z"));
      vi.clearAllMocks();

      await expect(continueBuildSession(session.sessionId, tenantId, "new answer")).rejects.toMatchObject({ statusCode: 402 });
      expect(resolveTenantCompletionLinkMock).not.toHaveBeenCalled();
      expect(chatCompletionMock).not.toHaveBeenCalled();
      expect(session.messages).toEqual(previousMessages);
      expect(session.turn).toBe(previousTurn);
      expect(session.status).toBe("clarifying");
      expect(entitlementFindMany).toHaveBeenCalledWith({ where: { tenantId } });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["INDIVIDUAL", "TEAM", "CREATOR", "PRO"])("preserves empty-ledger %s continuation below company capacity", async (plan) => {
    tenantFindUnique.mockResolvedValue({ plan, companies: [] });
    resolveTenantCompletionLinkMock.mockResolvedValue({ provider: "GROQ", source: "byok-default", config: { provider: "GROQ", model: "local-model", apiKey: "local-test-key" } });
    chatCompletionMock.mockResolvedValue({ content: JSON.stringify({ ready: false, questions: ["local question"] }), provider: "GROQ", inputTokens: 1, outputTokens: 1 });
    const tenantId = `tenant-continuing-${plan}`;
    const session = await startBuildSession(tenantId, "local builder test");
    vi.clearAllMocks();
    await expect(continueBuildSession(session.sessionId, tenantId, "new answer")).resolves.toMatchObject({ status: "clarifying", turn: 2 });
    expect(entitlementFindMany).toHaveBeenCalledWith({ where: { tenantId } });
    expect(chatCompletionMock).toHaveBeenCalledOnce();
  });

  it.each(["missing", "full"])("denies continuation for a %s tenant before completion or session mutation", async (state) => {
    resolveTenantCompletionLinkMock.mockResolvedValue({ provider: "GROQ", source: "byok-default", config: { provider: "GROQ", model: "local-model", apiKey: "local-test-key" } });
    chatCompletionMock.mockResolvedValue({ content: JSON.stringify({ ready: false, questions: ["local question"] }), provider: "GROQ", inputTokens: 1, outputTokens: 1 });
    const tenantId = `tenant-continuation-${state}`;
    const session = await startBuildSession(tenantId, "local builder test");
    const previousMessages = session.messages.map((message) => ({ ...message }));
    tenantFindUnique.mockResolvedValue(state === "missing" ? null : { plan: "INDIVIDUAL", companies: Array.from({ length: 5 }, (_, index) => ({ id: `co-${index}` })) });
    vi.clearAllMocks();

    await expect(continueBuildSession(session.sessionId, tenantId, "new answer")).rejects.toMatchObject({ statusCode: state === "missing" ? 401 : 402 });
    expect(resolveTenantCompletionLinkMock).not.toHaveBeenCalled();
    expect(chatCompletionMock).not.toHaveBeenCalled();
    expect(session.messages).toEqual(previousMessages);
    expect(session.turn).toBe(1);
  });

  it("HONESTY: ineligible tenant → actionable 400 AppError, chatCompletion NEVER called (no system spend)", async () => {
    resolveTenantCompletionLinkMock.mockRejectedValue(
      new Error("No AI provider configured. Please add an API key in Settings → AI Provider."),
    );

    await expect(startBuildSession("tenant-1", "a TikTok content factory for indie game devs")).rejects.toMatchObject(
      { statusCode: 400 } satisfies Partial<AppError>,
    );
    expect(chatCompletionMock).not.toHaveBeenCalled();
    expect(commitTrialCompletionMock).not.toHaveBeenCalled();
  });

  it("eligible/BYOK tenant: resolved config is threaded straight into chatCompletion, unchanged", async () => {
    const resolvedConfig = { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-1" };
    resolveTenantCompletionLinkMock.mockResolvedValue({ provider: "GROQ", source: "byok-default", config: resolvedConfig });
    chatCompletionMock.mockResolvedValue({
      content: JSON.stringify({ ready: false, questions: ["What platform — TikTok, YouTube, or both?"] }),
      inputTokens: 12,
      outputTokens: 9,
      provider: "GROQ",
      model: "llama-3.3-70b-versatile",
    });

    const session = await startBuildSession("tenant-1", "a TikTok content factory for indie game devs");

    expect(resolveTenantCompletionLinkMock).toHaveBeenCalledWith("tenant-1");
    expect(chatCompletionMock).toHaveBeenCalledWith(resolvedConfig, expect.any(String), expect.any(Array), 4096);
    expect(session.status).toBe("clarifying");
    // BYOK source → the trial counter must not be committed.
    expect(commitTrialCompletionMock).toHaveBeenCalledWith(
      "tenant-1", "byok-default", expect.objectContaining({ provider: "GROQ", model: "llama-3.3-70b-versatile" }),
    );
  });

  it("trial-served build: commits the run-based counter after a successful serve", async () => {
    resolveTenantCompletionLinkMock.mockResolvedValue({
      provider: "GROQ",
      source: "trial",
      config: { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-trial" },
    });
    chatCompletionMock.mockResolvedValue({
      content: JSON.stringify({ ready: false, questions: ["What platform — TikTok, YouTube, or both?"] }),
      inputTokens: 12,
      outputTokens: 9,
      provider: "GROQ",
      model: "llama-3.3-70b-versatile",
    });

    await startBuildSession("tenant-1", "a TikTok content factory for indie game devs");

    expect(commitTrialCompletionMock).toHaveBeenCalledWith(
      "tenant-1", "trial", expect.objectContaining({ provider: "GROQ", model: "llama-3.3-70b-versatile" }),
    );
  });

  it("REFUND: trial-served build throws → the reservation is refunded, not committed or stranded", async () => {
    resolveTenantCompletionLinkMock.mockResolvedValue({
      provider: "GROQ",
      source: "trial",
      config: { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-trial" },
    });
    chatCompletionMock.mockRejectedValue(new Error("GROQ timeout after 30s"));

    await expect(
      startBuildSession("tenant-1", "a TikTok content factory for indie game devs"),
    ).rejects.toThrow();

    expect(commitTrialCompletionMock).not.toHaveBeenCalled();
    expect(refundTrialCompletionMock).toHaveBeenCalledWith("tenant-1", "trial");
  });

  it("confirm rechecks capacity after the AI session and writes nothing when the plan is full", async () => {
    resolveTenantCompletionLinkMock.mockResolvedValue({
      provider: "GROQ", source: "byok-default",
      config: { provider: "GROQ", model: "test-model", apiKey: "synthetic" },
    });
    chatCompletionMock.mockResolvedValue({
      content: JSON.stringify({ ready: false, questions: ["What is the audience?"] }),
      inputTokens: 1, outputTokens: 1, provider: "GROQ", model: "test-model",
    });
    const session = await startBuildSession("tenant-1", "a test studio for launch readiness");
    // The builder keeps this exact session object in its in-memory map. Move
    // it to the confirm stage without exercising buildSpec's dynamic require.
    session.status = "ready";
    session.companySpec = {
      name: "Test Studio", slug: "test-studio", description: "Test",
      primitives: ["CONTENT"], agents: [], pipelines: [],
      config: { autoSelection: true, webhookSecret: "seeded", intakeSources: { github: {} } } as any,
    };
    expect(session.status).toBe("ready");
    queryRaw.mockResolvedValue([{ plan: "MANUAL_REVIEW" }]);
    companyCount.mockResolvedValue(0);

    await expect(confirmBuild(session.sessionId, "tenant-1", undefined, { role: "OWNER" })).rejects.toMatchObject({ statusCode: 402 });
    expect(companyCount).toHaveBeenCalledWith({ where: { tenantId: "tenant-1" } });
    expect(companyCreate).not.toHaveBeenCalled();
    expect(agentCreate).not.toHaveBeenCalled();
    expect(pipelineCreate).not.toHaveBeenCalled();
    expect(activityLogCreate).not.toHaveBeenCalled();

    queryRaw.mockResolvedValue([{ plan: "INDIVIDUAL" }]);
    companyCount.mockResolvedValue(4);
    companyCreate.mockResolvedValue({ id: "co-1", name: "Test Studio" });
    activityLogCreate.mockResolvedValue({});
    userFindFirst.mockResolvedValue({ id: "user-1" });
    memberUpsert.mockResolvedValue({});
    const created = await confirmBuild(session.sessionId, "tenant-1", "user-1", { role: "OWNER" });
    expect(created.status).toBe("created");
    expect(created.companyId).toBe("co-1");
    expect(companyCreate).toHaveBeenCalledOnce();
    // ENT-07 c: the model's spec cannot seed server-owned config keys
    expect(companyCreate.mock.calls[0][0].data.config).toEqual({ autoSelection: true });
    // BRA-P2-07: oluşturan aynı tx'te OWNER
    expect(memberUpsert).toHaveBeenCalledOnce();
    expect(memberUpsert.mock.calls[0][0].create).toMatchObject({ tenantId: "tenant-1", companyId: "co-1", userId: "user-1", role: "OWNER" });
  });

  // BRA-217: the model chose these tools, the MEMBER did not type them: the elevated one is dropped, not stored.
  it("confirm by a MEMBER stores no elevated tool from the model's spec", async () => {
    resolveTenantCompletionLinkMock.mockResolvedValue({
      provider: "GROQ", source: "byok-default",
      config: { provider: "GROQ", model: "test-model", apiKey: "synthetic" },
    });
    chatCompletionMock.mockResolvedValue({
      content: JSON.stringify({ ready: false, questions: ["What is the audience?"] }),
      inputTokens: 1, outputTokens: 1, provider: "GROQ", model: "test-model",
    });
    const session = await startBuildSession("tenant-1", "a test studio for tool policy");
    session.status = "ready";
    session.companySpec = {
      name: "Test Studio", slug: "test-studio", description: "Test", primitives: ["CONTENT"], pipelines: [], config: {},
      agents: [{ name: "Ops", role: "ops", systemPrompt: "Run ops.", tools: ["ad_spend", "recall_memory", "ghost_tool"] }],
    } as any;
    queryRaw.mockResolvedValue([{ plan: "INDIVIDUAL" }]);
    companyCount.mockResolvedValue(0);
    companyCreate.mockResolvedValue({ id: "co-2", name: "Test Studio" });
    activityLogCreate.mockResolvedValue({});
    userFindFirst.mockResolvedValue({ id: "user-1" });
    memberUpsert.mockResolvedValue({});
    agentCreate.mockResolvedValue({});
    await confirmBuild(session.sessionId, "tenant-1", "user-1", { role: "MEMBER" });
    expect(agentCreate.mock.calls[0][0].data.tools).toEqual(["recall_memory"]);
  });
});

describe("OTO-10 builder schedule preview", () => {
  const actor = { role: "OWNER" };
  function answer(schedule: unknown, trigger = "SCHEDULED") {
    chatCompletionMock.mockResolvedValueOnce({ content: JSON.stringify({
      ready: true, company: { name: "Demo", pipelines: [{
        name: "Report", trigger, schedule, schedulePreview: { timeZone: "forged" },
      }] },
    }) });
  }
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-08T06:59:00Z"));
    envMock.SCHEDULER_TZ = "America/New_York";
    tenantFindUnique.mockResolvedValue({ plan: "INDIVIDUAL", companies: [] });
    entitlementFindMany.mockResolvedValue([]);
    queryRaw.mockResolvedValue([{ plan: "INDIVIDUAL" }]);
    companyCount.mockResolvedValue(0);
    companyCreate.mockResolvedValue({ id: "demo", name: "Demo" });
    resolveTenantCompletionLinkMock.mockResolvedValue({
      provider: "GROQ", source: "byok-default", config: { provider: "GROQ", model: "test-model", apiKey: "synthetic" },
    });
  });
  afterEach(() => {
    envMock.SCHEDULER_TZ = "UTC";
    vi.useRealTimers();
  });

  it.each([
    ["2026-03-08T06:59:00Z", "30 2 * * *", "2026-03-08T07:30:00.000Z", "2026-03-08 03:30:00"],
    ["2026-11-01T04:59:00Z", "30 1 * * *", "2026-11-01T05:30:00.000Z", "2026-11-01 01:30:00"],
    ["2026-11-01T05:31:00Z", "30 1 * * *", "2026-11-02T06:30:00.000Z", "2026-11-02 01:30:00"],
  ])("uses the scheduler DST occurrence at %s and persists only the reviewed pattern", async (now, pattern, nextFireAt, nextFireLocal) => {
    vi.setSystemTime(new Date(now));
    answer("  " + pattern + "  ");
    const tenant = "dst-" + now;
    const session = await startBuildSession(tenant, "daily report");
    expect(session.companySpec?.pipelines[0].schedulePreview).toEqual({
      pattern, timeZone: "America/New_York", nextFireAt, nextFireLocal,
    });
    expect(pipelineCreate).not.toHaveBeenCalled();
    await confirmBuild(session.sessionId, tenant, undefined, actor);
    expect(pipelineCreate.mock.calls[0][0].data).toMatchObject({ trigger: "SCHEDULED", schedule: pattern });
    expect(pipelineCreate.mock.calls[0][0].data).not.toHaveProperty("schedulePreview");
  });

  it.each(["0 25 * * *", "0 0 31 2 *", "*/0 * * * *", "0 9 * * * extra extra", "", null, 1])(
    "rejects invalid scheduled time %j before showing a ready spec", async value => {
      answer(value);
      await expect(startBuildSession("invalid", "report")).rejects.toMatchObject({ code: "INVALID_BUILD_SCHEDULE" });
      expect(companyCreate).not.toHaveBeenCalled();
    });
  it("rejects an invalid scheduler zone instead of using the process zone", async () => {
    envMock.SCHEDULER_TZ = "Not/AZone";
    answer("0 9 * * *");
    await expect(startBuildSession("bad-zone", "report")).rejects.toMatchObject({ statusCode: 400 });
  });
  it("does not preview a stray schedule on a manual trigger", async () => {
    answer("0 9 * * *", "MANUAL");
    const session = await startBuildSession("manual", "report");
    expect(session.companySpec?.pipelines[0].schedulePreview).toBeUndefined();
    expect(session.companySpec?.pipelines[0].schedule).toBeUndefined();
  });
  it("reserves the ready session before a competing confirmation can start", async () => {
    answer("0 9 * * *");
    const { sessionId } = await startBuildSession("race", "report");
    const first = confirmBuild(sessionId, "race", undefined, actor);
    await expect(confirmBuild(sessionId, "race", undefined, actor)).rejects.toMatchObject({ statusCode: 409 });
    await expect(first).resolves.toMatchObject({ status: "created" });
    expect(companyCreate).toHaveBeenCalledOnce();
  });

  it("refuses an expired session after waiting even when its next tick is still ahead", async () => {
    answer("0 9 * * *");
    const { sessionId } = await startBuildSession("timeout", "report");
    queryRaw.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date("2026-03-08T08:00:00Z"));
      return [{ plan: "INDIVIDUAL" }];
    });
    await expect(confirmBuild(sessionId, "timeout", undefined, actor)).rejects.toMatchObject({ statusCode: 404 });
    expect(companyCreate).not.toHaveBeenCalled();
  });

  it.each(["zone", "pattern", "expired", "during write"])("requires fresh review after %s", async change => {
    const tenant = "stale-" + change;
    chatCompletionMock.mockResolvedValueOnce({ content: JSON.stringify({ ready: false, questions: ["When?"] }) });
    const start = await startBuildSession(tenant, "report");
    answer("0 3 * * *");
    const session = await continueBuildSession(start.sessionId, tenant, "3 am");
    expect(session.companySpec?.pipelines[0].schedulePreview?.nextFireAt).toBe("2026-03-08T07:00:00.000Z");
    const expire = () => vi.setSystemTime(new Date("2026-03-08T07:00:00Z"));
    if (change === "zone") envMock.SCHEDULER_TZ = "UTC";
    if (change === "pattern") session.companySpec!.pipelines[0].schedule = "0 3 * * SUN";
    if (change === "expired") expire();
    if (change === "during write") pipelineCreate.mockImplementationOnce(() => { expire(); });
    await expect(confirmBuild(session.sessionId, tenant, undefined, actor))
      .rejects.toMatchObject({ statusCode: 409, code: "STALE_BUILD_SCHEDULE" });
    expect(session.status).toBe("ready");
    if (change !== "during write") expect(companyCreate).not.toHaveBeenCalled();
  });
});

describe("local claude builder: environment and output", () => {
  afterEach(() => {
    envMock.LLM_PROVIDER = "api";
    vi.doUnmock("node:child_process");
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([0, 1])("exit %i: the program gets its sign-in, no other key and no tool of its own, and no key comes back", async (code) => {
    tenantFindUnique.mockResolvedValue({ plan: "INDIVIDUAL", companies: [] });
    entitlementFindMany.mockResolvedValue([]);
    envMock.LLM_PROVIDER = "local";
    vi.stubEnv("GROQ_API_KEY", "invented-groq");
    vi.stubEnv("ANTHROPIC_API_KEY", "invented-sign-in");
    vi.resetModules();
    let got: Record<string, string> = {};
    const spawn = vi.fn((_command: string, args: string[], options: { env: Record<string, string> }) => {
      got = options.env;
      expect(args[args.indexOf("--tools") + 1]).toBe("");
      expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toMatchObject({ permissions: { deny: ["Read"] } });
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), kill: vi.fn() });
      child.stdin.resume().on("end", () => {
        // The sign-in first: the error keeps only the beginning.
        const all = JSON.stringify({ ANTHROPIC_API_KEY: got.ANTHROPIC_API_KEY, ...got });
        child.stdout.emit("data", Buffer.from(JSON.stringify({ result: "What is it for? " + all })));
        child.stderr.emit("data", Buffer.from("refused " + all));
        child.emit("close", code);
      });
      return child;
    });
    vi.doMock("node:child_process", () => ({ spawn }));
    const local = await import("../builder");
    const said = await local.startBuildSession("tenant-local", "local builder test").then(session => session.messages[1]!.content, (err: Error) => err.message);
    expect(got).toMatchObject({ PATH: process.env.PATH, ANTHROPIC_API_KEY: "invented-sign-in" });
    expect(got).not.toHaveProperty("GROQ_API_KEY");
    expect(said).toContain(code ? "refused" : "What is it for?");
    expect(said).toContain("[REDACTED]");
    expect(said).not.toMatch(/invented/);
  });
});

describe("ONY-09 d: local claude builder under EGRESS_RULES_ENFORCE", () => {
  const spawn = vi.fn((..._args: unknown[]) => { throw new Error("spawned"); });
  afterEach(() => {
    envMock.LLM_PROVIDER = "api";
    vi.doUnmock("node:child_process");
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each([["true", 0, "is refused while EGRESS_RULES_ENFORCE is on"], ["false", 1, "spawned"]] as const)(
    "flag %s: the program is started %i times", async (flag, starts, reason) => {
      spawn.mockClear();
      tenantFindUnique.mockResolvedValue({ plan: "INDIVIDUAL", companies: [] });
      entitlementFindMany.mockResolvedValue([]);
      envMock.LLM_PROVIDER = "local";
      vi.stubEnv("EGRESS_RULES_ENFORCE", flag);
      vi.resetModules();
      vi.doMock("node:child_process", () => ({ spawn }));
      const local = await import("../builder");
      await expect(local.startBuildSession("tenant-local", "local builder test")).rejects.toThrow(reason);
      expect(spawn).toHaveBeenCalledTimes(starts);
    });
});
