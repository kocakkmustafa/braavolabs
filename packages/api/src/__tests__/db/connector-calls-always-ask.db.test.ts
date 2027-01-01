/**
 * CONNECTOR_CALLS_ALWAYS_ASK, walked: every call of a connector tool opens an approval at every autonomy level, nothing is sent before
 * the yes, and the approved call runs once. Real Postgres, Redis queue and worker, the real routes for the start, the decision and the
 * agent's tool list. Stand-ins: the model, the push service and the provider behind the outbound transport. Nothing leaves the machine.
 * Runs as the schema owner and as aicos_app.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import type { ToolDefinition } from "../../modules/agent/registry";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const send = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({ ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: send }));
const model = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async original => ({
  ...await original<typeof import("../../modules/agent/claude")>(), runAgentLoop: (...a: unknown[]) => model(...a),
}));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined), notifyUser: vi.fn(async () => undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const SWITCH = "CONNECTOR_CALLS_ALWAYS_ASK";
const OFF = ["MCP_AUTHORITY_READ", "MCP_RUN_AUTHORITY", "ORDERED_RULES_READ", "MCP_TOOL_PREFERENCES", "APPROVALS_WAIT", "PROVIDER_SPEND_CAP",
  "MCP_SPEND_PARITY", "RUN_BUDGET_SOURCE", "WORK_SESSIONS", "STEP_APPROVAL_GATE", "RUN_COST_CONSENT", "TRIGGER_ORIGIN_GATE", "RUN_TASK_EFFECTS"];
const LEVELS = ["SUPERVISED", "BALANCED", "AUTONOMOUS"] as const;
/** One tool with a read word, one with a money word, one with neither; `asksWhenOff`: the levels that ask with the switch off. */
const TOOLS = [
  { name: "get_status", description: "Shows the current status", money: false, asksWhenOff: [] as string[] },
  { name: "charge_card", description: "Charges the card on file", money: true, asksWhenOff: [...LEVELS] as string[] },
  { name: "frobnicate_widget", description: "Does a thing", money: false, asksWhenOff: ["SUPERVISED", "BALANCED"] as string[] },
];
const CASES = TOOLS.flatMap(tool => LEVELS.map(level => ({ tool, level, title: `${tool.name}, ${level}` })));
const LONG = 180_000;
type Loop = { userMessage: string; resumeMessages?: unknown[]; extraTools?: Map<string, ToolDefinition>; govContext: Record<string, unknown> };

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 60_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timeout waiting for ${what}`);
    await new Promise(r => setTimeout(r, 50));
  }
}

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("CONNECTOR_CALLS_ALWAYS_ASK", () => {
  let db: PrismaClient;
  let seed: Seed;
  let server: Server;
  let base: string;
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseLock: (() => Promise<void>) | undefined;
  let installId: string;
  const people = { OWNER: randomUUID(), ADMIN: randomUUID(), MEMBER: randomUUID() };
  const slug = "ask-" + randomUUID().slice(0, 8);
  const full = (name: string) => `mcp_${slug}_${name}`;
  const key = randomUUID() + randomUUID();
  const http = globalThis.fetch;
  const pipes = new Map<string, string>();
  const calls: Array<{ name: string; arguments: unknown }> = [];

  beforeAll(async () => {
    releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!, 600_000);
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    for (const flag of OFF) vi.stubEnv(flag, "false");
    vi.stubEnv("JWT_SECRET", key);
    vi.stubGlobal("fetch", async () => { throw new Error("No outbound traffic"); });
    send.mockImplementation(async (_url: string, init: { body?: string }) => {
      const { id, method, params } = JSON.parse(init.body!);
      if (method === "tools/call") calls.push(params);
      return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "done" }] } });
    });
    db = makeClient();
    seed = await seedTenant(db, "always-ask");
    const { tenantId, companyId } = seed;
    for (const [role, id] of Object.entries(people)) {
      await db.user.create({ data: { id, tenantId, role: role as "OWNER", email: id + "@example.invalid" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId: id, role: role === "MEMBER" ? "MEMBER" : "OWNER" } });
    }
    for (const { tool, level } of CASES) {
      const role = `${tool.name}-${level}`.toLowerCase();
      await db.agent.create({ data: { companyId, name: role, role, systemPrompt: "t", tools: [full(tool.name)], autonomy: level } });
      pipes.set(tool.name + level, (await db.pipeline.create({ data: { companyId, name: role, trigger: "MANUAL",
        steps: [{ name: "act", agentRole: role, order: 0 }] as never } })).id);
    }
    const { encrypt } = await import("../../lib/encryption");
    const { connectorAad } = await import("../../modules/marketplace/connector-lifecycle");
    const audience = "https://api.githubcopilot.com";
    const connector = await db.connector.create({ data: { slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
      authMethod: "API_KEY", mcpServerUrl: audience + "/mcp/" } });
    ({ id: installId } = await db.tenantConnector.create({ data: { tenantId, connectorId: connector.id, scopes: TOOLS.map(t => t.name), audience,
      encryptedCredentials: encrypt(JSON.stringify({ apiKey: randomUUID() }), connectorAad(tenantId, connector.id)),
      cachedToolsManifest: TOOLS.map(({ name, description }) => ({ name, description })) } }));

    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { approvalRouter } = await import("../../modules/approval/router");
    const { companyRouter } = await import("../../modules/company/router");
    const { errorHandler } = await import("../../middleware/error");
    const { executeTool } = await import("../../modules/agent/tool-executor");
    const { ApprovalPauseInterrupt } = await import("../../modules/agent/claude");
    const app = express();
    app.use(express.json());
    app.use("/pipelines", pipelineRouter);
    app.use("/approvals", approvalRouter);
    app.use("/companies", companyRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

    // The model calls its one connector tool once, as runAgentLoop would hand it on.
    model.mockImplementation(async (loop: Loop) => {
      const gov = loop.govContext;
      const done = { finalContent: "## Reasoning\nDid it.", turns: [] as unknown[], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };
      if (loop.resumeMessages) return done;
      const [name] = [...loop.extraTools!.keys()];
      const input = { q: "one" };
      const out = await executeTool(name, input, { ...(gov as object), extraTools: loop.extraTools } as never);
      const turn = (error?: string) => ({ content: "calling", inputTokens: 1, outputTokens: 1, costUsd: 0, stopReason: "tool_calls",
        toolCalls: [{ id: "c1", name, input, output: null, durationMs: 1, error }] });
      if (out.status !== "PENDING_APPROVAL") return { ...done, turns: [turn(out.error)] };
      const error = approvalPauseText(out.approvalId);
      await db.runStep.update({ where: { id: gov.runStepId as string }, data: { transcript: { messages: [
        { role: "user", content: loop.userMessage },
        { role: "assistant", content: "calling", toolCalls: [{ id: "c1", name, input }] },
        { role: "tool", toolCallId: "c1", content: JSON.stringify({ error }) },
      ] } as never } });
      throw new ApprovalPauseInterrupt(gov.runId as string, [out.approvalId as string], 0, [turn(error)] as never);
    });
    ({ closeWorkers } = await import("../../lib/queue"));
    (await import("../../modules/pipeline/runner")).initPipelineRunner();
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
  beforeEach(() => {
    calls.length = 0;
    vi.stubEnv(SWITCH, "true");
  });

  const as = async (role: keyof typeof people, method: string, path: string, body: unknown) => {
    const answer = await http(base + path, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json",
      Authorization: "Bearer " + jwt.sign({ role, userId: people[role], tenantId: seed.tenantId }, key) } });
    return { status: answer.status, body: await answer.json() as Record<string, string> };
  };
  const start = async (tool: string, level: string) => {
    const answer = await as("OWNER", "POST", `/pipelines/${pipes.get(tool + level)}/run`, {});
    expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
    return answer.body.id;
  };
  const cardsOf = (runId: string) => db.approval.findMany({ where: { runId } });
  /** The run stands still or has ended. */
  const settled = (runId: string) => waitFor(async () => {
    const { status } = await db.run.findUniqueOrThrow({ where: { id: runId } });
    return ["WAITING_APPROVAL", "FAILED", "COMPLETED", "CANCELLED"].includes(status) && status;
  }, "the run to settle");
  const ended = (runId: string) => waitFor(async () => {
    const { status } = await db.run.findUniqueOrThrow({ where: { id: runId } });
    return ["FAILED", "COMPLETED", "CANCELLED"].includes(status) && status;
  }, "the end of the run");

  it.each(CASES)("on: $title asks, sends nothing before the yes and runs the approved call once", async ({ tool, level }) => {
    const id = await start(tool.name, level);
    expect(await settled(id)).toBe("WAITING_APPROVAL");
    const [card, ...more] = await cardsOf(id);
    expect(more).toEqual([]);
    expect(card).toMatchObject({ status: "PENDING", metadata: { toolName: full(tool.name), riskLevel: "high", moneyTouching: tool.money } });
    expect(card.description).toBe(tool.money ? `Approval required for tool: ${full(tool.name)}` : `Action needs your approval: ${full(tool.name)}`);
    expect(calls).toEqual([]);
    expect((await as("OWNER", "POST", `/approvals/${card.id}/decide`, { decision: "APPROVED" })).status).toBe(200);
    expect(await ended(id)).toBe("COMPLETED");
    expect(calls).toEqual([{ name: tool.name, arguments: { q: "one" } }]);
    expect((await cardsOf(id)).map(c => c.id)).toEqual([card.id]);
  }, LONG);

  it("on: a no sends nothing", async () => {
    const id = await start("get_status", "AUTONOMOUS");
    await settled(id);
    const [card] = await cardsOf(id);
    expect((await as("OWNER", "POST", `/approvals/${card.id}/decide`, { decision: "REJECTED" })).status).toBe(200);
    await ended(id);
    expect(calls).toEqual([]);
  }, LONG);

  it.each(CASES)("off: $title is asked for as its words say", async ({ tool, level }) => {
    vi.stubEnv(SWITCH, "false");
    const id = await start(tool.name, level);
    const asks = tool.asksWhenOff.includes(level);
    expect(await settled(id)).toBe(asks ? "WAITING_APPROVAL" : "COMPLETED");
    expect(await cardsOf(id)).toHaveLength(asks ? 1 : 0);
    expect(calls).toHaveLength(asks ? 0 : 1);
  }, LONG);

  it("a member cannot put a further connector tool on an agent, keeps the ones it has, and an administrator can", async () => {
    const { tenantId, companyId } = seed;
    const agent = await db.agent.create({ data: { companyId, name: "list", role: "list", systemPrompt: "t", tools: [full("get_status")] } });
    const path = `/companies/${companyId}/agents/${agent.id}`;
    const tools = async () => (await db.agent.findFirstOrThrow({ where: { id: agent.id, company: { tenantId } } })).tools;
    const both = [full("get_status"), full("frobnicate_widget")];
    expect(await as("MEMBER", "PATCH", path, { tools: both })).toMatchObject({ status: 403, body: { code: "AGENT_TOOLS_ROLE" } });
    expect((await as("MEMBER", "POST", `/companies/${companyId}/agents`, { name: "new", role: "new", tools: [full("get_status")] })).status).toBe(403);
    expect(await tools()).toEqual([full("get_status")]);
    expect((await as("MEMBER", "PATCH", path, { name: "renamed", tools: [full("get_status")] })).status).toBe(200);
    vi.stubEnv(SWITCH, "false");
    expect((await as("MEMBER", "PATCH", path, { tools: both })).status).toBe(200);
    await db.agent.update({ where: { id: agent.id }, data: { tools: [] } });
    vi.stubEnv(SWITCH, "true");
    expect((await as("ADMIN", "PATCH", path, { tools: both })).status).toBe(200);
    expect(await tools()).toEqual(both);
  }, LONG);

  it("a priced connector asks for every call as well", async () => {
    vi.stubEnv("MCP_SPEND_PARITY", "true");
    await db.tenantConnector.update({ where: { id: installId }, data: { spendCapUsd: 4 } });
    try {
      const { listConnectorToolsForTenant } = await import("../../modules/marketplace/dynamic-tools");
      const { runWithTenant } = await import("../../lib/tenant-context");
      const listed = () => runWithTenant(seed.tenantId, () => listConnectorToolsForTenant(seed.tenantId));
      const metas = (await listed()).map(t => t.meta);
      expect(metas).toHaveLength(TOOLS.length);
      for (const meta of metas) expect(meta).toMatchObject({ requiresApproval: true, alwaysRequiresApproval: true, riskLevel: "high", moneyTouching: true, paidBy: "tenant" });
      vi.stubEnv(SWITCH, "false");
      for (const { meta } of await listed()) expect(meta).not.toHaveProperty("alwaysRequiresApproval");
    } finally {
      vi.stubEnv("MCP_SPEND_PARITY", "false");
      await db.tenantConnector.update({ where: { id: installId }, data: { spendCapUsd: null } });
    }
  }, LONG);
});
