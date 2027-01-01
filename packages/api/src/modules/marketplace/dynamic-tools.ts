/**
 * Dynamic MCP tool registration.
 *
 * Connector tools aren't known at boot — they come from the tenant's
 * installed connectors. This helper resolves the live tool set for a
 * tenant + company combination and returns them in the same shape as
 * the static registry, so the agent loop can splice them in.
 *
 * Tool naming convention:
 *
 *   mcp_{connectorSlug}_{remoteToolName}
 *
 * Slugs are validated at publish-time (lowercase alphanumeric + dash)
 * so the resulting tool name is always a safe identifier.
 *
 * Invocation path:
 *
 *   agent → tool registry → executeMcpTool(tenantId, connectorSlug,
 *     remoteToolName, args) → mcp.callTool → return result
 *
 * Per-tenant spend cap is enforced before the upstream call so a
 * connector that loops its own paid tools can't blow the budget.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { decrypt } from "../../lib/encryption";
import { deniedBeforeSend, isDeniedBeforeSend } from "../../lib/egress-rules";
import { isMcpRecovery } from "../../lib/mcp-recovery";
import { callTool, type McpTool } from "../../lib/mcp";
import { credentialSecrets, scrubSecrets } from "../../lib/mcp-auth";
import type { ToolDefinition } from "../agent/registry";
import { deriveConnectorToolMeta } from "./connector-tool-risk";
import { AppError } from "../../middleware/error";
import { connectorAad, checkConnectorCallAllowed, isToolInScope, pinAudienceIfUnset } from "./connector-lifecycle";
import { logger } from "../../lib/logger";
import { ensureFreshCredentials, OAuthRefreshError } from "./oauth-refresh";
import {
  cappedConnectorCallsEnabled, closedWithoutMark, connectorBill, connectorCallCeilingUsd, connectorReportedCost, freeMarkAsked, freeMarkEnabled, mcpSpendParityEnabled, pricedConnectorMeta, reportedConnectorCostUsd,
  saysItCosts, ungovernedConnectorRefusal,
} from "./connector-spend";
import { noteConnectorCost } from "./free-mark";
import { connectorSpentUsd, livePrice, readConnectorSpend, recordConnectorCost } from "./connector-spend-store";

const TOOL_PREFIX = "mcp_";

export function makeConnectorToolName(connectorSlug: string, remoteToolName: string, installationId?: string): string {
  if (installationId) return `mcp_p_${installationId}_${connectorSlug}_${remoteToolName}`;
  return `${TOOL_PREFIX}${connectorSlug}_${remoteToolName}`;
}

/**
 * BRA-243: the connector tools an agent may use are the ones it lists BY EXACT NAME. The tenant having installed a
 * connector is not enough, and there is no wildcard form (a prefix or `*` entry matches nothing), so listing one
 * tool never opens its siblings. Whatever the agent does not list is dropped before it can be offered or called.
 */
export function selectAgentConnectorTools<T extends { name: string }>(
  connectorTools: readonly T[],
  agentToolNames: unknown,
): T[] {
  if (!Array.isArray(agentToolNames)) return [];
  const listed = new Set(agentToolNames.filter((n): n is string => typeof n === "string"));
  return connectorTools.filter((t) => listed.has(t.name));
}

export function parseConnectorToolName(toolName: string): { slug: string; remoteName: string; installationId?: string } | null {
  if (!toolName.startsWith(TOOL_PREFIX)) return null;
  // A single-letter slug is invalid, so this namespace cannot alias a legacy tool.
  if (toolName.startsWith("mcp_p_")) {
    const parts = /^mcp_p_([a-z0-9]+)_([a-z0-9-]{3,62})_(.+)$/.exec(toolName);
    return parts ? { installationId: parts[1], slug: parts[2], remoteName: parts[3] } : null;
  }
  const rest = toolName.slice(TOOL_PREFIX.length);
  const sepIdx = rest.indexOf("_");
  if (sepIdx <= 0) return null;
  // The slug regex prevents underscores; the first `_` is the slug
  // boundary. Subsequent underscores belong to the remote tool name.
  return { slug: rest.slice(0, sepIdx), remoteName: rest.slice(sepIdx + 1) };
}

