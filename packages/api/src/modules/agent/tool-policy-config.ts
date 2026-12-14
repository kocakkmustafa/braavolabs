/**
 * BRA-217: which plan may put which TIER of tool on an agent. Deliberately NOT part of
 * `@ai-company-os/core` `plans.ts` / `PLAN_LIMITS` (Orchestration decision 2026-12-02): the tool tiers are a
 * server-side policy, not a marketing feature list, and changing them must not touch billing data.
 *
 * Tiers (classification: tool-policy.ts `classifyTool`):
 *   open     - no special authority needed (content, analytics, memory, read-style tools)
 *   elevated - money-touching, externally acting, approval-forced, high risk or outbound-gated tools
 *   paid     - tools that make a PAID call to an outside provider with the company's own key
 *              (`paidExternalCall`); a subset of what needs ADMIN, with its own plan switch
 *
 * The role bar for `elevated` and `paid` is `PRIVILEGED_ACTIONS["agent:assign-elevated-tool"]` (lib/rbac.ts).
 * Both the role bar and this table must allow a tool; a tier that is not listed for a plan is refused.
 *
 * `paid` is OFF for every plan until BRA-214(b) (approval grant, budget share and rate limit for those tools)
 * (after v0.2.9). Flipping it is the single line in each plan below. An unknown plan (or MANUAL_REVIEW / FREE /
 * legacy values that normalise to it) gets `open` only: fail-closed.
 *
 * DECISION (Orchestration K2, 2026-12-02): a plan difference here would be a PRICING decision and is not made. Every
 * paid plan (INDIVIDUAL, TEAM) gets the same row: `open` + `elevated`, with elevated assignment gated by the ADMIN
 * role bar only. `paid` stays off everywhere until BRA-214(b). The table stays as data so a later pricing decision
 * is one line per plan; the mechanism does not depend on its content.
 */
export type ToolTier = "open" | "elevated" | "paid";

export type ToolPolicyPlan = "INDIVIDUAL" | "TEAM" | "MANUAL_REVIEW";

export const TOOL_TIERS_BY_PLAN: Readonly<Record<ToolPolicyPlan, Readonly<Record<ToolTier, boolean>>>> = {
  INDIVIDUAL: { open: true, elevated: true, paid: false },
  TEAM: { open: true, elevated: true, paid: false },
  MANUAL_REVIEW: { open: true, elevated: false, paid: false },
};

/**
 * Tools that exist at run time but are not in the static registry when this process starts (the hierarchical
 * runner registers `delegate` lazily on its first use). They are known and `open`.
 */
export const LAZY_REGISTERED_OPEN_TOOLS: readonly string[] = ["delegate"];

/**
 * BRA-217 (e): tools that are ELEVATED by name, whatever their registry meta says. `email_send` and
 * `social_create_post` reach outside the company (a send, or a draft that can become a public post), so only an
 * ADMIN may assign them. Their handler behaviour is not part of this policy.
 */
export const ALWAYS_ELEVATED_TOOLS: readonly string[] = ["email_send", "social_create_post"];

/** A tool name is 1-64 chars of [a-z0-9_]. Anything else is refused as malformed before any lookup. */
export const TOOL_NAME_PATTERN = /^[a-z0-9_]{1,64}$/;

/**
 * Connector (MCP) tools are named `mcp_<connector-slug>_<remote-name>` (marketplace/dynamic-tools.ts) and exist per
 * TENANT, not in the static registry: they are resolved from the tenant's enabled, in-scope connector installs.
 * The remote part follows the MCP tool-name alphabet, so upper case, `-` and `.` are legal there.
 * Length bound = the manifest contracts (connector-sdk manifest.schema.ts): slug up to 62 chars + `_` + remote name
 * up to 80 chars = 143 chars after the `mcp_` prefix (147 in all). makeConnectorToolName does not truncate.
 */
export const CONNECTOR_TOOL_NAME_PATTERN = /^mcp_[A-Za-z0-9_.-]{1,143}$/;

/** A request with more distinct names than this is malformed (the registry holds well under 100 tools). */
export const MAX_TOOLS_PER_AGENT = 200;
