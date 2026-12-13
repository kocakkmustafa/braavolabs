/**
 * BRA-217: the ONE validator every path that writes an agent's `tools` list goes through.
 *
 * Before this, the agent write routes asked only for a login (no `requirePermission`), the `tools` field was a
 * bare `z.array(z.string())` that was never checked against the registry, and rollback / template install wrote
 * the stored list back unchecked. A MEMBER could therefore attach a paid or externally acting tool to an agent
 * and run it. What this module decides:
 *
 *   1. SHAPE      a name is 1-64 chars of [a-z0-9_]; anything else is refused (400), never silently dropped.
 *   2. REGISTRY   the name must be a registered tool (exact match; no prototype keys); unknown = 400.
 *   3. ROLE       an `elevated` or `paid` tool needs `roleCan(role, "agent:assign-elevated-tool")` (lib/rbac.ts,
 *                 ADMIN today); 403 with a generic message (the tool name is logged, not returned).
 *   4. PLAN       the tenant's effective plan must allow the tier (tool-policy-config.ts); 403.
 *
 * Only the DELTA is checked: a name that is already on the agent (`previous`) is accepted as is, so a MEMBER
 * renaming an agent that already carries an elevated tool is not blocked and nothing already stored is
 * rewritten. Paths that restore OLD state (rollback) or copy foreign state (template install / publish) pass
 * `previous = []`: every stored name counts as newly added there. That is the side-door rule; it has named
 * negative tests and a mutation check.
 *
 * Classification is derived from the tool's own `meta` (registry.ts) and the outbound gate table, so a new
 * tool lands in the right tier by itself. Tools without meta are `open` (many existing content tools have none
 * and run unchanged); the test suite pins that every registered tool classifies and matches the name pattern.
 *
 * This module does NOT change the run-time executor, existing agents' stored tools, or the UI.
 */
import type { Prisma } from "@prisma/client";
import { AppError } from "../../middleware/error";
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { roleCan, type AppRole } from "../../lib/rbac";
import { OUTBOUND_TOOL_GATES, isDeployMergeTool } from "../../lib/outbound-gates";
import { getEffectivePlan } from "../billing/entitlement-ledger.service";
import { getToolMeta, getToolNames, isMoneyTouching, type ToolMeta } from "./registry";
import {
  CONNECTOR_TOOL_NAME_PATTERN,
  ALWAYS_ELEVATED_TOOLS,
  LAZY_REGISTERED_OPEN_TOOLS,
  MAX_TOOLS_PER_AGENT,
  TOOL_NAME_PATTERN,
  TOOL_TIERS_BY_PLAN,
  type ToolPolicyPlan,
  type ToolTier,
} from "./tool-policy-config";

export type { ToolTier } from "./tool-policy-config";

export type ToolRejectReason = "shape" | "unknown" | "role" | "plan";

export interface ToolRejection {
  name: string;
  reason: ToolRejectReason;
}

export interface ToolPolicyResult {
  ok: boolean;
  /** Distinct accepted names, in request order. */
  accepted: string[];
  rejected: ToolRejection[];
}

export interface ToolPolicyContext {
  /** The acting user's role (JWT / DB role). Unknown values have no privileges. */
  role: string;
  /** The tenant's EFFECTIVE plan, already normalised (see resolveToolPlan). Unknown values are `open` only. */
  plan: string;
  /** Names already stored on the agent. Empty for a create, a rollback and a template install / publish. */
  previous?: readonly string[];
  /**
   * This tenant's enabled connector tools (name -> derived meta), see `loadConnectorToolMeta`. Absent = the tenant
   * has none: any `mcp_` name is then unknown (400), never accepted on faith.
   */
  connectorTools?: ReadonlyMap<string, ToolMeta | undefined>;
}

const KNOWN_PLANS = new Set<string>(Object.keys(TOOL_TIERS_BY_PLAN));

