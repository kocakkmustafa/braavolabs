import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/redis", () => ({ redis: {} }));
const readAssignedWork = vi.fn();
const readSettlement = vi.fn();
const verifyFetch = vi.fn();
vi.mock("../executor-dispatch", async (orig) => ({
  ...(await orig<typeof import("../executor-dispatch")>()), readAssignedWork, readSettlement, verifyFetch,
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
    const work = { effectId: effect.effectId, step: { input: { note: "a plain step" } } };
    readAssignedWork.mockResolvedValue(work);
    const actor = { tenantId, userId: "u1" };
    expect(await gate.releaseAssignedWork(actor, effect.assignmentId, { computerId: effect.computerId }, undefined))
      .toEqual(work);
    vi.stubEnv("EXECUTION_GRANTS", "1");
    expect(gate.executionGrantsRequired()).toBe(false);
    vi.stubEnv("EXECUTION_GRANTS", "true");
    expect(gate.executionGrantsRequired()).toBe(true);
  });

  it("fails closed with grants required: no executor, bad connection, no work", async () => {
    vi.stubEnv("EXECUTION_GRANTS", "true");
    const actor = { tenantId, userId: "u1" };
    const tx = vi.fn();
    const bare = { computerId: effect.computerId, connectionId: randomUUID() };
    expect(await gate.releaseAssignedWork(actor, effect.assignmentId, bare, undefined)).toBeNull();
    expect(verifyFetch).not.toHaveBeenCalled();
    // MOB-04 c: a bare connection id (no or a forged proof) is never enough.
    verifyFetch.mockResolvedValue(null);
    readAssignedWork.mockResolvedValue({ effectId: effect.effectId });
    expect(await gate.releaseAssignedWork(actor, effect.assignmentId, bare, tx)).toBeNull();
    expect(verifyFetch).toHaveBeenCalledWith(actor, effect.assignmentId, bare);
    expect(readAssignedWork).not.toHaveBeenCalled();
    verifyFetch.mockResolvedValue({ computerId: effect.computerId, connectionId: bare.connectionId });
    readAssignedWork.mockResolvedValue(null);
    expect(await gate.releaseAssignedWork(actor, effect.assignmentId, bare, tx)).toBeNull();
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

  it("worker process: configures the pairing executor with grants required, else refuses to start", async () => {
    const bootstrap = vi.fn(async () => null);
    expect(await gate.bootstrapWorkerPairing(bootstrap)).toBeNull();
    expect(bootstrap).not.toHaveBeenCalled();
    vi.stubEnv("EXECUTION_GRANTS", "true");
    await expect(gate.bootstrapWorkerPairing(bootstrap)).rejects.toThrow("pairing executor");
    expect(bootstrap).toHaveBeenCalledTimes(1);
    const { configureCredentialExecutor, pairingAuthority } = await import("../../../lib/device-credential-store");
    const transaction = vi.fn();
    const disconnect = vi.fn(async () => {});
    const configure = vi.fn(async () => { configureCredentialExecutor(transaction as never); return { disconnect } as never; });
    const own = await gate.bootstrapWorkerPairing(configure);
    expect(pairingAuthority()).toBe(transaction);
    // Already configured (the API process running the worker in-process): reused, and left open for its owner.
    const reused = await gate.bootstrapWorkerPairing(configure);
    expect(configure).toHaveBeenCalledTimes(1);
    await reused!.disconnect();
    expect(disconnect).not.toHaveBeenCalled();
    await own!.disconnect();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
