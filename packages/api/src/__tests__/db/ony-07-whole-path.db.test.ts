/**
 * BRA-503 ONY-07, the whole path with every switch ON: PENDING_ADVISORY_READ, EXACT_ACTION_APPROVAL and RUN_BUDGET_SOURCE. Real
 * Postgres, real Redis queue and worker, the real HTTP routes for the start, the advice and the decision. Stand-ins: the model
 * (each step asks for the same picture once) and the picture provider. Nothing leaves the machine. Runs as the schema owner and
 * as aicos_app.
 *
 *   P1  two parallel steps ask for the SAME paid call at the same moment: two cards, each names its own agent, the advice reads
 *       each agent's own month, and each approval pays for exactly one call
 *   P2  the same when the second step asks only after the first card already made the run wait
 *   P4  with RUN_TASK_EFFECTS on, two approved twins still make one call: the second is refused, not paid
 *   P3  the advice says what would refuse the call now; it never decides, and it is closed for others and with the switch off
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const model = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async original => ({
  ...await original<typeof import("../../modules/agent/claude")>(), runAgentLoop: (...a: unknown[]) => model(...a),
}));
vi.mock("../../modules/agent/tool-policy-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/tool-policy-config")>();
  // the real table has paid:false on every plan: opening it is a founder decision and a step of the roll-out
  const tiers = new Proxy(actual.TOOL_TIERS_BY_PLAN as object, {
    get: (t, k) => (k === "INDIVIDUAL" || k === "TEAM" ? { ...((t as Record<string, object>)[k]), paid: true } : (t as Record<string, unknown>)[k as string]),
  });
  return { ...actual, TOOL_TIERS_BY_PLAN: tiers };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const ON = ["PENDING_ADVISORY_READ", "EXACT_ACTION_APPROVAL", "RUN_BUDGET_SOURCE"];
const OFF = ["PROVIDER_SPEND_CAP", "WORK_SESSIONS", "STEP_APPROVAL_GATE", "RUN_COST_CONSENT", "RUN_TASK_EFFECTS"];
const TOOL = "generate_image";
const PRICE = 80_000;
const LIMITS = { alpha: 10, beta: 5 } as const;
type Role = keyof typeof LIMITS;
const LONG = 180_000;

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 60_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timeout waiting for ${what}`);
    await new Promise(r => setTimeout(r, 100));
  }
}

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("ONY-07 the whole path of the approval advice, every switch on", () => {
  let db: PrismaClient;
  let seed: Seed;
  let server: Server;
  let base: string;
  let userId: string;
  const agents = {} as Record<Role, string>;
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseLock: (() => Promise<void>) | undefined;
  const signing = randomUUID() + randomUUID();
  const http = globalThis.fetch;
  const provider = vi.fn();
  /** Runs before the tool call of a step: how the two steps are interleaved. */
  let before: (role: Role, runId: string) => Promise<void> = async () => undefined;

  beforeAll(async () => {
    releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!, 600_000);
    for (const flag of ON) vi.stubEnv(flag, "true");
    for (const flag of OFF) vi.stubEnv(flag, "false");
    vi.stubEnv("JWT_SECRET", signing);
    vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
      provider(url, JSON.parse(init.body));
      return new Response(JSON.stringify({ data: [{ url: "https://img.example.invalid/x.png" }] }), { status: 200 });
    });
    db = makeClient();
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { approvalRouter } = await import("../../modules/approval/router");
    const { errorHandler } = await import("../../middleware/error");
    const { createPaidSpend } = await import("../../modules/approval/paid-spend");
    const { executeTool } = await import("../../modules/agent/tool-executor");
    const { ApprovalPauseInterrupt } = await import("../../modules/agent/claude");
    const app = express();
    app.use(express.json());
    app.use("/pipelines", pipelineRouter);
    app.use("/approvals", approvalRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

    // Each step asks for the same picture once, as runAgentLoop would hand it on; after the resume it has nothing more to do.
    model.mockImplementation(async (params: { userMessage: string; resumeMessages?: unknown[]; govContext: Record<string, unknown> }) => {
      const done = { finalContent: "done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };
      if (params.resumeMessages) return done;
      const gov = params.govContext;
      const runId = gov.runId as string;
      const step = await db.runStep.findUniqueOrThrow({ where: { id: gov.runStepId as string } });
      await before(step.agentId === agents.alpha ? "alpha" : "beta", runId);
      const share = gov.spendBudget as { limitMicros: number | null; seedMicros: number };
      const spend = createPaidSpend({ ...share, loopLlmMicros: () => 0, onCharge: () => {} });
      const input = { companyId: seed.companyId, prompt: "a cat", size: "1024x1024" };
      const out = await executeTool(TOOL, input, { ...(gov as object), spend } as never);
      if (out.status !== "PENDING_APPROVAL") return { ...done, finalContent: out.error ?? "ran" };
      const error = approvalPauseText(out.approvalId);
      await db.runStep.update({ where: { id: step.id }, data: { transcript: { messages: [
        { role: "user", content: params.userMessage },
        { role: "assistant", content: "calling", toolCalls: [{ id: "c1", name: TOOL, input }] },
        { role: "tool", toolCallId: "c1", content: JSON.stringify({ error }) },
      ] } as never } });
      throw new ApprovalPauseInterrupt(runId, [out.approvalId as string], 0, [{ content: "calling", inputTokens: 1, outputTokens: 1, costUsd: 0,
        stopReason: "tool_calls", toolCalls: [{ id: "c1", name: TOOL, input, output: null, durationMs: 1, error }] }] as never);
    });
    ({ closeWorkers } = await import("../../lib/queue"));
    (await import("../../modules/pipeline/runner")).initPipelineRunner();
  }, 600_000);
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    await new Promise(done => server ? server.close(done) : done(undefined));
    await db.$disconnect();
    await releaseLock?.();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }, LONG);
  beforeEach(async () => {
    provider.mockClear();
    // Spend rows go only with their tenant: a tenant of its own gives every test an empty counter per minute.
    seed = await seedTenant(db, "ony07p");
    const { tenantId, companyId, pipelineId } = seed;
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: userId + "@example.invalid" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    const { encryptForTenant } = await import("../../lib/encryption");
    await db.integration.create({ data: { companyId, provider: "OPENAI", status: "ACTIVE", credentials: encryptForTenant(JSON.stringify({ apiKey: "synthetic-only" }), tenantId) } });
    for (const role of Object.keys(LIMITS) as Role[]) {
      ({ id: agents[role] } = await db.agent.create({ data: { companyId, name: role, role, systemPrompt: "t", tools: [TOOL], autonomy: "AUTONOMOUS" } }));
      await setLimit(role, LIMITS[role]);
    }
    await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [
      { name: "one", agentRole: "alpha", order: 0 }, { name: "two", agentRole: "beta", order: 0 },
    ] } });
  });
  afterEach(() => dropTenants(db, [seed.tenantId]));

  async function setLimit(role: Role, usd: number) {
    await db.agent.update({ where: { id: agents[role] }, data: { monthlyBudgetUsd: usd } });
    await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: userId, action: "agent.budget.update", resource: "agent", resourceId: agents[role], details: { monthlyBudgetUsd: usd } } });
  }
  const call = async (method: string, path: string, body?: unknown, role = "OWNER", as = userId) => {
    const answer = await http(base + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { "Content-Type": "application/json",
      Authorization: "Bearer " + jwt.sign({ userId: as, tenantId: seed.tenantId, role }, signing) } });
    return { status: answer.status, cache: answer.headers.get("cache-control"), body: await answer.json() as Record<string, never> & { id: string } };
  };
  const advice = (id: string, role?: string, as?: string) => call("GET", `/approvals/${id}/advice`, undefined, role, as);
  const decide = async (id: string) => expect((await call("POST", `/approvals/${id}/decide`, { decision: "APPROVED" })).status).toBeLessThan(300);
  const runOf = (id: string) => db.run.findUniqueOrThrow({ where: { id } });
  const cardsOf = (runId: string) => db.approval.findMany({ where: { runId, tenantId: seed.tenantId }, orderBy: { createdAt: "asc" } });
  const start = async () => {
    const answer = await call("POST", `/pipelines/${seed.pipelineId}/run`, {});
    expect(answer.status).toBeLessThan(300);
    return answer.body.id;
  };
  /** The two cards of the run by the agent whose step each one names, once both steps are parked. */
  async function twoCards(runId: string) {
    await waitFor(async () => (await runOf(runId)).status === "WAITING_APPROVAL" &&
      (await db.runStep.count({ where: { runId, status: "PENDING" } })) === 2, "both steps to wait");
    const steps = new Map((await db.runStep.findMany({ where: { runId } })).map(s => [s.id, s.agentId]));
    const cards = await cardsOf(runId);
    expect(cards).toHaveLength(2);
    expect(new Set(cards.map(c => c.actionHash)).size).toBe(1); // the very same action
    const of = (role: Role) => cards.find(c => steps.get((c.metadata as { paidAgentStep: string }).paidAgentStep) === agents[role])!;
    expect(of("alpha") && of("beta")).toBeTruthy();
    return { alpha: of("alpha"), beta: of("beta") };
  }
  async function bothRunOnce(runId: string, cards: Record<Role, { id: string }>) {
    await decide(cards.alpha.id);
    await decide(cards.beta.id);
    const run = await waitFor(async () => { const r = await runOf(runId); return ["FAILED", "COMPLETED", "CANCELLED"].includes(r.status) && r; }, "the end of the run");
    expect(run.status).toBe("COMPLETED");
    expect(provider).toHaveBeenCalledTimes(2);
    for (const card of await cardsOf(runId)) {
      expect(card.consumedAt).not.toBeNull();
      expect(card.metadata).toMatchObject({ execution: { state: "RAN" } });
    }
    const spend = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: runId, action: "tool.spend" } });
    expect(new Set(spend.map(s => (s.details as { approvalId: string }).approvalId))).toEqual(new Set([cards.alpha.id, cards.beta.id]));
  }

  it("P1 two steps at the same moment: a card each, each agent's own month, one call per approval", async () => {
    let here = 0;
    before = async () => { here += 1; await waitFor(async () => here === 2, "the other step"); };
    const runId = await start();
    const cards = await twoCards(runId);
    for (const role of ["alpha", "beta"] as const) {
      const answer = await advice(cards[role].id);
      expect(answer).toMatchObject({ status: 200, cache: "private, no-store" });
      expect(answer.body).toMatchObject({
        version: "pending-advisory.v1", authority: "none", approvalId: cards[role].id, restriction: "require-approval", refusedBy: [],
        unchecked: ["agent_tool_list", "run_stops"], agent: "limit_set",
        budget: { state: "within", limitMicros: "5000000", estimateMicros: String(PRICE) },
        agentMonth: { state: "within", limitMicros: String(LIMITS[role] * 1_000_000), usedMicros: "0" },
      });
      expect(JSON.stringify(answer.body)).not.toMatch(/nonce|actionHash|evision"/);
    }
    expect(provider).not.toHaveBeenCalled();
    await bothRunOnce(runId, cards);
    // decided: nothing left to advise on
    expect((await advice(cards.alpha.id)).status).toBe(404);
  }, LONG);

  it("P2 the second step asks when the run already waits for the first card: still its own card", async () => {
    before = async () => undefined;
    const earlier = await start();
    await bothRunOnce(earlier, await twoCards(earlier));
    provider.mockClear();
    before = async (role, runId) => { if (role === "beta") await waitFor(async () => (await runOf(runId)).status === "WAITING_APPROVAL", "the first card"); };
    const runId = await start();
    const cards = await twoCards(runId);
    // each agent's month now holds what the run before paid for
    expect(Number((await advice(cards.beta.id)).body.agentMonth["usedMicros"])).toBeGreaterThanOrEqual(PRICE);
    await bothRunOnce(runId, cards);
  }, LONG);

  it("P4 with task effects on, both twins approved: one call, one payment, the other card is not spent", async () => {
    vi.stubEnv("RUN_TASK_EFFECTS", "true");
    try {
      before = async () => undefined;
      const runId = await start();
      const cards = await twoCards(runId);
      for (const role of ["alpha", "beta"] as const) expect((await advice(cards[role].id)).body).toMatchObject({ refusedBy: [] });
      await decide(cards.alpha.id);
      await decide(cards.beta.id);
      await waitFor(async () => ["FAILED", "COMPLETED", "CANCELLED"].includes((await runOf(runId)).status), "the end of the run");
      expect(provider).toHaveBeenCalledTimes(1);
      expect((await cardsOf(runId)).filter(c => c.consumedAt)).toHaveLength(1);
      expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: runId, action: "tool.spend" } })).toBe(1);
    } finally {
      vi.stubEnv("RUN_TASK_EFFECTS", "false");
    }
  }, LONG);

  it("P3 a refusal is named before anyone decides; the read decides nothing and is closed to others", async () => {
    before = async () => undefined;
    const runId = await start();
    const cards = await twoCards(runId);
    const refusals = async (id = cards.beta.id) => (await advice(id)).body;

    await setLimit("beta", 0.01); // below the price: beta's own month refuses, alpha's card is only stopped by the run's shared limits
    expect(await refusals()).toMatchObject({ restriction: "deny", refusedBy: ["agent_month", "monthly_limit"], agentMonth: { state: "over", limitMicros: "10000" } });
    expect((await refusals(cards.alpha.id))).toMatchObject({ agentMonth: { state: "within" }, refusedBy: ["monthly_limit"] });
    await setLimit("beta", LIMITS.beta);
    await db.integration.updateMany({ where: { companyId: seed.companyId }, data: { status: "EXPIRED" } });
    expect(await refusals()).toMatchObject({ restriction: "deny", refusedBy: ["provider_key"] });
    await db.integration.updateMany({ where: { companyId: seed.companyId }, data: { status: "ACTIVE" } });
    expect(await refusals()).toMatchObject({ restriction: "require-approval", refusedBy: [] });

    const member = randomUUID();
    await db.user.create({ data: { id: member, tenantId: seed.tenantId, role: "MEMBER", email: member + "@example.invalid" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: member } });
    const outsider = randomUUID();
    await db.user.create({ data: { id: outsider, tenantId: seed.tenantId, role: "ADMIN", email: outsider + "@example.invalid" } });
    expect((await advice(cards.beta.id, "ADMIN", outsider)).status).toBe(404); // not a member of the company
    expect((await advice(cards.beta.id, "MEMBER", member)).status).toBe(403); // may not decide, so gets no advice either
    vi.stubEnv("PENDING_ADVISORY_READ", "false");
    expect((await advice(cards.beta.id)).status).toBe(404);
    expect((await advice(cards.beta.id, "MEMBER", member)).status).toBe(404);
    vi.stubEnv("PENDING_ADVISORY_READ", "true");

    for (const card of await cardsOf(runId)) expect(card).toMatchObject({ status: "PENDING", consumedAt: null, decidedBy: null });
    expect((await runOf(runId)).status).toBe("WAITING_APPROVAL");
    expect(provider).not.toHaveBeenCalled();
  }, LONG);
});