export function registeredNames(): Set<string> {
  const names = new Set<string>(getToolNames());
  for (const lazy of LAZY_REGISTERED_OPEN_TOOLS) names.add(lazy);
  return names;
}

/**
 * Tier of a registered tool, or null when the name is not a known tool. Pure: reads the registry only.
 *   paid     meta.paidExternalCall
 *   elevated money-touching (moneyTouching ?? requiresApproval), external control, approval-forced, riskLevel
 *            "high", an outbound-gated contact tool, or a deploy / merge style tool
 *   open     everything else, including tools without meta
 */
export function classifyTool(name: string, connectorTools?: ReadonlyMap<string, ToolMeta | undefined>): ToolTier | null {
  if (typeof name !== "string") return null;
  const isStatic = registeredNames().has(name);
  const isConnector = !isStatic && connectorTools?.has(name) === true;
  if (!isStatic && !isConnector) return null;
  const meta = isConnector ? connectorTools!.get(name) : getToolMeta(name);
  if (meta?.paidExternalCall) return "paid";
  if (!isConnector && ALWAYS_ELEVATED_TOOLS.includes(name)) return "elevated";
  if (meta) {
    if (isMoneyTouching(meta) || meta.externalControl || meta.alwaysRequiresApproval || meta.riskLevel === "high") {
      return "elevated";
    }
  }
  // A remote tool without a derived meta is unknown territory: elevated, not open.
  if (isConnector) return meta ? "open" : "elevated";
  if (Object.prototype.hasOwnProperty.call(OUTBOUND_TOOL_GATES, name) || isDeployMergeTool(name)) return "elevated";
  return "open";
}

/** Does `plan` allow `tier`? Unknown plan = open tools only. */
export function planAllowsTier(plan: string, tier: ToolTier): boolean {
  const key = typeof plan === "string" && KNOWN_PLANS.has(plan) ? (plan as ToolPolicyPlan) : "MANUAL_REVIEW";
  return TOOL_TIERS_BY_PLAN[key][tier] === true;
}

/** May `role` put an elevated / paid tool on an agent? The bar lives in lib/rbac.ts only. */
export function roleMayAssignElevated(role: string): boolean {
  return roleCan(role as AppRole, "agent:assign-elevated-tool");
}

/** Pure evaluation of a requested tool list. Never throws; never touches the database. */
export function evaluateAgentTools(requested: unknown, ctx: ToolPolicyContext): ToolPolicyResult {
  const accepted: string[] = [];
  const rejected: ToolRejection[] = [];
  if (!Array.isArray(requested)) {
    return { ok: false, accepted, rejected: [{ name: "<list>", reason: "shape" }] };
  }
  if (requested.length > MAX_TOOLS_PER_AGENT) {
    return { ok: false, accepted, rejected: [{ name: "<list>", reason: "shape" }] };
  }
  const previous = new Set<string>((ctx.previous ?? []).filter((n): n is string => typeof n === "string"));
  const registered = registeredNames();
  const connectors = ctx.connectorTools;
  const wellFormed = (n: string) => TOOL_NAME_PATTERN.test(n) || CONNECTOR_TOOL_NAME_PATTERN.test(n);
  const seen = new Set<string>();
  for (const item of requested) {
    if (typeof item !== "string" || !wellFormed(item)) {
      // A name the agent already carries stays as it is (legacy values are not rewritten by an unrelated edit);
      // a malformed NEW name is refused. Only strings can be "already carried".
      if (typeof item === "string" && previous.has(item)) {
        if (!seen.has(item)) { seen.add(item); accepted.push(item); }
        continue;
      }
      rejected.push({ name: typeof item === "string" ? item.slice(0, 64) : "<non-string>", reason: "shape" });
      continue;
    }
    if (seen.has(item)) continue;
    seen.add(item);
    if (previous.has(item)) { accepted.push(item); continue; }
    if (!registered.has(item) && connectors?.has(item) !== true) { rejected.push({ name: item, reason: "unknown" }); continue; }
    const tier = classifyTool(item, connectors);
    if (tier === null) { rejected.push({ name: item, reason: "unknown" }); continue; }
    if (tier !== "open" && !roleMayAssignElevated(ctx.role)) { rejected.push({ name: item, reason: "role" }); continue; }
    if (!planAllowsTier(ctx.plan, tier)) { rejected.push({ name: item, reason: "plan" }); continue; }
    accepted.push(item);
  }
  return { ok: rejected.length === 0, accepted, rejected };
}

