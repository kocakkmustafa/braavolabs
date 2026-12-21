import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/redis", () => ({ redis: {} }));
const readAssignedWork = vi.fn();
const readSettlement = vi.fn();
vi.mock("../executor-dispatch", async (orig) => ({
  ...(await orig<typeof import("../executor-dispatch")>()), readAssignedWork, readSettlement,
}));

const { computeActionHash } = await import("../../approval/exact-action");
const { executionAction } = await import("../execution-grant");
const gate = await import("../execution-gate");

const tenantId = "t1";
const effect = {
  effectId: randomUUID(), effectHash: "e".repeat(64), assignmentId: randomUUID(), computerId: randomUUID(),
  runId: "run1", stepId: "step1", attempt: new Date(1_700_000_000_000).toISOString(), sessionId: randomUUID(),
};
const grant = (over: Partial<typeof effect> = {}) => {
  const e = { ...effect, ...over };
  const g = { runId: "approval-run", relaySessionId: "relay1", localActionId: "act1" };
  return { ...g, actionHash: computeActionHash(executionAction(tenantId, g.runId, { op: "execute",
    relaySessionId: g.relaySessionId, localActionId: g.localActionId, localTaskId: e.assignmentId, effect: { effectId: e.effectId, effectHash: e.effectHash, assignmentId: e.assignmentId,
      computerId: e.computerId, runId: e.runId, stepId: e.stepId, attemptMs: Date.parse(e.attempt), sessionId: e.sessionId } })) };
};

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

describe("execution gate (MOB-04 b)", () => {
  it("binds a grant to exactly one effect: every field changes the hash", () => {
    expect(gate.grantBindsEffect(tenantId, grant(), effect)).toBe(true);
    for (const over of [{ effectId: randomUUID() }, { effectHash: "f".repeat(64) }, { assignmentId: randomUUID() },
      { computerId: randomUUID() }, { runId: "run2" }, { stepId: "step2" }, { attempt: new Date(1).toISOString() },
      { sessionId: randomUUID() }]) {
      expect(gate.grantBindsEffect(tenantId, grant(over), effect)).toBe(false);
      expect(gate.grantBindsEffect(tenantId, grant(), { ...effect, ...over })).toBe(false);
    }
    expect(gate.grantBindsEffect("t2", grant(), effect)).toBe(false);
    expect(gate.grantBindsEffect(tenantId, { ...grant(), localActionId: "act2" }, effect)).toBe(false);
    expect(gate.grantBindsEffect(tenantId, grant(), { ...effect, effectId: "not-a-uuid" })).toBe(false);
  });

  it("is off unless EXECUTION_GRANTS is literally true; off keeps the MOB-04 read", async () => {
    expect(gate.executionGrantsRequired()).toBe(false);
    readAssignedWork.mockResolvedValue({ effectId: effect.effectId });
    const actor = { tenantId, userId: "u1" };
    expect(await gate.releaseAssignedWork(actor, effect.assignmentId, effect.computerId, "", undefined))
      .toEqual({ effectId: effect.effectId });
    vi.stubEnv("EXECUTION_GRANTS", "1");
    expect(gate.executionGrantsRequired()).toBe(false);
    vi.stubEnv("EXECUTION_GRANTS", "true");
    expect(gate.executionGrantsRequired()).toBe(true);
  });

  it("fails closed with grants required: no executor, bad connection, no work", async () => {
    vi.stubEnv("EXECUTION_GRANTS", "true");
    const actor = { tenantId, userId: "u1" };
    const tx = vi.fn();
    expect(await gate.releaseAssignedWork(actor, effect.assignmentId, effect.computerId, randomUUID(), undefined)).toBeNull();
    expect(await gate.releaseAssignedWork(actor, effect.assignmentId, effect.computerId, "x", tx)).toBeNull();
    readAssignedWork.mockResolvedValue(null);
    expect(await gate.releaseAssignedWork(actor, effect.assignmentId, effect.computerId, randomUUID(), tx)).toBeNull();
    expect(readAssignedWork).toHaveBeenCalledTimes(1);
    expect(tx).not.toHaveBeenCalled();
    expect(await gate.settlementBound(actor, effect.effectId, effect.computerId, undefined)).toBe(false);
    expect(await gate.resultBound(actor, effect.effectId, undefined)).toBe(false);
    readSettlement.mockResolvedValue({ status: "settled", ...effect });
    expect(await gate.settlementBound(actor, effect.effectId, effect.computerId, tx)).toBe(false);
    readSettlement.mockResolvedValue({ status: "unknown", ...effect });
    expect(await gate.settlementBound(actor, effect.effectId, randomUUID(), tx)).toBe(false);
    expect(await gate.resultBound(actor, effect.effectId, tx)).toBe(false);
    readSettlement.mockRejectedValue(new Error("db"));
    expect(await gate.settlementBound(actor, effect.effectId, effect.computerId, tx)).toBe(false);
    expect(tx).not.toHaveBeenCalled();
  });
});
