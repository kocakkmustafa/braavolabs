/**
 * EK2-03 (BRA-476), the whole path with every switch ON: ORDERED_RULES_READ, MCP_AUTHORITY_READ, MCP_RUN_AUTHORITY,
 * MCP_TOOL_PREFERENCES and EXACT_ACTION_APPROVAL. Real Postgres, real Redis queue and worker, the real HTTP routes for the start,
 * the rule, the reading and the decision, and the real issuer program (scripts/mcp-issuer.ts) as its own database principal.
 * Stand-ins: the model (it asks for the tool once) and the provider behind the outbound transport. Nothing leaves the machine.
 * Runs as the schema owner and as aicos_app.
 *
 *   W1  the rules let the call ask: card → reading → decision → ONE call; unrelated edits of the workspace in between change nothing
 *   W2  the owner forbids the tool while the card waits: approving is refused and writes nothing, rejecting works
 *   W3  the owner forbids it after the approval, at the last moment before the wire: nothing is sent
 *   W4  no rule widens the floor: "ask" and a stored "allow" still wait for a person, an issuer's "deny" offers nothing
 *   W5  the run path really asks the ordered verdict: when only that one refuses, the tool is not offered and a card is not approved
 *   W6  another company member's reading, another tenant, another card, the switch OFF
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
import { installIssuerRole, issuerTransaction } from "./mcp-issuer-role";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const send = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({ ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: send }));
const model = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async original => ({
  ...await original<typeof import("../../modules/agent/claude")>(), runAgentLoop: (...a: unknown[]) => model(...a),
}));
// The real evaluation of the ordered rules, with a lever for W5 only: refuse although nothing else does.
const rules = vi.hoisted(() => ({ refuse: false }));
vi.mock("../../modules/approval/ordered-rules", async original => {
  const actual = await original<typeof import("../../modules/approval/ordered-rules")>();
  return { ...actual, evaluateOrderedRules: (...a: Parameters<typeof actual.evaluateOrderedRules>) => rules.refuse ? "deny" : actual.evaluateOrderedRules(...a) };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const ON = ["ORDERED_RULES_READ", "MCP_AUTHORITY_READ", "MCP_RUN_AUTHORITY", "MCP_TOOL_PREFERENCES", "EXACT_ACTION_APPROVAL"];
const OFF = ["PROVIDER_SPEND_CAP", "MCP_SPEND_PARITY", "RUN_BUDGET_SOURCE", "WORK_SESSIONS", "STEP_APPROVAL_GATE", "RUN_COST_CONSENT"];
const LONG = 180_000;
type Loop = { userMessage: string; resumeMessages?: unknown[]; extraTools?: Map<string, ToolDefinition>; govContext: Record<string, unknown> };
type Floor = "deny" | "require-approval";

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 60_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timeout waiting for ${what}`);
    await new Promise(r => setTimeout(r, 100));
  }
}

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("EK2-03 the whole path of a connector tool under ordered rules, every switch on", () => {
  let db: PrismaClient;
  let seed: Seed;
  let server: Server;
  let base: string;
  let userId: string;
  let agentId: string;
  let otherAgentId: string;
  let slug: string;
  let toolName: string;
  let params: { companyId: string; agentId: string; installationId: string; toolName: string };
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseLock: (() => Promise<void>) | undefined;
  let grants = 0;
  const key = randomUUID() + randomUUID();
  const http = globalThis.fetch;
  const offered = new Map<string, boolean>();
  /** The synthetic provider: the calls that reached the tool, and what happens while it is asked who the credential belongs to. */
  const provider = { calls: [] as unknown[], onIdentity: async () => {} };

  beforeAll(async () => {
    releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!, 600_000);
    for (const flag of ON) vi.stubEnv(flag, "true");
    for (const flag of OFF) vi.stubEnv(flag, "false");
    vi.stubEnv("JWT_SECRET", key);
    vi.stubGlobal("fetch", async () => { throw new Error("No outbound traffic"); });
    send.mockImplementation(async (_url: string, init: { body?: string }) => {
      if (!init.body) return Response.json({ id: 42 });
      const { id, params: call } = JSON.parse(init.body);
      if (call.name === "get_me") await provider.onIdentity();
      else provider.calls.push(call);
      return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ id: 42 }) }] } });
    });
    db = makeClient();
    await installIssuerRole(db);
    seed = await seedTenant(db, "ek203w");
    const { tenantId, companyId, pipelineId } = seed;
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: userId + "@example.invalid" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    await db.mcpIssuerOperator.create({ data: { tenantId, id: "operator.alpha", provisionedBy: "dba.one" } });
    slug = "ek203w-" + randomUUID().slice(0, 8);
    toolName = `mcp_${slug}_read`;
    ({ id: agentId } = await db.agent.create({ data: { companyId, name: "Agent", role: "research", systemPrompt: "t", tools: [toolName], autonomy: "AUTONOMOUS" } }));
    ({ id: otherAgentId } = await db.agent.create({ data: { companyId, name: "Other", role: "other", systemPrompt: "t", tools: [] } }));
    await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [{ name: "read", agentRole: "research", order: 0 }] } });
    const audience = "https://api.githubcopilot.com";
    const connector = await db.connector.create({ data: { slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
      authMethod: "API_KEY", mcpServerUrl: audience + "/mcp/" } });
    const { encrypt } = await import("../../lib/encryption");
    const { connectorAad } = await import("../../modules/marketplace/connector-lifecycle");
    const { id: installationId } = await db.tenantConnector.create({ data: { tenantId, connectorId: connector.id, scopes: ["read", "get_me"], audience,
      encryptedCredentials: encrypt(JSON.stringify({ apiKey: randomUUID().replaceAll("-", "") }), connectorAad(tenantId, connector.id)),
      cachedToolsManifest: [{ name: "read", description: "Read data" }] } });
    params = { companyId, agentId, installationId, toolName };

    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { approvalRouter } = await import("../../modules/approval/router");
    const { marketplaceRouter } = await import("../../modules/marketplace/marketplace.router");
    const { errorHandler } = await import("../../middleware/error");
    const { executeTool } = await import("../../modules/agent/tool-executor");
    const { ApprovalPauseInterrupt } = await import("../../modules/agent/claude");
    const app = express();
    app.use(express.json());
    app.use("/pipelines", pipelineRouter);
    app.use("/approvals", approvalRouter);
    app.use("/marketplace", marketplaceRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

    // The model asks for the connector tool once, as runAgentLoop would hand it on; after the resume it has nothing more to do.
    model.mockImplementation(async (loop: Loop) => {
      const done = { finalContent: "done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };
      if (loop.resumeMessages) return done;
      const gov = loop.govContext;
      const runId = gov.runId as string;
      offered.set(runId, loop.extraTools?.has(toolName) ?? false);
      if (!offered.get(runId)) return done;
      const input = { q: "one" };
      const out = await executeTool(toolName, input, { ...(gov as object), extraTools: loop.extraTools } as never);
      if (out.status !== "PENDING_APPROVAL") return { ...done, finalContent: out.error ?? "ran" };
      const error = approvalPauseText(out.approvalId);
      await db.runStep.update({ where: { id: gov.runStepId as string }, data: { transcript: { messages: [
        { role: "user", content: loop.userMessage },
        { role: "assistant", content: "calling", toolCalls: [{ id: "c1", name: toolName, input }] },
        { role: "tool", toolCallId: "c1", content: JSON.stringify({ error }) },
      ] } as never } });
      throw new ApprovalPauseInterrupt(runId, [out.approvalId as string], 0, [{ content: "calling", inputTokens: 1, outputTokens: 1, costUsd: 0,
        stopReason: "tool_calls", toolCalls: [{ id: "c1", name: toolName, input, output: null, durationMs: 1, error }] }] as never);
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
  beforeEach(async () => {
    provider.calls.length = 0;
    provider.onIdentity = async () => {};
    rules.refuse = false;
    await db.mcpPreference.deleteMany({ where: { tenantId: seed.tenantId } });
    await issue("require-approval"); // a grant lives five minutes at most
  }, LONG);

  /** The real issuer program: it looks at the target, proves the provider account and writes binding and ledger entry. */
  async function issue(floor: Floor) {
    const { manageBinding } = await import("../../scripts/mcp-issuer");
    const run = (input: unknown) => manageBinding(issuerTransaction(db), input);
    const target = { tenantId: seed.tenantId, accountId: userId, ...params };
    const { prior: _prior, ...seen } = await run({ action: "inspect", target }) as Record<string, unknown>;
    await run({ ...seen, action: "issue", target, githubId: 42, baseline: floor, restriction: "require-approval", operator: "operator.alpha", grantRef: "CHG-" + ++grants });
  }
  const as = (who: { userId: string; tenantId: string; role?: string }) => async (method: string, path: string, body?: unknown) => {
    const answer = await http(base + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { "Content-Type": "application/json",
      Authorization: "Bearer " + jwt.sign({ role: "OWNER", ...who }, key) } });
    const text = await answer.text();
    return { status: answer.status, cache: answer.headers.get("cache-control"), body: text ? JSON.parse(text) as Record<string, string> : {} };
  };
  const owner = (method: string, path: string, body?: unknown) => as({ userId, tenantId: seed.tenantId })(method, path, body);
  const reading = (id: string) => owner("GET", `/approvals/${id}/ordered`);
  const decide = (id: string, decision: "APPROVED" | "REJECTED") => owner("POST", `/approvals/${id}/decide`, { decision });
  /** The owner's rule through its own route, on the revision they see. */
  async function rule(mode: "ask" | "deny") {
    const seen = await owner("GET", "/marketplace/tool-preference?" + new URLSearchParams(params));
    expect(seen.status, JSON.stringify(seen.body)).toBe(200);
    const { authorizationRevision } = seen.body.authority as unknown as { authorizationRevision: string };
    const saved = await owner("PUT", "/marketplace/tool-preference", { ...params, authorizationRevision, mode });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  }
  const start = async () => {
    const answer = await owner("POST", `/pipelines/${seed.pipelineId}/run`, {});
    expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
    return answer.body.id;
  };
  const runOf = (id: string) => db.run.findUniqueOrThrow({ where: { id } });
  const approvalOf = (id: string) => db.approval.findUniqueOrThrow({ where: { id } });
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
  const epoch = async () => (await db.permissionPolicyEpoch.findUniqueOrThrow({ where: { tenantId: seed.tenantId } })).epoch;
  /** An edit that has nothing to do with the tool, but moves the one epoch of the tenant. */
  const unrelated = (n: number) => db.agent.update({ where: { id: otherAgentId }, data: { autonomy: n % 2 ? "SUPERVISED" : "BALANCED" } });

  it("W1 the call asks, is read, approved and sent once, while the workspace keeps changing beside it", async () => {
    let busy = true;
    // Four or five edits a second, for as long as the case lasts: each one ends any reading of the rules in progress.
    const editor = (async () => { for (let n = 0; busy; n++) { await unrelated(n); await new Promise(r => setTimeout(r, 200)); } })();
    try {
      const id = await start();
      const card = await cardOf(id);
      const before = await epoch();
      const first = await reading(card.id);
      expect(first, JSON.stringify(first.body)).toMatchObject({ status: 200, cache: "private, no-store" });
      expect(first.body).toEqual({ version: "ordered-card.v1", approvalId: card.id, toolName, state: "current", effect: "require-approval",
        baseline: "require-approval", restriction: "require-approval",
        authorizationRevision: expect.stringMatching(/^[a-f0-9]{64}$/), policyRevision: expect.stringMatching(/^[1-9][0-9]*$/) });
      await waitFor(async () => await epoch() > before + 3n, "unrelated edits");
      const later = await reading(card.id);
      // The epoch moved, what the card was asked under did not.
      expect(BigInt(later.body.policyRevision)).toBeGreaterThan(BigInt(first.body.policyRevision));
      expect({ ...later.body, policyRevision: "" }).toEqual({ ...first.body, policyRevision: "" });
      expect(provider.calls).toEqual([]);
      expect((await decide(card.id, "APPROVED")).status).toBe(200);
      expect((await ended(id)).status).toBe("COMPLETED");
      expect(provider.calls).toEqual([{ name: "read", arguments: { q: "one" } }]);
      expect((await approvalOf(card.id)).consumedAt).not.toBeNull();
      expect((await reading(card.id)).status).toBe(404); // no longer waiting
    } finally { busy = false; await editor; }
  }, LONG);

  it("W2 forbidden while the card waits: the approval is refused and writes nothing, a rejection goes through", async () => {
    const id = await start();
    const card = await cardOf(id);
    await rule("deny");
    expect((await reading(card.id)).body).toEqual({ version: "ordered-card.v1", approvalId: card.id, toolName, state: "changed", effect: "deny" });
    expect(await decide(card.id, "APPROVED")).toMatchObject({ status: 403, body: { code: "ORDERED_RULES_REFUSED" } });
    expect(await approvalOf(card.id)).toMatchObject({ status: "PENDING", decidedAt: null, decidedBy: null });
    expect((await runOf(id)).status).toBe("WAITING_APPROVAL");
    expect((await decide(card.id, "REJECTED")).status).toBe(200);
    expect((await approvalOf(card.id)).status).toBe("REJECTED");
    // A new run under the rule is not offered the tool at all.
    const next = await start();
    await ended(next);
    expect(offered.get(next)).toBe(false);
    expect(provider.calls).toEqual([]);
  }, LONG);

  it("W3 forbidden after the approval, while the provider is asked for the account: the call is not sent", async () => {
    const id = await start();
    const card = await cardOf(id);
    let hit = 0;
    provider.onIdentity = async () => { if (!hit++) await rule("deny"); };
    expect((await decide(card.id, "APPROVED")).status).toBe(200);
    await ended(id);
    expect(hit).toBeGreaterThan(0);
    expect(provider.calls).toEqual([]);
  }, LONG);

  it("W4 no rule widens the floor, and an issuer's deny offers nothing", async () => {
    await rule("ask");
    const asked = await start();
    const card = await cardOf(asked);
    expect((await reading(card.id)).body).toMatchObject({ state: "current", effect: "require-approval" });
    await decide(card.id, "REJECTED");
    const own = { tenantId: seed.tenantId, accountId: userId, agentId, installationId: params.installationId, toolName };
    // The route offers no "allow" for this kind of connector; even a stored one only means "nothing on top of the floor".
    await db.mcpPreference.updateMany({ where: own, data: { mode: "allow", revision: randomUUID() } });
    const allowed = await start();
    const second = await cardOf(allowed);
    expect((await reading(second.id)).body).toMatchObject({ state: "current", effect: "require-approval" });
    await decide(second.id, "REJECTED");
    await issue("deny");
    const denied = await start();
    await ended(denied);
    expect(offered.get(denied)).toBe(false);
    expect(provider.calls).toEqual([]);
  }, LONG);

  it("W5 the ordered verdict alone stops the decision, the approved call and the offer; a refusal of the rules is never read as current permission", async () => {
    const id = await start();
    const card = await cardOf(id);
    rules.refuse = true;
    // Nothing else refuses: the restriction still says "ask".
    expect((await reading(card.id)).body).toMatchObject({ state: "current", effect: "deny", restriction: "require-approval" });
    expect(await decide(card.id, "APPROVED")).toMatchObject({ status: 403, body: { code: "ORDERED_RULES_REFUSED" } });
    rules.refuse = false;
    provider.onIdentity = async () => { rules.refuse = true; };
    expect((await decide(card.id, "APPROVED")).status).toBe(200);
    await ended(id);
    expect(provider.calls).toEqual([]);
    const next = await start();
    await ended(next);
    expect(offered.get(next)).toBe(false);
    // The same refusal with the switch off changes nothing: the path is the one from before.
    vi.stubEnv("ORDERED_RULES_READ", "false");
    try {
      const old = await start();
      const oldCard = await cardOf(old);
      expect((await reading(oldCard.id)).status).toBe(404);
      expect((await decide(oldCard.id, "APPROVED")).status).toBe(200);
      expect((await ended(old)).status).toBe("COMPLETED");
      expect(provider.calls).toHaveLength(1);
    } finally { vi.stubEnv("ORDERED_RULES_READ", "true"); }
  }, LONG);

  it("W6 only for a member of the company who may decide, and only for a waiting connector card", async () => {
    const { tenantId, companyId } = seed;
    const id = await start();
    const card = await cardOf(id);
    const person = async (member: boolean) => {
      const colleague = randomUUID();
      await db.user.create({ data: { id: colleague, tenantId, role: "ADMIN", email: colleague + "@example.invalid" } });
      if (member) await db.companyMember.create({ data: { tenantId, companyId, userId: colleague, role: "OWNER" } });
      return as({ userId: colleague, tenantId, role: "ADMIN" })("GET", `/approvals/${card.id}/ordered`);
    };
    // Somebody else of the company reads the rules of the person who started the run, not their own.
    expect(await person(true)).toMatchObject({ status: 200, body: { state: "current", effect: "require-approval" } });
    expect((await person(false)).status).toBe(404);
    const other = await seedTenant(db, "ek203x");
    try {
      const stranger = randomUUID();
      await db.user.create({ data: { id: stranger, tenantId: other.tenantId, role: "OWNER", email: stranger + "@example.invalid" } });
      await db.companyMember.create({ data: { tenantId: other.tenantId, companyId: other.companyId, userId: stranger, role: "OWNER" } });
      expect((await as({ userId: stranger, tenantId: other.tenantId })("GET", `/approvals/${card.id}/ordered`)).status).toBe(404);
    } finally { await dropTenants(db, [other.tenantId]); }
    expect((await reading("missing")).status).toBe(404);
    vi.stubEnv("MCP_AUTHORITY_READ", "false");
    try { expect((await reading(card.id)).status).toBe(404); } finally { vi.stubEnv("MCP_AUTHORITY_READ", "true"); }
    // A card of another kind has no connector rules: no reading, and its approval does not ask them.
    rules.refuse = true;
    const plain = await db.approval.create({ data: { runId: id, tenantId, type: "SPEND", description: "Something else", metadata: { toolName: "publish_post" } } });
    expect((await reading(plain.id)).status).toBe(404);
    expect((await decide(plain.id, "APPROVED")).status).toBe(200);
    await decide(card.id, "REJECTED");
  }, LONG);
});
