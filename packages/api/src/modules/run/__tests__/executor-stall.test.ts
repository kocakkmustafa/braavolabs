/**
 * BRA-456 BIL-01 p: stall classification and ids. The database reads are
 * covered by executor-stall.db.test.ts (owner and aicos_app).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyEffect, readStalls, stallEventsEnabled, stallId, turnOverdueMs } from "../executor-stall";

const actor = { tenantId: "t-1", userId: "u-1" };
const now = new Date("2026-12-21T12:00:00.000Z");
const at = (ms: number) => new Date(now.getTime() + ms);
const A = "0b9a2c1e-1111-4222-8333-444455556666";
const C = "2b9a2c1e-1111-8222-8333-444455556666";
const assignment = (over: Partial<{ ended: boolean; expiresAt: Date }> = {}) => ({
  id: A, runId: "run1", stepId: "step1", attempt: at(-120_000), computerId: C, ended: false, expiresAt: at(10_000), ...over,
});
const effect = (dispatchedMs: number) => ({ id: "1b9a2c1e-1111-4222-8333-444455556666", effectHash: "e".repeat(64),
  dispatchedAt: at(dispatchedMs) });

afterEach(() => vi.unstubAllEnvs());

describe("executor stall classification", () => {
  it("a heartbeating computer is overdue only once the worker's settle wait is over (10 min default)", () => {
    expect(turnOverdueMs()).toBe(600_000);
    // A long but legitimate step (or one waiting on the owner's phone approval) is not a stall.
    expect(classifyEffect(actor, now, effect(-120_000), assignment(), null)).toBeNull();
    expect(classifyEffect(actor, now, effect(-(600_000 - 1)), assignment(), null)).toBeNull();
    const s = classifyEffect(actor, now, effect(-600_000), assignment(), null)!;
    expect(s).toMatchObject({ kind: "turn_overdue", desktopKind: "agent", since: now.toISOString(), assignmentId: A,
      computerId: C, runId: "run1", stepId: "step1", effectHash: "e".repeat(64), abandonable: false });
    // A shorter configured wait moves the mark with it.
    vi.stubEnv("EXECUTOR_SETTLE_WAIT_MS", "120000");
    expect(classifyEffect(actor, now, effect(-120_000), assignment(), null)?.kind).toBe("turn_overdue");
  });

  it("a lapsed lease mid-effect is a silent computer, since the lease end", () => {
    const expiresAt = at(-1);
    expect(classifyEffect(actor, now, effect(-5_000), assignment({ expiresAt }), null)).toMatchObject({
      kind: "computer_silent", desktopKind: "driver", since: expiresAt.toISOString(), abandonable: false });
    // Exactly at the lease end the lease is over.
    expect(classifyEffect(actor, now, effect(-5_000), assignment({ expiresAt: now }), null)?.kind).toBe("computer_silent");
  });

  it("an attempt handed back without a settlement is a return stall; revocation wins as a takeover", () => {
    const e = effect(-1_000);
    expect(classifyEffect(actor, now, e, assignment({ ended: true }), null)).toMatchObject({
      kind: "return_unsettled", desktopKind: "return", since: e.dispatchedAt.toISOString(), abandonable: true });
    const revokedAt = at(-500);
    expect(classifyEffect(actor, now, e, assignment({ ended: true }), revokedAt)).toMatchObject({
      kind: "takeover_unsettled", desktopKind: "take", since: revokedAt.toISOString(), abandonable: true });
    // Revocation also wins over a lapsed lease on an assignment not (yet) ended.
    expect(classifyEffect(actor, now, e, assignment({ expiresAt: at(-1) }), revokedAt)?.kind).toBe("takeover_unsettled");
  });

  it("ids are stable per owner, kind, assignment and effect, and differ on any of them", () => {
    const id = stallId(actor, "return_unsettled", A, "e1");
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(stallId(actor, "return_unsettled", A, "e1")).toBe(id);
    for (const other of [
      stallId({ ...actor, userId: "u-2" }, "return_unsettled", A, "e1"),
      stallId({ ...actor, tenantId: "t-2" }, "return_unsettled", A, "e1"),
      stallId(actor, "computer_silent", A, "e1"),
      stallId(actor, "return_unsettled", C, "e1"),
      stallId(actor, "return_unsettled", A, null),
    ]) expect(other).not.toBe(id);
  });

  it("is off unless the executor contract and COMPUTER_STALL_EVENTS are both on; reads nothing while off", async () => {
    for (const k of ["WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT"]) vi.stubEnv(k, "true");
    vi.stubEnv("COMPUTER_STALL_EVENTS", "false");
    expect(stallEventsEnabled()).toBe(false);
    expect(await readStalls(actor)).toBeNull();
    vi.stubEnv("COMPUTER_STALL_EVENTS", "true");
    vi.stubEnv("EXECUTOR_CONTRACT", "false");
    expect(stallEventsEnabled()).toBe(false);
    vi.stubEnv("EXECUTOR_CONTRACT", "true");
    expect(stallEventsEnabled()).toBe(true);
    // A malformed computer filter or missing actor is refused before any database read.
    expect(await readStalls(actor, C.toUpperCase())).toBeNull();
    expect(await readStalls({ tenantId: "", userId: "u" })).toBeNull();
  });
});
