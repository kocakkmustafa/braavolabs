/**
 * BRA-227 PR-1b(b) — hardening of the approval/stop/delete paths on a REAL Postgres. Skips unless TEST_DATABASE_URL
 * is set (db-harness.ts). Live mode (JOB_STATE_DUAL_WRITE unset = off) is the default of every case; the flags
 * EXACT_ACTION_APPROVAL stays unset (OFF) everywhere in this file.
 *
 *   1. the 409 text when the decide claim is lost: "another admin" only when a human really decided
 *   2. HANDOFF reject cancels only the OPEN ledger of the SAME tenant and run
 *   3. /stop also closes the run's pending HANDOFF proposal; a HANDOFF approve can never revive a CANCELLED run
 *   4. pipeline delete takes approval locks before run locks (same order as decide and /stop)
 *   5. the operator note and the step-approval gate end to end (previously no real-DB coverage)
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const enqueueRunMock = vi.hoisted(() => vi.fn());
vi.mock("../../modules/pipeline/runner", () => ({
  enqueueRun: (...a: unknown[]) => enqueueRunMock(...a),
  registerSchedule: vi.fn().mockResolvedValue(undefined),
  removeSchedule: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

const d = hasTestDb ? describe : describe.skip;

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
function getHandler(router: Router, method: string, path: string): Handler {
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find((l) => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
async function invoke(handler: Handler, req: Record<string, unknown>, tenantId: string) {
  const { runWithTenant } = await import("../../lib/tenant-context");
  const res = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
  let nextErr: { statusCode?: number; message?: string } | undefined;
  await runWithTenant(tenantId, async () => {
    await handler({ body: {}, query: {}, ...req }, res, (e?: unknown) => { nextErr = e as typeof nextErr; });
  });
  return { res, nextErr };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An open interactive transaction: `body` runs first (and may keep `tx` for later), then the tx stays open until release(). */
function openTx(db: PrismaClient, body: (tx: Prisma.TransactionClient) => Promise<void>) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let ready!: () => void;
  const readyP = new Promise<void>((r) => { ready = r; });
  const holder = { pid: 0 };
  const done = db.$transaction(async (tx) => {
    // the backend of THIS transaction: waiters are recognised by who blocks them (pg_blocking_pids), not by "any lock wait in the database"
    holder.pid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`)[0].pid;
    await body(tx);
    ready();
    await gate;
  }, { timeout: 30_000, maxWait: 10_000 });
  done.catch(() => undefined); // a test may deliberately abort the tx; the caller awaits `done` itself
  return { ready: readyP, release, done, holder };
}
/**
 * Polls until a backend is parked BEHIND OUR open transaction (pg_blocking_pids contains the holder's pid). Other test files run in
 * parallel in CI and have their own lock waits; a database-wide "some lock is not granted" check returned early on those
 * (BRA-227 PR-1b(b), review of #380, Ş1).
 */
async function waitForBlockedLock(db: PrismaClient, holder: { holder: { pid: number } }): Promise<void> {
  const pid = holder.holder.pid;
  if (!pid) throw new Error("holder transaction has no backend pid (call after holder.ready)");
  for (let i = 0; i < 200; i++) {
    const rows = await db.$queryRaw<Array<{ c: number }>>`SELECT count(*)::int AS c FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
    if ((rows[0]?.c ?? 0) > 0) return;
    await sleep(50);
  }
  throw new Error("request under test never blocked behind the holder transaction");
}

