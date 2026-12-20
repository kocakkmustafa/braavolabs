import { describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/db", () => ({ prisma: {}, tenantTx: vi.fn() }));
import {
  agentsDigest, assertPlaybookEdit, canonicalJson, definitionDigest, inheritCap, isPlaybookConfig,
  playbookCaptureEnabled, readPlaybookMarker, replayBudget,
} from "../playbook";

const def = { steps: [{ name: "Draft", order: 0, agentRole: "writer", config: { b: 1, a: 2 } }], pipelineType: "SEQUENTIAL", managerAgentId: null, maxDelegationDepth: 3 };
const hex = "a".repeat(64);
const marker = (over: Record<string, unknown> = {}) => ({
  v: 1, sourceRunId: "r1", sourcePipelineId: "p1", capturedBy: "u1", capturedAt: new Date(0).toISOString(),
  definitionDigest: hex, agentsDigest: hex, cap: { maxSteps: 2, warnRatio: 0.8 }, capSource: { maxSteps: "observed" }, ...over,
});

describe("playbook digests", () => {
  it("canonical JSON ignores key order and undefined", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: undefined, e: 2 }] })).toBe(canonicalJson({ a: [{ e: 2, d: 1 }], b: 1 }));
  });
  it("definition digest changes with steps or topology, not with key order", () => {
    const d = definitionDigest(def);
    expect(definitionDigest({ ...def, steps: [{ config: { a: 2, b: 1 }, agentRole: "writer", order: 0, name: "Draft" }] })).toBe(d);
    expect(definitionDigest({ ...def, steps: [{ ...def.steps[0], agentRole: "other" }] })).not.toBe(d);
    expect(definitionDigest({ ...def, maxDelegationDepth: 4 })).not.toBe(d);
    expect(definitionDigest({ ...def, managerAgentId: "m" })).not.toBe(d);
  });
  it("agent digest is order free and changes on any add or edit", () => {
    const a = { id: "a", updatedAt: new Date(1) };
    const b = { id: "b", updatedAt: new Date(2) };
    expect(agentsDigest([a, b])).toBe(agentsDigest([b, a]));
    expect(agentsDigest([a, { ...b, updatedAt: new Date(3) }])).not.toBe(agentsDigest([a, b]));
    expect(agentsDigest([a])).not.toBe(agentsDigest([a, b]));
  });
});

describe("cap inheritance", () => {
  it("inherits every job budget limit and takes the lower USD of jobBudget and budgetUsd", () => {
    const { cap, capSource } = inheritCap({ jobBudget: { maxUsd: 5, maxTokens: 1000, maxSteps: 4, timeoutMs: 60000, maxRetries: 1, warnRatio: 0.5 }, budgetUsd: 2, observedSteps: 3 });
    expect(cap).toEqual({ maxUsd: 2, maxTokens: 1000, maxSteps: 4, timeoutMs: 60000, maxRetries: 1, warnRatio: 0.5 });
    expect(capSource).toEqual({ maxUsd: "inherited", maxTokens: "inherited", maxSteps: "inherited", timeoutMs: "inherited", maxRetries: "inherited" });
  });
  it("bounds steps by the observed count when the run had no step limit", () => {
    const { cap, capSource } = inheritCap({ jobBudget: null, budgetUsd: null, observedSteps: 3 });
    expect(cap).toEqual({ maxSteps: 3, warnRatio: 0.8 });
    expect(capSource).toEqual({ maxSteps: "observed" });
  });
  it("keeps a lower jobBudget USD over a higher budgetUsd", () => {
    expect(inheritCap({ jobBudget: { maxUsd: 1, warnRatio: 0.8 }, budgetUsd: 9, observedSteps: 1 }).cap.maxUsd).toBe(1);
  });
});

describe("replay limit", () => {
  const cap = { maxUsd: 2, maxSteps: 3, warnRatio: 0.8 };
  it("fills missing dimensions from the cap", () => {
    expect(replayBudget(cap, null)).toEqual({ maxUsd: 2, maxSteps: 3, warnRatio: 0.8 });
  });
  it("lets a request tighten the cap and add uncapped dimensions", () => {
    expect(replayBudget(cap, { maxUsd: 1, maxTokens: 50, warnRatio: 0.5 })).toEqual({ maxUsd: 1, maxSteps: 3, maxTokens: 50, warnRatio: 0.5 });
  });
  it("accepts exactly the cap", () => {
    expect(replayBudget(cap, { maxUsd: 2, maxSteps: 3, warnRatio: 0.8 })).toEqual(cap);
  });
  it("refuses any dimension above the cap", () => {
    expect(() => replayBudget(cap, { maxUsd: 2.01, warnRatio: 0.8 })).toThrow(/maxUsd .* above this playbook's replay limit/);
    expect(() => replayBudget(cap, { maxSteps: 4, warnRatio: 0.8 })).toThrow(/maxSteps/);
  });
});

describe("marker and freeze", () => {
  it("reads no marker on an ordinary config", () => {
    expect(readPlaybookMarker({})).toBeNull();
    expect(readPlaybookMarker(null)).toBeNull();
    expect(readPlaybookMarker([])).toBeNull();
    expect(isPlaybookConfig({ webhookEvents: [] })).toBe(false);
  });
  it("parses a valid marker and refuses a damaged one (fail closed)", () => {
    expect(readPlaybookMarker({ playbook: marker() })?.sourceRunId).toBe("r1");
    for (const bad of [marker({ v: 2 }), marker({ cap: { maxSteps: -1 } }), marker({ extra: 1 }), marker({ definitionDigest: "x" }), null, "x"]) {
      expect(() => readPlaybookMarker({ playbook: bad })).toThrow(/damaged/);
    }
  });
  it("freezes trigger, schedule and steps on a playbook, damaged or not, and allows other edits", () => {
    for (const config of [{ playbook: marker() }, { playbook: "damaged" }]) {
      expect(() => assertPlaybookEdit(config, { trigger: "SCHEDULED" })).toThrow(/frozen/);
      expect(() => assertPlaybookEdit(config, { schedule: "* * * * *" })).toThrow(/frozen/);
      expect(() => assertPlaybookEdit(config, { steps: [] })).toThrow(/frozen/);
      expect(() => assertPlaybookEdit(config, {})).not.toThrow();
    }
    expect(() => assertPlaybookEdit({}, { trigger: "SCHEDULED", steps: [] })).not.toThrow();
  });
  it("capture flag is off unless exactly true", () => {
    const prev = process.env.PLAYBOOK_CAPTURE;
    try {
      delete process.env.PLAYBOOK_CAPTURE; expect(playbookCaptureEnabled()).toBe(false);
      process.env.PLAYBOOK_CAPTURE = "1"; expect(playbookCaptureEnabled()).toBe(false);
      process.env.PLAYBOOK_CAPTURE = "true"; expect(playbookCaptureEnabled()).toBe(true);
    } finally { if (prev === undefined) delete process.env.PLAYBOOK_CAPTURE; else process.env.PLAYBOOK_CAPTURE = prev; }
  });
});
