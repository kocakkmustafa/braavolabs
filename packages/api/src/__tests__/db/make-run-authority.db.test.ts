/**
 * ENT-10 (BRA-492) — pause and resume of a Make scenario under the pinned run authority of n8n, on a REAL Postgres, also
 * as the restricted runtime role (aicos_app) when TEST_RUNTIME_DATABASE_URL is set (db-harness.ts).
 *
 * The whole path with MAKE_RUN_AUTHORITY, N8N_RUN_AUTHORITY and EXTERNAL_RETRY_STOP ON: the agent's request, the approval
 * list, the decide handler, the spend and the adapter, against a loopback Make and n8n. Only the queue, push and run
 * events are stubbed; no real account is reached. With MAKE_RUN_AUTHORITY OFF Make behaves as before.
 * What is assumed about Make's API: docs/runbooks/external-make-control.md.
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
const m = vi.hoisted(() => ({ enqueue: vi.fn() }));
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: m.enqueue, registerSchedule: vi.fn(), removeSchedule: vi.fn() }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));

const d = hasTestDb ? describe : describe.skip;
const apiKey = randomUUID();
type Card = { id: string; description: string; controlReview?: Record<string, string> };

d("Make pause and resume with the pinned run authority (real Postgres)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let server: http.Server;
  let base: string;
  let userId: string;
  let otherAdmin: string;
  let agentId: string;
  let secret: string;
  let executeTool: typeof import("../../modules/agent/tool-executor").executeTool;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let encrypt: typeof import("../../lib/encryption").encrypt;
  let aad: typeof import("../../modules/external/poller").credentialsAad;
  const calls: string[] = [];
  const keys: unknown[] = [];
  /** What the loopback Make answers; by default what its API documentation shows. */
  let answer: (req: express.Request, res: express.Response) => void;
  const documented = (req: express.Request, res: express.Response) =>
    void res.json({ scenario: { id: Number(req.params.id), isActive: req.params.verb === "start" } });

  async function person(role: "OWNER" | "ADMIN") {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId: seed.tenantId, email: `${id}@example.invalid`, role } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id, role: "OWNER" } });
    return id;
  }

  beforeAll(async () => {
    vi.stubEnv("EXTERNAL_ALLOW_INSECURE_HTTP", "true");
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "ent10make");
    userId = await person("OWNER");
    otherAdmin = await person("ADMIN");
    agentId = (await db.agent.create({ data: { companyId: seed.companyId, name: "Agent", role: "ops", systemPrompt: "test", tools: [] } })).id;
    ({ executeTool } = await import("../../modules/agent/tool-executor"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    ({ encrypt } = await import("../../lib/encryption"));
    ({ credentialsAad: aad } = await import("../../modules/external/poller"));
    secret = (await import("../../config/env")).env.JWT_SECRET;
    const { approvalRouter } = await import("../../modules/approval/router");
    const { externalRouter } = await import("../../modules/external/router");
    const { runRouter } = await import("../../modules/run/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/approvals", approvalRouter);
    app.use("/external-connections", externalRouter);
    app.use("/runs", runRouter);
    app.post("/api/v2/scenarios/:id/:verb", (req, res) => {
      calls.push(`make/${req.params.id}/${req.params.verb}`);
      keys.push(req.headers.authorization);
      answer(req, res);
    });
    app.post("/api/v1/workflows/:id/:verb", (req, res) => { calls.push(`n8n/${req.params.id}/${req.params.verb}`); res.json({}); });
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });
  beforeEach(() => {
    calls.length = 0;
    keys.length = 0;
    answer = documented;
    m.enqueue.mockReset().mockResolvedValue(undefined);
    for (const on of ["MAKE_RUN_AUTHORITY", "N8N_RUN_AUTHORITY", "EXTERNAL_RETRY_STOP"]) vi.stubEnv(on, "true");
    for (const off of ["JOB_STATE_DUAL_WRITE", "EXACT_ACTION_APPROVAL", "RUN_TASK_EFFECTS"]) vi.stubEnv(off, "");
  });
  afterAll(async () => {
    server?.close();
    vi.unstubAllEnvs();
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  async function connect(platform: "MAKE" | "N8N" = "MAKE", companyId: string | null = seed.companyId) {
    const id = randomUUID();
    await db.externalConnection.create({ data: { id, tenantId: seed.tenantId, companyId, platform, label: "synthetic",
      baseUrl: platform === "MAKE" ? `${base}/api/v2/scenarios/42/logs` : base, encryptedCredentials: encrypt(apiKey, aad(seed.tenantId, id)) } });
    return id;
  }
  /** A run whose initiator the database recorded at INSERT (ENT-10). */
  async function startRun(trigger = "manual") {
    const runId = randomUUID();
    await db.$transaction(async tx => {
      // The database accepts an initiator for a manual run only.
      if (trigger === "manual") await tx.$queryRaw`SELECT set_config('app.mcp_initiator', ${userId}, true)`;
      await tx.run.create({ data: { id: runId, pipelineId: seed.pipelineId, tenantId: seed.tenantId, workspaceId: seed.companyId,
        status: "PENDING", ownerUserId: userId, trigger } });
    });
    await setRun(runId, "RUNNING");
    const step = await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "s0", status: "RUNNING", reasoning: "test" } });
    return { runId, runStepId: step.id };
  }
  const dual = () => process.env.JOB_STATE_DUAL_WRITE === "true";
  const setRun = (id: string, status: "RUNNING" | "PAUSED" | "CANCELLED") =>
    db.run.update({ where: { id }, data: { status, state: dual() ? status : null } });
  const ask = (run: { runId: string; runStepId: string }, connectionId: string, action = "PAUSE", targetId = "42") =>
    runWithTenant(seed.tenantId, () => executeTool("external_control", { connectionId, action, targetId },
      { tenantId: seed.tenantId, companyId: seed.companyId, ...run } as never));
  async function request(...args: Parameters<typeof ask>) {
    const r = await ask(...args);
    expect(r.status, r.error).toBe("PENDING_APPROVAL");
    return r.approvalId!;
  }
  const api = (path: string, body?: unknown, who = userId, role = "OWNER") => fetch(base + path, {
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { Authorization: "Bearer " + jwt.sign({ tenantId: seed.tenantId, userId: who, role }, secret, { expiresIn: "1m" }), "Content-Type": "application/json" },
  });
  /** What the person's own app is shown. */
  async function card(id: string, who = userId, role = "OWNER") {
    const list = await (await api("/approvals", undefined, who, role)).json() as Card[];
    return list.find(row => row.id === id)!;
  }
  const decide = async (id: string) => (await api(`/approvals/${id}/decide`, { decision: "APPROVED", controlReview: (await card(id)).controlReview })).status;
  const approval = (id: string) => db.approval.findUniqueOrThrow({ where: { id } });
  const status = async (id: string) => (await db.run.findUniqueOrThrow({ where: { id } })).status;
  const said = async (runId: string) => (await db.steeringMessage.findMany({ where: { runId }, orderBy: { createdAt: "asc" } })).map(s => s.content);

  describe.each(["", "true"])("switches ON, JOB_STATE_DUAL_WRITE=%j", mode => {
    beforeEach(() => { vi.stubEnv("JOB_STATE_DUAL_WRITE", mode); });

    it.each([["PAUSE", "stop", true], ["RESUME", "start", false]] as const)("%s: request, card, decision, one call, result, one job", async (action, verb, reversible) => {
      const connectionId = await connect();
      const run = await startRun();
      const id = await request(run, connectionId, action);
      expect(await status(run.runId)).toBe("WAITING_APPROVAL");
      expect(calls).toEqual([]);
      const row = await approval(id);
      expect(row.metadata).toMatchObject({ action, targetId: "42", reversible, n8n: { userId, runStepId: run.runStepId } });
      expect(row.expiresAt).not.toBeNull();
      const shown = await card(id);
      expect(shown.description).toBe(`${action} MAKE · ${connectionId} · 42 · ${run.runId}`);
      expect(shown.controlReview).toMatchObject({ approvalId: id, runId: run.runId, userId, connectionId, targetId: "42", action });
      expect(await decide(id)).toBe(200);
      expect(calls).toEqual([`make/42/${verb}`]);
      expect(keys).toEqual([`Token ${apiKey}`]);
      expect((await approval(id)).consumedAt).not.toBeNull();
      expect(await said(run.runId)).toEqual([`External control ${action} executed: Scenario ${action === "PAUSE" ? "paused" : "resumed"}`]);
      expect(await status(run.runId)).toBe("RUNNING");
      expect(m.enqueue).toHaveBeenCalledTimes(1);
      expect((await api(`/approvals/${id}/decide`, { decision: "APPROVED", controlReview: shown.controlReview })).status).toBe(409);
      expect(calls).toHaveLength(1);
      const audit = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: connectionId } });
      expect(audit).toMatchObject([{ actor: userId, action: `external.control.${action.toLowerCase()}`, details: { platform: "MAKE", ok: true } }]);
      expect(JSON.stringify([audit, row, shown])).not.toContain(apiKey);
    });

    it("a Make and an n8n control of one run decided at the same moment are both accepted and sent once, with one job", async () => {
      const [make, n8n] = [await connect(), await connect("N8N")];
      for (let i = 0; i < 4; i++) {
        calls.length = 0;
        m.enqueue.mockClear();
        const run = await startRun();
        const ids = [await request(run, make), await request(run, n8n, "PAUSE", "wf")];
        const reviews = await Promise.all(ids.map(id => card(id)));
        const replies = await Promise.all(reviews.map(c => api(`/approvals/${c.id}/decide`, { decision: "APPROVED", controlReview: c.controlReview })));
        expect(replies.map(r => r.status)).toEqual([200, 200]);
        expect([...calls].sort()).toEqual(["make/42/stop", "n8n/wf/deactivate"]);
        expect(m.enqueue).toHaveBeenCalledTimes(1);
        expect(await status(run.runId)).toBe("RUNNING");
      }
    }, 120_000);

    it.each([
      ["no confirmation", (_q: express.Request, res: express.Response) => void res.json({}), "Make stop did not confirm the scenario state"],
      ["the opposite state", (_q: express.Request, res: express.Response) => void res.json({ scenario: { id: 42, isActive: true } }), "Make stop did not confirm the scenario state"],
      ["a gateway time-out", (_q: express.Request, res: express.Response) => void res.status(504).json({}), "Make stop returned 504"],
      ["a dropped connection", (req: express.Request) => void req.socket.destroy(), "socket hang up"],
    ])("%s: the outcome is unknown, the run goes on, one request was sent", async (_label, reply, text) => {
      answer = reply;
      const run = await startRun();
      const id = await request(run, await connect());
      expect(await decide(id)).toBe(200);
      expect(await said(run.runId)).toEqual([expect.stringMatching(new RegExp(`^External control PAUSE: outcome unknown\\. .*${text}.*may have run.*not sent again by itself, and the same action is refused for the rest of this run\\.$`))]);
      expect((await approval(id)).consumedAt).not.toBeNull();
      expect(await status(run.runId)).toBe("RUNNING");
      expect(calls).toHaveLength(1);
    });

    it("after an unknown outcome a fresh approval does not send the same action again in this run; after a clear one it does", async () => {
      const connectionId = await connect();
      const run = await startRun();
      const once = async (action: string) => {
        const id = await request(run, connectionId, action);
        expect(await decide(id)).toBe(200);
        return { row: await approval(id), text: (await said(run.runId)).at(-1) };
      };
      answer = (_req, res) => void res.status(504).json({});
      expect((await once("RESUME")).text).toMatch(/outcome unknown/);
      answer = documented;
      const again = await once("RESUME");
      expect(again.text).toMatch(/^External control RESUME was not run: Control already requested\. Check external state before retrying\. This approval sent nothing/);
      expect(again.row.consumedAt).toBeNull();
      expect(calls).toEqual(["make/42/start"]);
      // A clear success gives the key back, a clear refusal too.
      expect((await once("PAUSE")).text).toMatch(/executed/);
      answer = (_req, res) => void res.status(403).json({});
      expect((await once("PAUSE")).text).toMatch(/failed/);
      answer = documented;
      expect((await once("PAUSE")).text).toMatch(/executed/);
      expect(calls).toEqual(["make/42/start", "make/42/stop", "make/42/stop", "make/42/stop"]);
    }, 120_000);

    it("a stop at the same moment prevents the control or says that it had already gone; it never fails", async () => {
      const connectionId = await connect();
      let prevented = 0;
      for (let i = 0; i < 10; i++) {
        calls.length = 0;
        const run = await startRun();
        const id = await request(run, connectionId);
        const { controlReview } = await card(id);
        const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
        const [decided, stopped] = await Promise.all([
          wait(i % 2 ? 0 : 5 * i).then(() => api(`/approvals/${id}/decide`, { decision: "APPROVED", controlReview })),
          wait(i % 2 ? 5 * i : 0).then(() => api(`/runs/${run.runId}/stop`, {})),
        ]);
        expect(stopped.status).toBe(200);
        expect([200, 409]).toContain(decided.status);
        const told = await stopped.json() as { alreadySent?: Array<{ approvalId: string }> };
        const used = (await approval(id)).consumedAt !== null;
        expect(await status(run.runId)).toBe("CANCELLED");
        expect(calls).toHaveLength(used ? 1 : 0);
        expect(told.alreadySent ?? []).toEqual(used ? [{ approvalId: id, action: "PAUSE", targetId: "42" }] : []);
        if (!used) prevented++;
      }
      expect(prevented).toBeGreaterThan(0);
      // The other side, not left to chance: the control has gone, then the stop.
      const run = await startRun();
      const id = await request(run, connectionId);
      expect(await decide(id)).toBe(200);
      expect(await (await api(`/runs/${run.runId}/stop`, {})).json()).toEqual({ success: true, status: "CANCELLED", alreadySent: [{ approvalId: id, action: "PAUSE", targetId: "42" }] });
      const log = await db.activityLog.findFirstOrThrow({ where: { tenantId: seed.tenantId, action: "run.stop", resourceId: run.runId } });
      expect(log.details).toEqual({ alreadySent: [{ approvalId: id, action: "PAUSE", targetId: "42" }] });
    }, 120_000);

    it("a stop while the platform is still answering names the control; the answer does not revive the run", async () => {
      let arrived!: () => void;
      let release!: () => void;
      const atPlatform = new Promise<void>(resolve => { arrived = resolve; });
      answer = (req, res) => { release = () => documented(req, res); arrived(); };
      const run = await startRun();
      const id = await request(run, await connect());
      const deciding = decide(id);
      await atPlatform;
      expect(await (await api(`/runs/${run.runId}/stop`, {})).json()).toEqual({ success: true, status: "CANCELLED", alreadySent: [{ approvalId: id, action: "PAUSE", targetId: "42" }] });
      release();
      await deciding;
      expect(await status(run.runId)).toBe("CANCELLED"); // a job queued for it is refused by the runner
      expect(calls).toHaveLength(1);
    }, 60_000);

    it("somebody presses resume while the queue is away: refused, the run is still found; accepted, it is not queued twice", async () => {
      const { sweepLostResumes, RESUME_GRACE_MS } = await import("../../modules/run/approval-resume-sweeper");
      const { runWithoutTenant } = await import("../../lib/tenant-context");
      const sweep = (at = 0) => runWithoutTenant("cron:approval-resume-sweeper", () => sweepLostResumes({ tenantId: seed.tenantId, now: Date.now() + at }));
      const down = () => Promise.reject(new Error("queue down"));
      const mark = async (id: string) => (await db.activityLog.findFirstOrThrow({ where: { tenantId: seed.tenantId, resourceId: id, action: "approval.approved" } })).details as Record<string, unknown>;
      const lost = async () => {
        const run = await startRun();
        const id = await request(run, await connect());
        m.enqueue.mockReset().mockImplementation(down);
        expect(await decide(id)).toBe(200);
        expect(await status(run.runId)).toBe("WAITING_APPROVAL");
        return { runId: run.runId, id };
      };
      const a = await lost();
      expect((await api(`/runs/${a.runId}/resume`, {})).status).toBe(500);
      expect(await mark(a.id)).toMatchObject({ resume: "open", resumedAt: expect.any(String) });
      m.enqueue.mockReset().mockResolvedValue(undefined);
      if (await status(a.runId) === "WAITING_APPROVAL") expect(await sweep()).toMatchObject({ resumed: 1 });
      else throw new Error("the refused resume did not put the run back to waiting");
      // The add of the resume is still under way: the sweeper waits. Then it is queued.
      const b = await lost();
      let queued!: () => void;
      let atQueue!: () => void;
      const reached = new Promise<void>(resolve => { atQueue = resolve; });
      m.enqueue.mockReset().mockImplementationOnce(() => new Promise<void>(resolve => { queued = resolve; atQueue(); })).mockResolvedValue(undefined);
      const resuming = api(`/runs/${b.runId}/resume`, {});
      await reached;
      await db.approval.update({ where: { id: b.id }, data: { decidedAt: new Date(Date.now() - 10 * RESUME_GRACE_MS) } });
      expect(await sweep()).toMatchObject({ resumed: 0, closed: 0 });
      queued();
      expect((await resuming).status).toBe(200);
      expect((await mark(b.id)).resume).toBe("continued_otherwise");
      expect(await sweep(RESUME_GRACE_MS)).toMatchObject({ resumed: 0 });
      expect(m.enqueue).toHaveBeenCalledTimes(1);
      // The process died before its add: the sweeper takes over after the time.
      const c = await lost();
      m.enqueue.mockReset().mockResolvedValue(undefined);
      const { holdRunResumes } = await import("../../modules/run/resume-job");
      await setRun(c.runId, "RUNNING");
      await db.$transaction(tx => holdRunResumes(tx, c.runId, seed.tenantId));
      expect(await sweep(RESUME_GRACE_MS + 1_000)).toMatchObject({ resumed: 1 });
      expect(m.enqueue.mock.calls).toEqual([[c.runId, { jobId: `approval-${c.id}` }]]);
    }, 60_000);

    it("lock order: a decision waits for whoever holds the approval, without holding the run", async () => {
      const run = await startRun();
      const id = await request(run, await connect());
      const { controlReview } = await card(id);
      let deciding!: Promise<Response>;
      // What /stop does: the approval first, then the run.
      await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM approvals WHERE id = ${id} FOR UPDATE`;
        deciding = api(`/approvals/${id}/decide`, { decision: "APPROVED", controlReview });
        await new Promise(r => setTimeout(r, 1_500));
        await tx.$executeRaw`UPDATE approvals SET status = 'REJECTED' WHERE id = ${id}`;
        await tx.$executeRaw`UPDATE runs SET status = 'CANCELLED' WHERE id = ${run.runId}`;
      }, { timeout: 20_000 });
      expect((await deciding).status).toBe(409);
      expect(calls).toEqual([]);
      expect(await status(run.runId)).toBe("CANCELLED");
    }, 60_000);

    it("the platform's refusal is 'failed'", async () => {
      answer = (_req, res) => void res.status(403).json({});
      const run = await startRun();
      expect(await decide(await request(run, await connect()))).toBe(200);
      expect(await said(run.runId)).toEqual([expect.stringMatching(/^External control PAUSE failed: .*Make stop returned 403/)]);
    });
  });

  it("a decision without the review, by another administrator or with a changed review sends nothing", async () => {
    const run = await startRun();
    const id = await request(run, await connect());
    const { controlReview } = await card(id);
    expect((await card(id, otherAdmin, "ADMIN")).controlReview ?? null).toBeNull();
    for (const [body, who, role] of [
      [{}, userId, "OWNER"], [{ controlReview }, otherAdmin, "ADMIN"],
      [{ controlReview: { ...controlReview, action: "RESUME" } }, userId, "OWNER"],
      [{ controlReview: { ...controlReview, revision: "0".repeat(64) } }, userId, "OWNER"],
    ] as const) {
      expect((await api(`/approvals/${id}/decide`, { decision: "APPROVED", ...body }, who, role)).status).toBe(409);
    }
    expect(await approval(id)).toMatchObject({ status: "PENDING", consumedAt: null });
    expect(calls).toEqual([]);
  });

  it("any change after the request refuses it: connection, role, stop, switch", async () => {
    const off = async (id: string, change: () => Promise<unknown>, restore: () => Promise<unknown> = async () => {}, refusal = 409) => {
      const { controlReview } = await card(id);
      await change();
      try {
        expect((await api(`/approvals/${id}/decide`, { decision: "APPROVED", controlReview })).status).toBe(refusal);
        expect(await approval(id)).toMatchObject({ status: "PENDING", consumedAt: null });
      } finally { await restore(); }
    };
    const connectionId = await connect();
    const edit = (data: object) => db.externalConnection.update({ where: { id: connectionId }, data });
    const fresh = async () => { const run = await startRun(); return { run, id: await request(run, connectionId) }; };
    await off((await fresh()).id, () => edit({ label: "renamed" }));
    await off((await fresh()).id, async () => { await edit({ enabled: false }); await edit({ enabled: true }); });
    await off((await fresh()).id, () => edit({ encryptedCredentials: encrypt(randomUUID(), aad(seed.tenantId, connectionId)) }));
    await off((await fresh()).id, () => edit({ baseUrl: `${base}/api/v2/scenarios/43/logs` }), () => edit({ baseUrl: `${base}/api/v2/scenarios/42/logs` }));
    await off((await fresh()).id, () => db.user.update({ where: { id: userId }, data: { role: "MEMBER" } }), () => db.user.update({ where: { id: userId }, data: { role: "OWNER" } }), 403);
    const stopped = await fresh();
    await off(stopped.id, () => setRun(stopped.run.runId, "CANCELLED"));
    // Pinned while the switch was on: it never falls back to the unpinned path.
    await off((await fresh()).id, async () => { vi.stubEnv("MAKE_RUN_AUTHORITY", "false"); }, async () => { vi.stubEnv("MAKE_RUN_AUTHORITY", "true"); });
    expect(calls).toEqual([]);
    // A poll's bookkeeping does not.
    const { id } = await fresh();
    await edit({ lastPolledAt: new Date(), cursor: "9", lastError: "poll failed" });
    expect(await decide(id)).toBe(200);
    expect(calls).toEqual(["make/42/stop"]);
  }, 120_000);

  it("a request made before the switch was ON is asked again", async () => {
    vi.stubEnv("MAKE_RUN_AUTHORITY", "");
    const run = await startRun();
    const id = await request(run, await connect());
    vi.stubEnv("MAKE_RUN_AUTHORITY", "true");
    const reply = await api(`/approvals/${id}/decide`, { decision: "APPROVED" });
    expect(reply.status).toBe(409);
    expect(await reply.json()).toMatchObject({ error: "Fresh Make approval required" });
    expect(calls).toEqual([]);
  });

  it("no authority, no request: a scheduled run, another scenario, another company's connection; RETRY and STOP stay n8n only", async () => {
    const connectionId = await connect();
    const run = await startRun();
    expect(await ask(await startRun("schedule"), connectionId)).toMatchObject({ status: "FAILED", error: "No current Make run authority" });
    expect(await ask(run, connectionId, "PAUSE", "43")).toMatchObject({ status: "FAILED", error: "Invalid control target" });
    const other = await seedTenant(db, "ent10makeother");
    try {
      const foreign = randomUUID();
      await db.externalConnection.create({ data: { id: foreign, tenantId: other.tenantId, companyId: other.companyId, platform: "MAKE", label: "x",
        baseUrl: `${base}/api/v2/scenarios/42/logs`, encryptedCredentials: encrypt(apiKey, aad(other.tenantId, foreign)) } });
      expect(await ask(run, foreign)).toMatchObject({ status: "FAILED", error: "Access denied: referenced record is not in your workspace" });
    } finally { await dropTenants(db, [other.tenantId]); }
    for (const action of ["RETRY", "STOP"]) {
      expect(await ask(run, connectionId, action)).toMatchObject({ status: "FAILED", error: `MAKE does not support ${action}` });
    }
    expect(calls).toEqual([]);
  });

  it("the direct route sends a Make pause or resume only while the switch is OFF; TRIGGER keeps its own approval", async () => {
    const connectionId = await connect();
    for (const type of ["PAUSE", "RESUME"]) {
      expect((await api(`/external-connections/${connectionId}/control`, { type, targetId: "42" })).status).toBe(403);
    }
    expect(calls).toEqual([]);
    const run = await startRun();
    const id = await request(run, connectionId, "TRIGGER");
    expect((await card(id)).controlReview ?? null).toBeNull();
    expect((await api(`/approvals/${id}/decide`, { decision: "APPROVED" })).status).toBe(200);
    expect(calls).toEqual(["make/42/run"]);
    vi.stubEnv("MAKE_RUN_AUTHORITY", "1"); // only the literal "true" is ON
    expect((await api(`/external-connections/${connectionId}/control`, { type: "PAUSE", targetId: "42" })).status).toBe(200);
    expect(calls).toEqual(["make/42/run", "make/42/stop"]);
  });

  it("switch OFF: request, card and decision are what they were, also for a scheduled run and an answer without a state", async () => {
    vi.stubEnv("MAKE_RUN_AUTHORITY", "");
    answer = (_req, res) => void res.json({});
    const run = await startRun("schedule");
    const id = await request(run, await connect("MAKE", null), "RESUME");
    const row = await approval(id);
    expect(row.description).toBe('RESUME MAKE automation "synthetic"');
    // The database's own deadline of 24 hours, not the five minutes of a pinned review.
    expect(row.expiresAt!.getTime() - row.createdAt.getTime()).toBeGreaterThan(23 * 3_600_000);
    expect(row.metadata).toMatchObject({ reversible: true });
    expect(row.metadata).not.toHaveProperty("n8n");
    expect((await api(`/approvals/${id}/decide`, { decision: "APPROVED" }, otherAdmin, "ADMIN")).status).toBe(200);
    expect(calls).toEqual(["make/42/start"]);
    expect(await said(run.runId)).toEqual(["External control RESUME executed: Scenario resumed"]);
  });
});
