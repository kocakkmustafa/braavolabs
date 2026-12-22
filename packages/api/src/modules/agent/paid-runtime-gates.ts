/**
 * BRA-227 PR-4b (B5) — the run-time gates of the four paid tools, read from the database NOW, before any card is opened and again before an
 * approved call is replayed (a plan that drops after the approval must not let the call run). Every refusal is TEMPORARY: nothing is
 * written, no grant is spent, the same approval can still run once the gate opens. Everything unreadable refuses (fail closed).
 *
 *   plan     the tenant's effective plan must carry the `paid` tier (`TOOL_TIERS_BY_PLAN`, read only; opening it is a founder decision)
 *   sandbox  a subscription that did not come from a real store purchase refuses: an Apple / Google subscription stream whose latest event
 *            is not marked `production` (sandbox, test, other, or unknown/NULL) refuses. Stripe-sourced streams are real payments.
 *   key      the provider key: the company's own active integration (three tools) or the platform's search key (web_research_deep)
 *
 * Applies to tools that carry `meta.paidExternalCall` (the four real ones) and, for plan and sandbox, to priced MCP connector tools
 * (`meta.connector`, ENT-06 e); a request-scoped test tool that only declares an estimate does not.
 */
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { TOOL_TIERS_BY_PLAN, type ToolPolicyPlan } from "./tool-policy-config";
// tool-policy and the integration checker are imported lazily: they pull in the app configuration, and the executor (which imports this
// module) is loaded by many callers and tests that never reach a paid call.

export type PaidRuntimeVerdict = { ok: true } | { ok: false; gate: "plan" | "sandbox" | "key"; error: string };

const refuse = (gate: "plan" | "sandbox" | "key", error: string): PaidRuntimeVerdict => ({ ok: false, gate, error });

/** The platform-key tool: its provider key is the platform's search key, not the company's integration. */
const PLATFORM_KEY_TOOLS: ReadonlySet<string> = new Set(["web_research_deep"]);

export async function checkPaidRuntimeGates(toolName: string, scope: { tenantId: string; companyId: string },
  opts: { ownCredential?: boolean } = {}): Promise<PaidRuntimeVerdict> {
  // (a) plan tier. An unknown / unreadable plan resolves to MANUAL_REVIEW (paid closed) or to a name the table does not know: both refuse.
  try {
    const { resolveToolPlan } = await import("./tool-policy");
    const plan = await resolveToolPlan(scope.tenantId);
    const tiers = (TOOL_TIERS_BY_PLAN as Readonly<Record<string, Readonly<Record<string, boolean>> | undefined>>)[plan as ToolPolicyPlan];
    if (tiers?.paid !== true) return refuse("plan", `Tool "${toolName}": the paid tool tier is not part of this plan; the action was not run`);
  } catch (err) {
    logger.warn({ toolName, err: err instanceof Error ? err.name : "unknown" }, "paid tool: plan unreadable — refusing");
    return refuse("plan", `Tool "${toolName}": the plan could not be checked right now; the action was not run`);
  }

  // (b) sandbox / test purchases. Latest event per Apple / Google stream; anything but "production" (including unknown) refuses.
  try {
    const rows = await prisma.entitlementEvent.findMany({
      where: { tenantId: scope.tenantId, source: { in: ["apple", "google"] } },
      select: { streamId: true, sourceTimestamp: true, storeEnvironment: true },
      orderBy: { sourceTimestamp: "asc" },
    });
    const latest = new Map<string, string | null>();
    for (const r of rows) latest.set(r.streamId, r.storeEnvironment ?? null);
    for (const env of latest.values()) {
      if (env !== "production") return refuse("sandbox", `Tool "${toolName}": a trial (sandbox) or unverified store subscription cannot run paid tools; the action was not run`);
    }
  } catch (err) {
    logger.warn({ toolName, err: err instanceof Error ? err.name : "unknown" }, "paid tool: subscription source unreadable — refusing");
    return refuse("sandbox", `Tool "${toolName}": the subscription source could not be checked right now; the action was not run`);
  }

  // (c) the provider key. A connector brings the install's own credential: the connector checks it before anything is sent.
  if (opts.ownCredential) return { ok: true };
  try {
    if (PLATFORM_KEY_TOOLS.has(toolName)) {
      const { assertSearchProviderConfigured } = await import("../research/research.service");
      assertSearchProviderConfigured();
    } else {
      const { TOOL_PROVIDER_MAP, getActiveIntegration } = await import("../integration/checker");
      const provider = TOOL_PROVIDER_MAP[toolName];
      if (!provider) return refuse("key", `Tool "${toolName}": its provider is not known; the action was not run`);
      const creds = await getActiveIntegration(scope.companyId, provider);
      if (!creds) return refuse("key", `Tool "${toolName}": no ${provider} integration is connected for this company; the action was not run`);
    }
  } catch (err) {
    logger.warn({ toolName, err: err instanceof Error ? err.name : "unknown" }, "paid tool: provider key unavailable — refusing");
    return refuse("key", `Tool "${toolName}": the provider key is not available right now; the action was not run`);
  }
  return { ok: true };
}