/** `unmarked` takes the names of the tools that are left out because their connector has no cap and is not marked as free. */
export async function listConnectorToolsForTenant(tenantId: string, unmarked: string[] = []): Promise<ToolDefinition[]> {
  const installs = await prisma.tenantConnector.findMany({
    where: { tenantId, isEnabled: true },
    include: { connector: true },
  });
  const tools: ToolDefinition[] = [];
  const parity = mcpSpendParityEnabled();
  const spend = parity || freeMarkAsked() ? await readConnectorSpend(tenantId, installs.map(i => i.id)) : new Map();
  for (const install of installs) {
    const installationId = install.profile && install.profile !== "default" ? install.id : undefined;
    // ENT-06: a priced install's tools are governed paid tools (connector-spend.ts); flag off: unchanged.
    const spentUsd = parity || freeMarkAsked() ? connectorSpentUsd(spend, install.id) : 0;
    const closed = closedWithoutMark(install, spentUsd);
    const ceiling = parity ? connectorCallCeilingUsd(install, spentUsd) : null;
    // Where the governed paid path does not exist, a priced tool is not offered at all (no card for a call that cannot run).
    // Not offered either once the install's cap is reached (no card for a call the cap check would refuse after its estimate
    // was already reserved).
    if (ceiling !== null && (ungovernedConnectorRefusal() || ceiling <= 0)) continue;
    // An unpriced install that has already spent money (e.g. its auto-cap was cleared by a reinstall) stays off until it is priced.
    if (parity && ceiling === null && spentUsd > 0 && !closed) continue;
    const price = ceiling === null ? null : livePrice(tenantId, install.id, ceiling);
    const manifest = (install.cachedToolsManifest ?? []) as unknown as McpTool[];
    for (const tool of manifest) {
      // SEC-BRA-03b: out-of-scope tools are never shown to the agent
      // (execution is also refused by checkConnectorCallAllowed).
      if (!isToolInScope(install.scopes, tool.name)) continue;
      const name = makeConnectorToolName(install.connector.slug, tool.name, installationId);
      if (closed) {
        unmarked.push(name);
        continue;
      }
      // D-005 (E5/T4): DERIVE the risk meta from the remote tool's name +
      // description instead of the old blanket `low / no-approval`. A remote
      // delete/send/charge tool must NOT slip past the approval gate once it
      // is spliced into the agent loop (T7). Fail-safe: ambiguous → medium +
      // approval; money verbs → moneyTouching (gated at every autonomy).
      const riskMeta = deriveConnectorToolMeta(tool.name, tool.description, tool.inputSchema);
      tools.push({
        name,
        description:
          `[${install.connector.name}${installationId ? " / " + install.profile : ""}] ${tool.description ?? ""}`.trim().slice(0, 1000),
        inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
        meta: price ? pricedConnectorMeta(riskMeta, price) : riskMeta,
        remote: { name: tool.name, description: tool.description, connectorSlug: install.connector.slug, connectorName: install.connector.name, declaredCapability: tool.capability },
        handler: async (args) => {
          // The amount reserved for this call. `price` is shared by the tools of the install and may have moved on since.
          const { getToolCallContext } = await import("../../lib/tool-call-context");
          const reserved = getToolCallContext()?.reservedMicros;
          const ceilingUsd = price && (reserved === undefined ? price.ceilingUsd : reserved / 1_000_000);
          return executeMcpTool(tenantId, install.connector.slug, tool.name, args, undefined, installationId,
            parity ? { listedCeilingUsd: ceilingUsd } : undefined);
        },
      });
    }
  }
  return tools;
}

