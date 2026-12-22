/**
 * ENT-06 (BRA-489), the whole path with every switch ON: RUN_BUDGET_SOURCE, MCP_SPEND_PARITY, MCP_RUN_AUTHORITY,
 * EXACT_ACTION_APPROVAL and CONNECTOR_SPEND_TABLE. Real Postgres, real Redis queue and worker, the real HTTP routes for the start,
 * the signed webhook and the decision. Stand-ins: the model (it asks for the tool once), the provider identity and the MCP
 * transport. Nothing leaves the machine. Runs as the schema owner and as aicos_app.
 *
 *   W1  start by hand → budget from the project limit → card at what is left of the cap → decision → ONE call → the cost is on the
 *       spend row, in the connector's own table, and lowers the next budget and the next card
 *   W2  the limit is lowered while a card waits: the approved call does not run and nothing is spent
 *   W3  a webhook run gets no budget and no paid tool; with the month used up its step does not start
 */
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import type { ToolDefinition } from "../../modules/agent/registry";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const subject = "a".repeat(64);
vi.mock("../../modules/marketplace/github-subject", async original => ({
  ...await original<typeof import("../../modules/marketplace/github-subject")>(), githubSubject: vi.fn(async () => subject),
}));
const wire = vi.hoisted(() => vi.fn());
vi.mock("../../lib/mcp", async original => ({ ...await original<typeof import("../../lib/mcp")>(), callTool: wire }));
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

const ON = ["RUN_BUDGET_SOURCE", "MCP_SPEND_PARITY", "MCP_RUN_AUTHORITY", "EXACT_ACTION_APPROVAL", "CONNECTOR_SPEND_TABLE"];
const OFF = ["PROVIDER_SPEND_CAP", "WORK_SESSIONS", "STEP_APPROVAL_GATE", "RUN_COST_CONSENT"];
const CAP = 4;
const LIMIT = 20;
const LONG = 180_000;

