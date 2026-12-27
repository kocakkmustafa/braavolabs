/**
 * BRA-227 PR-4a r2 — pure level (fake transaction):
 *   R1d  the PAID path (reserveAndConsume) ALWAYS applies the 30:00 use window, whatever the callers' flags are
 *   R1   consumeGrant / evaluateGrant: the use window is an explicit option; off = the legacy 24 h behaviour (empty decision time accepted)
 *   R2   the reservation transaction starts with a lock-wait limit of 5 s (named constant); a lock that times out writes nothing
 * Numbers are written out on purpose (30 minutes, 5 seconds), not read from the constants under test.
 */
import { describe, expect, it, vi } from "vitest";
import { computeActionHash, consumeGrant, evaluateGrant, type GrantRow } from "../exact-action";
import * as paidSpend from "../paid-spend";
import { createPaidSpend, reserveAndConsume, type SpendDeps } from "../paid-spend";
// Who may still decide is not the matter here: decider-right.test.ts and db/approver-right-lost.db.test.ts.
vi.mock("../decider-right", async (original) => ({ ...await original<typeof import("../decider-right")>(), deciderStands: async () => true }));

const MIN = 60_000;
const NOW = new Date("2026-12-06T12:00:00.000Z");
const action = { tenantId: "t1", runId: "r1", type: "SPEND", toolName: "paid_x", input: { q: "a" }, amountUsd: 0.25 };
const hash = computeActionHash(action);
const expected = { tenantId: "t1", runId: "r1", actionHash: hash };
const row = (over: Record<string, unknown> = {}): GrantRow =>
  ({
    runId: "r1", tenantId: "t1", status: "APPROVED", nonce: "n", actionHash: hash,
    expiresAt: new Date(NOW.getTime() + 24 * 60 * MIN), consumedAt: null,
    decidedAt: new Date(NOW.getTime() - 10 * MIN),
    ...over,
  }) as GrantRow;

type Consume = (c: unknown, e: unknown, n: Date, o: unknown) => Promise<{ ok: boolean; reason?: string }>;
type Evaluate = (r: GrantRow, e: unknown, n: Date, o: unknown) => { ok: boolean };
const consume = consumeGrant as unknown as Consume;
const evaluate = evaluateGrant as unknown as Evaluate;
const clientWith = (r: GrantRow) => ({ approval: { findMany: vi.fn().mockResolvedValue([{ id: "a1", ...r }]), updateMany: vi.fn().mockResolvedValue({ count: 1 }) } });

describe("R1 · the use window is an explicit option", () => {
  it("window ON: 30:00 refused, 29:59 usable, empty decision time refused", () => {
    expect(evaluate(row({ decidedAt: new Date(NOW.getTime() - 30 * MIN) }), expected, NOW, { useWindow: true }).ok).toBe(false);
    expect(evaluate(row({ decidedAt: new Date(NOW.getTime() - (30 * MIN - 1000)) }), expected, NOW, { useWindow: true }).ok).toBe(true);
    expect(evaluate(row({ decidedAt: null }), expected, NOW, { useWindow: true }).ok).toBe(false);
  });
  it("window OFF (legacy 24 h): a 31-minute-old decision and an EMPTY decision time are accepted, expiry still judged", () => {
    expect(evaluate(row({ decidedAt: new Date(NOW.getTime() - 31 * MIN) }), expected, NOW, { useWindow: false }).ok).toBe(true);
    expect(evaluate(row({ decidedAt: null }), expected, NOW, { useWindow: false }).ok).toBe(true);
    expect(evaluate(row({ expiresAt: new Date(NOW.getTime() - 1) }), expected, NOW, { useWindow: false }).ok).toBe(false);
  });
  it("consumeGrant passes the option on: OFF claims a 31-minute-old grant, ON claims nothing", async () => {
    const off = clientWith(row({ decidedAt: new Date(NOW.getTime() - 31 * MIN) }));
    expect((await consume(off, expected, NOW, { useWindow: false })).ok).toBe(true);
    expect(off.approval.updateMany).toHaveBeenCalledTimes(1);
    const on = clientWith(row({ decidedAt: new Date(NOW.getTime() - 31 * MIN) }));
    expect((await consume(on, expected, NOW, { useWindow: true })).ok).toBe(false);
    expect(on.approval.updateMany).not.toHaveBeenCalled();
  });
});

