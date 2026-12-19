/**
 * YENI-32: optional, restrictive overlay for a single agent. No policy source
 * or executor is enabled by this contract. The caller must supply a trusted
 * policy and the current tenant's independently authorized, runnable names
 * (e.g. filterRunnableAgentTools), never an agent's requested or stored list.
 *
 * "inherit" adds no restriction. It is never a grant. Keep every existing
 * role, plan, sandbox, approval, spend and execution check. If a required
 * approval cannot be enforced, refuse the call. Re-evaluate on replay.
 */
import { z } from "zod";

// Mirror the static and connector names and raw list bound in BRA-217.
const maxTools = 200;
const name = z.union([z.string().regex(/^[a-z0-9_]{1,64}$/), z.string().regex(/^mcp_(?:p_[a-z0-9]{25}_[a-z0-9-]{3,62}_[A-Za-z0-9_.-]{1,80}|[A-Za-z0-9_.-]{1,143})$/)]);
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const owner = { tenantId: id, agentId: id };
const rule = z.strictObject({ toolName: name, restriction: z.enum(["deny", "require-approval"]) });
// Check the bound before walking elements. A sparse oversized array is also invalid.
const bounded = z.custom<unknown[]>(v => Array.isArray(v) && v.length <= maxTools);
const policy = z.strictObject({ version: z.literal(1), ...owner, rules: bounded.pipe(z.array(rule)) });
const scope = z.strictObject({ ...owner, tools: bounded.pipe(z.array(name)) });

export type Policy = z.infer<typeof policy>;
export type Scope = z.infer<typeof scope>;
export type Restriction = "inherit" | "require-approval" | "deny";

/** Exact names only. Ambiguous rules or a stale scope invalidate the whole overlay. */
export function evaluate(
  value: unknown,
  trustedScope: Scope,
  toolName: string,
  baseline: Restriction,
): Restriction {
  if (baseline !== "inherit" && baseline !== "require-approval") return "deny";
  try {
    const rules = policy.safeParse(value);
    const current = scope.safeParse(trustedScope);
    if (!rules.success || !current.success) return "deny";
    const { tenantId, agentId, tools } = current.data;
    if (rules.data.tenantId !== tenantId || rules.data.agentId !== agentId) return "deny";

    const runnable = new Set(tools);
    if (!runnable.has(toolName)) return "deny";
    const seen = new Set<string>();
    let result: Restriction = baseline;
    for (const item of rules.data.rules) {
      if (!runnable.has(item.toolName) || seen.has(item.toolName)) return "deny";
      seen.add(item.toolName);
      if (item.toolName === toolName) result = item.restriction;
    }
    return result;
  } catch {
    return "deny";
  }
}