type Loop = { userMessage: string; resumeMessages?: unknown[]; extraTools?: Map<string, ToolDefinition>; govContext: Record<string, unknown> };

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 60_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timeout waiting for ${what}`);
    await new Promise(r => setTimeout(r, 100));
  }
}

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("ENT-06 the whole path of a paid connector tool, every switch on", () => {
  let db: PrismaClient;
  let seed: Seed;
  let server: Server;
  let base: string;
  let userId: string;
  let agentId: string;
  let slug: string;
  let toolName: string;
  let installId: string;
  let companySlug: string;
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseLock: (() => Promise<void>) | undefined;
  const secret = randomUUID();
  const key = randomUUID() + randomUUID();
  const http = globalThis.fetch;
  /** What each run's first turn saw of the connector tool. */
  const offered = new Map<string, boolean>();

  beforeAll(async () => {
    releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!, 600_000);
    for (const flag of ON) vi.stubEnv(flag, "true");
    for (const flag of OFF) vi.stubEnv(flag, "false");
    vi.stubEnv("JWT_SECRET", key);
    vi.stubGlobal("fetch", async () => { throw new Error("No outbound traffic"); });
    db = makeClient();
    seed = await seedTenant(db, "ent06e");
    const { tenantId, companyId, pipelineId } = seed;
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: userId + "@example.invalid" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    ({ slug: companySlug } = await db.company.update({ where: { id: companyId }, data: { config: { webhookSecret: secret } } }));
    slug = "ent06e-" + randomUUID().slice(0, 8);
    toolName = `mcp_${slug}_read`;
    ({ id: agentId } = await db.agent.create({ data: { companyId, name: "Agent", role: "research", systemPrompt: "t", tools: [toolName], autonomy: "AUTONOMOUS" } }));
    const steps = [{ name: "buy", agentRole: "research", order: 0 }];
    await db.pipeline.update({ where: { id: pipelineId }, data: { steps } });
    await db.pipeline.create({ data: { companyId, name: "hook", trigger: "WEBHOOK", steps } });

    // an installed connector with a cap; the operator's binding for this account and agent follows below
    const audience = "https://api.githubcopilot.com";
    const connector = await db.connector.create({ data: { slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
      authMethod: "API_KEY", mcpServerUrl: audience + "/mcp/" } });
    const { encrypt } = await import("../../lib/encryption");
    const { connectorAad } = await import("../../modules/marketplace/connector-lifecycle");
    ({ id: installId } = await db.tenantConnector.create({ data: { tenantId, connectorId: connector.id, spendCapUsd: CAP, scopes: ["read"], audience,
      encryptedCredentials: encrypt(JSON.stringify({ apiKey: "synthetic-only" }), connectorAad(tenantId, connector.id)),
      cachedToolsManifest: [{ name: "read", description: "Read data" }] } }));

    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { approvalRouter } = await import("../../modules/approval/router");
    const { webhookRouter } = await import("../../modules/webhook/router");
    const { errorHandler } = await import("../../middleware/error");
    const { createPaidSpend } = await import("../../modules/approval/paid-spend");
    const { executeTool } = await import("../../modules/agent/tool-executor");
    const { ApprovalPauseInterrupt } = await import("../../modules/agent/claude");
    const app = express();
    app.use("/hooks", webhookRouter);
    app.use(express.json());
    app.use("/pipelines", pipelineRouter);
    app.use("/approvals", approvalRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

    // The model asks for the connector tool once, as runAgentLoop would hand it on; after the resume it has nothing more to do.
    model.mockImplementation(async (params: Loop) => {
      const done = { finalContent: "done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };
      if (params.resumeMessages) return done;
      const gov = params.govContext;
      const runId = gov.runId as string;
      offered.set(runId, params.extraTools?.has(toolName) ?? false);
      if (!offered.get(runId)) return done;
      const share = gov.spendBudget as { limitMicros: number | null; seedMicros: number };
      const spend = createPaidSpend({ ...share, loopLlmMicros: () => 0, onCharge: () => {} });
      const input = { q: "one" };
      const out = await executeTool(toolName, input, { ...(gov as object), spend, extraTools: params.extraTools } as never);
      if (out.status !== "PENDING_APPROVAL") return { ...done, finalContent: out.error ?? "ran" };
      const error = approvalPauseText(out.approvalId);
      await db.runStep.update({ where: { id: gov.runStepId as string }, data: { transcript: { messages: [
        { role: "user", content: params.userMessage },
        { role: "assistant", content: "calling", toolCalls: [{ id: "c1", name: toolName, input }] },
        { role: "tool", toolCallId: "c1", content: JSON.stringify({ error }) },
      ] } as never } });
      throw new ApprovalPauseInterrupt(runId, [out.approvalId as string], 0, [{ content: "calling", inputTokens: 1, outputTokens: 1, costUsd: 0,
        stopReason: "tool_calls", toolCalls: [{ id: "c1", name: toolName, input, output: null, durationMs: 1, error }] }] as never);
    });
    ({ closeWorkers } = await import("../../lib/queue"));
    (await import("../../modules/pipeline/runner")).initPipelineRunner();

    // last, because a grant lives five minutes at most
    const { observeMcpTarget } = await import("../../modules/marketplace/tool-authority");
    const target = { tenantId, accountId: userId, agentId, installationId: installId, toolName };
    const sourceRevision = await db.$transaction(tx => observeMcpTarget(tx, { ...target, companyId }), { isolationLevel: "RepeatableRead" });
    const at = new Date();
    const shared = { ...target, providerAccountRef: subject, sourceRevision, baseline: "require-approval", restriction: "require-approval",
      grantRef: "CHG-100", expiresAt: new Date(at.getTime() + 5 * 60_000) };
    const binding = await db.mcpBinding.create({ data: { ...shared, grantedBy: "operator.alpha", grantedAt: at } });
    await db.mcpIssuerOperator.create({ data: { tenantId, id: "operator.alpha", provisionedBy: "dba.one" } });
    await db.mcpBindingGrant.create({ data: { ...shared, bindingId: binding.id, action: "issue", operatorId: "operator.alpha", recordedAt: at } });
  }, 600_000);
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    await new Promise(done => server ? server.close(done) : done(undefined));
    if (seed) await dropTenants(db, [seed.tenantId]);
    await db.connector.deleteMany({ where: { slug } });
    await db.$disconnect();
    await releaseLock?.();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }, LONG);

  const post = async (path: string, body: unknown) => {
    const answer = await http(base + path, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json",
      Authorization: "Bearer " + jwt.sign({ userId, tenantId: seed.tenantId, role: "OWNER" }, key) } });
    const text = await answer.text();
    expect(answer.status, text).toBeLessThan(300);
    return JSON.parse(text) as { id: string };
  };
  async function setLimit(usd: number) {
    await db.pipeline.updateMany({ where: { companyId: seed.companyId }, data: { config: { monthlyBudgetUsd: usd } } });
    for (const { id } of await db.pipeline.findMany({ where: { companyId: seed.companyId } })) {
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: userId, action: "pipeline.budget.update", resource: "pipeline", resourceId: id, details: { monthlyBudgetUsd: usd } } });
    }
  }
  const runOf = (id: string) => db.run.findUniqueOrThrow({ where: { id } });
  const cardOf = (runId: string) => waitFor(async () => {
    const card = await db.approval.findFirst({ where: { runId, tenantId: seed.tenantId, status: "PENDING" } });
    if (!card && ["FAILED", "COMPLETED"].includes((await runOf(runId)).status)) {
      throw new Error("the run ended without a card: " + JSON.stringify(await db.runStep.findMany({ where: { runId }, select: { status: true, error: true, output: true } })));
    }
    return card && (await runOf(runId)).status === "WAITING_APPROVAL" ? card : null;
  }, "a card");
  const ended = (runId: string) => waitFor(async () => {
    const run = await runOf(runId);
    return ["FAILED", "COMPLETED", "CANCELLED"].includes(run.status) && run;
  }, "the end of the run");
  const rows = (runId: string, action: string) => db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: runId, action } });
  const spent = async () => ({
    table: Number((await db.tenantConnectorSpend.findUniqueOrThrow({ where: { installationId: installId } })).spendUsd),
    column: Number((await db.tenantConnector.findUniqueOrThrow({ where: { id: installId } })).spendUsd),
  });

  it("W1 one approved call, its cost in one place, and the next run has that much less", async () => {
    await setLimit(LIMIT);
    wire.mockResolvedValue({ content: [{ type: "text", text: "done" }], meta: { costUsd: 1.25 } });
    const { id } = await post(`/pipelines/${seed.pipelineId}/run`, {});
    expect(Number((await runOf(id)).budgetUsd)).toBe(LIMIT);
    expect(await rows(id, "run.budget")).toHaveLength(1);
    const card = await cardOf(id);
    expect(card).toMatchObject({ type: "SPEND", metadata: { toolName } });
    expect(Number(card.amountUsd)).toBe(CAP);
    expect(wire).not.toHaveBeenCalled();
    expect(await rows(id, "tool.spend")).toEqual([]);

    await post(`/approvals/${card.id}/decide`, { decision: "APPROVED" });
    expect((await ended(id)).status).toBe("COMPLETED");
    expect(wire).toHaveBeenCalledTimes(1);
    expect((await rows(id, "tool.spend")).map(r => r.details)).toEqual([expect.objectContaining({ toolName, paidBy: "tenant", installationId: installId, estimatedMicros: CAP * 1_000_000 })]);
    expect((await rows(id, "tool.spend.result")).map(r => r.details)).toEqual([expect.objectContaining({ outcome: "completed" })]);
    expect((await rows(id, "tool.spend.adjust")).map(r => r.details)).toEqual([expect.objectContaining({ actualMicros: 1_250_000 })]);
    expect(await spent()).toEqual({ table: 1.25, column: 0 });
    expect(await db.toolCall.count({ where: { runStep: { runId: id }, toolName, status: "COMPLETED" } })).toBe(1);
  }, LONG);

  it("W2 a limit lowered while the card waits: approved, but not run and not spent", async () => {
    const { id } = await post(`/pipelines/${seed.pipelineId}/run`, {});
    const budget = Number((await runOf(id)).budgetUsd);
    expect(budget).toBeLessThanOrEqual(LIMIT - 1.25);
    expect(budget).toBeGreaterThan(CAP);
    const card = await cardOf(id);
    expect(Number(card.amountUsd)).toBe(CAP - 1.25);
    // more than the first run used, less than the call may cost on top
    await setLimit(LIMIT - budget + 1);
    await post(`/approvals/${card.id}/decide`, { decision: "APPROVED" });
    await ended(id);
    expect(wire).toHaveBeenCalledTimes(1);
    expect(await rows(id, "tool.spend")).toEqual([]);
    expect((await db.approval.findUniqueOrThrow({ where: { id: card.id } })).consumedAt).toBeNull();
    expect(await spent()).toEqual({ table: 1.25, column: 0 });
  }, LONG);

  it("W3 a webhook run gets no budget and no paid tool; with the month used up its step does not start", async () => {
    const hook = async () => {
      const body = JSON.stringify({ order: randomUUID() });
      const timestamp = String(Date.now());
      const answer = await http(`${base}/hooks/${companySlug}/order.created`, { method: "POST", body, headers: { "Content-Type": "application/json",
        "x-webhook-signature": createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex"), "x-webhook-timestamp": timestamp } });
      expect(answer.status).toBe(200);
      const [id] = (await answer.json() as { triggeredRuns: string[] }).triggeredRuns;
      return id;
    };
    await setLimit(LIMIT);
    const first = await hook();
    expect(await ended(first)).toMatchObject({ status: "COMPLETED", budgetUsd: null });
    expect(offered.get(first)).toBe(false);
    expect(await rows(first, "run.start")).toHaveLength(1);

    await setLimit(0);
    const second = await hook();
    await waitFor(async () => (await rows(second, "governance.month_limit")).length > 0, "the stop");
    expect(offered.has(second)).toBe(false);
    expect((await runOf(second)).status).not.toBe("COMPLETED");
    expect(await db.approval.count({ where: { runId: { in: [first, second] } } })).toBe(0);
    expect(wire).toHaveBeenCalledTimes(1);
  }, LONG);
});