/** Does any NEW name need the role / plan check? (Skips the plan lookup for lists of open tools.) */
function needsEntitlement(
  requested: unknown,
  previous: readonly string[] | undefined,
  connectors?: ReadonlyMap<string, ToolMeta | undefined>,
): boolean {
  if (!Array.isArray(requested)) return false;
  const prev = new Set(previous ?? []);
  return requested.some((n) => {
    if (typeof n !== "string" || prev.has(n)) return false;
    const tier = classifyTool(n, connectors);
    return tier !== null && tier !== "open";
  });
}

/** The slice of a Prisma (transaction) client the plan lookup needs. */
export type PlanLookupClient = Pick<Prisma.TransactionClient, "tenant" | "entitlementEvent">;

/**
 * The tenant's effective plan for tool tiers. Fail-closed: if the plan cannot be read the answer is
 * MANUAL_REVIEW (open tools only), never a permissive default.
 */
export async function resolveToolPlan(tenantId: string, db?: PlanLookupClient): Promise<string> {
  try {
    // BRA-217: inside a transaction the caller passes its client so no second connection is taken from the pool.
    const client = db ?? prisma;
    const tenant = await client.tenant.findUnique({ where: { id: tenantId }, select: { plan: true } });
    return await getEffectivePlan(tenantId, tenant?.plan, db ? { client: db } : {});
  } catch (err) {
    logger.warn({ tenantId, err: err instanceof Error ? err.name : "unknown" }, "tool policy: plan unreadable, treating as MANUAL_REVIEW");
    return "MANUAL_REVIEW";
  }
}

/**
 * The tenant's enabled, in-scope connector tools with their DERIVED risk meta (the same list the executor splices
 * into a run). Looked up only when a NEW well-formed `mcp_` name is requested; if the lookup fails the map stays
 * absent, so such names are refused as unknown (fail-closed). The import is lazy: most calls never need it.
 */
export async function loadConnectorToolMeta(
  tenantId: string,
  requested: unknown,
  previous: readonly string[] | undefined,
): Promise<Map<string, ToolMeta | undefined> | undefined> {
  if (!Array.isArray(requested)) return undefined;
  const prev = new Set(previous ?? []);
  const wanted = requested.filter((n): n is string =>
    typeof n === "string" && !prev.has(n) && CONNECTOR_TOOL_NAME_PATTERN.test(n) && !registeredNames().has(n));
  if (wanted.length === 0) return undefined;
  try {
    const { listConnectorToolsForTenant } = await import("../marketplace/dynamic-tools");
    const tools = await listConnectorToolsForTenant(tenantId);
    return new Map(tools.map((t) => [t.name, t.meta ?? undefined] as [string, ToolMeta | undefined]));
  } catch (err) {
    logger.warn({ tenantId, err: err instanceof Error ? err.name : "unknown" }, "tool policy: connector tools unreadable, treating mcp_ names as unknown");
    return undefined;
  }
}

