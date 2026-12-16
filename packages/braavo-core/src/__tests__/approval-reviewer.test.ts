import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalReviewer } from "../index";

const facts = { type: "SPEND", risk: "high", transfer: "external", restriction: "require-approval" } as const;
const pending = () => ({
  tenantId: "acct_1", agentId: "agent_2", runId: "run_3", approvalId: "ap_4",
  actionHash: "v1:" + "a".repeat(64), nonce: "n".repeat(32), expiresAtMs: Date.now() + 60_000,
  policyRevision: 1, status: "PENDING", facts: { ...facts },
});
afterEach(() => { vi.useRealTimers(); });

describe("automatic approval review", () => {
  it.each(["SPEND", "HANDOFF", "EXTERNAL_CONTROL", "SANDBOX_ESCAPE"] as const)(
    "flags %s locally without an agent, credentials or a decision", async type => {
      const row = { ...pending(), facts: { ...facts, type } };
      expect(await approvalReviewer.review(() => row)).toEqual({
        kind: "advisory", source: "local",
        flags: [type, "HIGH_RISK", "EXTERNAL_TRANSFER", "APPROVAL_REQUIRED"],
      });
    },
  );

  it("only passes frozen categories to the agent and adds a fixed warning", async () => {
    const row = pending();
    const agent = vi.fn(async (input: unknown) => {
      expect(input).toStrictEqual(facts);
      expect(Object.isFrozen(input)).toBe(true);
      return { flag: "CHECK_SCOPE" };
    });
    const result = await approvalReviewer.review(() => row, agent);
    expect(agent).toHaveBeenCalledTimes(1);
    expect(result).toStrictEqual({
      kind: "advisory", source: "assisted",
      flags: ["SPEND", "HIGH_RISK", "EXTERNAL_TRANSFER", "APPROVAL_REQUIRED", "CHECK_SCOPE"],
    });
  });

  it("does not consult an agent on a denied call", async () => {
    const row = { ...pending(), facts: { ...facts, restriction: "deny" } };
    const agent = vi.fn();
    expect(await approvalReviewer.review(() => row, agent)).toMatchObject({
      source: "local", flags: expect.arrayContaining(["POLICY_DENIED"]),
    });
    expect(agent).not.toHaveBeenCalled();
  });

  it("refuses input questions, bad stamps, unknown policy and free text before review", async () => {
    const row = pending();
    const agent = vi.fn();
    for (const bad of [
      null, { ...row, status: "APPROVED" }, { ...row, expiresAtMs: Date.now() },
      { ...row, actionHash: "malformed" }, { ...row, nonce: "" }, { ...row, policyRevision: -1 },
      { ...row, note: "private" }, { ...row, facts: { ...facts, command: "private" } },
      { ...row, facts: { ...facts, type: "INPUT" } }, { ...row, facts: { ...facts, restriction: "allow" } },
    ]) expect(await approvalReviewer.review(() => bad, agent)).toBeNull();
    expect(await approvalReviewer.review(() => { throw Error("private"); }, agent)).toBeNull();
    expect(agent).not.toHaveBeenCalled();
  });

  it("never treats an invalid, permissive or failed reply as authority", async () => {
    const row = pending();
    for (const value of [null, { decision: "APPROVED" }, { flag: "SAFE" }, { flag: "CHECK_SCOPE", note: "private" }, Error("private")]) {
      const result = await approvalReviewer.review(() => row, async () => {
        if (value instanceof Error) throw value;
        return value;
      });
      expect(result).toStrictEqual({
        kind: "advisory", source: "unavailable",
        flags: ["SPEND", "HIGH_RISK", "EXTERNAL_TRANSFER", "APPROVAL_REQUIRED"],
      });
    }
  });

  it.each([
    { tenantId: "other" }, { runId: "other" }, { agentId: "other" }, { approvalId: "other" },
    { actionHash: "v1:" + "b".repeat(64) }, { policyRevision: 2 }, { nonce: "z".repeat(32) },
    { status: "REJECTED" }, { expiresAtMs: Date.now() + 120_000 }, { facts: { ...facts, risk: "low" } },
  ])("discards late advice if the trusted record changed: %o", async change => {
    const row = pending();
    expect(await approvalReviewer.review(() => row, async () => {
      Object.assign(row, change);
      return { flag: "CHECK_SCOPE" };
    })).toBeNull();
  });

  it.each([5000, 5100])("rejects an answer at %d ms even before the timeout callback runs", async elapsed => {
    vi.useFakeTimers();
    const row = pending();
    const result = await approvalReviewer.review(() => row, async () => {
      vi.setSystemTime(Date.now() + elapsed);
      return { flag: "CHECK_SCOPE" };
    });
    expect(result).toEqual({
      kind: "advisory", source: "unavailable",
      flags: ["SPEND", "HIGH_RISK", "EXTERNAL_TRANSFER", "APPROVAL_REQUIRED"],
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts a stalled reviewer and never reports after expiry", async () => {
    vi.useFakeTimers();
    for (const remaining of [50, 60_000]) {
      const row = { ...pending(), expiresAtMs: Date.now() + remaining };
      const abort = vi.fn();
      const result = approvalReviewer.review(() => row, async (_, signal) => {
        signal.addEventListener("abort", abort);
        return new Promise(() => {});
      });
      await vi.advanceTimersByTimeAsync(Math.min(remaining, 5000));
      expect(abort).toHaveBeenCalledOnce();
      if (remaining === 50) expect(await result).toBeNull();
      else expect(await result).toMatchObject({ source: "unavailable" });
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});
