/**
 * BRA-P0-05 — POST /approvals/:id/decide refuses an approval past its expiry
 * (the expiry cron may not have flipped it yet) with no state change. Legacy
 * rows with a NULL expiry use the database age limit. Handler driven directly; persistence
 * synthetic. RBAC for this route is covered by decision-reason-http.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Router } from "express";

const findFirst = vi.hoisted(() => vi.fn());
const findUnique = vi.hoisted(() => vi.fn());
const tenantTxMock = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  prisma: { approval: { findFirst, findUnique: (...a: unknown[]) => findUnique(...a) } },
  tenantTx: (...a: unknown[]) => tenantTxMock(...a),
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../../middleware/require-permission", () => ({
  requirePermission: () => (_q: unknown, _s: unknown, next: () => void) => next(),
}));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../external/control", () => ({ runControlAction: vi.fn() }));

import { approvalRouter } from "../router";

function decideHandler() {
  const layer = (approvalRouter as Router as any).stack.find(
    (l: any) => l.route?.path === "/:id/decide" && l.route.methods.post,
  );
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: any, res: any, next: any) => Promise<void>;
}
async function decide(body: unknown = { decision: "APPROVED" }) {
  const res: any = { statusCode: 200, body: undefined, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
  let nextErr: any;
  await decideHandler()({ auth: { tenantId: "tenant-1", userId: "u-1" }, params: { id: "ap-1" }, body }, res, (e?: any) => { nextErr = e; });
  return { res, nextErr };
}

const approval = (patch: Record<string, unknown> = {}) => ({
  id: "ap-1",
  runId: "run-1",
  type: "SPEND",
  status: "PENDING",
  amountUsd: null,
  metadata: {},
  expiresAt: null,
  run: { pipeline: { company: { tenantId: "tenant-1", members: { some: { tenantId: "tenant-1", userId: "u-1" } } } } },
  ...patch,
});

beforeEach(() => {
  vi.clearAllMocks();
  tenantTxMock.mockResolvedValue({ won: false }); // stop right after the gate: we only assert the gate
});

describe("decide — expiry gate", () => {
  it.each([0, -1000])("rejects legacy expiry at database time plus %i ms under lock", async delta => {
    const now = new Date();
    const expiresAt = new Date(now.getTime() + delta);
    const claim = vi.fn();
    tenantTxMock.mockImplementationOnce(fn => fn({
      $queryRaw: async () => [{ now, expiresAt }], approval: { updateMany: claim },
    }));
    findUnique.mockResolvedValue(approval({ expiresAt }));
    const { nextErr } = await decide({ decision: "REJECTED" });
    expect(nextErr?.message).toBe("Approval expired");
    expect(claim).not.toHaveBeenCalled();
  });

  it.each(["APPROVED", "REJECTED"])("expired on %s: a control says so by code, other kinds as before", async decision => {
    const now = new Date();
    tenantTxMock.mockImplementationOnce(fn => fn({ $queryRaw: async () => [{ now, expiresAt: now }], approval: { updateMany: vi.fn() } }));
    findUnique.mockResolvedValue(approval({ type: decision === "REJECTED" ? "EXTERNAL_CONTROL" : "SPEND", expiresAt: now }));
    const { nextErr } = await decide({ decision });
    expect(nextErr).toMatchObject({ statusCode: 409, message: "Approval expired", code: decision === "REJECTED" ? "CONTROL_REFUSED" : undefined });
  });

  it("a run that moved meanwhile is named by code", async () => {
    const { assertTransitioned } = await import("../../run/resume");
    const thrown = (() => { try { assertTransitioned({ ok: false, reason: "conflict" } as never, { status: 409, message: "x" }); } catch (e) { return e; } })();
    expect(thrown).toMatchObject({ statusCode: 409, code: "RUN_NOT_READY" });
  });

  it("not yet expired → proceeds to the transition", async () => {
    findUnique.mockResolvedValue(approval({ expiresAt: new Date(Date.now() + 60_000) }));
    const { nextErr } = await decide();
    expect(tenantTxMock).toHaveBeenCalledOnce();
    expect(nextErr?.message).toBe("Approval was just decided by another admin"); // our stub's lost-race answer
  });

  it("legacy NULL expiry still goes through the database deadline guard", async () => {
    findUnique.mockResolvedValue(approval({ expiresAt: null }));
    await decide();
    expect(tenantTxMock).toHaveBeenCalledOnce();
  });

  it("reports a suppressed late claim before the hourly sweep", async () => {
    findUnique.mockResolvedValue(approval({ expiresAt: null }));
    findFirst.mockResolvedValueOnce({ status: "PENDING", decidedBy: null });
    const { nextErr } = await decide();
    expect(nextErr?.statusCode).toBe(409);
    expect(nextErr?.message).toBe("Approval expired");
  });

  it("already-decided is still reported first as 409 'already decided'", async () => {
    findUnique.mockResolvedValue(approval({ status: "APPROVED", expiresAt: new Date(Date.now() - 1000) }));
    const { nextErr } = await decide();
    expect(nextErr?.message).toBe("Approval already decided");
  });
});

// The paid reservation checks the 30-minute use window against PostgreSQL.
// A fast API clock must not extend that window, even if the flag changes after approval.
describe("exact-action decisions use the database clock (BRA-343)", () => {
  const now = new Date("2026-11-08T12:00:00Z");
  const future = new Date(now.getTime() + 60_000);

  function fixture(rows: unknown, expiresAt = future) {
    const query = vi.fn().mockResolvedValue(rows);
    // Stop after the claim, as if another admin had won the race.
    const claim = vi.fn().mockResolvedValue({ count: 0 });
    tenantTxMock.mockImplementationOnce(fn => fn({ $queryRaw: query, approval: { updateMany: claim } }));
    findUnique.mockResolvedValue(approval({ actionHash: "hash", nonce: "nonce", tenantId: "tenant-1", expiresAt }));
    return { query, claim };
  }

  it.each(["APPROVED", "REJECTED"])("stamps %s with the time after locking the pending grant even if the API is ahead", async decision => {
    const { query, claim } = fixture([{ now, expiresAt: future }]);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(now.getTime() + 600_000));
      const { nextErr } = await decide({ decision });
      expect(nextErr?.message).toBe("Approval was just decided by another admin");
      const [parts, ...values] = query.mock.calls[0];
      expect(parts.join("?")).toMatch(/FOR UPDATE[\s\S]*clock_timestamp\(\)/i);
      expect(values).toEqual(["ap-1", "run-1", "tenant-1", "hash"]);
      expect(claim).toHaveBeenCalledWith({
        where: { id: "ap-1", status: "PENDING", run: { pipeline: { company: { tenantId: "tenant-1", members: { some: { tenantId: "tenant-1", userId: "u-1" } } } } } },
        data: { status: decision, decidedBy: "u-1", decidedAt: now },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks the locked expiry, including equality, even if the API is behind", async () => {
    const { claim } = fixture([{ now, expiresAt: now }]);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(now.getTime() - 600_000));
      const { nextErr } = await decide();
      expect(nextErr?.message).toBe("Approval expired");
      expect(claim).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not claim a row lost before the lock", async () => {
    const { claim } = fixture([]);
    const { nextErr } = await decide();
    expect(nextErr?.message).toBe("Approval was just decided by another admin");
    expect(claim).not.toHaveBeenCalled();
  });

  it("keeps the system closure reason when expiry or stop wins the lock", async () => {
    const { claim } = fixture([]);
    findFirst.mockResolvedValueOnce({ decidedBy: null });
    const { nextErr } = await decide();
    expect(nextErr?.statusCode).toBe(409);
    expect(nextErr?.message).toContain("closed by the system");
    expect(claim).not.toHaveBeenCalled();
  });

  it.each([
    { now: new Date(NaN), expiresAt: future },
    { now: null, expiresAt: future },
    { now, expiresAt: null },
    { now, expiresAt: new Date(NaN) },
  ])("refuses an unreadable database clock or grant expiry", async row => {
    const { claim } = fixture([row]);
    const { nextErr } = await decide();
    expect(nextErr?.statusCode).toBe(503);
    expect(claim).not.toHaveBeenCalled();
  });
});
