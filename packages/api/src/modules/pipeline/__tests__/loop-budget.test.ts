import { describe, expect, it } from "vitest";
import {
  evaluateToolLoop,
  type ToolLoopState,
  claimLoopEvent,
  type LoopBudgetStore,
  type LoopEvent,
  type LoopSnapshot,
  stepAllowanceMicros,
} from "../loop-budget";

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

describe("GOZ-03 repeated tools", () => {
  const scope = { tenantId: "t", runId: "r" };
  const initial: ToolLoopState = { ...scope, sequence: 0, tool: null, consecutive: 0, paused: false };
  const policy = { enabledStops: ["loop_stop"], maxConsecutiveFailures: 2 };
  const event = { ...scope, sequence: 1, tool: "search", outcome: "success" } as const;
  const once = { ...initial, sequence: 1, consecutive: 1, tool: event.tool };
  const second = { ...event, sequence: 2 };

  it("pauses on the configured successful repetition, with one stable owner intent", () => {
    expect(evaluateToolLoop(policy, initial, event)).toMatchObject({ action: "continue", next: once });
    const result = evaluateToolLoop(policy, once, second);
    if (result.action !== "pause") throw Error("expected pause");
    expect(result).toMatchObject({ version: "tool-loop.v1", stopType: "loop_stop", reason: "repeated_tool", next: { paused: true } });
    expect(result.notice).toEqual({ recipient: "owner", key: ["t", "r", "repeated_tool", 2], details: { consecutiveCalls: 2 } });
    expect(evaluateToolLoop(policy, once, second)).toEqual(result);
    for (const sequence of [2, 3]) {
      expect(evaluateToolLoop(policy, result.next, { ...event, sequence })).toEqual({
        version: "tool-loop.v1",
        action: "block",
        reason: "paused",
      });
    }
  });

  it("counts mixed outcomes, resets on tool change, and respects disabled detection", () => {
    expect(evaluateToolLoop(policy, once, { ...second, outcome: "failure" })).toMatchObject({ action: "pause" });
    expect(evaluateToolLoop(policy, once, { ...second, tool: "other" })).toMatchObject({
      action: "continue",
      next: { tool: "other", consecutive: 1 },
    });
    expect(evaluateToolLoop({ ...policy, enabledStops: [] }, once, second)).toMatchObject({
      action: "continue",
      next: { tool: null, consecutive: 0 },
    });
  });

  it("keeps old receipts after resume and distinguishes a later pause episode", () => {
    const resumed = { ...initial, sequence: 2 };
    expect(evaluateToolLoop(policy, resumed, second)).toMatchObject({ action: "block", reason: "replay" });
    expect(evaluateToolLoop({ ...policy, maxConsecutiveFailures: 1 }, resumed, { ...event, sequence: 3 })).toMatchObject({
      action: "pause",
      notice: { key: ["t", "r", "repeated_tool", 3] },
    });
  });

  it("never treats invalid stop settings as disabling protection", () => {
    for (const enabledStops of [[null], ["loop_stpo"], ["toString"], ["loop_stop", ""]]) {
      expect(evaluateToolLoop({ ...policy, enabledStops: enabledStops as string[] }, once, second)).toMatchObject({
        action: "block", reason: "unknown",
      });
    }
  });

  it("blocks gaps, wrong scopes and incomplete state without a notice", () => {
    for (const patch of [{ sequence: 3 }, { tenantId: "other" }, { runId: "other" }, { tool: " " }]) {
      expect(evaluateToolLoop(policy, once, { ...second, ...patch })).toEqual({
        version: "tool-loop.v1",
        action: "block",
        reason: "unknown",
      });
    }
    expect(evaluateToolLoop(policy, { ...once, consecutive: 2 }, second)).toMatchObject({ action: "block" });
    for (const limit of [0, -1, 1.5, Infinity, NaN]) {
      expect(evaluateToolLoop({ ...policy, maxConsecutiveFailures: limit }, once, second)).toMatchObject({ action: "block" });
    }
  });
});
