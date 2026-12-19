// BRA-476. Internal preview only. No rule grants execution or spends a grant.
import { z } from "zod";
import { CONNECTOR_TOOL_NAME_PATTERN, MAX_TOOLS_PER_AGENT, TOOL_NAME_PATTERN } from "../agent/tool-policy-config";
import { mandatoryFloor } from "./scoped-policy";

const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const tool = z.union([z.string().regex(TOOL_NAME_PATTERN), z.string().regex(CONNECTOR_TOOL_NAME_PATTERN)]);
const binding = {
  tenantId: id, userId: id, agentId: id, installationId: id,
  authorizationRevision: id, policyRevision: id,
};
const bounded = z.custom<unknown[]>(value => Array.isArray(value) && value.length <= MAX_TOOLS_PER_AGENT);
const target = z.strictObject({
  ...binding, toolName: tool, runnable: bounded.pipe(z.array(tool)),
  status: z.literal("active"),
});
const policy = z.strictObject({
  version: z.literal(1), ...binding,
  rules: bounded.pipe(z.array(z.strictObject({
    id, toolName: tool, effect: z.enum(["inherit", "require-approval", "deny"]),
    revoked: z.boolean(),
  }))),
});

/**
 * Supply fresh server-resolved floors, target and ordered snapshot on every
 * evaluation, including replay. Rotate the policy revision on any edit,
 * reorder or revocation. Never accept a caller's claimed current revision.
 * First active exact match wins among user rules only. Inherit preserves
 * all other approval, role, sandbox and budget checks.
 */
export function evaluateOrderedRules(
  baseline: unknown, restriction: unknown, current: unknown, snapshot: unknown,
): "deny" | "require-approval" | "inherit" {
  const floor = mandatoryFloor(baseline, restriction);
  if (floor === "deny") return "deny";

  try {
    const scope = target.parse(current);
    const list = policy.parse(snapshot);
    for (const key of Object.keys(binding) as Array<keyof typeof binding>) {
      if (scope[key] !== list[key]) return "deny";
    }
    const runnable = new Set(scope.runnable);
    if (!runnable.has(scope.toolName) || runnable.size !== scope.runnable.length) return "deny";

    // Validate even the tail. A malformed policy cannot hide behind a match.
    const seen = new Set<string>();
    for (const rule of list.rules) {
      if (seen.has(rule.id) || !runnable.has(rule.toolName)) return "deny";
      seen.add(rule.id);
    }
    const first = list.rules.find(rule => !rule.revoked && rule.toolName === scope.toolName);
    return mandatoryFloor(floor, first?.effect ?? "inherit");
  } catch {
    return "deny";
  }
}
