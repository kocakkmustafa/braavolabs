/**
 * BRA-227 PR-0 — CHARACTERISATION of today's approval fate on a REAL Postgres (no behaviour change; test only).
 * Skips unless TEST_DATABASE_URL is set (db-harness.ts). Every `it` that is marked "PINNED (defect)" documents a
 * behaviour the BRA-227 / BRA-250 work removes; the fixing PR flips that one expectation.
 *
 * Live flag values (Yönetim measurement 2026-12-02): JOB_STATE_DUAL_WRITE, EXACT_ACTION_APPROVAL and
 * STEP_APPROVAL_GATE are all UNSET on the live server. Unset means OFF: each reader compares `=== "true"`
 * (run/transition.ts:56-57, approval/exact-action.ts:26-27, pipeline/step-approval.ts:35-36). The live mode
 * (dual write OFF) is therefore the first block of every matrix below.
 *
 * Covered here (real rows, real handlers, real tenantTx; the queue is a spy, a real BullMQ/Redis run is NOT part of
 * this file):
 *   A. /stop followed by a late "approve" (does a CANCELLED run come back to life?)
 *   B. approvals.decided_by is a FOREIGN KEY to users(id): do the "system:*" writers of the expiry cron and of
 *      /continue work on a real database?
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { AsyncResource } from "node:async_hooks";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

const woken = vi.hoisted(() => vi.fn());
vi.mock("../../lib/lock-wake", async (orig) => ({ ...await orig<object>(), wakeAfterClose: woken }));
bindEnvToTestDb();

const enqueueRunMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: (...a: unknown[]) => enqueueRunMock(...a) }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

const d = hasTestDb ? describe : describe.skip;

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
function getHandler(router: Router, method: string, path: string): Handler {
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find((l) => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
// The real auth middleware binds the tenant for the whole request; the handler is called directly here, so bind it the same way.
async function invoke(handler: Handler, req: Record<string, unknown>, tenantId: string) {
  const { runWithTenant } = await import("../../lib/tenant-context");
  const res = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
  let nextErr: { statusCode?: number; message?: string } | undefined;
  await runWithTenant(tenantId, async () => {
    await handler({ body: {}, query: {}, ...req }, res, (e?: unknown) => { nextErr = e as typeof nextErr; });
  });
  return { res, nextErr };
}

d("approval fate on a real Postgres (BRA-227 PR-0, characterisation)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let userId: string;
  let stop: Handler;
  let decide: Handler;
  let runApprovalExpiry: () => Promise<void>;
  let swept: string[];
  let executeToolFn: typeof import("../../modules/agent/tool-executor").executeTool;

  const auth = () => ({ tenantId: seed.tenantId, userId, role: "ADMIN" });

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "fate");
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: userId, role: "MEMBER" } });
    const { runRouter } = await import("../../modules/run/router");
    const { approvalRouter } = await import("../../modules/approval/router");
    const cron = await import("../../modules/approval/expiry-cron");
    swept = [seed.tenantId];
    runApprovalExpiry = () => cron.runApprovalExpiry(swept);
    ({ executeTool: executeToolFn } = await import("../../modules/agent/tool-executor"));
    stop = getHandler(runRouter as Router, "post", "/:id/stop");
    decide = getHandler(approvalRouter as Router, "post", "/:id/decide");
  });
  beforeEach(() => { enqueueRunMock.mockReset(); enqueueRunMock.mockResolvedValue(undefined); });
  afterEach(() => { delete process.env.JOB_STATE_DUAL_WRITE; });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  const pendingSpend = (runId: string, extra: Record<string, unknown> = {}) =>
    db.approval.create({ data: { id: randomUUID(), runId, type: "SPEND", status: "PENDING", description: "gate", tenantId: seed.tenantId, ...extra } });

  describe("A. /stop, then a late approve on the same approval", () => {
    // LIVE MODE FIRST (JOB_STATE_DUAL_WRITE unset = off).
    it("dual write OFF (live) — FIXED (BRA-227 PR-1a): /stop closes the undecided approval (REJECTED, decided_by NULL); a late approve cannot revive the CANCELLED run", async () => {
      delete process.env.JOB_STATE_DUAL_WRITE;
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const a = await pendingSpend(runId);

      const s = await invoke(stop, { params: { id: runId }, auth: auth() }, seed.tenantId);
      expect(s.nextErr).toBeUndefined();
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("CANCELLED");
      // Before PR-1a the stop left the approval PENDING. Now it is closed, with an audit row:
      const closed = await db.approval.findUniqueOrThrow({ where: { id: a.id } });
      expect(closed.status).toBe("REJECTED");
      expect(closed.decidedBy).toBeNull();
      expect(await db.activityLog.findFirst({ where: { tenantId: seed.tenantId, action: "approval.closed_by_stop", resourceId: a.id } })).not.toBeNull();

      // The late approve no longer finds a PENDING approval, and the run stays CANCELLED, nothing is enqueued.
      const dres = await invoke(decide, { params: { id: a.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
      expect(dres.nextErr?.statusCode).toBe(409);
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("CANCELLED");
      expect(enqueueRunMock).not.toHaveBeenCalled();
    });

    it("dual write OFF (live) — defence in depth: an approval that is still PENDING on an already CANCELLED run (opened after the stop) cannot revive the run", async () => {
      delete process.env.JOB_STATE_DUAL_WRITE;
      const runId = await seedRun(db, seed, "FAILED");
      await db.run.update({ where: { id: runId }, data: { status: "CANCELLED" } });
      const a = await pendingSpend(runId);
      const dres = await invoke(decide, { params: { id: a.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
      expect(dres.nextErr).toBeUndefined();
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("CANCELLED");
      expect(enqueueRunMock).not.toHaveBeenCalled();
    });

    it("dual write ON — /stop closes the approval too; run stays CANCELLED, nothing is enqueued", async () => {
      process.env.JOB_STATE_DUAL_WRITE = "true";
      const runId = await seedRun(db, seed, "WAITING_APPROVAL", "NEEDS_APPROVAL");
      const a = await pendingSpend(runId);
      const s = await invoke(stop, { params: { id: runId }, auth: auth() }, seed.tenantId);
      expect(s.nextErr).toBeUndefined();
      expect((await db.approval.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("REJECTED");

      await invoke(decide, { params: { id: a.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
      const after = await db.run.findUniqueOrThrow({ where: { id: runId } });
      expect(after.status).toBe("CANCELLED");
      expect(enqueueRunMock).not.toHaveBeenCalled();
    });

    // Codex P1 (lock order). decide claims the approval row and then locks the run; /stop used to lock the run first
    // and then touch the approval, so the two could deadlock (40P01) and one request would fail. Both now take
    // approval -> run. Concurrent pairs, repeated: no deadlock, no 5xx, the run always ends CANCELLED, no approval stays PENDING.
    it.each([["off (live)", undefined], ["on", "true"]])("concurrent /stop and decide on the same approval, dual write %s: no deadlock, run ends CANCELLED, approval closed", async (_label, flag) => {
      if (flag) process.env.JOB_STATE_DUAL_WRITE = flag; else delete process.env.JOB_STATE_DUAL_WRITE;
      for (let i = 0; i < 20; i++) {
        const runId = await seedRun(db, seed, "WAITING_APPROVAL", flag ? "NEEDS_APPROVAL" : undefined);
        const a = await pendingSpend(runId);
        const [s, dres] = await Promise.all([
          invoke(stop, { params: { id: runId }, auth: auth() }, seed.tenantId),
          invoke(decide, { params: { id: a.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId),
        ]);
        const errText = JSON.stringify([s.nextErr, dres.nextErr].map((e) => e && { m: e.message, c: e.statusCode }));
        expect(errText).not.toMatch(/deadlock|40P01/i);
        expect(s.nextErr).toBeUndefined();
        expect([undefined, 409]).toContain(dres.nextErr?.statusCode);
        expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("CANCELLED");
        expect((await db.approval.findUniqueOrThrow({ where: { id: a.id } })).status).not.toBe("PENDING");
      }
    }, 60_000);
  });

  // Yönetim ORTA-1: the tool gate used to overwrite a run that /stop cancelled while the model call was in flight
  // (the turn-start check only looks at the beginning of a turn): CANCELLED -> WAITING_APPROVAL + a fresh PENDING approval,
  // and "approve" then revived the stopped run. enterWaitingApproval now only moves RUNNING / WAITING_APPROVAL runs.
  describe("C. the tool approval gate vs a /stop that landed while the model call was in flight", () => {
    const paidHandler = vi.fn().mockResolvedValue({ ok: true });
    const paidTool = {
      name: "paid_gate_probe",
      description: "paid tool (test)",
      inputSchema: { type: "object", properties: {} },
      meta: { requiresApproval: true, riskLevel: "medium" as const, moneyTouching: true },
      handler: (...a: unknown[]) => paidHandler(...a),
    };
    // the agent loop runs inside the run's tenant context (the worker binds it); bind it the same way here
    const callGate = async (runId: string) => {
      const { runWithTenant } = await import("../../lib/tenant-context");
      return runWithTenant(seed.tenantId, () =>
        executeToolFn("paid_gate_probe", { q: "a" }, { runId, companyId: seed.companyId, tenantId: seed.tenantId, extraTools: new Map([[paidTool.name, paidTool as never]]) }));
    };
    const approvalsOf = (runId: string) => db.approval.findMany({ where: { runId, tenantId: seed.tenantId } });
    beforeEach(() => paidHandler.mockClear());

    it.each([["off (live)", undefined], ["on", "true"]])("run CANCELLED by /stop: the gate opens NO approval, the run stays CANCELLED, the tool does not run (dual write %s)", async (_l, flag) => {
      if (flag) process.env.JOB_STATE_DUAL_WRITE = flag; else delete process.env.JOB_STATE_DUAL_WRITE;
      const runId = await seedRun(db, seed, "WAITING_APPROVAL", flag ? "NEEDS_APPROVAL" : undefined);
      await invoke(stop, { params: { id: runId }, auth: auth() }, seed.tenantId); // the stop lands first
      const r = await callGate(runId); // the in-flight model turn then returns its tool call
      expect(r.status).toBe("FAILED");
      expect(paidHandler).not.toHaveBeenCalled();
      expect((await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status).toBe("CANCELLED");
      expect(await approvalsOf(runId)).toHaveLength(0); // the just-created approval is withdrawn
      expect(enqueueRunMock).not.toHaveBeenCalled();
    });

    it("expires an actual tool gate and refuses late replay without dispatch or enqueue", async () => {
      const runId = await seedRun(db, seed, "RUNNING");
      expect((await callGate(runId)).status).toBe("PENDING_APPROVAL");
      const [gate] = await approvalsOf(runId);
      await db.approval.update({ where: { id: gate.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await runApprovalExpiry();
      const late = await invoke(decide, { params: { id: gate.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
      expect(late.nextErr?.statusCode).toBe(409);
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("CANCELLED");
      expect((await approvalsOf(runId)).map(a => a.status)).toEqual(["REJECTED"]);
      expect(paidHandler).not.toHaveBeenCalled();
      expect(enqueueRunMock).not.toHaveBeenCalled();
    });

    it("control: a RUNNING run still enters the gate (PENDING approval, run WAITING_APPROVAL, tool not run)", async () => {
      delete process.env.JOB_STATE_DUAL_WRITE;
      const runId = await seedRun(db, seed, "RUNNING");
      const r = await callGate(runId);
      expect(r.status).toBe("PENDING_APPROVAL");
      expect(paidHandler).not.toHaveBeenCalled();
      expect((await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status).toBe("WAITING_APPROVAL");
      expect((await approvalsOf(runId)).map((a) => a.status)).toEqual(["PENDING"]);
    });

    it("control: a run a parallel sibling call already parked (WAITING_APPROVAL) still gets the second approval", async () => {
      delete process.env.JOB_STATE_DUAL_WRITE;
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const r = await callGate(runId);
      expect(r.status).toBe("PENDING_APPROVAL");
      expect((await db.run.findUniqueOrThrow({ where: { id: runId, tenantId: seed.tenantId } })).status).toBe("WAITING_APPROVAL");
      expect(await approvalsOf(runId)).toHaveLength(1);
    });
  });

  describe("B.approvals.decided_by is a FK to users(id); the system writers store 'system:*' markers", () => {
    it("the schema really has the FK (catalog read)", async () => {
      const rows = await db.$queryRaw<Array<{ def: string }>>`
        select pg_get_constraintdef(oid) as def from pg_constraint
        where conrelid = 'approvals'::regclass and conname = 'approvals_decided_by_fkey'`;
      expect(rows).toHaveLength(1);
      expect(rows[0].def).toContain("REFERENCES users(id)");
    });

    it("a real user id is accepted; a 'system:*' marker is rejected by the database (FK violation)", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const ok = await pendingSpend(runId);
      await expect(db.approval.update({ where: { id: ok.id }, data: { decidedBy: userId } })).resolves.toBeTruthy();
      for (const marker of ["system:expiry", "system:continue"]) {
        const a = await pendingSpend(runId);
        await expect(db.approval.update({ where: { id: a.id }, data: { status: "REJECTED", decidedBy: marker } })).rejects.toMatchObject({ code: "P2003" });
      }
    });

    it("a stop already in flight closes the remaining gate if expiry wins after the stop read", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const expired = await pendingSpend(runId, { expiresAt: new Date(Date.now() - 1000) });
      const sibling = await pendingSpend(runId);
      const store = await import("../../lib/db");
      const transaction = store.tenantTx;
      const sweep = AsyncResource.bind(runApprovalExpiry);
      let completion: Date | null = null;
      // Force the interleaving without sleeps. Both writers use their real transactions.
      const spy = vi.spyOn(store, "tenantTx").mockImplementationOnce(async (...args) => {
        await sweep();
        completion = (await db.run.findUniqueOrThrow({ where: { id: runId } })).completedAt;
        return transaction(...args);
      });
      try {
        const result = await invoke(stop, { params: { id: runId }, auth: auth() }, seed.tenantId);
        expect(result.nextErr).toBeUndefined();
      } finally {
        spy.mockRestore();
      }
      expect(completion).not.toBeNull();
      const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
      expect(run.status).toBe("CANCELLED");
      expect(run.completedAt).toEqual(completion);
      expect(await db.approval.count({ where: { runId, status: "REJECTED" } })).toBe(2);
      expect(await db.activityLog.count({ where: { resourceId: expired.id, action: "approval.expired" } })).toBe(1);
      expect(await db.activityLog.count({ where: { resourceId: sibling.id, action: "approval.closed_by_stop" } })).toBe(1);
      expect(await db.activityLog.count({ where: { resourceId: runId, action: "run.stop" } })).toBe(0);
    });

    it.each([false, true])("stop racing expiry produces one closure with dual write %s", async dual => {
      process.env.JOB_STATE_DUAL_WRITE = String(dual);
      const runId = await seedRun(db, seed, "WAITING_APPROVAL", dual ? "NEEDS_APPROVAL" : null);
      const gate = await pendingSpend(runId, { expiresAt: new Date(Date.now() - 1000) });
      const [result] = await Promise.all([
        invoke(stop, { params: { id: runId }, auth: auth() }, seed.tenantId),
        runApprovalExpiry(), runApprovalExpiry(),
      ]);
      expect([undefined, 400]).toContain(result.nextErr?.statusCode);
      const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
      expect(run.status).toBe("CANCELLED");
      if (dual) expect(run.state).toBe("CANCELLED");
      expect((await db.approval.findUniqueOrThrow({ where: { id: gate.id } })).status).toBe("REJECTED");
      expect(await db.activityLog.count({ where: {
        resourceId: gate.id, action: { in: ["approval.expired", "approval.closed_by_stop"] },
      } })).toBe(1);
    });

    it("drains tied legacy pages and short deadlines across tenants once under concurrent sweeps", async () => {
      const other = await seedTenant(db, "expiry-peer");
      swept.push(other.tenantId);
      const prefix = randomUUID();
      const old = new Date(Date.now() - 26 * 3600_000);
      const rows = Array.from({ length: 205 }, (_, i) => {
        const s = i % 2 ? seed : other;
        return { id: prefix + String(i).padStart(3, "0"), pipelineId: s.pipelineId,
          tenantId: s.tenantId, workspaceId: s.companyId, status: "WAITING_APPROVAL" as const };
      });
      const ids = rows.map(r => r.id);
      const runFilter = { id: { in: ids } };
      try {
        await db.run.createMany({ data: rows });
        await db.approval.createMany({ data: rows.map(r => ({
          id: r.id, runId: r.id, tenantId: r.tenantId, description: "legacy", createdAt: old,
        })) });
        await db.approval.updateMany({ where: runFilter, data: { expiresAt: null } });
        // A malformed earlier row must be isolated and retried only once its scope is repaired.
        const badRun = await seedRun(db, other, "WAITING_APPROVAL");
        const badGate = await pendingSpend(badRun, { createdAt: new Date(old.getTime() - 1000) });
        const short = await seedRun(db, other, "WAITING_APPROVAL");
        const shortGate = await pendingSpend(short, { tenantId: other.tenantId, expiresAt: new Date(Date.now() - 1000) });
        const fresh = await seedRun(db, other, "WAITING_APPROVAL");
        const freshGate = await pendingSpend(fresh, { tenantId: other.tenantId });
        const handoff = await seedRun(db, other, "FAILED");
        const proposal = await pendingSpend(handoff, { tenantId: other.tenantId, type: "HANDOFF", createdAt: old });
        await Promise.all([runApprovalExpiry(), runApprovalExpiry()]);
        expect(await db.run.count({ where: { ...runFilter, status: "CANCELLED" } })).toBe(rows.length);
        expect(await db.approval.count({ where: { ...runFilter, status: "REJECTED" } })).toBe(rows.length);
        expect((await db.approval.findUniqueOrThrow({ where: { id: shortGate.id } })).status).toBe("REJECTED");
        expect((await db.run.findUniqueOrThrow({ where: { id: short } })).status).toBe("CANCELLED");
        expect((await db.approval.findUniqueOrThrow({ where: { id: freshGate.id } })).status).toBe("PENDING");
        expect((await db.run.findUniqueOrThrow({ where: { id: fresh } })).status).toBe("WAITING_APPROVAL");
        expect((await db.approval.findUniqueOrThrow({ where: { id: proposal.id } })).status).toBe("REJECTED");
        expect((await db.run.findUniqueOrThrow({ where: { id: handoff } })).status).toBe("FAILED");
        await runApprovalExpiry();
        expect((await db.approval.findUniqueOrThrow({ where: { id: badGate.id } })).status).toBe("PENDING");
        expect((await db.run.findUniqueOrThrow({ where: { id: badRun } })).status).toBe("WAITING_APPROVAL");
        await db.approval.update({ where: { id: badGate.id }, data: { tenantId: other.tenantId } });
        await runApprovalExpiry();
        expect((await db.run.findUniqueOrThrow({ where: { id: badRun } })).status).toBe("CANCELLED");
        const expected = new Map<string, string>(rows.map(r => [r.id, r.tenantId]));
        expected.set(badGate.id, other.tenantId);
        expected.set(proposal.id, other.tenantId);
        expected.set(shortGate.id, other.tenantId);
        const audits = await db.activityLog.findMany({
          where: { action: "approval.expired", resourceId: { in: [...expected.keys()] } },
        });
        expect(audits).toHaveLength(expected.size);
        for (const audit of audits) {
          expect(expected.get(audit.resourceId!)).toBe(audit.tenantId);
          expected.delete(audit.resourceId!);
        }
        expect(expected.size).toBe(0);
      } finally {
        swept.pop();
        await dropTenants(db, [other.tenantId]);
      }
    }, 60000);

    it("G17 stamps new pending inputs, preserves shorter deadlines and rejects while unattended", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const input = await pendingSpend(runId, { type: "INPUT" });
      expect(input.expiresAt?.getTime()).toBe(input.createdAt.getTime() + 86_400_000);
      const earlier = new Date(Date.now() - 5000);
      const timed = await pendingSpend(runId, { expiresAt: earlier });
      expect(timed.expiresAt).toEqual(earlier);
      await Promise.all([runApprovalExpiry(), runApprovalExpiry()]);
      expect(await db.approval.findUniqueOrThrow({ where: { id: timed.id } })).toMatchObject({
        status: "REJECTED", decidedBy: null, metadata: { closedBy: "system:expiry" },
      });
      expect(await db.activityLog.count({ where: { resourceId: timed.id, action: "approval.expired" } })).toBe(1);
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("CANCELLED");
      expect(enqueueRunMock).not.toHaveBeenCalled();
    });

    it.each(["APPROVED", "REJECTED"])("G17 legacy NULL refuses a late %s before the sweep", async decision => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const a = await pendingSpend(runId, { createdAt: new Date(Date.now() - 86_400_000) });
      // Simulate a row predating the insert trigger without backfilling other approvals.
      await db.approval.update({ where: { id: a.id }, data: { expiresAt: null } });
      const r = await invoke(decide, { params: { id: a.id }, body: { decision }, auth: auth() }, seed.tenantId);
      expect(r.nextErr).toMatchObject({ statusCode: 409, message: "Approval expired" });
      expect(await db.approval.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ status: "PENDING", decidedBy: null });
      expect(enqueueRunMock).not.toHaveBeenCalled();
      await runApprovalExpiry();
      expect((await db.approval.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("REJECTED");
    });

    it("G17 an API clock ahead of PostgreSQL cannot reject a fresh decision", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const a = await pendingSpend(runId);
      const clock = vi.spyOn(Date, "now").mockReturnValue(a.createdAt.getTime() + 172_800_000);
      try {
        const r = await invoke(decide, { params: { id: a.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
        expect(r.nextErr).toBeUndefined();
        expect(enqueueRunMock).toHaveBeenCalledOnce();
      } finally { clock.mockRestore(); }
    });

    it("G17 fresh legacy NULL permits only one winning decision", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const a = await pendingSpend(runId);
      await db.approval.update({ where: { id: a.id }, data: { expiresAt: null } });
      const submit = () => invoke(decide, { params: { id: a.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
      expect((await Promise.all([submit(), submit()])).map(r => r.nextErr?.statusCode ?? 200).sort()).toEqual([200, 409]);
      expect(enqueueRunMock).toHaveBeenCalledOnce();
    });

    it("expiry cron on a 25 h old PENDING approval (BRA-250 FIXED): approval REJECTED, run CANCELLED, decided_by NULL, closer in metadata.closedBy", async () => {
      delete process.env.JOB_STATE_DUAL_WRITE;
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const a = await pendingSpend(runId, { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) });
      await runApprovalExpiry();
      const approval = await db.approval.findUniqueOrThrow({ where: { id: a.id } });
      const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
      // Before BRA-250 the write used decidedBy "system:expiry", the FK rejected it, the transaction rolled back and the
      // approval stayed PENDING (run stayed WAITING_APPROVAL) forever: "expired -> rejected" never happened.
      expect(approval.status).toBe("REJECTED");
      expect(approval.decidedBy).toBeNull();
      expect((approval.metadata as { closedBy?: string }).closedBy).toBe("system:expiry");
      expect(run.status).toBe("CANCELLED");
      const audit = await db.activityLog.findFirst({ where: { tenantId: seed.tenantId, action: "approval.expired", resourceId: a.id } });
      expect(audit).not.toBeNull();
    });

    it.each(["COMPLETED", "FAILED", "RUNNING", "PAUSED", "CANCELLED"] as const)(
      "expiry cron, dual write OFF (live): a stale PENDING SPEND approval on a %s run -> approval REJECTED, the run and its completedAt are NOT touched",
      async (status) => {
        delete process.env.JOB_STATE_DUAL_WRITE;
        const runId = await seedRun(db, seed, status === "CANCELLED" ? "FAILED" : status);
        const finishedAt = new Date("2026-01-02T03:04:05.000Z");
        await db.run.update({ where: { id: runId }, data: { status, completedAt: finishedAt } });
        const a = await pendingSpend(runId, { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) });
        await runApprovalExpiry();
        const approval = await db.approval.findUniqueOrThrow({ where: { id: a.id } });
        const run = await db.run.findUniqueOrThrow({ where: { id: runId } });
        expect(approval.status).toBe("REJECTED");
        expect(approval.decidedBy).toBeNull();
        expect((approval.metadata as { closedBy?: string }).closedBy).toBe("system:expiry");
        expect(run.status).toBe(status);
        expect(run.completedAt?.toISOString()).toBe(finishedAt.toISOString());
        const audit = await db.activityLog.findFirst({ where: { tenantId: seed.tenantId, action: "approval.expired", resourceId: a.id } });
        expect((audit?.details as { runCancelled?: boolean }).runCancelled).toBe(false);
      },
    );

    it("expiry cron on a stale HANDOFF approval: approval REJECTED (decided_by NULL), the run is left alone", async () => {
      delete process.env.JOB_STATE_DUAL_WRITE;
      const runId = await seedRun(db, seed, "FAILED");
      const a = await db.approval.create({ data: { id: randomUUID(), runId, type: "HANDOFF", status: "PENDING", description: "handoff", tenantId: seed.tenantId, createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) } });
      await runApprovalExpiry();
      const approval = await db.approval.findUniqueOrThrow({ where: { id: a.id } });
      expect(approval.status).toBe("REJECTED");
      expect(approval.decidedBy).toBeNull();
      expect((approval.metadata as { closedBy?: string }).closedBy).toBe("system:expiry");
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("FAILED");
    });

    it("/continue (dual write ON) closes the run's PENDING HANDOFF proposal on a real database: REJECTED, decided_by NULL, closer in metadata.closedBy", async () => {
      process.env.JOB_STATE_DUAL_WRITE = "true";
      const { runRouter } = await import("../../modules/run/router");
      const cont = getHandler(runRouter as Router, "post", "/:id/continue");
      const runId = await seedRun(db, seed, "FAILED", "FAILED");
      const ledger = await db.handoffLedger.create({
        data: { id: randomUUID(), tenantId: seed.tenantId, runId, stepIndex: 0, fromProvider: "ANTHROPIC", fromModel: "test-model", reason: "MANUAL", status: "OPEN", checkpoint: { messages: [], turn: 0, costSoFarUsd: 0 } },
      });
      const a = await db.approval.create({
        data: { id: randomUUID(), runId, type: "HANDOFF", status: "PENDING", description: "handoff", tenantId: seed.tenantId, metadata: { handoffId: ledger.id } },
      });
      woken.mockClear();
      const r = await invoke(cont, { params: { id: runId }, body: { provider: "OLLAMA", baseUrl: "http://127.0.0.1:11434" }, auth: auth() }, seed.tenantId);
      expect(r.nextErr).toBeUndefined();
      expect(woken.mock.calls).toEqual([[seed.tenantId]]);
      const approval = await db.approval.findUniqueOrThrow({ where: { id: a.id } });
      expect(approval.status).toBe("REJECTED");
      expect(approval.decidedBy).toBeNull();
      expect((approval.metadata as { closedBy?: string; handoffId?: string }).closedBy).toBe("system:continue");
      expect((approval.metadata as { handoffId?: string }).handoffId).toBe(ledger.id);
    });

    it("decide on an approval older than its expiresAt is still refused (409) — the late-decide gate does not depend on the cron", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const a = await pendingSpend(runId, { expiresAt: new Date(Date.now() - 1000), nonce: randomUUID(), actionHash: "v1:test-placeholder" });
      const r = await invoke(decide, { params: { id: a.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
      expect(r.nextErr?.statusCode).toBe(409);
      expect((await db.approval.findUniqueOrThrow({ where: { id: a.id } })).status).toBe("PENDING");
      expect(enqueueRunMock).not.toHaveBeenCalled();
    });
  });
});