function toError(result: ToolPolicyResult, meta: { tenantId: string; role: string; where: string }): AppError {
  // Names go to the log, not to the response (status and code still tell the reason apart: accepted).
  logger.warn(
    { tenantId: meta.tenantId, role: meta.role, where: meta.where, rejected: result.rejected.slice(0, 20) },
    "agent tool list refused",
  );
  if (result.rejected.some((r) => r.reason === "shape" || r.reason === "unknown")) {
    return new AppError(400, "Invalid tool list: unknown or malformed tool name", undefined, "AGENT_TOOLS_INVALID");
  }
  if (result.rejected.some((r) => r.reason === "role")) {
    return new AppError(
      403,
      meta.where === "agent.rollback"
        ? "This version includes tools only an admin can assign; ask an admin to restore it"
        : "Insufficient permissions",
      undefined,
      "AGENT_TOOLS_ROLE",
    );
  }
  return new AppError(
    403,
    meta.where === "agent.rollback"
      ? "This version includes tools your plan does not include, so it cannot be restored"
      : "Your plan does not include one or more of the selected tools",
    undefined,
    "AGENT_TOOLS_PLAN",
  );
}

export interface GuardAgentToolsInput {
  tenantId: string;
  role: string;
  requested: unknown;
  /** Names already on the agent; `[]` (the default) for create, rollback, template install and publish. */
  previous?: readonly string[];
  /** Call-site label for the log, e.g. "company.agent.create". */
  where: string;
  /** Transaction client of the caller; the plan lookup uses it instead of the global client. */
  db?: PlanLookupClient;
}

/**
 * Validate a CLIENT-supplied (or stored, for restore / copy paths) tool list. Returns the distinct accepted
 * names to persist; throws AppError 400 (unknown / malformed) or 403 (role / plan). Nothing is written here:
 * call it BEFORE any database write of the agent, version or audit row.
 */
export async function guardAgentTools(input: GuardAgentToolsInput): Promise<string[]> {
  const connectorTools = await loadConnectorToolMeta(input.tenantId, input.requested, input.previous);
  const plan = needsEntitlement(input.requested, input.previous, connectorTools) ? await resolveToolPlan(input.tenantId, input.db) : "MANUAL_REVIEW";
  const result = evaluateAgentTools(input.requested, { role: input.role, plan, previous: input.previous, connectorTools });
  if (!result.ok) throw toError(result, { tenantId: input.tenantId, role: input.role, where: input.where });
  return result.accepted;
}

/**
 * For a tool list RESTORED from stored state (agent version rollback; BRA-271): the user typed no name, and a tool that was
 * valid when the version was saved can have been unregistered since. Unknown / malformed names are DROPPED and reported
 * (the NL-edit way) so the rest of the restore still happens; a role / plan refusal stays an error (403) — the policy never
 * relaxes, and a dropped name never hides one. Nothing is written here; the caller must surface `dropped` to the user.
 */
export async function guardRestoredAgentTools(input: GuardAgentToolsInput): Promise<{ accepted: string[]; dropped: string[] }> {
  const connectorTools = await loadConnectorToolMeta(input.tenantId, input.requested, input.previous);
  const plan = needsEntitlement(input.requested, input.previous, connectorTools) ? await resolveToolPlan(input.tenantId, input.db) : "MANUAL_REVIEW";
  const result = evaluateAgentTools(input.requested, { role: input.role, plan, previous: input.previous, connectorTools });
  // A whole-list problem (not an array / too many names, reported as "<list>") is not a retired tool: it stays a 400.
  const droppable = (r: ToolRejection) => (r.reason === "shape" || r.reason === "unknown") && r.name !== "<list>";
  const dropped = [...new Set(result.rejected.filter(droppable).map((r) => r.name))];
  const refused = result.rejected.filter((r) => !droppable(r));
  if (refused.length > 0) throw toError({ ...result, ok: false, rejected: refused }, { tenantId: input.tenantId, role: input.role, where: input.where });
  if (dropped.length > 0) {
    logger.warn({ tenantId: input.tenantId, where: input.where, dropped: dropped.slice(0, 20) }, "restored agent tools: unregistered names dropped");
  }
  return { accepted: result.accepted, dropped };
}