d("PR-1b(b) hardening on a real Postgres", () => {
  let db: PrismaClient;
  let seed: Seed;
  let other: Seed;
  let userId: string;
  let stop: Handler;
  let decide: Handler;
  let deletePipeline: Handler;
  let requireStepApproval: typeof import("../../modules/pipeline/step-approval").requireStepApproval;

  const auth = () => ({ tenantId: seed.tenantId, userId, role: "ADMIN" });

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "pr1bb");
    other = await seedTenant(db, "pr1bb-o");
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: userId, role: "MEMBER" } });
    const { runRouter } = await import("../../modules/run/router");
    const { approvalRouter } = await import("../../modules/approval/router");
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    ({ requireStepApproval } = await import("../../modules/pipeline/step-approval"));
    stop = getHandler(runRouter as Router, "post", "/:id/stop");
    decide = getHandler(approvalRouter as Router, "post", "/:id/decide");
    deletePipeline = getHandler(pipelineRouter as Router, "delete", "/:id");
  });
  beforeEach(() => { enqueueRunMock.mockReset(); enqueueRunMock.mockResolvedValue(undefined); });
  afterEach(() => { delete process.env.JOB_STATE_DUAL_WRITE; delete process.env.STEP_APPROVAL_GATE; });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
  });

  const approvalOn = (s: Seed, runId: string, type: "SPEND" | "INPUT" | "HANDOFF", extra: Record<string, unknown> = {}) =>
    db.approval.create({ data: { id: randomUUID(), runId, type, status: "PENDING", description: "gate", tenantId: s.tenantId, ...extra } });
  const ledgerOn = (s: Seed, runId: string) =>
    db.handoffLedger.create({
      data: { id: randomUUID(), tenantId: s.tenantId, runId, stepIndex: 0, fromProvider: "ANTHROPIC", fromModel: "m", reason: "PROVIDER_FAILOVER", status: "OPEN", checkpoint: { messages: [], turn: 0 } },
    });

  describe("1. the 409 text of a lost decide claim", () => {
    it("closed by the system (stop / expiry, decided_by NULL) between the pre-read and the claim: the text no longer says 'another admin'", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const a = await approvalOn(seed, runId, "SPEND");
      // the stop closure: REJECTED, decided_by NULL; held open so decide passes its PENDING pre-read and parks on the row lock
      const holder = openTx(db, async (tx) => { await tx.approval.update({ where: { id: a.id }, data: { status: "REJECTED", decidedAt: new Date() } }); });
      await holder.ready;
      const p = invoke(decide, { params: { id: a.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
      await waitForBlockedLock(db, holder);
      holder.release();
      await holder.done;
      const r = await p;
      expect(r.nextErr?.statusCode).toBe(409);
      expect(r.nextErr?.message).not.toMatch(/another admin/i);
      expect(r.nextErr?.message).toMatch(/stopped or expired|closed by the system/i);
      expect(enqueueRunMock).not.toHaveBeenCalled();
    });

    it("a human admin decided in the race: unchanged text (golden)", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const a = await approvalOn(seed, runId, "SPEND");
      const holder = openTx(db, async (tx) => { await tx.approval.update({ where: { id: a.id }, data: { status: "APPROVED", decidedBy: userId, decidedAt: new Date() } }); });
      await holder.ready;
      const p = invoke(decide, { params: { id: a.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
      await waitForBlockedLock(db, holder);
      holder.release();
      await holder.done;
      const r = await p;
      expect(r.nextErr?.statusCode).toBe(409);
      expect(r.nextErr?.message).toBe("Approval was just decided by another admin");
    });
  });

  describe("2. HANDOFF reject: the ledger cancel is scoped to the tenant and the run", () => {
    it("rejecting a HANDOFF proposal whose metadata names ANOTHER tenant's OPEN ledger leaves that ledger OPEN", async () => {
      const runId = await seedRun(db, seed, "FAILED");
      const otherRunId = await seedRun(db, other, "FAILED");
      const foreign = await ledgerOn(other, otherRunId);
      const own = await ledgerOn(seed, runId);
      const foreignHit = await approvalOn(seed, runId, "HANDOFF", { metadata: { handoffId: foreign.id, suggestedProvider: "OPENAI" } });
      const ownHit = await approvalOn(seed, runId, "HANDOFF", { metadata: { handoffId: own.id, suggestedProvider: "OPENAI" } });

      const r1 = await invoke(decide, { params: { id: foreignHit.id }, body: { decision: "REJECTED" }, auth: auth() }, seed.tenantId);
      expect(r1.nextErr).toBeUndefined();
      expect((await db.handoffLedger.findUniqueOrThrow({ where: { id: foreign.id } })).status).toBe("OPEN");

      const r2 = await invoke(decide, { params: { id: ownHit.id }, body: { decision: "REJECTED" }, auth: auth() }, seed.tenantId);
      expect(r2.nextErr).toBeUndefined();
      expect((await db.handoffLedger.findUniqueOrThrow({ where: { id: own.id } })).status).toBe("CANCELLED");
    });
  });

  describe("3. /stop and a pending HANDOFF proposal (DÜŞÜK-1)", () => {
    it.each([["off (live)", undefined], ["on", "true"]])("/stop closes the HANDOFF proposal too (REJECTED, decided_by NULL) and cancels its OPEN ledger; a late approve cannot revive the run (dual write %s)", async (_l, flag) => {
      if (flag) process.env.JOB_STATE_DUAL_WRITE = flag; else delete process.env.JOB_STATE_DUAL_WRITE;
      // the proposal is opened while the run is still momentarily RUNNING (handoff.trigger.ts), then the operator stops it
      const runId = await seedRun(db, seed, "RUNNING", flag ? "RUNNING" : undefined);
      const ledger = await ledgerOn(seed, runId);
      const h = await approvalOn(seed, runId, "HANDOFF", { metadata: { handoffId: ledger.id, suggestedProvider: "OPENAI" } });

      const s = await invoke(stop, { params: { id: runId }, auth: auth() }, seed.tenantId);
      expect(s.nextErr).toBeUndefined();
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("CANCELLED");
      const closed = await db.approval.findUniqueOrThrow({ where: { id: h.id } });
      expect(closed.status).toBe("REJECTED");
      expect(closed.decidedBy).toBeNull();
      expect((await db.handoffLedger.findUniqueOrThrow({ where: { id: ledger.id } })).status).toBe("CANCELLED");

      const late = await invoke(decide, { params: { id: h.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
      expect(late.nextErr?.statusCode).toBe(409);
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("CANCELLED");
      expect(enqueueRunMock).not.toHaveBeenCalled();
    });

    it.each([["off (live)", undefined], ["on", "true"]])("defence in depth: a HANDOFF proposal still PENDING on an already CANCELLED run cannot be approved into a running run (dual write %s)", async (_l, flag) => {
      if (flag) process.env.JOB_STATE_DUAL_WRITE = flag; else delete process.env.JOB_STATE_DUAL_WRITE;
      const runId = await seedRun(db, seed, "FAILED");
      await db.run.update({ where: { id: runId }, data: { status: "CANCELLED", ...(flag ? { state: "FAILED" } : {}) } });
      const ledger = await ledgerOn(seed, runId);
      const h = await approvalOn(seed, runId, "HANDOFF", { metadata: { handoffId: ledger.id, suggestedProvider: "OPENAI" } });
      const r = await invoke(decide, { params: { id: h.id }, body: { decision: "APPROVED" }, auth: auth() }, seed.tenantId);
      expect(r.nextErr?.statusCode).toBe(409);
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("CANCELLED");
      expect(enqueueRunMock).not.toHaveBeenCalled();
    });

    it("control: a HANDOFF proposal on a FAILED run (the normal case) is NOT touched by an unrelated stop refusal", async () => {
      const runId = await seedRun(db, seed, "FAILED");
      const h = await approvalOn(seed, runId, "HANDOFF", { metadata: { handoffId: "none", suggestedProvider: "OPENAI" } });
      const s = await invoke(stop, { params: { id: runId }, auth: auth() }, seed.tenantId);
      expect(s.nextErr?.statusCode).toBe(400);
      expect((await db.approval.findUniqueOrThrow({ where: { id: h.id } })).status).toBe("PENDING");
    });
  });

  describe("4. pipeline delete lock order (DÜŞÜK-4)", () => {
    // decide and /stop take approval -> run. DELETE pipeline cascades pipeline -> run -> approval, so a decide holding
    // the approval row and then locking the run deadlocked against it (40P01; the delete returned 500). The delete now
    // locks the pipeline's approvals first. Probe: a transaction that holds the approval row and then wants the run row
    // (NOWAIT) must not find the run row locked by the parked delete.
    it("a parked delete does not hold the run row while it waits for the approval row", async () => {
      const s = await seedTenant(db, "pr1bb-del");
      try {
        const runId = await seedRun(db, s, "WAITING_APPROVAL");
        const a = await approvalOn(s, runId, "SPEND");
        const uid = randomUUID();
        await db.user.create({ data: { id: uid, tenantId: s.tenantId, email: `${uid}@example.invalid`, role: "ADMIN" } });
        await db.companyMember.create({ data: { tenantId: s.tenantId, companyId: s.companyId, userId: uid, role: "MEMBER" } });
        let tx2!: Prisma.TransactionClient;
        const holder = openTx(db, async (tx) => {
          await tx.$queryRaw`SELECT id FROM approvals WHERE id = ${a.id} FOR UPDATE`;
          tx2 = tx;
        });
        await holder.ready;
        const p = invoke(deletePipeline, { params: { id: s.pipelineId }, auth: { tenantId: s.tenantId, userId: uid, role: "ADMIN" } }, s.tenantId);
        await waitForBlockedLock(db, holder);
        let probeError: unknown;
        try {
          await tx2.$queryRaw`SELECT id FROM runs WHERE id = ${runId} FOR UPDATE NOWAIT`;
        } catch (e) {
          probeError = e;
        }
        holder.release();
        await holder.done.catch(() => undefined);
        const r = await p;
        expect(probeError, "the delete holds the run row while it waits for the approval row (lock order run -> approval)").toBeUndefined();
        expect(r.nextErr).toBeUndefined();
        expect(await db.pipeline.findUnique({ where: { id: s.pipelineId } })).toBeNull();
        expect(await db.approval.findUnique({ where: { id: a.id } })).toBeNull();
      } finally {
        await dropTenants(db, [s.tenantId]);
      }
    }, 60_000);

    it("delete without any contention still removes the pipeline, its runs and approvals (golden), and refuses another tenant's pipeline (404)", async () => {
      const s = await seedTenant(db, "pr1bb-del2");
      try {
        const runId = await seedRun(db, s, "COMPLETED");
        const a = await approvalOn(s, runId, "SPEND");
        const foreign = await invoke(deletePipeline, { params: { id: s.pipelineId }, auth: auth() }, seed.tenantId);
        expect(foreign.nextErr?.statusCode).toBe(404);
        expect(await db.pipeline.findUnique({ where: { id: s.pipelineId } })).not.toBeNull();
        const uid = randomUUID();
        await db.user.create({ data: { id: uid, tenantId: s.tenantId, email: `${uid}@example.invalid`, role: "ADMIN" } });
        await db.companyMember.create({ data: { tenantId: s.tenantId, companyId: s.companyId, userId: uid, role: "MEMBER" } });
        const ok = await invoke(deletePipeline, { params: { id: s.pipelineId }, auth: { tenantId: s.tenantId, userId: uid, role: "ADMIN" } }, s.tenantId);
        expect(ok.nextErr).toBeUndefined();
        expect(await db.pipeline.findUnique({ where: { id: s.pipelineId } })).toBeNull();
        expect(await db.run.findUnique({ where: { id: runId } })).toBeNull();
        expect(await db.approval.findUnique({ where: { id: a.id } })).toBeNull();
        expect(await db.activityLog.findFirst({ where: { tenantId: s.tenantId, action: "pipeline.delete", resourceId: s.pipelineId } })).not.toBeNull();
      } finally {
        await dropTenants(db, [s.tenantId]);
      }
    });
  });

  describe("5. operator note and step-approval gate (real database; characterisation, no behaviour change)", () => {
    it("decide with a note keeps the earlier metadata, adds the note, and an INPUT answer is queued as a steering message", async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      const spend = await approvalOn(seed, runId, "SPEND", { metadata: { gate: "x", keep: 1 } });
      const r = await invoke(decide, { params: { id: spend.id }, body: { decision: "APPROVED", note: "  ok, go  " }, auth: auth() }, seed.tenantId);
      expect(r.nextErr).toBeUndefined();
      const after = await db.approval.findUniqueOrThrow({ where: { id: spend.id } });
      expect(after.status).toBe("APPROVED");
      expect(after.metadata).toMatchObject({ gate: "x", keep: 1, note: "ok, go" });
      expect(await db.steeringMessage.count({ where: { runId } })).toBe(0); // only INPUT approvals turn the note into a message

      const runId2 = await seedRun(db, seed, "WAITING_APPROVAL");
      const input = await approvalOn(seed, runId2, "INPUT", { metadata: { question: "which?" } });
      const r2 = await invoke(decide, { params: { id: input.id }, body: { decision: "APPROVED", note: "the blue one" }, auth: auth() }, seed.tenantId);
      expect(r2.nextErr).toBeUndefined();
      expect((await db.approval.findUniqueOrThrow({ where: { id: input.id } })).metadata).toMatchObject({ question: "which?", note: "the blue one" });
      const msgs = await db.steeringMessage.findMany({ where: { runId: runId2 } });
      expect(msgs).toHaveLength(1);
      expect(msgs[0]).toMatchObject({ kind: "INPUT", content: "the blue one", createdBy: userId });
    });

    const gate = async (input: Parameters<typeof requireStepApproval>[0]) => {
      const { runWithTenant } = await import("../../lib/tenant-context");
      return runWithTenant(input.tenantId, () => requireStepApproval(input));
    };
    const gateInput = (runId: string, s: Seed) => ({ tenantId: s.tenantId, runId, stepIndex: 1, stepName: "send", agentRole: "writer", config: { needsApproval: true } });

    it("gate OPEN on a RUNNING run: a tenant-stamped PENDING approval, the run WAITING_APPROVAL; approve with a note -> run RUNNING + one enqueue; the grant is then consumed exactly once", async () => {
      process.env.STEP_APPROVAL_GATE = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      const g1 = await gate(gateInput(runId, seed));
      expect(g1).toMatchObject({ proceed: false, reason: "awaiting_approval" });
      const row = await db.approval.findFirstOrThrow({ where: { runId } });
      expect(row).toMatchObject({ status: "PENDING", tenantId: seed.tenantId, type: "SPEND" });
      expect(row.actionHash).toBeTruthy();
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("WAITING_APPROVAL");
      // a second pass does not open a second row
      await gate(gateInput(runId, seed));
      expect(await db.approval.count({ where: { runId } })).toBe(1);

      const r = await invoke(decide, { params: { id: row.id }, body: { decision: "APPROVED", note: "fine" }, auth: auth() }, seed.tenantId);
      expect(r.nextErr).toBeUndefined();
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("RUNNING");
      expect(enqueueRunMock).toHaveBeenCalledTimes(1);
      expect((await db.approval.findUniqueOrThrow({ where: { id: row.id } })).metadata).toMatchObject({ gate: "step", note: "fine" });

      const g2 = await gate(gateInput(runId, seed));
      expect(g2).toEqual({ proceed: true, gated: true });
      const consumed = await db.approval.findUniqueOrThrow({ where: { id: row.id } });
      expect(consumed.consumedAt).not.toBeNull();
      const g3 = await gate(gateInput(runId, seed));
      expect(g3).toMatchObject({ proceed: false }); // single use: the same step needs a new approval
    });

    it("gate on a CANCELLED run: no approval is left behind (withdrawn), the run stays CANCELLED", async () => {
      process.env.STEP_APPROVAL_GATE = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      await db.run.update({ where: { id: runId }, data: { status: "CANCELLED" } });
      const g = await gate(gateInput(runId, seed));
      expect(g).toMatchObject({ proceed: false, reason: "gate_unavailable" });
      expect(await db.approval.count({ where: { runId } })).toBe(0);
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("CANCELLED");
    });

    it("gate asked with ANOTHER tenant's id for this run: the run cannot be moved and no approval survives", async () => {
      process.env.STEP_APPROVAL_GATE = "true";
      const runId = await seedRun(db, seed, "RUNNING");
      if (hasRuntimeRoleDb) {
        // restricted runtime role (aicos_app): row-level security refuses the approval row for a run of another tenant outright
        // (the gate throws, nothing is written); the owner role cannot see that policy and takes the withdrawal path below
        await expect(gate({ ...gateInput(runId, other) })).rejects.toThrow(/row-level security|42501/);
      } else {
        const g = await gate({ ...gateInput(runId, other) });
        expect(g).toMatchObject({ proceed: false, reason: "gate_unavailable" });
      }
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("RUNNING");
      expect(await db.approval.count({ where: { runId } })).toBe(0);
    });
  });
});
