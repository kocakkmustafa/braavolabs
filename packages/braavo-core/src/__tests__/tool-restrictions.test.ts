import { describe, expect, it } from "vitest";
import { toolRestrictions } from "../index";
import {
  CONNECTOR_TOOL_NAME_PATTERN,
  MAX_TOOLS_PER_AGENT,
  TOOL_NAME_PATTERN,
} from "../../../api/src/modules/agent/tool-policy-config";

const owner = { tenantId: "tenant_1", agentId: "agent_1" };
const connector = "mcp_demo_Search.v2-a";
const scope = { ...owner, tools: ["delegate", "email_send", connector] };
const rule = { toolName: connector, restriction: "require-approval" };
const policy = { version: 1, ...owner, rules: [rule, { toolName: "email_send", restriction: "deny" }] };

describe("per-tool restrictions", () => {
  it("allows a named installation prefix without extending legacy limits", () => {
    const toolName = "mcp_p_" + "c".repeat(25) + "_" + "a".repeat(62) + "_" + "b".repeat(80);
    expect(CONNECTOR_TOOL_NAME_PATTERN.test(toolName)).toBe(true);
    expect(CONNECTOR_TOOL_NAME_PATTERN.test(toolName + "x")).toBe(false);
    expect(toolRestrictions.evaluate({ ...policy, rules: [{ ...rule, toolName }] },
      { ...scope, tools: [toolName] }, toolName, "inherit")).toBe("require-approval");
  });

  it.each([
    ["inherit", "inherit", "require-approval", "deny"],
    ["require-approval", "require-approval", "require-approval", "deny"],
    ["deny", "deny", "deny", "deny"],
  ] as const)("never relaxes a %s baseline", (baseline, unlisted, gated, denied) => {
    expect(toolRestrictions.evaluate(policy, scope, "delegate", baseline)).toBe(unlisted);
    expect(toolRestrictions.evaluate(policy, scope, connector, baseline)).toBe(gated);
    expect(toolRestrictions.evaluate(policy, scope, "email_send", baseline)).toBe(denied);
  });

  it("rejects cross-scope use, unregistered rules and unknown invocation names", () => {
    for (const stale of [{ tenantId: "other" }, { agentId: "other" }, { tools: ["delegate"] }]) {
      expect(toolRestrictions.evaluate(policy, { ...scope, ...stale }, "delegate", "inherit")).toBe("deny");
    }
    for (const name of ["unknown", " delegate", "delegate\n", connector.toLowerCase(), "__proto__", "constructor"]) {
      expect(toolRestrictions.evaluate(policy, scope, name, "inherit")).toBe("deny");
    }
    expect(toolRestrictions.evaluate(policy, scope, "delegate", "allow" as never)).toBe("deny");
  });

  it("denies the entire malformed policy even when the bad rule is unrelated", () => {
    for (const invalid of [
      null, {}, { ...policy, version: 0 }, { ...policy, allow: true },
      { ...policy, rules: [rule, rule] },
      { ...policy, rules: [rule, { ...rule, restriction: "deny" }] },
      ...[{ toolName: "*" }, { toolName: "missing" }, { restriction: "allow" },
          { restriction: "inherit" }, { fallback: true }].map(fields => ({ ...policy, rules: [{ ...rule, ...fields }] })),
      { ...policy, rules: Array(MAX_TOOLS_PER_AGENT + 1).fill(rule) },
    ]) expect(toolRestrictions.evaluate(invalid, scope, "delegate", "inherit")).toBe("deny");
  });

  it("matches the BRA-217 alphabets and agent tool count limit", () => {
    const empty = { ...policy, rules: [] };
    for (const name of ["a".repeat(64), "a".repeat(65), "mcp_" + "X".repeat(143), "mcp_" + "X".repeat(144),
      "delegate", connector, "UPPER", "tool*", "a/b", "read.file", ""]) {
      const valid = TOOL_NAME_PATTERN.test(name) || CONNECTOR_TOOL_NAME_PATTERN.test(name);
      expect(toolRestrictions.evaluate(empty, { ...owner, tools: [name] }, name, "inherit"))
        .toBe(valid ? "inherit" : "deny");
    }
    const tools = Array.from({ length: MAX_TOOLS_PER_AGENT }, (_, i) => "tool_" + i);
    expect(toolRestrictions.evaluate(empty, { ...owner, tools }, "tool_0", "inherit")).toBe("inherit");
    expect(toolRestrictions.evaluate(empty, { ...owner, tools: [...tools, "extra"] }, "tool_0", "inherit")).toBe("deny");
  });
});
