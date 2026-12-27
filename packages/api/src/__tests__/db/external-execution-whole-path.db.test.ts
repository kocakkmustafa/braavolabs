/**
 * OTO-03 (BRA-509) — retry and stop of ONE execution on n8n and Make, the whole path with every switch ON, on a REAL
 * Postgres and also as the restricted runtime role: the poll stores the execution and its workflow, the agent asks, the
 * person who started the run decides, the platform is asked once more, one request goes out, the agent is told.
 * The platforms are loopback servers that answer what their public API pages show; no real account is reached.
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
type Platform = "MAKE" | "N8N";
type Live = { id: string; workflow?: string; status: string; retrySuccessId?: string; retryOf?: string };
const FAILED = { N8N: "error", MAKE: "ERROR" };
const WORKING = { N8N: "running", MAKE: "RUNNING" };
const DONE = { N8N: "success", MAKE: "SUCCESS" };
const LOG_CODE: Record<string, number | undefined> = { SUCCESS: 1, WARNING: 2, ERROR: 3 };

d("retry and stop of one execution, n8n and Make (real Postgres)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let server: http.Server;
  let base: string;
  let userId: string;
  let agentId: string;
  let signing: string;
  let executeTool: typeof import("../../modules/agent/tool-executor").executeTool;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let poller: typeof import("../../modules/external/poller");
  let encrypt: typeof import("../../lib/encryption").encrypt;
  const calls: string[] = [];
  const bodies: unknown[] = [];
  let live: Live[] = [];
  /** Status of the answer to retry, replay and stop. */
  let reply = 200;
  let readFails = false;
  /** n8n takes the retry and shows the new execution, whatever it answers. */
  let repeats = false;
  const credential = randomUUID();

  beforeAll(async () => {
    vi.stubEnv("EXTERNAL_ALLOW_INSECURE_HTTP", "true");
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "oto03path");
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "OWNER" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId, role: "OWNER" } });
    agentId = (await db.agent.create({ data: { companyId: seed.companyId, name: "Agent", role: "ops", systemPrompt: "test", tools: [] } })).id;
    ({ executeTool } = await import("../../modules/agent/tool-executor"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    ({ encrypt } = await import("../../lib/encryption"));
    poller = await import("../../modules/external/poller");
    signing = (await import("../../config/env")).env.JWT_SECRET;
    const { approvalRouter } = await import("../../modules/approval/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/approvals", approvalRouter);
    const one = (req: express.Request) => live.find(e => e.id === req.params.id);
    // The answers have the form of a real n8n 3.6.8 (2026-12-27): running ones only when asked for, no workflow name in an
    // execution, a retry answered with the new execution, a stop with "canceled".
    const row = (e: Live) => ({ id: e.id, finished: e.status === "success", mode: "webhook", retryOf: e.retryOf ?? null, retrySuccessId: e.retrySuccessId ?? null, status: e.status,
      startedAt: "2026-12-23T10:00:00.000Z", stoppedAt: e.status === "running" ? null : "2026-12-23T10:00:01.000Z", workflowId: e.workflow, waitTill: null });
    app.get("/api/v1/workflows", (_req, res) => void res.json({ data: [{ id: "wf1", name: "Orders", active: true, isArchived: false }], nextCursor: null }));
    app.get("/api/v1/executions", (req, res) => void res.json({ data: live.filter(e => (e.status === "running") === (req.query.status === "running")).map(row), nextCursor: null }));
    app.get("/api/v1/executions/:id", (req, res) => {
      calls.push(`read/${req.params.id}`);
      if (readFails) return void res.status(503).json({});
      const e = one(req);
      if (!e) return void res.status(404).json({ message: "Not Found" });
      res.json(row(e));
    });
    app.post("/api/v1/executions/:id/:verb", (req, res) => {
      calls.push(`${req.params.verb}/${req.params.id}`);
      bodies.push(req.body);
      if (repeats) live.push({ id: "103", workflow: "wf1", status: "running", retryOf: req.params.id });
      res.status(reply).json(reply !== 200 ? { message: "made-up refusal" } : req.params.verb === "retry" ? { id: "103", mode: "retry", retryOf: req.params.id, status: "success" }
        : { mode: "webhook", finished: false, status: "canceled", startedAt: "2026-12-23T10:00:00.000Z", stoppedAt: "2026-12-23T10:00:05.000Z" });
    });
    app.get("/api/v2/scenarios/:scenario/logs", (_req, res) => void res.json({ scenarioLogs: [
      { id: "edit1", type: "modify", timestamp: "2026-12-23T10:00:00Z" },
      ...live.map(e => ({ id: e.id, imtId: `x${e.id}`, type: "auto", status: LOG_CODE[e.status], displayStatus: e.status, timestamp: "2026-12-23T10:00:00Z" })),
    ] }));
    app.get("/api/v2/scenarios/:scenario/executions/:id", (req, res) => {
      calls.push(`read/${req.params.id}`);
      if (readFails) return void res.status(503).json({});
      const e = one(req);
      if (!e || req.params.scenario !== "42") return void res.status(404).json({});
      res.json({ status: e.status });
    });
    app.post("/api/v2/scenarios/:scenario/executions/:id/:verb", (req, res) => {
      calls.push(`${req.params.scenario}/${req.params.verb}/${req.params.id}`);
      res.status(reply).json(req.params.verb === "replay" ? { executionId: "new" } : {});
    });
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });
  beforeEach(() => {
    calls.length = 0;
    bodies.length = 0;
    live = [];
    reply = 200;
    readFails = false;
    repeats = false;
    for (const on of ["MAKE_RUN_AUTHORITY", "N8N_RUN_AUTHORITY", "EXTERNAL_RETRY_STOP"]) vi.stubEnv(on, "true");
    for (const off of ["JOB_STATE_DUAL_WRITE", "EXACT_ACTION_APPROVAL", "RUN_TASK_EFFECTS"]) vi.stubEnv(off, "");
  });
  afterAll(async () => {
    server?.close();
    vi.unstubAllEnvs();
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  async function connect(platform: Platform, scenario = "42") {
    const id = randomUUID();
    await db.externalConnection.create({ data: { id, tenantId: seed.tenantId, companyId: seed.companyId, platform, label: "synthetic",
      baseUrl: platform === "MAKE" ? `${base}/api/v2/scenarios/${scenario}/logs` : base,
      encryptedCredentials: encrypt(credential, poller.credentialsAad(seed.tenantId, id)) } });
    return id;
  }
  const poll = async (id: string) => {
    const conn = await db.externalConnection.findUniqueOrThrow({ where: { id } });
    await runWithTenant(seed.tenantId, () => poller.pollConnection(conn));
    return db.externalConnection.findUniqueOrThrow({ where: { id } });
  };
  const mirror = (connectionId: string, externalId: string) =>
    db.externalRun.findUnique({ where: { connectionId_externalId: { connectionId, externalId } } });
  async function startRun() {
    const runId = randomUUID();
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.mcp_initiator', ${userId}, true)`;
      await tx.run.create({ data: { id: runId, pipelineId: seed.pipelineId, tenantId: seed.tenantId, workspaceId: seed.companyId,
        status: "PENDING", ownerUserId: userId, trigger: "manual" } });
    });
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    const step = await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "s0", status: "RUNNING", reasoning: "test" } });
    return { runId, runStepId: step.id };
  }
  type Run = Awaited<ReturnType<typeof startRun>>;
  const ask = (run: Run, connectionId: string, action: string, targetId: string) =>
    runWithTenant(seed.tenantId, () => executeTool("external_control", { connectionId, action, targetId },
      { tenantId: seed.tenantId, companyId: seed.companyId, ...run } as never));
  const api = (path: string, body?: unknown) => fetch(base + path, {
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: "Bearer " + jwt.sign({ tenantId: seed.tenantId, userId, role: "OWNER" }, signing, { expiresIn: "1m" }), "Content-Type": "application/json" },
  });
  async function approve(id: string, extra: object = {}) {
    const list = await (await api("/approvals")).json() as Array<{ id: string; controlReview?: object }>;
    return (await api(`/approvals/${id}/decide`, { decision: "APPROVED", controlReview: list.find(r => r.id === id)!.controlReview, ...extra })).status;
  }
  const said = async (runId: string) => (await db.steeringMessage.findMany({ where: { runId }, orderBy: { createdAt: "asc" } })).map(s => s.content);
  const used = async (id: string) => (await db.approval.findUniqueOrThrow({ where: { id } })).consumedAt !== null;

  describe.each(["N8N", "MAKE"] as const)("%s", platform => {
    // Make: 32 hex characters, as in its logs; n8n: a number.
    const [e1, e2] = platform === "MAKE" ? [randomUUID(), randomUUID()].map(x => x.replaceAll("-", "")) : ["101", "102"];
    const workflow = platform === "MAKE" ? "42" : "wf1";
    const sent = platform === "MAKE" ? { RETRY: `42/replay/${e1}`, STOP: `42/stop/${e2}` } : { RETRY: `retry/${e1}`, STOP: `stop/${e2}` };
    const start = async () => {
      live = [{ id: e1, workflow, status: FAILED[platform] }, { id: e2, workflow, status: WORKING[platform] }];
      const connectionId = await connect(platform);
      expect((await poll(connectionId)).status).toBe("ACTIVE");
      return { connectionId, run: await startRun() };
    };

    it("poll, request, decision, one retry; a stop needs a reason; both leave a record", async () => {
      const { connectionId, run } = await start();
      expect(await mirror(connectionId, e1)).toMatchObject({ status: "FAILED", workflowId: workflow });
      expect(await mirror(connectionId, e2)).toMatchObject({ status: "RUNNING", workflowId: workflow });
      expect(await mirror(connectionId, "edit1")).toBeNull();
      if (platform === "N8N") expect([await mirror(connectionId, e1), await mirror(connectionId, e2)].map(r => r!.workflowName)).toEqual(["Orders", "Orders"]);
      if (platform === "N8N") {
        // An answer without a name does not erase the known one.
        await runWithTenant(seed.tenantId, () => poller.upsertExternalRun(connectionId, { externalId: e1, workflowId: workflow, status: "FAILED" }));
        expect((await mirror(connectionId, e1))!.workflowName).toBe("Orders");
      }

      const retry = await ask(run, connectionId, "RETRY", e1);
      expect(retry.status, retry.error).toBe("PENDING_APPROVAL");
      expect(calls).toEqual([]);
      const row = await db.approval.findUniqueOrThrow({ where: { id: retry.approvalId! } });
      // The desktop app shows this text and compares it with what it returns.
      expect(row.description).toBe(`RETRY ${platform} · ${connectionId} · ${e1} · ${run.runId}`);
      expect(row.metadata).toMatchObject({ reversible: false });
      expect(await approve(row.id)).toBe(200);
      expect(calls).toEqual([`read/${e1}`, sent.RETRY]);
      if (platform === "N8N") expect(bodies).toEqual([{ loadWorkflow: false }]);

      const stop = await ask(run, connectionId, "STOP", e2);
      expect(stop.status, stop.error).toBe("PENDING_APPROVAL");
      expect(await approve(stop.approvalId!)).toBe(400);
      expect(await approve(stop.approvalId!, { reason: "It repeats itself" })).toBe(200);
      expect(calls).toEqual([`read/${e1}`, sent.RETRY, `read/${e2}`, sent.STOP]);
      expect(await said(run.runId)).toEqual([
        `External control RETRY executed: ${platform === "N8N" ? "Execution retried" : "Execution replayed on the latest version of the scenario"}`,
        "External control STOP executed: Execution stopped"]);
      expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: connectionId, action: { in: ["external.control.retry", "external.control.stop"] } } })).toBe(2);

      // Repeated in no run of this tenant, also not with a fresh approval.
      const second = await startRun();
      const again = await ask(second, connectionId, "RETRY", e1);
      expect(await approve(again.approvalId!)).toBe(200);
      expect(await said(second.runId)).toEqual([expect.stringMatching(/^External control RETRY was not run: Control already requested/)]);
      expect(calls.filter(c => c === sent.RETRY)).toHaveLength(1);
    }, 60_000);

    if (platform === "N8N") it("a retry whose answer is lost is told as done when n8n shows the new execution", async () => {
      const { connectionId, run } = await start();
      reply = 504;
      repeats = true;
      const retry = await ask(run, connectionId, "RETRY", e1);
      expect(await approve(retry.approvalId!)).toBe(200);
      expect(await said(run.runId)).toEqual(["External control RETRY executed: Execution retried (n8n shows a new execution of it)"]);
      expect(calls.filter(c => c === sent.RETRY)).toHaveLength(1);
    }, 60_000);

    it("the platform has moved on since the poll: nothing is sent and the approval stays unspent", async () => {
      const cases: Array<[() => void, RegExp]> = [
        [() => { live[0].status = DONE[platform]; }, /no longer failed/],
        [() => { live[0].status = WORKING[platform]; }, /no longer failed/],
        [() => { live = live.slice(1); }, /could not be checked .*404/],
        [() => { readFails = true; }, /could not be checked .*503/],
      ];
      if (platform === "N8N") cases.push(
        [() => { live[0].workflow = "wf2"; }, /belongs to another workflow/],
        [() => { live[0].workflow = undefined; }, /belongs to another workflow/],
        [() => { live[0].retrySuccessId = "9"; }, /already repeated with success/]);
      for (const [change, words] of cases) {
        readFails = false;
        const { connectionId, run } = await start();
        const asked = await ask(run, connectionId, "RETRY", e1);
        expect(asked.status, asked.error).toBe("PENDING_APPROVAL");
        change();
        calls.length = 0;
        expect(await approve(asked.approvalId!)).toBe(200);
        expect(calls).toEqual([`read/${e1}`]);
        expect(await used(asked.approvalId!)).toBe(false);
        expect(await said(run.runId)).toEqual([expect.stringMatching(new RegExp(`^External control RETRY was not run: .*${words.source}.*This approval sent nothing`))]);
      }
    }, 90_000);

    it("a stop is sent only while the platform still calls it running, of the workflow we know", async () => {
      const cases: Array<[() => void, RegExp]> = [[() => { live[1].status = DONE[platform]; }, /no longer running/],
        [() => { readFails = true; }, /could not be checked .*503/]];
      if (platform === "N8N") cases.push([() => { live[1].workflow = "wf2"; }, /belongs to another workflow/]);
      for (const [change, words] of cases) {
        readFails = false;
        const { connectionId, run } = await start();
        const asked = await ask(run, connectionId, "STOP", e2);
        change();
        calls.length = 0;
        expect(await approve(asked.approvalId!, { reason: "x" })).toBe(200);
        expect(calls).toEqual([`read/${e2}`]);
        expect(await used(asked.approvalId!)).toBe(false);
        expect(await said(run.runId)).toEqual([expect.stringMatching(words)]);
      }
    }, 60_000);

    it("an execution without a known workflow is not retried; a later poll brings the id", async () => {
      const { connectionId, run } = await start();
      await db.externalRun.create({ data: { connectionId, externalId: "old", status: "FAILED" } });
      expect(await ask(run, connectionId, "RETRY", "old")).toMatchObject({ status: "FAILED", error: `No current ${platform === "MAKE" ? "Make" : "n8n"} run authority` });
      live.push({ id: "old", workflow, status: FAILED[platform] });
      await poll(connectionId);
      expect((await ask(run, connectionId, "RETRY", "old")).status).toBe("PENDING_APPROVAL");
      expect(calls).toEqual([]);
    });

    it("the answer of the platform: a refusal is 'failed', a time-out is 'unknown' and is not repeated", async () => {
      const { connectionId, run } = await start();
      reply = 410;
      const stop = await ask(run, connectionId, "STOP", e2);
      expect(await approve(stop.approvalId!, { reason: "x" })).toBe(200);
      reply = 504;
      const retry = await ask(run, connectionId, "RETRY", e1);
      expect(await approve(retry.approvalId!)).toBe(200);
      const texts = await said(run.runId);
      expect(texts[0]).toMatch(/^External control STOP failed: .*410/);
      expect(texts[1]).toMatch(/^External control RETRY: outcome unknown\. .*504/);
      reply = 200;
      const again = await ask(run, connectionId, "RETRY", e1);
      expect(await approve(again.approvalId!)).toBe(200);
      expect((await said(run.runId)).at(-1)).toMatch(/was not run: Control already requested/);
      expect(calls.filter(c => c === sent.RETRY)).toHaveLength(1);
    }, 60_000);

    it("the switch OFF: no request, and an open one is refused", async () => {
      const { connectionId, run } = await start();
      const open = await ask(run, connectionId, "RETRY", e1);
      vi.stubEnv("EXTERNAL_RETRY_STOP", "");
      expect(await approve(open.approvalId!)).toBe(409);
      for (const action of ["RETRY", "STOP"]) expect((await ask(run, connectionId, action, e1)).status).toBe("FAILED");
      expect(calls).toEqual([]);
    });
  });

  it("Make needs its own switch too, and an execution stays with the scenario it was seen in", async () => {
    live = [{ id: "e1", status: "WARNING" }, { id: "e2", status: "RUNNING" }];
    const connectionId = await connect("MAKE");
    await poll(connectionId);
    expect((await mirror(connectionId, "e1"))?.status).toBe("FAILED");
    const run = await startRun();
    vi.stubEnv("MAKE_RUN_AUTHORITY", "");
    for (const [action, id] of [["RETRY", "e1"], ["STOP", "e2"]]) {
      expect(await ask(run, connectionId, action, id)).toMatchObject({ status: "FAILED", error: `MAKE does not support ${action}` });
    }
    vi.stubEnv("MAKE_RUN_AUTHORITY", "true");
    await db.externalConnection.update({ where: { id: connectionId }, data: { baseUrl: `${base}/api/v2/scenarios/43/logs` } });
    for (const [action, id] of [["RETRY", "e1"], ["STOP", "e2"]]) {
      expect(await ask(run, connectionId, action, id)).toMatchObject({ status: "FAILED", error: "No current Make run authority" });
    }
    expect(calls).toEqual([]);
  });

  it("another workflow for a known execution leaves that row alone and stores the others of the same poll", async () => {
    live = [{ id: "e1", workflow: "wf1", status: "error" }];
    const connectionId = await connect("N8N");
    await poll(connectionId);
    live = [{ id: "e1", workflow: "wf2", status: "success" }, { id: "e3", workflow: "wf2", status: "success" }];
    expect(await poll(connectionId)).toMatchObject({ status: "ACTIVE", lastError: null });
    expect(await mirror(connectionId, "e1")).toMatchObject({ status: "FAILED", workflowId: "wf1" });
    expect(await mirror(connectionId, "e3")).toMatchObject({ status: "COMPLETED", workflowId: "wf2" });
    // An answer without the id keeps the known one.
    live = [{ id: "e1", status: "success" }];
    await poll(connectionId);
    expect(await mirror(connectionId, "e1")).toMatchObject({ status: "COMPLETED", workflowId: "wf1" });
  });
});
