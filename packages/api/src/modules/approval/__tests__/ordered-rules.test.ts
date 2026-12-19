import { describe, expect, it } from "vitest";
import { evaluateOrderedRules } from "../ordered-rules";

const binding = {
  tenantId: "tenant", userId: "actor", agentId: "agent", installationId: "install",
  authorizationRevision: "auth1", policyRevision: "v1",
};
const toolName = "mcp_files_Read";
const current = { ...binding, toolName, runnable: [toolName, "delegate"], status: "active" };
const ask = { id: "1", toolName, effect: "require-approval", revoked: false };
const deny = { ...ask, id: "2", effect: "deny" };
const inherit = { ...ask, id: "3", effect: "inherit" };
const policy = { ...binding, version: 1, rules: [inherit, deny] };
const evaluate = (rules: unknown) => evaluateOrderedRules("inherit", "inherit", current, { ...policy, rules });

describe("ordered user restrictions", () => {
  const levels = ["inherit", "require-approval", "deny"];
  for (const baseline of levels) {
    for (const restriction of levels) {
      it(`preserves ${baseline} / ${restriction} for every first effect`, () => {
        for (const rule of [inherit, ask, deny]) {
          const expected = Math.max(...[baseline, restriction, rule.effect].map(value => levels.indexOf(value)));
          expect(evaluateOrderedRules(baseline, restriction, current, { ...policy, rules: [rule] }))
            .toBe(levels[expected]);
        }
      });
    }
  }

  it("rejects mandatory denial and unknown floors before reading user data", () => {
    let reads = 0;
    const bad = { get rules() { reads++; throw Error(); } };
    for (const value of ["deny", undefined, null, "allow", "eligible"]) {
      expect(evaluateOrderedRules(value, "inherit", current, bad)).toBe("deny");
      expect(evaluateOrderedRules("inherit", value, current, bad)).toBe("deny");
    }
    expect(reads).toBe(0);
  });

  it("uses array order, skips revoked and unrelated rules, and never grants", () => {
    expect(evaluate([ask, deny])).toBe("require-approval");
    expect(evaluate([deny, ask])).toBe("deny");
    expect(evaluate([{ ...inherit, revoked: true }, deny])).toBe("deny");
    expect(evaluate([{ ...deny, toolName: "delegate" }, ask])).toBe("require-approval");
    expect(evaluate([{ ...deny, revoked: true }])).toBe("inherit");
    expect(evaluate([])).toBe("inherit");
    expect(evaluateOrderedRules("inherit", "require-approval", current, { ...policy, rules: [] }))
      .toBe("require-approval");
  });

  it.each(Object.keys(binding))("rejects mismatched %s", key => {
    expect(evaluateOrderedRules("inherit", "inherit", { ...current, [key]: "changed" }, policy)).toBe("deny");
  });

  it("requires a fresh active scope and accepts a newly resolved revision", () => {
    const next = { ...current, policyRevision: "v2" };
    expect(evaluateOrderedRules("inherit", "inherit", next, policy)).toBe("deny");
    expect(evaluateOrderedRules("inherit", "inherit", next, { ...policy, policyRevision: "v2", rules: [ask] }))
      .toBe("require-approval");
    for (const change of [{ status: "revoked" }, { runnable: [] }, { runnable: [toolName, toolName] },
      { toolName: "mcp_files_read" }, { authorizationRevision: undefined }]) {
      expect(evaluateOrderedRules("inherit", "inherit", { ...current, ...change }, policy)).toBe("deny");
    }
  });

  it("rejects ambiguous or invalid snapshots including the unmatched tail", () => {
    for (const invalid of [inherit, null, { ...deny, effect: "allow" }, { ...ask, revoked: undefined },
      { ...ask, toolName: "*" }, { ...ask, toolName: "unknown" }, { ...ask, priority: 1 }]) {
      expect(evaluate([inherit, invalid])).toBe("deny");
    }
    for (const rules of [undefined, null, {}, new Array(201)]) expect(evaluate(rules)).toBe("deny");
    for (const snapshot of [null, undefined, { ...policy, version: 2 }, { ...policy, enabled: true }]) {
      expect(evaluateOrderedRules("inherit", "inherit", current, snapshot)).toBe("deny");
    }
  });
});
