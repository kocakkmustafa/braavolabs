/**
 * MCP_RUN_AUTHORITY ON, walked for every way a run can begin: which connector tools its step has, and what the agent, the person
 * who reads the run and the people of the company are told when it has none. Real Postgres, Redis queue and worker, the real routes
 * for the start, the webhook, the opening and the decision, the real schedule fire and the real issuer program.
 * Stand-ins: the model, the push service and the provider behind the outbound transport. Nothing leaves the machine.
 * Runs as the schema owner and as aicos_app.
 */
import { createHmac, randomUUID } from "node:crypto";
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
const push = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => undefined));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined), notifyUser: push }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const ON = ["MCP_AUTHORITY_READ", "MCP_RUN_AUTHORITY", "EXACT_ACTION_APPROVAL"];
const OFF = ["ORDERED_RULES_READ", "MCP_TOOL_PREFERENCES", "APPROVALS_WAIT", "PROVIDER_SPEND_CAP", "MCP_SPEND_PARITY", "RUN_BUDGET_SOURCE",
  "WORK_SESSIONS", "STEP_APPROVAL_GATE", "RUN_COST_CONSENT", "TRIGGER_ORIGIN_GATE"];
const LONG = 180_000;
const DONE = "## Reasoning\nDid it.";
const NOTE = "NOT available to you in this step";
type Message = { role: string; content?: unknown };
type Loop = { userMessage: string; resumeMessages?: Message[]; extraTools?: Map<string, ToolDefinition>; govContext: Record<string, unknown> };
type Seen = { tools: string[]; prompt: string };

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 60_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timeout waiting for ${what}`);
    await new Promise(r => setTimeout(r, 100));
  }
}

/**
 * The list reads every pipeline of the shared test database, so another file may delete a company or a connector between two of its
 * queries. Only that error asks for the list again, and only a few times.
 */
const DELETED_MEANWHILE = /Inconsistent query result: Field (company|connector) is required to return data, got `null` instead\./;
async function listedAgain<T>(list: () => Promise<T>): Promise<T> {
  for (let again = 4; ; again--) {
    try {
      return await list();
    } catch (error) {
      if (again === 0 || !(error instanceof Error && DELETED_MEANWHILE.test(error.message))) throw error;
    }
  }
}

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("MCP_RUN_AUTHORITY: no run goes without its connector tools without a word", () => {
  let db: PrismaClient;
  let seed: Seed;
  let server: Server;
  let base: string;
  let userId: string;
  let companySlug: string;
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseLock: (() => Promise<void>) | undefined;
  let grants = 0;
  const slugs = { key: "h2k-" + randomUUID().slice(0, 8), oauth: "h2o-" + randomUUID().slice(0, 8) };
  const read = `mcp_${slugs.key}_read`;
  const signedIn = `mcp_${slugs.oauth}_read`;
  const installs = { key: "", oauth: "" };
  const agents = { reader: "", both: "", manager: "" };
  const pipes = { manual: "", both: "", scheduled: "", webhook: "", manager: "", plain: "" };
  const key = randomUUID() + randomUUID();
  const http = globalThis.fetch;
  const seen = new Map<string, Seen[]>();
  const calls: unknown[] = [];
  /** What happens between the offer and the call of the model. */
  let beforeCall = async () => {};

  beforeAll(async () => {
    releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!, 600_000);
    for (const flag of ON) vi.stubEnv(flag, "true");
    for (const flag of OFF) vi.stubEnv(flag, "false");
    vi.stubEnv("JWT_SECRET", key);
    vi.stubGlobal("fetch", async () => { throw new Error("No outbound traffic"); });
    send.mockImplementation(async (_url: string, init: { body?: string }) => {
      if (!init.body) return Response.json({ id: 42 });
      const { id, params: call } = JSON.parse(init.body);
      if (call.name !== "get_me") calls.push(call);
      return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ id: 42 }) }] } });
    });
    db = makeClient();
    await installIssuerRole(db);
    seed = await seedTenant(db, "h2tools");
    const { tenantId, companyId, pipelineId } = seed;
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: userId + "@example.invalid" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    await db.mcpIssuerOperator.create({ data: { tenantId, id: "operator.alpha", provisionedBy: "dba.one" } });
    ({ slug: companySlug } = await db.company.update({ where: { id: companyId }, data: { config: { webhookSecret: key } } }));
    const agent = async (role: string, tools: string[]) =>
      (await db.agent.create({ data: { companyId, name: role, role, systemPrompt: "t", tools, autonomy: "AUTONOMOUS" } })).id;
    agents.reader = await agent("research", [read]);
    agents.both = await agent("both", [read, signedIn]);
    agents.manager = await agent("manager", [read]);
    await agent("plain", []);
    const pipe = async (agentRole: string, more: object = {}) => (await db.pipeline.create({ data: { companyId, name: "P-" + agentRole,
      trigger: "MANUAL", steps: [{ name: "read", agentRole, order: 0 }] as never, ...more } })).id;
    pipes.manual = pipelineId;
    await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [{ name: "read", agentRole: "research", order: 0 }] } });
    pipes.both = await pipe("both");
    pipes.plain = await pipe("plain");
    pipes.scheduled = await pipe("research", { trigger: "SCHEDULED", schedule: "0 9 * * *" });
    pipes.webhook = await pipe("research", { trigger: "WEBHOOK" });
    pipes.manager = await pipe("research", { pipelineType: "HIERARCHICAL", managerAgentId: agents.manager });
    const { encrypt } = await import("../../lib/encryption");
    const { connectorAad } = await import("../../modules/marketplace/connector-lifecycle");
    const audience = "https://api.githubcopilot.com";
    for (const kind of ["key", "oauth"] as const) {
      const connector = await db.connector.create({ data: { slug: slugs[kind], vendor: "test", description: "Test", name: "Demo " + kind, visibility: "PUBLIC",
        isApproved: true, authMethod: kind === "key" ? "API_KEY" : "OAUTH2", mcpServerUrl: audience + "/mcp/" } });
      ({ id: installs[kind] } = await db.tenantConnector.create({ data: { tenantId, connectorId: connector.id, scopes: ["read", "get_me"], audience,
        encryptedCredentials: encrypt(JSON.stringify({ apiKey: randomUUID().replaceAll("-", "") }), connectorAad(tenantId, connector.id)),
        cachedToolsManifest: [{ name: "read", description: "Read data" }] } }));
    }

    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { approvalRouter } = await import("../../modules/approval/router");
    const { webhookRouter } = await import("../../modules/webhook/router");
    const { errorHandler } = await import("../../middleware/error");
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

    // The model calls the first connector tool it is given, once, as runAgentLoop would hand it on.
    model.mockImplementation(async (loop: Loop) => {
      const gov = loop.govContext;
      const runId = gov.runId as string;
      const tools = [...loop.extraTools?.keys() ?? []];
      const prompt = loop.resumeMessages ? loop.resumeMessages.map(m => m.content).join("\n") : loop.userMessage;
      seen.set(runId, [...seen.get(runId) ?? [], { tools, prompt }]);
      const done = { finalContent: DONE, turns: [] as unknown[], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };
      if (loop.resumeMessages || tools.length === 0) return done;
      await beforeCall();
      const [name] = tools;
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
      throw new ApprovalPauseInterrupt(runId, [out.approvalId as string], 0, [turn(error)] as never);
    });
    ({ closeWorkers } = await import("../../lib/queue"));
    (await import("../../modules/pipeline/runner")).initPipelineRunner();
  }, 600_000);
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    await new Promise(done => server ? server.close(done) : done(undefined));
    if (seed) await dropTenants(db, [seed.tenantId]);
    await db.connector.deleteMany({ where: { slug: { in: Object.values(slugs) } } });
    await db.$disconnect();
    await releaseLock?.();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }, LONG);
  beforeEach(async () => {
    calls.length = 0;
    push.mockClear();
    beforeCall = async () => {};
    vi.stubEnv("MCP_RUN_AUTHORITY", "true");
    vi.stubEnv("APPROVALS_WAIT", "false");
    await away();
  }, LONG);

  /** The real issuer program: it looks at the target, proves the provider account and writes binding and ledger entry. */
  async function issue(agentId = agents.reader) {
    const { manageBinding } = await import("../../scripts/mcp-issuer");
    const run = (input: unknown) => manageBinding(issuerTransaction(db), input);
    const target = { tenantId: seed.tenantId, accountId: userId, companyId: seed.companyId, agentId, installationId: installs.key, toolName: read };
    const { prior: _prior, ...found } = await run({ action: "inspect", target }) as Record<string, unknown>;
    await run({ ...found, action: "issue", target, githubId: 42, baseline: "require-approval", restriction: "require-approval", operator: "operator.alpha", grantRef: "CHG-" + ++grants });
  }
  /** Nobody issued anything that still holds. */
  const away = () => db.mcpBinding.deleteMany({ where: { tenantId: seed.tenantId } });
  const owner = async (method: string, path: string, body?: unknown) => {
    const answer = await http(base + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }), headers: { "Content-Type": "application/json",
      Authorization: "Bearer " + jwt.sign({ role: "OWNER", userId, tenantId: seed.tenantId }, key) } });
    const text = await answer.text();
    return { status: answer.status, body: text ? JSON.parse(text) as Record<string, string> : {} };
  };
  const decide = (id: string, decision: "APPROVED" | "REJECTED") => owner("POST", `/approvals/${id}/decide`, { decision });
  const byHand = async (pipelineId: string) => {
    const answer = await owner("POST", `/pipelines/${pipelineId}/run`, {});
    expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
    return answer.body.id;
  };
  const bySchedule = async () => {
    const { processScheduledTick } = await import("../../modules/pipeline/runner");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const before = await db.run.findMany({ where: { pipelineId: pipes.scheduled }, select: { id: true } });
    const at = Date.now();
    await runWithoutTenant("test:run-tools", () => processScheduledTick({ id: "tick-" + at, name: "scheduled-tick", timestamp: at,
      data: { pipelineId: pipes.scheduled }, opts: {} } as never));
    return (await db.run.findFirstOrThrow({ where: { pipelineId: pipes.scheduled, id: { notIn: before.map(r => r.id) } } })).id;
  };
  const byWebhook = async () => {
    const body = JSON.stringify({ order: randomUUID() });
    const timestamp = String(Date.now());
    const answer = await http(`${base}/hooks/${companySlug}/order.created`, { method: "POST", body, headers: { "Content-Type": "application/json",
      "x-webhook-signature": createHmac("sha256", key).update(`${timestamp}.${body}`).digest("hex"), "x-webhook-timestamp": timestamp } });
    expect(answer.status, await answer.text()).toBeLessThan(300);
    return (await db.run.findFirstOrThrow({ where: { pipelineId: pipes.webhook }, orderBy: { createdAt: "desc" } })).id;
  };
  /** A run that waits for the worker; `marked`: begun under the switch. */
  const waiting = (marked: boolean) => db.$transaction(async tx => {
    if (marked) await (await import("../../modules/marketplace/run-actor")).markManualMcpStart(tx, userId);
    const { id } = await tx.run.create({ data: { pipelineId: pipes.manual, tenantId: seed.tenantId, workspaceId: seed.companyId,
      trigger: "manual", status: "PENDING", input: {}, ownerUserId: userId } });
    return id;
  });
  const enqueue = async (runId: string) => {
    const { enqueueRun } = await import("../../modules/pipeline/runner");
    const { runWithTenant } = await import("../../lib/tenant-context");
    await runWithTenant(seed.tenantId, () => enqueueRun(runId));
  };
  const runOf = (id: string) => db.run.findUniqueOrThrow({ where: { id } });
  const stepOf = (runId: string) => db.runStep.findFirstOrThrow({ where: { runId }, orderBy: { createdAt: "desc" } });
  const ended = (runId: string) => waitFor(async () => {
    const run = await runOf(runId);
    return ["FAILED", "COMPLETED", "CANCELLED"].includes(run.status) && run;
  }, "the end of the run");
  const cardOf = (runId: string) => waitFor(async () => {
    const card = await db.approval.findFirst({ where: { runId, status: "PENDING" } });
    const { status } = await runOf(runId);
    if (!card && ["FAILED", "COMPLETED"].includes(status)) throw new Error("the run ended without a card: " + (await stepOf(runId)).reasoning);
    return card && status === "WAITING_APPROVAL" ? card : null;
  }, "a card");
  const lines = (runId: string) => db.activityLog.findMany({ where: { tenantId: seed.tenantId, action: "run.connector_withheld", resource: "run", resourceId: runId } });
  /** The run did its step without the tool, and it is said to the agent, in the step and in the activity of the run. */
  async function saidWhy(runId: string, reason: string, words: RegExp) {
    const { status } = await ended(runId);
    expect(status, (await stepOf(runId))?.reasoning ?? "no step").toBe("COMPLETED");
    const [first] = seen.get(runId)!;
    expect(first.tools).toEqual([]);
    expect(first.prompt).toContain(`${NOTE}: ${read}`);
    const { reasoning } = await stepOf(runId);
    expect(reasoning.startsWith(DONE + " ")).toBe(true);
    expect(reasoning).toMatch(words);
    const rows = await lines(runId);
    expect(rows).toHaveLength(1);
    expect(rows[0].details).toMatchObject({ reasons: [reason], stepIndex: 0 });
  }

  it("started by hand with the issuer there: it has the tool, asks, is approved and calls once; nothing is said", async () => {
    await issue();
    const id = await byHand(pipes.manual);
    const card = await cardOf(id);
    expect((await decide(card.id, "APPROVED")).status).toBe(200);
    expect((await ended(id)).status).toBe("COMPLETED");
    expect(calls).toHaveLength(1);
    expect(seen.get(id)!.map(s => s.tools)).toEqual([[read], [read]]);
    expect(seen.get(id)!.map(s => s.prompt).join()).not.toContain(NOTE);
    expect(await lines(id)).toEqual([]);
    expect((await stepOf(id)).reasoning).toBe(DONE);
  }, LONG);

  it("started by hand with the issuer away", async () => {
    await saidWhy(await byHand(pipes.manual), "no_permission", /read \(h2k-\w+\)\. No valid permission of the person who started the run/);
    expect(push).not.toHaveBeenCalled();
  }, LONG);

  it("started as a planned job, as the web, the phone and Telegram do: the same as by hand", async () => {
    const { createPlannedRun } = await import("../../modules/jobs/start");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const job = async () => {
      const { runId } = await runWithTenant(seed.tenantId, () => createPlannedRun({ tenantId: seed.tenantId, workspaceId: seed.companyId, ownerUserId: userId,
        agentRole: "research", planHash: "p", idempotencyKey: randomUUID(), budget: { maxUsd: 1, warnRatio: 0.8 },
        card: { title: "Job", goal: "g", steps: [{ title: "read", risk: "low", needsApproval: false }] } as never }));
      await enqueue(runId);
      return runId;
    };
    await saidWhy(await job(), "no_permission", /No valid permission/);
    await issue();
    const id = await job();
    const card = await cardOf(id);
    expect(seen.get(id)![0].tools).toEqual([read]);
    await decide(card.id, "REJECTED");
    await ended(id);
  }, LONG);

  it("started by a schedule while a permission of a person stands: not given, and the people of the company are told once", async () => {
    await issue();
    await saidWhy(await bySchedule(), "no_person", /started without a person/);
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1), 5_000);
    expect(push).toHaveBeenCalledWith(userId, "risk", expect.objectContaining({ localized: { title: "push.connectorsWithheldTitle", body: "push.connectorsWithheldBody" } }));
    await saidWhy(await bySchedule(), "no_person", /started without a person/);
    // The notice is not waited for: give a wrong second one the time to show.
    await new Promise(r => setTimeout(r, 1_000));
    expect(push).toHaveBeenCalledTimes(1);
  }, LONG);

  it("started by a webhook: the same", async () => {
    await issue();
    await saidWhy(await byWebhook(), "no_person", /started without a person/);
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1), 5_000);
  }, LONG);

  it("begun before the switch: not given, although the person has a permission now", async () => {
    await issue();
    const id = await waiting(false);
    await enqueue(id);
    await saidWhy(id, "begun_before", /began before permissions/);
  }, LONG);

  it("begun under the switch, which is off again when it runs", async () => {
    await issue();
    const id = await waiting(true);
    vi.stubEnv("MCP_RUN_AUTHORITY", "false");
    await enqueue(id);
    await saidWhy(id, "switched_off", /switched off after this run began/);
  }, LONG);

  it("begun and done with the switch off: it has the tool as before and nothing is said", async () => {
    vi.stubEnv("MCP_RUN_AUTHORITY", "false");
    const id = await byHand(pipes.manual);
    await waitFor(async () => ["COMPLETED", "WAITING_APPROVAL"].includes((await runOf(id)).status), "the step");
    const card = await db.approval.findFirst({ where: { runId: id, status: "PENDING" } });
    if (card) await decide(card.id, "REJECTED");
    expect(seen.get(id)![0].tools).toEqual([read]);
    expect(seen.get(id)!.map(s => s.prompt).join()).not.toContain(NOTE);
    expect(await lines(id)).toEqual([]);
  }, LONG);

  it.each(["true", "false"])("who started the run cannot be read (switch %s): no connector tool is given, and it is said", async (on) => {
    vi.stubEnv("MCP_RUN_AUTHORITY", on);
    const mark = vi.spyOn(await import("../../modules/marketplace/withheld-tools"), "starterMark").mockRejectedValue(new Error("down"));
    try {
      const id = await byHand(pipes.manual);
      expect((await ended(id)).status).toBe("COMPLETED");
      expect(mark).toHaveBeenCalled();
      expect(seen.get(id)).toEqual([{ tools: [], prompt: expect.stringContaining(`${NOTE}: ${read}`) }]);
      expect((await stepOf(id)).reasoning).toMatch(/read \(h2k-\w+\)\. Why could not be read\.$/);
      expect(calls).toEqual([]);
    } finally {
      mark.mockRestore();
    }
  }, LONG);

  it("handed to somebody else after the start", async () => {
    await issue();
    const colleague = randomUUID();
    await db.user.create({ data: { id: colleague, tenantId: seed.tenantId, role: "ADMIN", email: colleague + "@example.invalid" } });
    const id = await waiting(true);
    await db.run.update({ where: { id }, data: { ownerUserId: colleague } });
    await enqueue(id);
    await saidWhy(id, "starter_changed", /handed to somebody else/);
  }, LONG);

  it("a connector signed in with an account beside one with a key: the key one is given, the other is named", async () => {
    await issue(agents.both);
    const id = await byHand(pipes.both);
    const card = await cardOf(id);
    expect(seen.get(id)![0]).toMatchObject({ tools: [read], prompt: expect.stringContaining(`${NOTE}: ${signedIn}`) });
    expect((await decide(card.id, "APPROVED")).status).toBe(200);
    await ended(id);
    expect(calls).toHaveLength(1);
    // Both legs of the step went without it: once in the activity for each way of saying it, once in the step.
    const said = await lines(id);
    expect(said.length).toBeGreaterThan(0);
    for (const line of said) expect(line.details).toMatchObject({ reasons: ["signed_in_connector"] });
    expect((await stepOf(id)).reasoning).toMatch(/read \(h2o-\w+\)\. The connector is signed in with an account/);
    // Without a permission both are gone, each with its own reason.
    await away();
    const none = await byHand(pipes.both);
    await ended(none);
    expect((await lines(none)).map(l => l.details)).toMatchObject([{ reasons: ["signed_in_connector", "no_permission"] }]);
  }, LONG);

  it("the permission ends while the step works: the call is not sent, the agent and the person are told", async () => {
    await issue();
    beforeCall = async () => { await away(); };
    const id = await byHand(pipes.manual);
    expect((await ended(id)).status).toBe("COMPLETED");
    expect(calls).toEqual([]);
    expect((await stepOf(id)).reasoning).toMatch(/^## Reasoning\nDid it\. The permission for these connector tools was not valid any more while the step was working, and a call to them was not sent: read \(h2k-/);
  }, LONG);

  it.each(["false", "true"])("the permission ends while the card waits (APPROVALS_WAIT %s): no yes is taken, a no is", async (wait) => {
    vi.stubEnv("APPROVALS_WAIT", wait);
    await issue();
    const id = await byHand(pipes.manual);
    const card = await cardOf(id);
    expect(card.openEnded ?? false).toBe(wait === "true");
    const open = () => owner("POST", `/approvals/${card.id}/open`, {});
    if (wait === "true") expect(await open()).toMatchObject({ status: 200, body: { window: expect.any(String) } });
    await away();
    // Renewed: another permission, not the one the card was asked under.
    for (const renewed of [false, true]) {
      if (renewed) await issue();
      if (wait === "true") expect(await open()).toMatchObject({ status: 200, body: { blocked: "permission_over", window: null } });
      expect(await decide(card.id, "APPROVED")).toMatchObject({ status: 403, body: { code: "ORDERED_RULES_REFUSED" } });
      expect((await db.approval.findUniqueOrThrow({ where: { id: card.id } })).status).toBe("PENDING");
    }
    expect((await decide(card.id, "REJECTED")).status).toBe(200);
    expect((await runOf(id)).status).not.toBe("WAITING_APPROVAL");
    expect(calls).toEqual([]);
  }, LONG);

  it("a manager run has no connector tools, with the switch and without it", async () => {
    for (const on of ["true", "false"]) {
      vi.stubEnv("MCP_RUN_AUTHORITY", on);
      const id = await byHand(pipes.manager);
      await ended(id);
      expect(seen.get(id)!.flatMap(s => s.tools)).toEqual([]);
      expect(await lines(id)).toEqual([]);
    }
  }, LONG);

  it("an agent without connector tools is told nothing", async () => {
    const id = await byHand(pipes.plain);
    expect((await ended(id)).status).toBe("COMPLETED");
    expect(seen.get(id)![0].prompt).not.toContain(NOTE);
    expect(await lines(id)).toEqual([]);
  }, LONG);

  it("the list before the switch: the schedule, the webhook and the open run it touches, by id only", async () => {
    const { inventory, main } = await import("../../scripts/connector-run-inventory");
    await db.run.create({ data: { pipelineId: pipes.both, tenantId: seed.tenantId, workspaceId: seed.companyId, trigger: "manual", status: "PAUSED", input: {}, ownerUserId: userId } });
    const listed = await listedAgain(() => inventory(db));
    // By hand: at least the two pipelines whose agents list connector tools, one of them of a signed-in connector.
    expect(listed.summary.byHand).toBeGreaterThanOrEqual(2);
    expect(listed.summary.byHandSignedIn).toBeGreaterThanOrEqual(1);
    const mine = listed.found.filter(f => f.tenantId === seed.tenantId).sort((a, b) => a.trigger < b.trigger ? -1 : 1);
    expect(mine).toEqual([
      expect.objectContaining({ pipelineId: pipes.both, trigger: "MANUAL", tools: 2, signedIn: 1, openRuns: 1 }),
      expect.objectContaining({ pipelineId: pipes.scheduled, trigger: "SCHEDULED", enabled: true, tools: 1, signedIn: 0, openRuns: 0 }),
      expect.objectContaining({ pipelineId: pipes.webhook, trigger: "WEBHOOK", enabled: true, tools: 1, signedIn: 0, openRuns: 0 }),
    ]);
    const env = { INVENTORY_DATABASE_URL: process.env.TEST_DATABASE_URL } as unknown as NodeJS.ProcessEnv;
    expect(await main([], env)).toContain("DRY RUN");
    const text = await listedAgain(() => main(["--execute"], env));
    expect(text).toContain(`SCHEDULED on · company ${seed.companyId} · pipeline ${pipes.scheduled} · tools 1`);
    expect(text).toMatch(/started by a person: \d+ pipelines use connector tools/);
    for (const name of [read, "Demo", "P-research", slugs.key, companySlug]) expect(text).not.toContain(name);
    await expect(main(["--write"], env)).rejects.toThrow("Unknown argument");
  }, LONG);
});