// ── the paid path with a fake transaction ──
function fakeDeps(decidedAt: Date | null, dbNow: Date, locks: { failOn?: number; err?: unknown } = {}) {
  const calls: string[] = [];
  const created: unknown[] = [];
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  let execN = 0;
  const tx = {
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      execN += 1;
      calls.push(`${strings.join("?")}|${values.join(",")}`);
      if (locks.failOn === execN) throw locks.err;
      return 0;
    }),
    $queryRaw: vi.fn(async () => [{ status: "RUNNING", now: dbNow, recent: 0 }]),
    activityLog: {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(async (a: unknown) => { created.push(a); return { id: "row" }; }),
    },
    approval: { findMany: vi.fn().mockResolvedValue([{ id: "a1", ...row({ decidedAt, expiresAt: new Date(dbNow.getTime() + 60 * MIN) }) }]), updateMany },
  };
  const deps = { db: {}, tx: async (fn: (t: unknown) => unknown) => fn(tx) } as unknown as SpendDeps;
  return { deps, calls, created, updateMany, tx };
}
const args = () => ({
  tenantId: "t1", runId: "r1", toolName: "paid_x", estimateMicros: 250_000,
  spend: createPaidSpend({ limitMicros: 1_000_000, seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} }),
  expected, minuteLimit: 3,
});

describe("R1d · the paid path ALWAYS applies the 30:00 window", () => {
  it("exactly 30:00 after the decision → grant refused (expired_use_window), nothing claimed, nothing written", async () => {
    const f = fakeDeps(new Date(NOW.getTime() - 30 * MIN), NOW);
    const r = await reserveAndConsume(f.deps, args());
    expect(r).toMatchObject({ ok: false, kind: "grant", reason: "expired_use_window" });
    expect(f.updateMany).not.toHaveBeenCalled();
    expect(f.created).toHaveLength(0);
  });
  it("an EMPTY decision time → refused on the paid path (no legacy leniency)", async () => {
    const f = fakeDeps(null, NOW);
    const r = await reserveAndConsume(f.deps, args());
    expect(r).toMatchObject({ ok: false, kind: "grant", reason: "decision_time_invalid" });
    expect(f.updateMany).not.toHaveBeenCalled();
  });
  it("29:59 → runs (the refusals above are the window, not something else)", async () => {
    const f = fakeDeps(new Date(NOW.getTime() - (30 * MIN - 1000)), NOW);
    expect((await reserveAndConsume(f.deps, args())).ok).toBe(true);
    expect(f.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe("R2 · lock-wait limit of the reservation transaction", () => {
  it("the limit is a named constant of 5 seconds", () => {
    expect((paidSpend as Record<string, unknown>).PAID_LOCK_TIMEOUT_MS).toBe(5000);
  });
  it("the FIRST statement of the transaction sets lock_timeout (transaction-local, 5000 ms), before any lock is taken", async () => {
    const f = fakeDeps(new Date(NOW.getTime() - 5 * MIN), NOW);
    await reserveAndConsume(f.deps, args());
    expect(f.calls[0]).toMatch(/lock_timeout/);
    expect(f.calls[0]).toMatch(/5000/);
    expect(f.calls[0]).not.toMatch(/advisory/);
    const firstLock = f.calls.findIndex((c) => c.includes("pg_advisory_xact_lock"));
    expect(firstLock).toBeGreaterThan(0);
  });
  it("a lock that times out (55P03) on either lock: temporary refusal 'not run', nothing claimed, nothing written", async () => {
    for (const failOn of [2, 3]) {
      const f = fakeDeps(new Date(NOW.getTime() - 5 * MIN), NOW, { failOn, err: Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }) });
      const r = await reserveAndConsume(f.deps, args());
      expect(r).toMatchObject({ ok: false, kind: "refused" });
      expect((r as { error: string }).error).toMatch(/not run/);
      expect(f.updateMany).not.toHaveBeenCalled();
      expect(f.created).toHaveLength(0);
    }
  });
});

describe("R5c · the spend row's timestamp is the DATABASE clock", () => {
  it("created_at of the tool.spend row equals the clock read in the transaction, not the application clock", async () => {
    const dbClock = new Date("2031-03-04T05:06:07.000Z"); // far from the real application clock on purpose
    const f = fakeDeps(new Date(dbClock.getTime() - 5 * MIN), dbClock);
    expect((await reserveAndConsume(f.deps, args())).ok).toBe(true);
    const spendRow = (f.created as Array<{ data: { action: string; createdAt?: Date } }>).find((c) => c.data.action === "tool.spend");
    expect(spendRow?.data.createdAt).toBeInstanceOf(Date);
    expect(spendRow?.data.createdAt?.getTime()).toBe(dbClock.getTime());
  });
});