/**
 * For tool lists a MODEL chose (composer, company builder): the user did not type these names, so a name the
 * actor may not assign is dropped and reported rather than failing the whole request. Same rules as
 * guardAgentTools; the caller must surface `dropped` to the user.
 */
export async function filterAgentTools(input: Omit<GuardAgentToolsInput, "where"> & { where: string }): Promise<{ accepted: string[]; dropped: string[] }> {
  const connectorTools = await loadConnectorToolMeta(input.tenantId, input.requested, input.previous);
  const plan = needsEntitlement(input.requested, input.previous, connectorTools) ? await resolveToolPlan(input.tenantId, input.db) : "MANUAL_REVIEW";
  const result = evaluateAgentTools(input.requested, { role: input.role, plan, previous: input.previous, connectorTools });
  if (result.rejected.length > 0) {
    logger.warn({ tenantId: input.tenantId, role: input.role, where: input.where, rejected: result.rejected.slice(0, 20) }, "model-chosen agent tools filtered");
  }
  return { accepted: result.accepted, dropped: result.rejected.map((r) => r.name) };
}

/**
 * For SYSTEM-defined tool lists (starter packs, onboarding): no role check (the platform wrote them), but every
 * name must be a registered tool. A miss is a configuration bug, so it is a 500, not a client error.
 */
export function assertSystemToolsRegistered(tools: readonly string[], where: string): string[] {
  const registered = registeredNames();
  const bad = tools.filter((t) => typeof t !== "string" || !registered.has(t));
  if (bad.length > 0) {
    logger.error({ where, bad: bad.slice(0, 20) }, "system tool list names an unregistered tool");
    throw new AppError(500, "Internal error");
  }
  return [...new Set(tools)];
}

/**
 * BRA-217 (a): run-time re-validation of the tools STORED on an agent. The write paths validate at write time, but a
 * tool attached before the policy existed (or under a role / plan that has since changed) would otherwise still run.
 * Call this on the agent's stored list BEFORE it is handed to the executor, with the role of whoever STARTS the run
 * (not whoever last edited the agent) and the tenant's effective plan.
 *
 *   - every name is checked as newly added (`previous = []`): role bar, plan tier, registry
 *   - `paid` tools always drop here (they run only through the paid-call approval path, never from a stored list)
 *   - unknown / malformed names drop; an unreadable plan resolves to MANUAL_REVIEW (open tools only)
 *   - `connectorTools` (the tenant's enabled connector tools) lets `mcp_` names through; without it they drop
 * Nothing is written; the caller should log / surface `dropped`.
 */
export async function filterRunnableAgentTools(input: {
  tenantId: string;
  /** Role of the user who started the run. */
  role: string;
  stored: unknown;
  connectorTools?: ReadonlyMap<string, ToolMeta | undefined>;
  db?: PlanLookupClient;
}): Promise<{ runnable: string[]; dropped: string[] }> {
  if (!Array.isArray(input.stored)) return { runnable: [], dropped: [] };
  const names = input.stored.filter((n): n is string => typeof n === "string");
  const plan = needsEntitlement(names, [], input.connectorTools) ? await resolveToolPlan(input.tenantId, input.db) : "MANUAL_REVIEW";
  const runnable: string[] = [];
  const dropped: string[] = [];
  for (const name of new Set(names)) {
    const one = evaluateAgentTools([name], { role: input.role, plan, previous: [], connectorTools: input.connectorTools });
    if (one.ok && classifyTool(name, input.connectorTools) !== "paid") runnable.push(name);
    else dropped.push(name);
  }
  // Non-string entries are dropped as well (they could never run).
  const nonString = input.stored.length - names.length;
  if (dropped.length > 0 || nonString > 0) {
    logger.warn({ tenantId: input.tenantId, role: input.role, dropped: dropped.slice(0, 20), nonString }, "stored agent tools filtered at run time");
  }
  return { runnable, dropped };
}
