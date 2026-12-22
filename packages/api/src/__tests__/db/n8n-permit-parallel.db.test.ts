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
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const m = vi.hoisted(() => ({ enqueue: vi.fn(), beforeClaim: null as null | (() => Promise<void>), afterWrite: null as null | (() => Promise<void>), late: false }));
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: m.enqueue, registerSchedule: vi.fn(), removeSchedule: vi.fn() }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));
// The claim reads this clock first, inside its transaction: the hook lands a change between the decision and the claim.
vi.mock("../../modules/approval/grant-clock", async importOriginal => {
  const real = await importOriginal<typeof import("../../modules/approval/grant-clock")>();
  return { ...real, grantClockIn: async (tx: never) => {
    // First read: before the consuming write. Next read: after it, still in the transaction.
    const hook = m.beforeClaim ?? m.afterWrite;
    if (m.beforeClaim) m.beforeClaim = null;
    else m.afterWrite = null;
    await hook?.();
    const now = await real.grantClockIn(tx);
    if (!m.late) return now;
    m.late = false;
    return new Date(now.getTime() + 60 * 60_000);
  } };
});

// Lands a change right after the open INPUT gates were read, before they are used.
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
        expect(await decideOn(c)).toMatchObject({ statusCode: 409 });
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
    expect(await decideOn(a)).toMatchObject({ statusCode: 409 });
    expect((await approval(a)).status).toBe("PENDING");
    expect(calls).toEqual([]);
  });

  it("ENT-10 d: two approved identical RETRY requests are sent once without RUN_TASK_EFFECTS, with both flags OFF", async () => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
    vi.stubEnv("EXTERNAL_RETRY_STOP", "true");
    onTestFinished(() => { vi.stubEnv("JOB_STATE_DUAL_WRITE", "true"); vi.stubEnv("EXTERNAL_RETRY_STOP", ""); });
    await db.externalRun.create({ data: { connectionId: connId, externalId: "51", status: "FAILED" } });
    const run = await startRun();
    await setRun(run.runId, "RUNNING", null);
    const ids = [await request(run, "51", "RETRY"), await request(run, "51", "RETRY")];
    for (const id of ids) expect(await decideOn(id)).toBeUndefined();
    expect(calls).toEqual(["51/retry"]);
  });

  it("ENT-10 d: two approved identical RETRY requests are sent once without RUN_TASK_EFFECTS; other actions keep repeating", async () => {
    vi.stubEnv("EXTERNAL_RETRY_STOP", "true");
    try {
      await db.externalRun.create({ data: { connectionId: connId, externalId: "41", status: "FAILED" } });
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

  it("a provider error is reported as failed, keeps the permit spent and is not sent again", async () => {
    const run = await startRun();
    const id = await request(run, "wf-down");
    expect(await decideOn(id)).toBeUndefined();
    expect(calls).toEqual(["wf-down/deactivate"]);
    expect((await approval(id)).consumedAt).not.toBeNull();
    expect(await messages(run.runId)).toEqual([expect.stringMatching(/^External control PAUSE failed: /)]);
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

  // An approved, unconsumed control whose run is put in each state by hand.
  async function approvedAlone() {
    const run = await startRun();
    const id = await request(run, "wf-s");
    const row = await db.approval.update({ where: { id }, data: { status: "APPROVED", decidedBy: userId, decidedAt: new Date() } });
    const conn = await db.externalConnection.findUniqueOrThrow({ where: { id: connId } });
    const review = mod.reviewFor(row, userId)!;
    const claim = () => runWithTenant(seed.tenantId, () => mod.claimN8nPermit(row, { tenantId: seed.tenantId, userId }, seed.companyId, conn, review));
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
      return runWithTenant(seed.tenantId, () => mod.claimN8nPermit(row as never, { tenantId: seed.tenantId, userId }, seed.companyId, conn as never,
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
      return runWithTenant(seed.tenantId, () => mod.claimN8nPermit(row as never, { tenantId: seed.tenantId, userId }, seed.companyId, conn as never,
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
    // RUNNING when the claim starts; a parallel call opens a SPEND gate after the consuming write.
    const late = await waiting();
    await setRun(late.runId, "RUNNING", "RUNNING");
    m.afterWrite = async () => {
      await gate(late.runId, "SPEND");
      await setRun(late.runId, "WAITING_APPROVAL", "NEEDS_APPROVAL");
    };
    m.beforeClaim = async () => {};
    await claim(late.id);
    expect((await approval(late.id)).consumedAt).not.toBeNull();
    // An agent's question that opens between the read and the claim, one after the consuming write, and one between the
    // second read and the check that follows it.
    for (const when of ["between", "after", "check"] as const) {
      const run = await waiting();
      await setRun(run.runId, "RUNNING", "RUNNING");
      const opens = async () => {
        await gate(run.runId, "INPUT");
        await setRun(run.runId, "WAITING_APPROVAL", "NEEDS_APPROVAL");
      };
      if (when === "between") gates.afterRead = opens;
      else {
        m.beforeClaim = async () => {};
        m.afterWrite = when === "after" ? opens : async () => { gates.afterRead = opens; };
      }
      await claim(run.id);
      expect((await approval(run.id)).consumedAt).not.toBeNull();
    }
    // A site question that opens there is still no gate.
    const site = await waiting();
    gates.afterRead = async () => {
      await db.approval.create({ data: { runId: site.runId, tenantId: seed.tenantId, type: "INPUT", status: "PENDING", description: "Site permission",
        metadata: { toolName: "browser.read", scopedPermissionQuestion: {} } } });
    };
    await expect(claim(site.id)).rejects.toThrow("Control no longer available");
    expect((await approval(site.id)).consumedAt).toBeNull();
    // Nor when it opens at the check after the write: the second try finds no gate, and the write is rolled back.
    const lateSite = await waiting();
    await setRun(lateSite.runId, "RUNNING", "RUNNING");
    m.beforeClaim = async () => {};
    m.afterWrite = async () => {
      gates.afterRead = async () => {
        await db.approval.create({ data: { runId: lateSite.runId, tenantId: seed.tenantId, type: "INPUT", status: "PENDING", description: "Site permission",
          metadata: { toolName: "browser.read", scopedPermissionQuestion: {} } } });
        await setRun(lateSite.runId, "WAITING_APPROVAL", "NEEDS_APPROVAL");
      };
    };
    await expect(claim(lateSite.id)).rejects.toThrow("Control no longer available");
    expect(gates.afterRead).toBeNull();
    expect((await approval(lateSite.id)).consumedAt).toBeNull();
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

  it("a run stopped during the consuming write rolls the claim back", async () => {
    const a = await approvedAlone();
    await a.gate("SPEND");
    m.beforeClaim = async () => {};
    m.afterWrite = async () => { await setRun(a.runId, "CANCELLED", "CANCELLED"); };
    await expect(a.claim()).rejects.toThrow("Control no longer available");
    expect(m.afterWrite).toBeNull();
    expect((await approval(a.id)).consumedAt).toBeNull();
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
