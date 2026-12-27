/**
 * OTO-03 with ENT-10 — a person's own pause, resume, retry and stop (person-control.ts) and the target list of an
 * agent (agent-targets.ts), with every switch ON, on a REAL Postgres and also as the restricted runtime role.
 * The platforms are loopback servers; no real account is reached.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import http from "node:http";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: vi.fn().mockResolvedValue(undefined), registerSchedule: vi.fn(), removeSchedule: vi.fn() }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));

const d = hasTestDb ? describe : describe.skip;
const PERSON = "EXTERNAL_PERSON_CONTROL";
const LIST = "EXTERNAL_TARGET_LIST";
const TARGET_LIST_TOOL = "list_external_automations";
type Answer = { status: number; body: any };

d("a person controls a connected automation; an agent finds its targets (real Postgres)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let other: Seed;
  let server: http.Server;
  let base: string;
  let owner: string;
  let agentId: string;
  let signing: string;
  let executeTool: typeof import("../../modules/agent/tool-executor").executeTool;
  let runWithoutTenant: typeof import("../../lib/tenant-context").runWithoutTenant;
  let storedToolNames: typeof import("../../modules/pipeline/stored-tools").storedToolNames;
  let getToolNames: typeof import("../../modules/agent/registry").getToolNames;
  let plainName: typeof import("../../modules/external/agent-targets").plainName;
  let poller: typeof import("../../modules/external/poller");
  let encrypt: typeof import("../../lib/encryption").encrypt;
  const calls: string[] = [];
  let reply = 200;
  /** What the platform says about the execution now. */
  let live: Record<string, string> = {};
  const credential = randomUUID();

  async function person(tenantId: string, companyId: string | null, role: "OWNER" | "ADMIN" | "MEMBER" = "OWNER") {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId, email: `${id}@example.invalid`, role } });
    if (companyId) await db.companyMember.create({ data: { tenantId, companyId, userId: id, role: role === "OWNER" ? "OWNER" : "MEMBER" } });
    return id;
  }

  beforeAll(async () => {
    vi.stubEnv("EXTERNAL_ALLOW_INSECURE_HTTP", "true");
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "oto03person");
    other = await seedTenant(db, "oto03other");
    owner = await person(seed.tenantId, seed.companyId);
    agentId = (await db.agent.create({ data: { companyId: seed.companyId, name: "Agent", role: "ops", systemPrompt: "test", tools: [] } })).id;
    ({ executeTool } = await import("../../modules/agent/tool-executor"));
    ({ runWithoutTenant } = await import("../../lib/tenant-context"));
    ({ storedToolNames } = await import("../../modules/pipeline/stored-tools"));
    ({ getToolNames } = await import("../../modules/agent/registry"));
    ({ plainName } = await import("../../modules/external/agent-targets"));
    ({ encrypt } = await import("../../lib/encryption"));
    poller = await import("../../modules/external/poller");
    signing = (await import("../../config/env")).env.JWT_SECRET;
    const { externalRouter } = await import("../../modules/external/router");
    const { approvalRouter } = await import("../../modules/approval/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/external", externalRouter);
    app.use("/approvals", approvalRouter);
    app.get("/api/v1/workflows", (_req, res) => void res.json({ data: [
      { id: "wf1", name: "Orders https://shop.example/hook?x=1", active: true }, { id: "bad id", name: "x", active: true },
      // As a real n8n 3.6.8 lists it (2026-12-27).
      { id: "wfOld", name: "Archived", active: false, isArchived: true }] }));
    app.post("/api/v1/workflows/:id/:verb", (req, res) => {
      calls.push(`${req.params.verb}/${req.params.id}`);
      res.status(reply).json({});
    });
    app.get("/api/v1/executions/:id", (req, res) => void res.json({ id: req.params.id, finished: false, mode: "webhook", retryOf: null, retrySuccessId: null, status: live[req.params.id], workflowId: "wf1", waitTill: null }));
    app.post("/api/v1/executions/:id/:verb", (req, res) => {
      calls.push(`${req.params.verb}/${req.params.id}`);
      res.status(reply).json({});
    });
    app.post("/api/v2/scenarios/:id/:verb", (req, res) => {
      calls.push(`make/${req.params.verb}/${req.params.id}`);
      res.status(reply).json({ scenario: { id: 42, isActive: req.params.verb === "start" } });
    });
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });
  beforeEach(() => {
    calls.length = 0;
    reply = 200;
    live = { "101": "error", "102": "running" };
    for (const on of ["MAKE_RUN_AUTHORITY", "N8N_RUN_AUTHORITY", "EXTERNAL_RETRY_STOP", PERSON, LIST]) vi.stubEnv(on, "true");
    for (const off of ["JOB_STATE_DUAL_WRITE", "EXACT_ACTION_APPROVAL", "RUN_TASK_EFFECTS"]) vi.stubEnv(off, "");
  });
  afterAll(async () => {
    server?.close();
    vi.unstubAllEnvs();
    await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
  });

  async function connect(platform: "N8N" | "MAKE" = "N8N", at: { tenantId: string; companyId: string | null } = seed, label = "synthetic") {
    const id = randomUUID();
    await db.externalConnection.create({ data: { id, tenantId: at.tenantId, companyId: at.companyId, platform, label,
      baseUrl: platform === "MAKE" ? `${base}/api/v2/scenarios/42/logs` : base,
      encryptedCredentials: encrypt(credential, poller.credentialsAad(at.tenantId, id)) } });
    if (platform === "N8N") await db.externalRun.createMany({ data: [
      { connectionId: id, externalId: "101", workflowId: "wf1", workflowName: "Orders", status: "FAILED", startedAt: new Date() },
      { connectionId: id, externalId: "102", workflowId: "wf1", workflowName: "Orders", status: "RUNNING", startedAt: new Date() },
      { connectionId: id, externalId: "103", workflowId: "wf1", status: "COMPLETED", startedAt: new Date() },
      { connectionId: id, externalId: "104", status: "FAILED", startedAt: new Date() }] });
    return id;
  }
  async function api(path: string, body?: unknown, who: { userId?: string; tenantId?: string; role?: string } = {}): Promise<Answer> {
    const { userId = owner, tenantId = seed.tenantId, role = "OWNER" } = who;
    const res = await fetch(base + path, {
      method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: "Bearer " + jwt.sign({ tenantId, userId, role }, signing, { expiresIn: "1m" }), "Content-Type": "application/json" },
    });
    return { status: res.status, body: await res.json() };
  }
  const review = (id: string, type: string, targetId: string, who = {}) => api(`/external/${id}/control/review`, { type, targetId }, who);
  const send = (id: string, body: object, who = {}) => api(`/external/${id}/control`, body, who);
  async function reviewed(id: string, type: string, targetId: string, who = {}) {
    const { status, body } = await review(id, type, targetId, who);
    expect(status, JSON.stringify(body)).toBe(201);
    return { type, targetId, reviewId: body.reviewId as string };
  }
  const offered = async (id: string) => (await api(`/external/${id}/runs`)).body.find((r: { externalId: string }) => r.externalId === "101").actions;
  async function startRun() {
    const runId = randomUUID();
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.mcp_initiator', ${owner}, true)`;
      await tx.run.create({ data: { id: runId, pipelineId: seed.pipelineId, tenantId: seed.tenantId, workspaceId: seed.companyId,
        status: "PENDING", ownerUserId: owner, trigger: "manual" } });
    });
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    const step = await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "s0", status: "RUNNING", reasoning: "test" } });
    return { runId, runStepId: step.id };
  }
  const tool = (name: string, input: object, run: { runId: string; runStepId: string }) =>
    // As in the worker: no tenant is bound around a job.
    runWithoutTenant("worker:test", () => executeTool(name, input, { tenantId: seed.tenantId, companyId: seed.companyId, ...run } as never));
  async function agentRetry(id: string) {
    const run = await startRun();
    const asked = await tool("external_control", { connectionId: id, action: "RETRY", targetId: "101" }, run);
    expect(asked.status, asked.error).toBe("PENDING_APPROVAL");
    const list = (await api("/approvals")).body as Array<{ id: string; controlReview?: object }>;
    expect((await api(`/approvals/${asked.approvalId}/decide`, { decision: "APPROVED", controlReview: list.find(r => r.id === asked.approvalId)!.controlReview })).status).toBe(200);
    return (await db.steeringMessage.findMany({ where: { runId: run.runId } })).map(s => s.content).join("\n");
  }

  it("the list offers what this person can do, and only that", async () => {
    const id = await connect();
    const make = await connect("MAKE");
    const mine = (list: Answer, one: string) => list.body.find((c: { id: string }) => c.id === one).controls;
    const list = await api("/external");
    expect(mine(list, id)).toEqual({ PAUSE: "review", RESUME: "review", RETRY: "review", STOP: "review" });
    expect(mine(list, make)).toEqual({ TRIGGER: "direct", PAUSE: "review", RESUME: "review", RETRY: "review", STOP: "review" });
    const actions = Object.fromEntries((await api(`/external/${id}/runs`)).body.map((r: { externalId: string; actions: string[] }) => [r.externalId, r.actions]));
    expect(actions).toEqual({ 101: ["RETRY"], 102: ["STOP"], 103: [], 104: [] });
    const member = await person(seed.tenantId, seed.companyId, "MEMBER");
    expect(mine(await api("/external", undefined, { userId: member, role: "MEMBER" }), id)).toEqual({});
    vi.stubEnv(PERSON, "");
    expect(mine(await api("/external"), id)).toEqual({});
    vi.stubEnv(PERSON, "true");
    vi.stubEnv("EXTERNAL_RETRY_STOP", "");
    expect(mine(await api("/external"), id)).toEqual({ PAUSE: "review", RESUME: "review" });
  });

  it("pause and resume on both platforms: one review, one request, one record", async () => {
    for (const [id, target, sent] of [[await connect(), "wf1", ["deactivate/wf1", "activate/wf1"]], [await connect("MAKE"), "42", ["make/stop/42", "make/start/42"]]] as const) {
      calls.length = 0;
      for (const type of ["PAUSE", "RESUME"]) {
        const ok = await reviewed(id, type, target);
        const answer = await send(id, ok);
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        expect(await send(id, ok)).toMatchObject({ status: 409 });
      }
      expect(calls).toEqual(sent);
      expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: id, action: "external.control.sent" } })).toBe(2);
    }
  });

  it("two confirmations at one instant send one request", async () => {
    const id = await connect();
    const ok = await reviewed(id, "PAUSE", "wf1");
    const answers = await Promise.all([send(id, ok), send(id, ok), send(id, ok)]);
    expect(answers.map(a => a.status).sort()).toEqual([200, 409, 409]);
    expect(calls).toEqual(["deactivate/wf1"]);
  });

  it.each(["MAKE_RUN_AUTHORITY", PERSON])("%s goes off after a confirmed pause was sent: the same confirmation sends no second one", async (gone) => {
    const id = await connect("MAKE");
    const ok = await reviewed(id, "PAUSE", "42");
    const unused = await reviewed(id, "PAUSE", "42");
    expect((await send(id, ok)).status).toBe(200);
    vi.stubEnv(gone, "");
    expect(await send(id, ok)).toMatchObject({ status: 409 });
    expect(await send(id, unused)).toMatchObject({ status: 409 });
    expect(calls).toEqual(["make/stop/42"]);
  });

  it("without a review, with the review of another action, target, connection or person: nothing is sent", async () => {
    const id = await connect();
    const second = await connect();
    const ok = await reviewed(id, "PAUSE", "wf1");
    const admin = await person(seed.tenantId, seed.companyId, "ADMIN");
    expect((await send(id, { type: "PAUSE", targetId: "wf1" })).status).toBe(403);
    expect((await send(id, { ...ok, reviewId: `xcr_${randomUUID()}` })).status).toBe(409);
    expect((await send(id, { ...ok, type: "RESUME" })).status).toBe(409);
    expect((await send(id, { ...ok, targetId: "wf2" })).status).toBe(409);
    expect((await send(second, ok)).status).toBe(409);
    expect((await send(id, ok, { userId: admin, role: "ADMIN" })).status).toBe(409);
    expect(calls).toEqual([]);
    expect((await send(id, ok)).status).toBe(200);
  });

  it("other tenants, other companies and members without the right are refused", async () => {
    const id = await connect();
    const stranger = await person(other.tenantId, other.companyId);
    const outsider = await person(seed.tenantId, null, "ADMIN");
    const member = await person(seed.tenantId, seed.companyId, "MEMBER");
    expect((await review(id, "PAUSE", "wf1", { userId: stranger, tenantId: other.tenantId })).status).toBe(404);
    expect((await review(id, "PAUSE", "wf1", { userId: outsider, role: "ADMIN" })).status).toBe(404);
    expect((await review(id, "PAUSE", "wf1", { userId: member, role: "MEMBER" })).status).toBe(403);
    // A token that still says ADMIN after the role was taken away.
    expect((await review(id, "PAUSE", "wf1", { userId: member, role: "ADMIN" })).status).toBe(403);
    expect((await send(id, { type: "PAUSE", targetId: "wf1", reviewId: `xcr_${randomUUID()}` }, { userId: stranger, tenantId: other.tenantId })).status).toBe(404);
  });

  it("anything that changed after the review refuses it", async () => {
    const changes: Array<[string, (id: string, admin: string) => Promise<unknown>]> = [
      ["the right", (_id, admin) => db.user.update({ where: { id: admin }, data: { role: "MEMBER" } })],
      ["the role", (_id, admin) => db.user.update({ where: { id: admin }, data: { role: "OWNER" } })],
      ["the membership", async (_id, admin) => {
        await db.companyMember.deleteMany({ where: { userId: admin } });
        await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: admin, role: "MEMBER" } });
      }],
      ["the configuration", id => db.externalConnection.update({ where: { id }, data: { label: "changed" } })],
      ["off and on again", async id => {
        await db.externalConnection.update({ where: { id }, data: { enabled: false } });
        await db.externalConnection.update({ where: { id }, data: { enabled: true } });
      }],
    ];
    for (const [what, change] of changes) {
      const id = await connect();
      const admin = await person(seed.tenantId, seed.companyId, "ADMIN");
      const who = { userId: admin, role: "ADMIN" };
      const ok = await reviewed(id, "PAUSE", "wf1", who);
      await change(id, admin);
      // Without the right the route itself refuses, before the review is read.
      expect((await send(id, ok, who)).status, what).toBe(what === "the right" ? 403 : 409);
      expect(await db.activityLog.count({ where: { resourceId: id, action: "external.control.sent" } }), what).toBe(0);
    }
    expect(calls).toEqual([]);
  });

  it("a review ends after five minutes", async () => {
    const id = await connect();
    const ok = await reviewed(id, "PAUSE", "wf1");
    const row = await db.activityLog.findUniqueOrThrow({ where: { id: ok.reviewId } });
    const end = new Date((row.details as { expiresAt: string }).expiresAt).getTime();
    expect(Math.abs(end - Date.now() - 300_000)).toBeLessThan(20_000);
    // The log is append-only for the application; a second row stands for an old review.
    const old = `xcr_${randomUUID()}`;
    await db.activityLog.create({ data: { id: old, tenantId: row.tenantId, actor: row.actor, action: row.action, resource: row.resource, resourceId: row.resourceId,
      details: { ...(row.details as object), expiresAt: new Date(Date.now() - 1000).toISOString() } } });
    expect(await send(id, { ...ok, reviewId: old })).toMatchObject({ status: 409, body: { code: "CONTROL_EXPIRED" } });
    expect(calls).toEqual([]);
  });

  it("a stop needs a reason and is only sent while it runs", async () => {
    const id = await connect();
    const asked = await review(id, "STOP", "102");
    expect(asked.body).toMatchObject({ reasonRequired: true, execution: { workflowName: "Orders", status: "RUNNING" } });
    const ok = { type: "STOP", targetId: "102", reviewId: asked.body.reviewId };
    expect((await send(id, ok)).status).toBe(400);
    expect((await send(id, { ...ok, reason: "  " })).status).toBe(400);
    live["102"] = "success";
    expect((await send(id, { ...ok, reason: "It hangs" })).status).toBe(409);
    expect(calls).toEqual([]);
    live["102"] = "running";
    expect((await send(id, { ...ok, reason: "It hangs" })).status).toBe(200);
    expect(calls).toEqual(["stop/102"]);
    for (const [type, target] of [["STOP", "101"], ["RETRY", "102"], ["RETRY", "104"], ["RETRY", "999"]]) {
      expect((await review(id, type, target)).status, `${type} ${target}`).toBe(409);
    }
  });

  it("one execution is repeated once, by a person or by an agent", async () => {
    const byPerson = await connect();
    const [first, second] = [await reviewed(byPerson, "RETRY", "101"), await reviewed(byPerson, "RETRY", "101")];
    const answers = await Promise.all([send(byPerson, first), send(byPerson, second)]);
    expect(answers.map(a => a.status).sort()).toEqual([200, 409]);
    expect(answers.find(a => a.status === 409)!.body.code).toBe("CONTROL_ALREADY_SENT");
    expect((await review(byPerson, "RETRY", "101")).body.code).toBe("CONTROL_ALREADY_SENT");
    expect(await offered(byPerson)).toEqual([]);
    expect(await agentRetry(byPerson)).toMatch(/was not run: Control already requested/);
    expect(calls).toEqual(["retry/101"]);

    calls.length = 0;
    const byAgent = await connect();
    expect(await offered(byAgent)).toEqual(["RETRY"]);
    const open = await reviewed(byAgent, "RETRY", "101");
    expect(await agentRetry(byAgent)).toMatch(/RETRY executed/);
    expect(await offered(byAgent)).toEqual([]);
    expect((await send(byAgent, open)).body.code).toBe("CONTROL_ALREADY_SENT");
    expect((await review(byAgent, "RETRY", "101")).body.code).toBe("CONTROL_ALREADY_SENT");
    expect(calls).toEqual(["retry/101"]);
  });

  it("after a clear refusal a retry may be asked for again; after an unclear answer not", async () => {
    const id = await connect();
    reply = 400;
    expect(await send(id, await reviewed(id, "RETRY", "101"))).toMatchObject({ status: 502, body: { code: "CONTROL_REFUSED" } });
    expect(await offered(id)).toEqual(["RETRY"]);
    reply = 504;
    expect(await send(id, await reviewed(id, "RETRY", "101"))).toMatchObject({ status: 502, body: { code: "CONTROL_OUTCOME_UNKNOWN" } });
    reply = 200;
    expect((await review(id, "RETRY", "101")).body.code).toBe("CONTROL_ALREADY_SENT");
    expect(calls).toEqual(["retry/101", "retry/101"]);
  });

  it("the switch OFF: 404 and 403 as before, also for an open review", async () => {
    const id = await connect();
    const ok = await reviewed(id, "PAUSE", "wf1");
    for (const off of ["", "false", "1", "TRUE"]) {
      vi.stubEnv(PERSON, off);
      expect((await review(id, "PAUSE", "wf1")).status).toBe(404);
      expect((await send(id, ok)).status).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  it("the authority switch of the platform OFF stops persons too, also with an open review", async () => {
    const id = await connect();
    const open = await reviewed(id, "PAUSE", "wf1");
    vi.stubEnv("N8N_RUN_AUTHORITY", "");
    expect((await api("/external")).body.find((c: { id: string }) => c.id === id).controls).toEqual({});
    expect(await offered(id)).toEqual([]);
    for (const [type, target] of [["PAUSE", "wf1"], ["RETRY", "101"], ["STOP", "102"]]) expect((await review(id, type, target)).status).toBe(409);
    expect((await send(id, open)).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("an agent finds connections, flows and executions of its company, without address or credential", async () => {
    const id = await connect("N8N", seed, `Shop ${base}/x`);
    const shared = await connect("MAKE", { tenantId: seed.tenantId, companyId: null });
    const foreign = await connect("N8N", other);
    const company = await db.company.create({ data: { tenantId: seed.tenantId, name: "Second", slug: `s-${randomUUID()}` } });
    const sibling = await connect("N8N", { tenantId: seed.tenantId, companyId: company.id });
    const run = await startRun();
    const all = await tool("list_external_automations", {}, run);
    expect(all.status, all.error).toBe("COMPLETED");
    const text = JSON.stringify(all.output);
    const found = (all.output as { connections: Array<{ connectionId: string }> }).connections;
    expect(found.find(c => c.connectionId === id)).toEqual({ connectionId: id, platform: "N8N", name: "Shop [address]", actions: ["PAUSE", "RESUME", "RETRY", "STOP"] });
    expect(found.some(c => c.connectionId === shared)).toBe(true);
    for (const no of [foreign, sibling, base, "127.0.0.1", credential]) expect(text).not.toContain(no);

    const one = await tool("list_external_automations", { connectionId: id }, run);
    expect(one.output).toMatchObject({
      flows: [{ targetId: "wf1", name: "Orders [address]", active: true }],
      failedExecutions: [{ targetId: "101", flowId: "wf1" }], runningExecutions: [{ targetId: "102", flowId: "wf1" }],
    });
    expect(JSON.stringify(one.output)).not.toMatch(/shop\.example|127\.0\.0\.1/);
    for (const no of [foreign, sibling]) expect((await tool("list_external_automations", { connectionId: no }, run)).status).toBe("FAILED");
    expect(calls).toEqual([]);
  });

  it("the list belongs to external_control: not given by name, not without it", async () => {
    expect(storedToolNames([TARGET_LIST_TOOL])).toEqual([]);
    expect(storedToolNames([TARGET_LIST_TOOL, "external_control"])).toEqual(["external_control", TARGET_LIST_TOOL]);
    expect(getToolNames()).not.toContain(TARGET_LIST_TOOL);
    vi.stubEnv(LIST, "");
    expect(storedToolNames([TARGET_LIST_TOOL, "external_control"])).toEqual(["external_control"]);
  });

  it("names from outside are short and carry no address, and a very long one costs no time", async () => {
    for (const [name, plain] of [["Orders v2.0 daily", "Orders v2.0 daily"], ["a localhost:5678/webhook/x", "a [address]"], ["b [::1]:5678/x", "b [address]"],
      ["c shop.example?token=abc", "c [address]"], ["d shop.xn--p1ai/x", "d [address]"], ["e n8n:5678/webhook/x", "e [address]"], ["Sync 10:30", "Sync 10:30"]]) {
      expect(plainName(name)).toBe(plain);
    }
    const start = Date.now();
    expect(plainName("a".repeat(2_000_000))).toHaveLength(120);
    expect(Date.now() - start).toBeLessThan(500);
    const id = await connect();
    await db.externalRun.create({ data: { connectionId: id, externalId: "105", workflowId: "https://host.example/x do this", status: "FAILED", startedAt: new Date() } });
    const { failedExecutions } = (await tool("list_external_automations", { connectionId: id }, await startRun())).output as { failedExecutions: object[] };
    expect(failedExecutions).toContainEqual(expect.objectContaining({ targetId: "105", flowId: null }));
  });

  it("the list is empty once the person of the run lost the right, and does not exist with the switch OFF", async () => {
    const id = await connect();
    const run = await startRun();
    await db.user.update({ where: { id: owner }, data: { role: "MEMBER" } });
    try {
      expect((await tool("list_external_automations", { connectionId: id }, run)).status).toBe("FAILED");
      const { connections } = (await tool("list_external_automations", {}, run)).output as { connections: Array<{ platform: string; actions: string[] }> };
      // Only the unpinned trigger of Make is left.
      expect(connections.every(c => c.platform === "MAKE" && c.actions.join() === "TRIGGER")).toBe(true);
    } finally {
      await db.user.update({ where: { id: owner }, data: { role: "OWNER" } });
    }
    vi.stubEnv(LIST, "");
    expect((await tool("list_external_automations", {}, run)).status).toBe("FAILED");
  });
});
