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

import { prisma } from "../../lib/db";
import { decrypt } from "../../lib/encryption";
import { isMcpRecovery } from "../../lib/mcp-recovery";
import { callTool, type McpTool } from "../../lib/mcp";
import { credentialSecrets, scrubSecrets } from "../../lib/mcp-auth";
import type { ToolDefinition } from "../agent/registry";
import { deriveConnectorToolMeta } from "./connector-tool-risk";
import { AppError } from "../../middleware/error";
import { connectorAad, checkConnectorCallAllowed, isToolInScope, pinAudienceIfUnset } from "./connector-lifecycle";
import { logger } from "../../lib/logger";
import { ensureFreshCredentials, OAuthRefreshError } from "./oauth-refresh";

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

export async function listConnectorToolsForTenant(tenantId: string): Promise<ToolDefinition[]> {
  const installs = await prisma.tenantConnector.findMany({
    where: { tenantId, isEnabled: true },
    include: { connector: true },
  });
  const tools: ToolDefinition[] = [];
  for (const install of installs) {
    const installationId = install.profile && install.profile !== "default" ? install.id : undefined;
    const manifest = (install.cachedToolsManifest ?? []) as unknown as McpTool[];
    for (const tool of manifest) {
      // SEC-BRA-03b: out-of-scope tools are never shown to the agent
      // (execution is also refused by checkConnectorCallAllowed).
      if (!isToolInScope(install.scopes, tool.name)) continue;
      // D-005 (E5/T4): DERIVE the risk meta from the remote tool's name +
      // description instead of the old blanket `low / no-approval`. A remote
      // delete/send/charge tool must NOT slip past the approval gate once it
      // is spliced into the agent loop (T7). Fail-safe: ambiguous → medium +
      // approval; money verbs → moneyTouching (gated at every autonomy).
      tools.push({
        name: makeConnectorToolName(install.connector.slug, tool.name, installationId),
        description:
          `[${install.connector.name}${installationId ? " / " + install.profile : ""}] ${tool.description ?? ""}`.trim().slice(0, 1000),
        inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
        meta: deriveConnectorToolMeta(tool.name, tool.description, tool.inputSchema),
        remote: { name: tool.name, description: tool.description, connectorSlug: install.connector.slug, connectorName: install.connector.name, declaredCapability: tool.capability },
        handler: async (args) => executeMcpTool(tenantId, install.connector.slug, tool.name, args, undefined, installationId),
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

export async function executeMcpTool(
  tenantId: string,
  connectorSlug: string,
  remoteToolName: string,
  args: unknown,
  permit?: object,
  installationId?: string,
): Promise<unknown> {
  const pin = permit ? (await import("../agent/tool-executor")).takeMcpDispatch(permit, args) : undefined;
  if (process.env.MCP_RUN_AUTHORITY === "true" && !pin) throw new Error("MCP authority required");
  const install = await prisma.tenantConnector.findFirst({
    where: { tenantId, ...(installationId ? { id: installationId, profile: { not: "default" } } : { profile: "default" }), connector: { slug: connectorSlug }, isEnabled: true },
    include: { connector: true },
  });
  if (!install) {
    return { error: `Connector "${connectorSlug}" is not installed or is disabled for this tenant.` };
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
  if (denied) return { error: denied };
  // Spend cap check.
  if (install.spendCapUsd && Number(install.spendUsd) >= Number(install.spendCapUsd)) {
    return {
      error: `Connector "${connectorSlug}" has hit its per-tenant spend cap ($${install.spendCapUsd}). Raise the cap on Settings → Marketplace.`,
    };
  }
  let creds: Record<string, string> = {};
  try {
    creds = JSON.parse(decrypt(install.encryptedCredentials, connectorAad(tenantId, install.connector.id, install.profile)));
  } catch {
    return { error: "Failed to decrypt connector credentials" };
  }
  // BRA-P1-02a: refresh an expired OAuth2 token first; on failure the call is
  // refused and the stale token is never sent upstream.
  try {
    creds = await ensureFreshCredentials(tenantId, install, creds);
  } catch (err) {
    const msg = err instanceof OAuthRefreshError ? err.message : "OAuth token yenilenemedi";
    logger.info({ slug: connectorSlug }, "Connector OAuth refresh failed");
    return { error: msg };
  }
  if (pin) {
    const { verifyDispatchSubject } = await import("./tool-authority");
    await verifyDispatchSubject(pin, install, creds);
  }
  const secrets = credentialSecrets(install.connector.authMethod, creds);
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
    const cost =
      typeof result.meta?.costUsd === "number"
        ? Math.max(0, Math.min(100, result.meta.costUsd))
        : 0;
    if (cost > 0) {
      await prisma.tenantConnector.update({
        where: { id: install.id },
        data: { spendUsd: { increment: cost } },
      });
    }
    return scrubSecrets(result, secrets) as typeof result;
  } catch (err) {
    // Returning an error object here would record a completed action.
    if (err instanceof AppError && isMcpRecovery(err.message)) throw err;
    if (err instanceof AppError) {
      const safeMsg = scrubSecrets(err.message, secrets) as string;
      logger.info({ err: safeMsg, slug: connectorSlug }, "Connector tool failed");
      return { error: safeMsg };
    }
    logger.error({ err: sanitizeErr(err, secrets), slug: connectorSlug }, "Connector tool crashed");
    return { error: "Connector invocation failed" };
  }
}
