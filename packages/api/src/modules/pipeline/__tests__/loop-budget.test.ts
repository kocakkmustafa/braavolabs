import { describe, expect, it } from "vitest";
import { claimLoopEvent, type LoopBudgetStore, type LoopEvent, type LoopSnapshot, stepAllowanceMicros } from "../loop-budget";

describe("BRA-358 step allowance", () => {
  const run = { budgetUsd: 1, jobBudget: { maxUsd: 0.8 }, costUsd: 0.2 };
  const group = { spentUsd: 0.3, counted: new Map([["step", 0.1]]), activeSteps: 1 };

  it("applies the lower job cap and only the uncounted increase on a resumed row", () => {
    expect(stepAllowanceMicros(run, group, "step", 0.1)).toBe(500_000);
    expect(stepAllowanceMicros(run, group, "step", 0.15)).toBe(450_000);
    expect(stepAllowanceMicros(run, group, "missing", 0.15)).toBe(350_000);
  });

  it("honors a higher recorded total and rounds each parallel share down", () => {
    expect(stepAllowanceMicros({ ...run, costUsd: 0.4 }, { ...group, activeSteps: 3 }, "step", 0.1)).toBe(133_333);
  });

  it("does not allocate a negative, exhausted or unreadable amount", () => {
    for (const maxUsd of [0, 0.3, -1, "bad", NaN]) {
      expect(stepAllowanceMicros({ ...run, jobBudget: { maxUsd } }, group, "step", 0)).toBe(0);
    }
    expect(stepAllowanceMicros(run, { ...group, activeSteps: 0 }, "step", 0)).toBe(0);
  });
});

describe("BRA-232 run loop claims", () => {
  const turn: LoopEvent = { tenantId: "t", runId: "run", eventId: "one", kind: "turn", binding: "worker-a" };
  const message: LoopEvent = { ...turn, eventId: "msg", kind: "agent_message", binding: "a-to-b" };
  const base: LoopSnapshot = {
    authorized: true,
    limits: { maxTurns: 2, maxAgentMessages: 1 },
    usage: { turns: 1, agentMessages: 0 },
    prior: null,
  };

  function fixture(patch: Partial<LoopSnapshot> = {}) {
    let usage = base.usage;
    const receipts = new Map<string, LoopEvent>();
    const store: LoopBudgetStore = {
      async transact(event, decide) {
        const result = decide({ ...base, usage, prior: receipts.get(event.eventId) ?? null, ...patch });
        if (result.action === "allow") {
          usage = result.usage;
          receipts.set(event.eventId, event);
        }
        return result;
      },
    };
    return store;
  }

  it("shares resumed usage across workers and bounds messages separately", async () => {
    const store = fixture();
    expect(await claimLoopEvent(store, turn)).toEqual({
      version: "loop-budget.v1",
      action: "allow",
      usage: { turns: 2, agentMessages: 0 },
    });
    expect(await claimLoopEvent(store, { ...turn, eventId: "two", binding: "worker-b" })).toMatchObject({
      action: "stop",
      reason: "turns",
    });
    expect(await claimLoopEvent(store, message)).toMatchObject({ action: "allow", usage: { turns: 2, agentMessages: 1 } });
    expect(await claimLoopEvent(store, { ...message, eventId: "reply", binding: "b-to-a" })).toMatchObject({
      action: "stop",
      reason: "agentMessages",
    });
  });

  it("counts a fresh retry but suppresses redelivery and changed payloads", async () => {
    const store = fixture({ limits: { maxTurns: 3, maxAgentMessages: 1 } });
    await claimLoopEvent(store, turn);
    expect(await claimLoopEvent(store, turn)).toMatchObject({ reason: "duplicate" });
    expect(await claimLoopEvent(store, { ...turn, binding: "other" })).toMatchObject({ reason: "conflict" });
    expect(await claimLoopEvent(store, { ...turn, kind: "agent_message" })).toMatchObject({ reason: "conflict" });
    expect(await claimLoopEvent(store, { ...turn, eventId: "retry" })).toMatchObject({ action: "allow", usage: { turns: 3 } });
    expect(await claimLoopEvent(store, { ...turn, eventId: "retry2" })).toMatchObject({ reason: "turns" });
  });

  it("stops on zero, exhausted or reduced limits and stale authority", async () => {
    const store = fixture({ limits: { maxTurns: 0, maxAgentMessages: 0 } });
    expect(await claimLoopEvent(store, turn)).toMatchObject({ reason: "turns" });
    expect(await claimLoopEvent(store, message)).toMatchObject({ reason: "agentMessages" });
    expect(await claimLoopEvent(fixture({ authorized: false }), turn)).toMatchObject({ reason: "forbidden" });
  });

  it.each([-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])("rejects invalid counts or limits %s", async (n) => {
    expect(await claimLoopEvent(fixture({ usage: { turns: n, agentMessages: 0 } }), turn)).toMatchObject({ reason: "unknown" });
    expect(await claimLoopEvent(fixture({ limits: { maxTurns: 2, maxAgentMessages: n } }), message)).toMatchObject({ reason: "unknown" });
  });

  it("blocks incomplete evidence and a lost commit response", async () => {
    for (const patch of [{ usage: null }, { limits: null }])
      expect(await claimLoopEvent(fixture(patch), turn)).toMatchObject({ reason: "unknown" });
    expect(await claimLoopEvent(fixture(), { ...turn, eventId: " " })).toMatchObject({ reason: "unknown" });
    const store = fixture();
    const lost: LoopBudgetStore = {
      async transact(event, decide) {
        await store.transact(event, decide);
        throw Error("lost reply");
      },
    };
    expect(await claimLoopEvent(lost, message)).toMatchObject({ action: "stop", reason: "unknown" });
    expect(await claimLoopEvent(store, message)).toMatchObject({ action: "stop", reason: "duplicate" });
  });
});
