/**
 * ENT-10 c (BRA-492) + OTO-02 b (BRA-508) — n8n controls on a run with parallel approvals, on a REAL Postgres, also as
 * the restricted runtime role (aicos_app) when TEST_RUNTIME_DATABASE_URL is set (db-harness.ts).
 *
 * The real decide handler, the real ENT-10 run authority and a loopback n8n; only the queue, push and run events are
 * stubbed. Proves: a control approved while another gate of the run is still open is sent once instead of burning; the
 * states a permit accepts are exactly RUNNING, or WAITING_APPROVAL with another open gate; a refused permit is reported
 * as "not run" and does not take the run-wide effect key of a later, fresh approval (RUN_TASK_EFFECTS).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { Router } from "express";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const m = vi.hoisted(() => ({ enqueue: vi.fn(), beforeClaim: null as null | (() => Promise<void>), afterWrite: null as null | (() => Promise<void>), late: false, reads: 0 }));
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: m.enqueue, registerSchedule: vi.fn(), removeSchedule: vi.fn() }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));
// The spend takes this lock first: the hook lands a change between the decision and the claim.
vi.mock("../../modules/run/lock", async importOriginal => {
  const real = await importOriginal<typeof import("../../modules/run/lock")>();
  return { ...real, lockApproval: async (...args: Parameters<typeof real.lockApproval>) => {
    const hook = m.beforeClaim;
    m.beforeClaim = null;
    await hook?.();
    m.reads = 0;
    return real.lockApproval(...args);
  } };
});
vi.mock("../../modules/approval/grant-clock", async importOriginal => {
  const real = await importOriginal<typeof import("../../modules/approval/grant-clock")>();
  return { ...real, grantClockIn: async (tx: never) => {
    // Second read of the spend: after the consuming write, still in the transaction.
    const hook = ++m.reads === 2 ? m.afterWrite : null;
    if (hook) m.afterWrite = null;
    await hook?.();
    const now = await real.grantClockIn(tx);
    if (!m.late) return now;
    m.late = false;
    return new Date(now.getTime() + 60 * 60_000);
  } };
});

// Runs right after the open INPUT gates were read inside the spend, before they are used.
const gates = vi.hoisted(() => ({ afterRead: null as null | (() => Promise<void>) }));
vi.mock("../../modules/approval/open-gate", async importOriginal => {
  const real = await importOriginal<typeof import("../../modules/approval/open-gate")>();
  return { ...real, openInputGateIds: async (...args: Parameters<typeof real.openInputGateIds>) => {
    const ids = await real.openInputGateIds(...args);
    const hook = gates.afterRead;
    gates.afterRead = null;
    await hook?.();
    return ids;
  } };
});

const d = hasTestDb ? describe : describe.skip;
type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
type RunStatus = Prisma.RunUpdateInput["status"];
type RunState = Prisma.RunUpdateInput["state"];

d("n8n permits with parallel approvals (real Postgres)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let userId: string;
  let agentId: string;
  let connId: string;
  let server: http.Server;
  let decide: Handler;
  let mod: typeof import("../../modules/external/n8n-approval");
  let executeTool: typeof import("../../modules/agent/tool-executor").executeTool;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  const calls: string[] = [];

  beforeAll(async () => {
    vi.stubEnv("EXTERNAL_ALLOW_INSECURE_HTTP", "true");
    vi.stubEnv("N8N_RUN_AUTHORITY", "true");
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "ent10c");
    const { tenantId, companyId } = seed;
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid`, role: "OWNER" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    agentId = (await db.agent.create({ data: { companyId, name: "Agent", role: "ops", systemPrompt: "test", tools: [] } })).id;
    const app = express();
    // What a retry asks first: the execution as the platform sees it now.
    app.get("/api/v1/executions/:id", (req, res) => void res.json({ id: req.params.id, workflowId: "wf", status: "error" }));
    app.post(["/api/v1/workflows/:id/:verb", "/api/v1/executions/:id/:verb"], (req, res) => { calls.push(`${req.params.id}/${req.params.verb}`); res.status(req.params.id === "wf-down" ? 500 : 200).json({ id: req.params.id }); });
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const { encrypt } = await import("../../lib/encryption");
    const { credentialsAad } = await import("../../modules/external/poller");
    connId = randomUUID();
    await db.externalConnection.create({ data: { id: connId, tenantId, companyId, platform: "N8N", label: "synthetic",
      baseUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
      encryptedCredentials: encrypt("synthetic-key", credentialsAad(tenantId, connId)) } });
    mod = await import("../../modules/external/n8n-approval");
    ({ executeTool } = await import("../../modules/agent/tool-executor"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    const { approvalRouter } = await import("../../modules/approval/router");
    const layer = (approvalRouter as unknown as Router & { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
      .stack.find(l => l.route?.path === "/:id/decide" && l.route.methods.post)!;
    decide = layer.route!.stack.at(-1)!.handle;
  });
  beforeEach(() => { calls.length = 0; m.enqueue.mockReset().mockResolvedValue(undefined); m.beforeClaim = null; m.afterWrite = null; m.late = false; });
  afterAll(async () => {
    server?.close();
    vi.unstubAllEnvs();
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  // A manual run whose initiator the database recorded at INSERT (ENT-10).
  async function startRun() {
    const runId = randomUUID();
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.mcp_initiator', ${userId}, true)`;
      await tx.run.create({ data: { id: runId, pipelineId: seed.pipelineId, tenantId: seed.tenantId, workspaceId: seed.companyId,
        status: "PENDING", ownerUserId: userId } });
    });
    await setRun(runId, "RUNNING", "RUNNING");
    const step = await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "s0", status: "RUNNING", reasoning: "test" } });
    return { runId, runStepId: step.id };
  }
  const setRun = (id: string, status: RunStatus, state: RunState) => db.run.update({ where: { id }, data: { status, state } });

  async function request(run: { runId: string; runStepId: string }, targetId: string, action = "PAUSE") {
    const r = await runWithTenant(seed.tenantId, () => executeTool("external_control", { connectionId: connId, action, targetId },
      { tenantId: seed.tenantId, companyId: seed.companyId, ...run } as never));
    expect(r.status).toBe("PENDING_APPROVAL");
    return r.approvalId!;
  }
  async function decideOn(id: string, decision: "APPROVED" | "REJECTED" = "APPROVED") {
    const row = await db.approval.findUniqueOrThrow({ where: { id } });
    const controlReview = decision === "APPROVED" ? mod.reviewFor(row, userId) ?? undefined : undefined;
    const res = { json() { return this; }, status() { return this; } };
    let err: { statusCode?: number; message?: string } | undefined;
    await runWithTenant(seed.tenantId, async () => {
      await decide({ params: { id }, body: { decision, ...(controlReview ? { controlReview } : {}) }, query: {},
        auth: { tenantId: seed.tenantId, userId, role: "OWNER" } }, res, (e?: unknown) => { err = e as typeof err; });
    });
    return err;
  }
  const approval = (id: string) => db.approval.findUniqueOrThrow({ where: { id } });
  const messages = async (runId: string) =>
    (await db.steeringMessage.findMany({ where: { runId }, orderBy: { createdAt: "asc" } })).map(s => s.content);

  it("sends a control approved while another gate is open, then the last one resumes the run once", async () => {
    const run = await startRun();
    const a = await request(run, "wf-a");
    const b = await request(run, "wf-b");
    expect(await decideOn(a)).toBeUndefined();
    expect(calls).toEqual(["wf-a/deactivate"]);
    expect((await approval(a)).consumedAt).not.toBeNull();
    expect(await db.run.findUniqueOrThrow({ where: { id: run.runId } })).toMatchObject({ status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" });
    expect(m.enqueue).not.toHaveBeenCalled();
    expect(await decideOn(b)).toBeUndefined();
    expect(calls).toEqual(["wf-a/deactivate", "wf-b/deactivate"]);
    expect((await db.run.findUniqueOrThrow({ where: { id: run.runId } })).status).toBe("RUNNING");
    expect(m.enqueue).toHaveBeenCalledTimes(1);
    const executed = expect.stringMatching(/^External control PAUSE executed/);
    expect(await messages(run.runId)).toEqual([executed, executed]);
  });

  it("with exact-action approval ON and dual write OFF the first control is also sent while the run waits", async () => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    try {
      const run = await startRun();
      const a = await request(run, "wf-a");
      const b = await request(run, "wf-b");
      await setRun(run.runId, "WAITING_APPROVAL", null);
      expect(await decideOn(a)).toBeUndefined();
      expect(calls).toEqual(["wf-a/deactivate"]);
      expect((await db.run.findUniqueOrThrow({ where: { id: run.runId } })).status).toBe("WAITING_APPROVAL");
      expect(await decideOn(b)).toBeUndefined();
      expect(calls).toEqual(["wf-a/deactivate", "wf-b/deactivate"]);
      expect(m.enqueue).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
      vi.stubEnv("EXACT_ACTION_APPROVAL", "");
    }
  });

  it("ENT-10 d: with both flags OFF the second parallel control is sent too, and only the first queues the run", async () => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
    try {
      const run = await startRun();
      await setRun(run.runId, "RUNNING", null); // dual write was never on: no state value
      const [a, b, c] = [await request(run, "wf-a"), await request(run, "wf-b"), await request(run, "wf-c")];
      expect(await decideOn(a)).toBeUndefined();
      expect((await db.run.findUniqueOrThrow({ where: { id: run.runId } })).status).toBe("RUNNING");
      expect(m.enqueue).toHaveBeenCalledTimes(1);
      expect(await decideOn(b)).toBeUndefined();
      expect(calls).toEqual(["wf-a/deactivate", "wf-b/deactivate"]);
      expect((await approval(b)).consumedAt).not.toBeNull();
      expect(m.enqueue).toHaveBeenCalledTimes(1);
      // A run that is paused, stopped or finished meanwhile still refuses the open control, undecided.
      for (const status of ["PAUSED", "FAILED", "CANCELLED", "COMPLETED"] as const) {
        await setRun(run.runId, status, status);
        expect(await decideOn(c)).toMatchObject({ statusCode: 409, code: "CONTROL_REFUSED" });
        expect(await approval(c)).toMatchObject({ status: "PENDING", consumedAt: null });
      }
      expect(calls).toHaveLength(2);
    } finally {
      vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
    }
  });

  it("ENT-10 d: a run restarted by another approval after a pause does not send the n8n control requested before it", async () => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
    onTestFinished(() => { vi.stubEnv("JOB_STATE_DUAL_WRITE", "true"); });
    const run = await startRun();
    await setRun(run.runId, "RUNNING", null);
    const control = await request(run, "wf-a");
    const spend = await db.approval.create({ data: { runId: run.runId, tenantId: seed.tenantId, type: "SPEND", status: "PENDING", description: "gate" } });
    await setRun(run.runId, "PAUSED", null);
    expect(await decideOn(spend.id)).toBeUndefined();
    expect((await db.run.findUniqueOrThrow({ where: { id: run.runId } })).status).toBe("RUNNING");
    expect(await decideOn(control)).toBeUndefined();
    expect(calls).toEqual([]);
    expect((await approval(control)).consumedAt).toBeNull();
    expect(await messages(run.runId)).toEqual([expect.stringMatching(/was not run: The run was stopped or paused after this was requested\./)]);
  });

  it.each(["true", "false"])("ENT-10 d: a lone control on a run that is already RUNNING stays refused at the decision (dual write %s)", async dual => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
    onTestFinished(() => { vi.stubEnv("JOB_STATE_DUAL_WRITE", "true"); });
    const run = await startRun();
    // An approval decided before this request does not make it a parallel one.
    await db.approval.create({ data: { runId: run.runId, tenantId: seed.tenantId, type: "SPEND", status: "APPROVED", description: "earlier",
      decidedBy: userId, decidedAt: new Date(Date.now() - 60_000) } });
    const a = await request(run, "wf-a");
    await setRun(run.runId, "RUNNING", "RUNNING");
    // Not "expired": the same decision is accepted as soon as the run waits.
    expect(await decideOn(a)).toMatchObject({ statusCode: 409, code: "RUN_NOT_READY" });
    expect((await approval(a)).status).toBe("PENDING");
    expect(calls).toEqual([]);
  });

  it("ENT-10 d: two approved identical RETRY requests are sent once without RUN_TASK_EFFECTS, with both flags OFF", async () => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
    vi.stubEnv("EXTERNAL_RETRY_STOP", "true");
    onTestFinished(() => { vi.stubEnv("JOB_STATE_DUAL_WRITE", "true"); vi.stubEnv("EXTERNAL_RETRY_STOP", ""); });
    await db.externalRun.create({ data: { connectionId: connId, externalId: "51", status: "FAILED", workflowId: "wf" } });
    const run = await startRun();
    await setRun(run.runId, "RUNNING", null);
    const ids = [await request(run, "51", "RETRY"), await request(run, "51", "RETRY")];
    for (const id of ids) expect(await decideOn(id)).toBeUndefined();
    expect(calls).toEqual(["51/retry"]);
  });

  it("ENT-10 d: two approved identical RETRY requests are sent once without RUN_TASK_EFFECTS; other actions keep repeating", async () => {
    vi.stubEnv("EXTERNAL_RETRY_STOP", "true");
    try {
      await db.externalRun.create({ data: { connectionId: connId, externalId: "41", status: "FAILED", workflowId: "wf" } });
      const run = await startRun();
      const ids = [await request(run, "41", "RETRY"), await request(run, "41", "RETRY")];
      expect(await Promise.all(ids.map(id => decideOn(id)))).toEqual([undefined, undefined]);
      expect(calls).toEqual(["41/retry"]);
      expect((await messages(run.runId)).sort()).toEqual([
        expect.stringMatching(/^External control RETRY executed/),
        expect.stringMatching(/^External control RETRY was not run: Control already requested/)]);
      expect(await db.taskEffect.findMany({ where: { runId: run.runId } })).toMatchObject([{ completed: true }]);
      const again = await startRun();
      const pauses = [await request(again, "wf-p"), await request(again, "wf-p")];
      for (const id of pauses) expect(await decideOn(id)).toBeUndefined();
      expect(calls).toEqual(["41/retry", "wf-p/deactivate", "wf-p/deactivate"]);
      expect(await db.taskEffect.count({ where: { runId: again.runId } })).toBe(0);
    } finally {
      vi.stubEnv("EXTERNAL_RETRY_STOP", "");
    }
  });

  it("a server error of the platform is reported as unknown, keeps the permit spent and is not sent again", async () => {
    const run = await startRun();
    const id = await request(run, "wf-down");
    expect(await decideOn(id)).toBeUndefined();
    expect(calls).toEqual(["wf-down/deactivate"]);
    expect((await approval(id)).consumedAt).not.toBeNull();
    expect(await messages(run.runId)).toEqual([expect.stringMatching(/^External control PAUSE: outcome unknown\. .*n8n deactivate returned 500/)]);
    expect(await decideOn(id)).toMatchObject({ statusCode: 409 });
    expect(calls).toHaveLength(1);
  });

  it("two approvals decided at the same moment are each sent exactly once", async () => {
    for (let i = 0; i < 5; i++) {
      calls.length = 0;
      m.enqueue.mockClear();
      const run = await startRun();
      const ids = [await request(run, `wf-${i}-a`), await request(run, `wf-${i}-b`)];
      expect(await Promise.all(ids.map(id => decideOn(id)))).toEqual([undefined, undefined]);
      expect([...calls].sort()).toEqual([`wf-${i}-a/deactivate`, `wf-${i}-b/deactivate`]);
      for (const id of ids) expect((await approval(id)).consumedAt).not.toBeNull();
      expect(m.enqueue).toHaveBeenCalledTimes(1);
    }
  });

  it("ENT-10: with both flags OFF two controls decided at the same moment are both accepted, sent once each, one job", async () => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
    onTestFinished(() => { vi.stubEnv("JOB_STATE_DUAL_WRITE", "true"); });
    for (let i = 0; i < 4; i++) {
      calls.length = 0;
      m.enqueue.mockClear();
      const run = await startRun();
      await setRun(run.runId, "RUNNING", null);
      const ids = [await request(run, `wf-${i}-a`), await request(run, `wf-${i}-b`)];
      expect(await Promise.all(ids.map(id => decideOn(id)))).toEqual([undefined, undefined]);
      expect([...calls].sort()).toEqual([`wf-${i}-a/deactivate`, `wf-${i}-b/deactivate`]);
      expect(m.enqueue).toHaveBeenCalledTimes(1);
      expect((await db.run.findUniqueOrThrow({ where: { id: run.runId } })).status).toBe("RUNNING");
    }
  }, 120_000);

  it("ENT-10: one failed execution is retried once across runs, also when both are decided at the same moment", async () => {
    vi.stubEnv("EXTERNAL_RETRY_STOP", "true");
    onTestFinished(() => { vi.stubEnv("EXTERNAL_RETRY_STOP", ""); });
    for (const execution of ["61", "62", "63", "wf-down"]) {
      calls.length = 0;
      await db.externalRun.create({ data: { connectionId: connId, externalId: execution, status: "FAILED", workflowId: "wf" } });
      const runs = [await startRun(), await startRun()];
      const ids = [await request(runs[0], execution, "RETRY"), await request(runs[1], execution, "RETRY")];
      const deciding = ids.map(id => () => decideOn(id));
      if (execution === "61") for (const run of deciding) expect(await run()).toBeUndefined();
      else expect(await Promise.all(deciding.map(run => run()))).toEqual([undefined, undefined]);
      expect(calls).toEqual([`${execution}/retry`]); // also when the first answer was a server error: it may have run
      const texts = [...await messages(runs[0].runId), ...await messages(runs[1].runId)];
      expect(texts.filter(t => /was not run: Control already requested/.test(t))).toHaveLength(1);
      // The refused one is not used up.
      const used = await Promise.all(ids.map(async id => (await approval(id)).consumedAt !== null));
      expect(used.filter(Boolean)).toHaveLength(1);
      expect(await db.taskEffect.count({ where: { runId: { in: runs.map(r => r.runId) } } })).toBe(1);
    }
  }, 120_000);

  describe("ENT-10: the job after an approval is not lost", () => {
    let sweep: (at?: number) => Promise<{ resumed: number; closed: number; failed: number }>;
    let max: number;
    let grace: number;
    const status = async (id: string) => (await db.run.findUniqueOrThrow({ where: { id } })).status;
    const mark = async (id: string) => ((await db.activityLog.findFirstOrThrow({
      where: { tenantId: seed.tenantId, resource: "approval", resourceId: id, action: "approval.approved" } })).details as { resume?: string }).resume;
    beforeAll(async () => {
      const mod = await import("../../modules/run/approval-resume-sweeper");
      const { runWithoutTenant } = await import("../../lib/tenant-context");
      [max, grace] = [mod.RESUME_MAX_AGE_MS, mod.RESUME_GRACE_MS];
      sweep = (at = 0) => runWithoutTenant("cron:approval-resume-sweeper", () => mod.sweepLostResumes({ tenantId: seed.tenantId, now: Date.now() + at }));
    });
    /** One approved control; `queue` is how the queue answers the job. */
    async function decided(queue: () => Promise<unknown>) {
      const run = await startRun();
      if (process.env.JOB_STATE_DUAL_WRITE !== "true") await setRun(run.runId, "RUNNING", null);
      const id = await request(run, "wf-q");
      m.enqueue.mockReset().mockImplementationOnce(queue).mockResolvedValue(undefined);
      expect(await decideOn(id)).toBeUndefined();
      expect(m.enqueue.mock.calls).toEqual([[run.runId, { jobId: `approval-${id}` }]]);
      return { runId: run.runId, id };
    }
    const down = () => Promise.reject(new Error("queue down"));
    const none = { resumed: 0, closed: 0, failed: 0 };

    it.each(["true", "false"])("the queue refuses: back to waiting, then continued once (dual write %s)", async dual => {
      vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
      onTestFinished(() => { vi.stubEnv("JOB_STATE_DUAL_WRITE", "true"); });
      calls.length = 0;
      const ok = await decided(() => Promise.resolve());
      expect(await mark(ok.id)).toBe("queued");
      const a = await decided(down);
      expect(await status(a.runId)).toBe("WAITING_APPROVAL");
      expect(await mark(a.id)).toBe("open");
      // Still down: back to waiting, tried again later. Two sweeps at once: one job.
      m.enqueue.mockReset().mockImplementationOnce(down).mockResolvedValue(undefined);
      expect(await sweep()).toMatchObject({ failed: 1, resumed: 0 });
      expect(await status(a.runId)).toBe("WAITING_APPROVAL");
      const both = await Promise.all([sweep(), sweep()]);
      expect(both.reduce((n, r) => n + r.resumed, 0)).toBe(1);
      expect(m.enqueue.mock.calls).toEqual(Array(2).fill([a.runId, { jobId: `approval-${a.id}` }]));
      expect(await status(a.runId)).toBe("RUNNING");
      expect(await mark(a.id)).toBe("queued");
      expect(calls).toEqual(["wf-q/deactivate", "wf-q/deactivate"]);
      // Stopped, paused or asked again meanwhile, or too old: not started.
      for (const change of ["CANCELLED", "PAUSED", "gate", "old"] as const) {
        const run = await decided(down);
        if (change === "gate") await db.approval.create({ data: { runId: run.runId, tenantId: seed.tenantId, type: "SPEND", status: "PENDING", description: "gate" } });
        else if (change !== "old") await setRun(run.runId, change, dual === "true" ? change : null);
        m.enqueue.mockClear();
        expect(await sweep(change === "old" ? max + 60_000 : 0)).toEqual(change === "gate" ? { ...none, closed: 1 } : none);
        expect(m.enqueue).not.toHaveBeenCalled();
        expect(await status(run.runId)).toBe(["gate", "old"].includes(change) ? "WAITING_APPROVAL" : change);
        await setRun(run.runId, "CANCELLED", dual === "true" ? "CANCELLED" : null);
      }
    }, 120_000);

    it("the queue is silent, or the process dies after the decision: the run is continued, never twice", async () => {
      const { runQueue } = await import("../../lib/queue");
      calls.length = 0;
      const a = await decided(() => new Promise(() => {}));
      expect(await status(a.runId)).toBe("RUNNING"); // the job may still arrive
      expect(await mark(a.id)).toBe("open");
      m.enqueue.mockClear();
      expect(await sweep()).toEqual(none); // the handler may still be at work
      // The late job arrived after all: only the mark is closed.
      const job = await runQueue.add("execute-run", { runId: a.runId, tenantId: seed.tenantId }, { jobId: `approval-${a.id}`, delay: 600_000 });
      onTestFinished(async () => { await job.remove().catch(() => {}); });
      expect(await sweep(grace)).toEqual({ ...none, closed: 1 });
      expect(m.enqueue).not.toHaveBeenCalled();
      // Without one it is queued, under the same id.
      const b = await decided(() => new Promise(() => {}));
      m.enqueue.mockClear();
      expect(await sweep(grace)).toEqual({ ...none, resumed: 1 });
      expect(m.enqueue.mock.calls).toEqual([[b.runId, { jobId: `approval-${b.id}` }]]);
      expect(await mark(b.id)).toBe("queued");
      expect(await sweep(grace)).toEqual(none);
      expect(calls).toEqual(["wf-q/deactivate", "wf-q/deactivate"]);
    }, 120_000);

    it("a job of this approval that already ran is not swallowed as a new one: the run keeps what that job left", async () => {
      const { runQueue } = await import("../../lib/queue");
      const { Worker } = await import("bullmq");
      // This worker answers every job of the shared test queue: without the lock it swallows the jobs of a file that runs at the same time.
      const release = await acquireRealQueueLock(process.env.REDIS_URL!);
      onTestFinished(release);
      const a = await decided(() => new Promise(() => {}));
      // The late job arrives, works and parks the run at a gate that is no approval row.
      const job = await runQueue.add("execute-run", { runId: a.runId, tenantId: seed.tenantId }, { jobId: `approval-${a.id}` });
      onTestFinished(async () => { await job.remove().catch(() => {}); });
      const worker = new Worker(runQueue.name, async () => "parked", { connection: { url: process.env.REDIS_URL! } });
      await vi.waitFor(async () => expect(await job.getState()).toBe("completed"), 10_000);
      await worker.close();
      await setRun(a.runId, "WAITING_APPROVAL", "NEEDS_APPROVAL");
      m.enqueue.mockClear();
      expect(await sweep(grace)).toEqual({ ...none, closed: 1 });
      expect(m.enqueue).not.toHaveBeenCalled();
      expect(await status(a.runId)).toBe("WAITING_APPROVAL");
    }, 300_000);

    it("two sweepers: the second waits its time after the first took the run; a refusal in the first is not a loss", async () => {
      const a = await decided(down);
      // An old decision, so only the first sweeper's own step can hold the second one back.
      await db.approval.update({ where: { id: a.id }, data: { decidedAt: new Date(Date.now() - 10 * grace) } });
      let taken!: () => void;
      let refuse!: (err: Error) => void;
      const atQueue = new Promise<void>(resolve => { taken = resolve; });
      m.enqueue.mockReset().mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; taken(); })).mockResolvedValue(undefined);
      const first = sweep();
      await atQueue;
      expect(await status(a.runId)).toBe("RUNNING");
      expect(await sweep()).toEqual(none);
      refuse(new Error("queue down"));
      expect(await first).toEqual({ ...none, failed: 1 });
      expect(await status(a.runId)).toBe("WAITING_APPROVAL");
      expect(await sweep()).toEqual({ ...none, resumed: 1 });
    }, 60_000);

    it("the queue is silent when the sweeper has taken the run: a later tick goes on", async () => {
      const a = await decided(down);
      m.enqueue.mockReset().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue(undefined);
      expect(await sweep()).toEqual({ ...none, failed: 1 }); // the queue is silent now
      expect(await status(a.runId)).toBe("RUNNING");
      expect(await mark(a.id)).toBe("open");
      expect(await sweep(grace)).toEqual({ ...none, resumed: 1 });
      expect(await status(a.runId)).toBe("RUNNING");
    }, 120_000);
  });

  it("ENT-10: the spend waits for whoever holds the approval, without holding the run", async () => {
    const a = await approvedAlone();
    await setRun(a.runId, "RUNNING", "RUNNING");
    let spending!: Promise<unknown>;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM approvals WHERE id = ${a.id} FOR UPDATE`;
      spending = a.claim().then(() => "spent", (e: Error) => e.message);
      await new Promise(r => setTimeout(r, 1_000));
      await tx.$executeRaw`UPDATE runs SET status = 'CANCELLED', state = 'CANCELLED' WHERE id = ${a.runId}`;
    }, { timeout: 20_000 });
    expect(await spending).toBe("Control no longer available");
    expect((await approval(a.id)).consumedAt).toBeNull();
  }, 60_000);

  // An approved, unconsumed control whose run is put in each state by hand.
  async function approvedAlone() {
    const run = await startRun();
    const id = await request(run, "wf-s");
    const row = await db.approval.update({ where: { id }, data: { status: "APPROVED", decidedBy: userId, decidedAt: new Date() } });
    const conn = await db.externalConnection.findUniqueOrThrow({ where: { id: connId } });
    const review = mod.reviewFor(row, userId)!;
    const claim = () => runWithTenant(seed.tenantId, () => mod.spendControl(row, { tenantId: seed.tenantId, userId }, seed.companyId, conn, review));
    const gate = (type: "SPEND" | "HANDOFF", status: "PENDING" | "APPROVED" = "PENDING") =>
      db.approval.create({ data: { runId: run.runId, tenantId: seed.tenantId, type, status, description: "gate" } });
    return { ...run, id, claim, gate };
  }

  it("ONY-06 e: an open site permission question is no other gate; a real one beside it is", async () => {
    const run = await startRun();
    const a = await request(run, "wf-site");
    await db.approval.create({ data: { runId: run.runId, tenantId: seed.tenantId, type: "INPUT", status: "PENDING", description: "Site permission",
      metadata: { toolName: "browser.read", scopedPermissionQuestion: {} } } });
    await db.approval.update({ where: { id: a }, data: { status: "APPROVED", decidedBy: userId, decidedAt: new Date() } });
    await setRun(run.runId, "WAITING_APPROVAL", "NEEDS_APPROVAL");
    const claim = async () => {
      const row = await approval(a);
      const conn = await db.externalConnection.findUniqueOrThrow({ where: { id: connId } });
      return runWithTenant(seed.tenantId, () => mod.spendControl(row as never, { tenantId: seed.tenantId, userId }, seed.companyId, conn as never,
        mod.reviewFor(row, userId) as never));
    };
    await expect(claim()).rejects.toThrow("Control no longer available");
    expect((await approval(a)).consumedAt).toBeNull();
    await db.approval.create({ data: { runId: run.runId, tenantId: seed.tenantId, type: "SPEND", status: "PENDING", description: "Synthetic" } });
    await claim();
    expect((await approval(a)).consumedAt).not.toBeNull();
  });

  it("ONY-06 e: an open question of an agent (INPUT) and a gate that opens during the claim still count", async () => {
    const claim = async (id: string) => {
      const row = await approval(id);
      const conn = await db.externalConnection.findUniqueOrThrow({ where: { id: connId } });
      return runWithTenant(seed.tenantId, () => mod.spendControl(row as never, { tenantId: seed.tenantId, userId }, seed.companyId, conn as never,
        mod.reviewFor(row, userId) as never));
    };
    const gate = (runId: string, type: "INPUT" | "SPEND") => db.approval.create({ data: { runId, tenantId: seed.tenantId, type, status: "PENDING",
      description: "Synthetic", metadata: { toolName: "ask_user" } } });
    const waiting = async () => {
      const run = await startRun();
      const id = await request(run, "wf-" + randomUUID());
      await db.approval.update({ where: { id }, data: { status: "APPROVED", decidedBy: userId, decidedAt: new Date() } });
      await setRun(run.runId, "WAITING_APPROVAL", "NEEDS_APPROVAL");
      return { runId: run.runId, id };
    };
    const asked = await waiting();
    await gate(asked.runId, "INPUT");
    await claim(asked.id);
    expect((await approval(asked.id)).consumedAt).not.toBeNull();
    // The spend holds the run row, so a gate that another call opens meanwhile (its row points at the run) and the
    // parking of the run come after it: the control was spent on a running run.
    for (const type of ["SPEND", "INPUT"] as const) {
      const run = await waiting();
      await setRun(run.runId, "RUNNING", "RUNNING");
      let opened: Promise<unknown> | undefined;
      gates.afterRead = async () => {
        opened = gate(run.runId, type).then(() => setRun(run.runId, "WAITING_APPROVAL", "NEEDS_APPROVAL")).then(() => "opened");
        expect(await Promise.race([opened, new Promise(r => setTimeout(() => r("waits"), 150))])).toBe("waits");
      };
      await claim(run.id);
      expect(await opened).toBe("opened");
      expect((await approval(run.id)).consumedAt).not.toBeNull();
    }
    // A site question that opens before the spend is no gate.
    const site = await waiting();
    m.beforeClaim = async () => {
      await db.approval.create({ data: { runId: site.runId, tenantId: seed.tenantId, type: "INPUT", status: "PENDING", description: "Site permission",
        metadata: { toolName: "browser.read", scopedPermissionQuestion: {} } } });
    };
    await expect(claim(site.id)).rejects.toThrow("Control no longer available");
    expect((await approval(site.id)).consumedAt).toBeNull();
  });

  it("claims once while waiting on another gate, even when raced", async () => {
    const a = await approvedAlone();
    await a.gate("SPEND");
    const r = await Promise.allSettled([a.claim(), a.claim(), a.claim()]);
    expect(r.filter(x => x.status === "fulfilled")).toHaveLength(1);
    expect(r.flatMap(x => x.status === "rejected" ? [(x.reason as Error).message] : [])).toEqual(
      ["Control no longer available", "Control no longer available"]);
  });

  it("a legacy waiting run (no state column value) with another open gate is accepted", async () => {
    const a = await approvedAlone();
    await a.gate("SPEND");
    await setRun(a.runId, "WAITING_APPROVAL", null);
    await expect(a.claim()).resolves.toBeDefined();
  });

  it("without JOB_STATE_DUAL_WRITE a run resumed with a stale state column is still claimed", async () => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
    try {
      const run = await startRun();
      const id = await request(run, "wf-legacy");
      await setRun(run.runId, "WAITING_APPROVAL", "NEEDS_APPROVAL");
      expect(await decideOn(id)).toBeUndefined();
      expect(await db.run.findUniqueOrThrow({ where: { id: run.runId } })).toMatchObject({ status: "RUNNING", state: "NEEDS_APPROVAL" });
      expect(calls).toEqual(["wf-legacy/deactivate"]);
    } finally {
      vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
    }
  });

  it.each<[string, RunStatus, RunState, ("SPEND" | "HANDOFF")?, ("PENDING" | "APPROVED")?]>([
    ["waiting with no other gate", "WAITING_APPROVAL", "NEEDS_APPROVAL"],
    ["waiting with only a decided gate", "WAITING_APPROVAL", "NEEDS_APPROVAL", "SPEND", "APPROVED"],
    ["waiting with only a takeover proposal", "WAITING_APPROVAL", "NEEDS_APPROVAL", "HANDOFF"],
    ["waiting status that contradicts its state", "WAITING_APPROVAL", "PAUSED", "SPEND"],
  ])("refuses a run %s and burns nothing", async (_label, status, state, type, gateStatus) => {
    const a = await approvedAlone();
    if (type) await a.gate(type, gateStatus);
    await setRun(a.runId, status, state);
    await expect(a.claim()).rejects.toThrow("Control no longer available");
    expect((await approval(a.id)).consumedAt).toBeNull();
  });

  it.each<[RunStatus, RunState]>([["PENDING", "READY"], ["PAUSED", "PAUSED"], ["FAILED", "FAILED"], ["CANCELLED", "CANCELLED"], ["COMPLETED", "COMPLETED"]])(
    "refuses a %s run even with another open gate", async (status, state) => {
      const a = await approvedAlone();
      await a.gate("SPEND");
      m.beforeClaim = async () => { await setRun(a.runId, status, state); }; // after the authority check, before the claim
      await expect(a.claim()).rejects.toThrow("Control no longer available");
      expect((await approval(a.id)).consumedAt).toBeNull();
    });

  it("a stop during the consuming write waits until the spend is committed", async () => {
    const a = await approvedAlone();
    await a.gate("SPEND");
    let stop: Promise<unknown> | undefined;
    m.beforeClaim = async () => {};
    m.afterWrite = async () => {
      stop = setRun(a.runId, "CANCELLED", "CANCELLED").then(() => "stopped");
      expect(await Promise.race([stop, new Promise(r => setTimeout(() => r("waits"), 150))])).toBe("waits");
    };
    await expect(a.claim()).resolves.toMatchObject({ permit: {} });
    expect(await stop).toBe("stopped");
    expect((await approval(a.id)).consumedAt).not.toBeNull();
  });

  it("a sibling rejected between the decision and the claim stops the control and says so", async () => {
    const run = await startRun();
    const a = await request(run, "wf-a");
    const b = await request(run, "wf-b");
    m.beforeClaim = async () => { expect(await decideOn(b, "REJECTED")).toBeUndefined(); };
    expect(await decideOn(a)).toBeUndefined();
    expect(calls).toEqual([]);
    expect((await approval(a)).consumedAt).toBeNull();
    expect((await db.run.findUniqueOrThrow({ where: { id: run.runId } })).status).toBe("CANCELLED");
    expect(await messages(run.runId)).toEqual([
      "External control PAUSE was not run: Control no longer available. This approval sent nothing to the platform."]);
  });

  it("RUN_TASK_EFFECTS: a refused permit keeps the action available to a fresh approval; a sent one does not repeat", async () => {
    vi.stubEnv("RUN_TASK_EFFECTS", "true");
    try {
      const run = await startRun();
      const effects = () => db.taskEffect.findMany({ where: { runId: run.runId } });
      const refused = await request(run, "wf-e");
      m.late = true; // the decision expires before its claim
      expect(await decideOn(refused)).toBeUndefined();
      expect(calls).toEqual([]);
      expect(await effects()).toEqual([]);

      await setRun(run.runId, "RUNNING", "RUNNING");
      expect(await decideOn(await request(run, "wf-e"))).toBeUndefined();
      expect(calls).toEqual(["wf-e/deactivate"]);
      expect(await effects()).toMatchObject([{ completed: true }]);

      await setRun(run.runId, "RUNNING", "RUNNING");
      expect(await decideOn(await request(run, "wf-e"))).toBeUndefined();
      expect(calls).toHaveLength(1);
      expect(await messages(run.runId)).toEqual([
        "External control PAUSE was not run: Control no longer available. This approval sent nothing to the platform.",
        expect.stringMatching(/^External control PAUSE executed/),
        "External control PAUSE was not run: Control already requested. Check external state before retrying. This approval sent nothing to the platform.",
      ]);
    } finally {
      vi.stubEnv("RUN_TASK_EFFECTS", "");
    }
  });
});