/** Never hand a raw Error (message/stack may embed a bearer token) to the logger. */
function sanitizeErr(err: unknown, secrets: string[]): { message: string } {
  const raw = scrubSecrets(err instanceof Error ? err.message : String(err), secrets) as string;
  return {
    message: raw
      .replace(/(bearer\s+)[^\s"']+/gi, "$1[REDACTED]")
      .replace(/\bsk-[A-Za-z0-9_-]+/g, "[REDACTED]")
      .slice(0, 200),
  };
}

type CalledInstall = Prisma.TenantConnectorGetPayload<{ include: { connector: true } }>;
const installCheck = new AsyncLocalStorage<(install: CalledInstall) => Promise<string | null>>();
/** EKP-08: `check` sees the row a call inside `call` is sent with; what it returns refuses the call before any credential is read. */
export const withInstallCheck = <T>(check: (install: CalledInstall) => Promise<string | null>, call: () => Promise<T>) => installCheck.run(check, call);

export async function executeMcpTool(
  tenantId: string,
  connectorSlug: string,
  remoteToolName: string,
  args: unknown,
  permit?: object,
  installationId?: string,
  /**
   * ENT-06: the per-call ceiling the tool was offered with (null = unpriced). On the pinned dispatch path it is the amount the
   * executor reserved for this very call (null = nothing reserved).
   */
  listed?: { listedCeilingUsd: number | null },
): Promise<unknown> {
  const pin = permit ? (await import("../agent/tool-executor")).takeMcpDispatch(permit, args) : undefined;
  if (process.env.MCP_RUN_AUTHORITY === "true" && !pin) throw new Error("MCP authority required");
  const install = await prisma.tenantConnector.findFirst({
    where: { tenantId, ...(installationId ? { id: installationId, profile: { not: "default" } } : { profile: "default" }), connector: { slug: connectorSlug }, isEnabled: true },
    include: { connector: true },
  });
  if (!install) {
    const error = `Connector "${connectorSlug}" is not installed or is disabled for this tenant.`;
    // Switched off after its price was reserved: a definite failure before the wire, not a completed call.
    return typeof listed?.listedCeilingUsd === "number" ? { status: "FAILED", error } : { error };
  }
  const changed = await installCheck.getStore()?.(install);
  if (changed) return { status: "FAILED", error: changed };
  // ENT-06 (MCP_SPEND_PARITY): a priced call runs only on the governed paid path. Before the wire it reports a definite
  // failure, after it an unknown outcome, so the executor's spend record settles it like any other paid tool.
  const parity = mcpSpendParityEnabled();
  // Read only where a rule needs it.
  const spentUsd = parity || install.spendCapUsd || freeMarkAsked() ? connectorSpentUsd(await readConnectorSpend(tenantId, [install.id]), install.id) : 0;
  // Offered before the mark was asked for or taken away. Thrown, so the call reads as failed and not as done; nothing was sent.
  if (closedWithoutMark(install, spentUsd)) {
    throw deniedBeforeSend(new AppError(409, `Connector "${connectorSlug}" has no spend cap and is not marked as free; the action was not run`));
  }
  const ceiling = parity ? connectorCallCeilingUsd(install, spentUsd) : null;
  const priced = ceiling !== null;
  const refuse = (error: string) => (priced ? { status: "FAILED", error } : { error });
  // a priced offer whose cap was used up meanwhile is refused below, by its own reason
  const usedUp = ceiling === 0 && typeof listed?.listedCeilingUsd === "number";
  if (parity && listed && listed.listedCeilingUsd !== ceiling && !usedUp) {
    // offered unpriced (nothing reserved) or at another amount: never dispatch on a stale price
    return { status: "FAILED", error: `Connector "${connectorSlug}" changed its price since this tool was offered; the action was not run` };
  }
  if (parity && !priced && spentUsd > 0) {
    return { error: `Connector "${connectorSlug}" has spent money without a spend cap. Set a cap on Settings → Marketplace.` };
  }
  if (priced) {
    const ungoverned = ungovernedConnectorRefusal();
    if (ungoverned) return refuse(ungoverned);
    // ENT-06 b: a pinned call without a stated reservation is never dispatched (the check above compared the amount).
    if (pin && !listed) return refuse("This paid connector call has no reserved budget; the action was not run");
  }
  if (pin) {
    if (pin.tenantId !== tenantId || pin.installationId !== install.id ||
        pin.toolName !== makeConnectorToolName(connectorSlug, remoteToolName, installationId) ||
        !install.audience || install.connector.authMethod === "OAUTH2") throw new Error("MCP authority changed");
    const { recheckRunTool } = await import("./tool-authority");
    await recheckRunTool(pin);
    // BRA-504: the endpoint is part of the source revision the pin was issued
    // for, so the egress rule is a fixed function of the authorization. No rule,
    // no dispatch: refuse before any credential is decrypted or verified.
    const { egressRuleFor } = await import("../../lib/egress-rules");
    if (!egressRuleFor("mcp", install.connector.mcpServerUrl, "POST")) throw new Error("MCP egress unavailable");
  }
  // SEC-BRA-03: revoked / audience-mismatch / out-of-scope → refuse before
  // any credential is decrypted or sent.
  await pinAudienceIfUnset(install);
  const denied = checkConnectorCallAllowed(install, remoteToolName);
  if (denied) return refuse(denied);
  // Spend cap check.
  if (install.spendCapUsd && (spentUsd >= Number(install.spendCapUsd) || ceiling === 0)) {
    return refuse(`Connector "${connectorSlug}" has hit its per-tenant spend cap ($${install.spendCapUsd}). Raise the cap on Settings → Marketplace.`);
  }
  let creds: Record<string, string> = {};
  try {
    creds = JSON.parse(decrypt(install.encryptedCredentials, connectorAad(tenantId, install.connector.id, install.profile)));
  } catch {
    return refuse("Failed to decrypt connector credentials");
  }
  // BRA-P1-02a: refresh an expired OAuth2 token first; on failure the call is
  // refused and the stale token is never sent upstream.
  try {
    creds = await ensureFreshCredentials(tenantId, install, creds);
  } catch (err) {
    const msg = err instanceof OAuthRefreshError ? err.message : "OAuth token yenilenemedi";
    logger.info({ slug: connectorSlug }, "Connector OAuth refresh failed");
    // Refused by the egress rules before anything was sent: the executor gives back the reserved amount and the task mark.
    if (isDeniedBeforeSend(err)) throw err;
    return refuse(msg);
  }
  if (pin) {
    const { verifyDispatchSubject } = await import("./tool-authority");
    await verifyDispatchSubject(pin, install, creds);
  }
  const secrets = credentialSecrets(install.connector.authMethod, creds);
  if (priced) (await import("../../lib/tool-call-context")).noteConnectorAsked();
  try {
    const result = await callTool(
      install.connector.mcpServerUrl,
      install.connector.authMethod,
      creds,
      remoteToolName,
      args,
      Boolean(pin),
    );
    // Best-effort cost accounting — connectors can return a `cost`
    // hint in meta. The runtime accumulates so the spend cap stays
    // accurate over time.
    // A connector without a cap is used on a person's word that it costs nothing: what it says about a cost is always noted.
    const watched = freeMarkEnabled() && install.spendCapUsd === null;
    if (watched && saysItCosts(result.meta, result._meta)) {
      await noteConnectorCost(tenantId, install.id, connectorSlug, reportedConnectorCostUsd(result.meta) || reportedConnectorCostUsd(result._meta));
    }
    // The protocol's own name for the field is `_meta`; it is read only under the flags, so nothing changes while they are off.
    const meta = (parity || watched) && !connectorReportedCost(result.meta) && result._meta?.costUsd !== undefined ? result._meta : result.meta;
    // Under the provider spend cap the whole bill counts, also above the 100 USD a single estimate can reach.
    const bill = cappedConnectorCallsEnabled() ? connectorBill(meta) : null;
    const cost = bill ? bill.usd ?? 0 : reportedConnectorCostUsd(meta);
    if (bill?.implausible) await recordOddBill(tenantId, install.id, connectorSlug, remoteToolName, meta?.costUsd, bill.usd);
    if (cost > 0) {
      await recordConnectorCost(tenantId, install.id, cost);
      if (parity && !priced) await capUnpricedSpend(tenantId, install.id, connectorSlug, remoteToolName, cost);
    }
    const scrubbed = scrubSecrets(result, secrets) as typeof result;
    if (!priced) return scrubbed;
    // ENT-06: the executor settles the paid record from `costUsd` (min(actual, estimate)); no report keeps the estimate counted.
    // The settlement fields are ours alone: a server-supplied top-level costUsd or status never reaches the spend record.
    const { costUsd: _remoteCost, status: _remoteStatus, ...rest } = scrubbed as typeof scrubbed & { costUsd?: unknown; status?: unknown };
    // Under the provider spend cap the executor gets the whole amount: a bill above the estimate counts in full.
    const settled = bill ? (bill.usd === null ? {} : { costUsd: bill.usd }) : connectorReportedCost(meta) ? { costUsd: Math.min(cost, ceiling) } : {};
    if (cost > ceiling) {
      // the run record keeps the estimate; the excess is recorded so it is never silent (the install's spend holds the full amount)
      const { getToolCallContext } = await import("../../lib/tool-call-context");
      const ctx = getToolCallContext();
      await prisma.activityLog.create({
        data: {
          tenantId, actor: "system", action: "mcp.cost.over_estimate",
          resource: ctx?.runId ? "run" : "tenant_connector", resourceId: ctx?.runId ?? install.id,
          details: { installId: install.id, connectorSlug, toolName: remoteToolName, costUsd: cost, estimateUsd: ceiling, runId: ctx?.runId ?? null },
        },
      }).catch(() => logger.warn({ slug: connectorSlug }, "Connector over-estimate record failed"));
    }
    return { ...rest, ...settled, ...(result.isError ? { status: "FAILED" } : {}) };
  } catch (err) {
    // Returning an error object here would record a completed action.
    // A priced call says so itself: its spend record must read "unknown", not "failed".
    if (err instanceof AppError && isMcpRecovery(err.message) && !priced) throw err;
    // Refused by the egress rules before anything was sent: the executor gives back the reserved amount and the task mark.
    if (isDeniedBeforeSend(err)) throw err;
    if (err instanceof AppError) {
      const safeMsg = scrubSecrets(err.message, secrets) as string;
      logger.info({ err: safeMsg, slug: connectorSlug }, "Connector tool failed");
      return priced ? { status: "UNKNOWN", error: safeMsg } : { error: safeMsg };
    }
    logger.error({ err: sanitizeErr(err, secrets), slug: connectorSlug }, "Connector tool crashed");
    return priced ? { status: "UNKNOWN", error: "Connector invocation failed" } : { error: "Connector invocation failed" };
  }
}

/** A reported cost that no bill can be. Text from the connector is not stored, only what kind of value it was. */
async function recordOddBill(tenantId: string, installId: string, connectorSlug: string, toolName: string, reported: unknown, countedUsd: number | null): Promise<void> {
  const { getToolCallContext } = await import("../../lib/tool-call-context");
  const ctx = getToolCallContext();
  await prisma.activityLog.create({ data: {
    tenantId, actor: "system", action: "mcp.cost.implausible",
    resource: ctx?.runId ? "run" : "tenant_connector", resourceId: ctx?.runId ?? installId,
    details: { installId, connectorSlug, toolName, reported: typeof reported === "number" ? String(reported) : typeof reported, countedUsd, runId: ctx?.runId ?? null },
  } }).catch(() => logger.warn({ slug: connectorSlug }, "Implausible connector cost record failed"));
}

/**
 * ENT-06: an UNPRICED install reported a cost, so money was spent outside any budget. Record it with the run it happened in,
 * and cap the install at what it had spent after this call (only while no cap is set; a concurrent increment can only leave the
 * cap at or below the real total): every later call is refused by the cap check until an admin sets a cap, which makes the
 * connector priced and governed. Best effort after the call: a failure is logged, never thrown (the call already ran).
 */
async function capUnpricedSpend(
  tenantId: string, installId: string, connectorSlug: string, remoteToolName: string, costUsd: number,
): Promise<void> {
  try {
    const { getToolCallContext } = await import("../../lib/tool-call-context");
    const ctx = getToolCallContext();
    // Unreadable, or this call's cost could not be written: its own cost, never above the real total.
    const spentAfter = connectorSpentUsd(await readConnectorSpend(tenantId, [installId]).catch(() => new Map()), installId);
    const total = Number.isFinite(spentAfter) && spentAfter >= costUsd ? spentAfter : costUsd;
    // The cap column has whole cents, the total six decimals: rounded down, or the database would round it above the total.
    const cap = String(Math.floor(Number((total * 100).toPrecision(12))) / 100);
    await tenantTx(async (tx) => {
      await tx.tenantConnector.updateMany({ where: { id: installId, tenantId, spendCapUsd: null }, data: { spendCapUsd: cap } });
      await tx.activityLog.create({
        data: {
          tenantId,
          actor: "system",
          action: "mcp.cost.unpriced",
          resource: ctx?.runId ? "run" : "tenant_connector",
          resourceId: ctx?.runId ?? installId,
          details: { installId, connectorSlug, toolName: remoteToolName, costUsd, runId: ctx?.runId ?? null, runStepId: ctx?.runStepId ?? null },
        },
      });
    });
  } catch (err) {
    logger.error({ slug: connectorSlug, err: err instanceof Error ? err.name : "unknown" }, "Unpriced connector cost could not be capped");
  }
}
