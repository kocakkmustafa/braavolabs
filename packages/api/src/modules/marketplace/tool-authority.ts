import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { connectorManifestToolSchema } from "@ai-company-os/connector-sdk";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import type { ToolDefinition } from "../agent/registry";
import { filterRunnableAgentTools, resolveToolPlan } from "../agent/tool-policy";
import { type McpRestrictions, CONNECTOR_TOOL_NAME_PATTERN, MAX_TOOLS_PER_AGENT, mcpRestriction } from "../agent/tool-policy-config";
import { deriveConnectorToolMeta } from "./connector-tool-risk";
import { checkConnectorCallAllowed } from "./connector-lifecycle";
import { parseConnectorToolName } from "./dynamic-tools";

const version = "mcp-authority.v1";
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const query = z.strictObject({
  companyId: id, agentId: id, installationId: id, toolName: z.string().regex(CONNECTOR_TOOL_NAME_PATTERN),
});
export const issuerTarget = query.extend({ tenantId: id, accountId: id });
type Target = z.infer<typeof issuerTarget>;
type Tx = Prisma.TransactionClient;
const unavailable = () => new AppError(404, "Tool authority unavailable");
const digest = (values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

// Internal observation for an independent issuer. This is not proof of a remote
// account. Never allow a CLI, manifest, model or tenant API to mint a binding.
// Use a single repeatable-read snapshot. Tuple versions invalidate old pins even
// on disable/re-enable and role reversals. Unrelated updates can require reissue.
export async function observeMcpTarget(tx: Tx, target: Target): Promise<string> {
  const { tenantId, accountId, companyId, agentId, installationId, toolName } = target;
  const parsed = parseConnectorToolName(toolName);
  if (!parsed || !/^[a-z0-9][a-z0-9-]{1,60}[a-z0-9]$/.test(parsed.slug)) throw unavailable();
  const [source] = await tx.$queryRaw<Array<{
    role: string; tools: unknown; manifest: unknown; endpoint: string; audience: string; scopes: string[]; pin: string;
  }>>`
    SELECT u.role::text AS role, a.tools, i.cached_tools_manifest AS manifest,
      c.mcp_server_url AS endpoint, i.audience, i.scopes,
      encode(sha256(convert_to(jsonb_build_array(
        tenant.xmin::text, tenant.plan,
        (SELECT jsonb_agg(jsonb_build_array(e.id, e.xmin::text) ORDER BY e.id)
           FROM entitlement_events e WHERE e.tenant_id = u.tenant_id),
        u.xmin::text, m.xmin::text, co.xmin::text, a.xmin::text, c.xmin::text, i.xmin::text,
        u.role, m.id, m.role, a.role, a.autonomy, a.tools, c.id, c.slug, c.version,
        c.mcp_server_url, c.auth_method, i.encrypted_credentials, i.audience, i.scopes, i.cached_tools_manifest
      )::text, 'UTF8')), 'hex') AS pin
    FROM users u
    JOIN tenants tenant ON tenant.id = u.tenant_id
    JOIN company_members m ON m.user_id = u.id AND m.tenant_id = u.tenant_id
    JOIN companies co ON co.id = m.company_id AND co.tenant_id = u.tenant_id
    JOIN agents a ON a.company_id = co.id
    JOIN tenant_connectors i ON i.tenant_id = u.tenant_id
    JOIN connectors c ON c.id = i.connector_id
    WHERE u.tenant_id = ${tenantId} AND u.id = ${accountId} AND co.id = ${companyId}
      AND co.status = 'ACTIVE' AND m.role IN ('MEMBER','OWNER') AND a.id = ${agentId}
      AND ((i.profile = 'default' AND ${parsed.installationId ?? ""} = '')
        OR (i.profile <> 'default' AND i.id = ${parsed.installationId ?? ""}))
      AND i.id = ${installationId} AND i.is_enabled AND i.revoked_at IS NULL
      AND i.audience IS NOT NULL AND i.encrypted_credentials <> ''
      AND (i.spend_cap_usd IS NULL OR i.spend_usd < i.spend_cap_usd)
      AND c.slug = ${parsed.slug} AND c.is_approved AND c.visibility = 'PUBLIC'`;
  if (!source || !source.audience || !source.endpoint.startsWith("https://") ||
      checkConnectorCallAllowed({
        scopes: source.scopes, audience: source.audience,
        connector: { slug: parsed.slug, mcpServerUrl: source.endpoint },
      }, parsed.remoteName)) throw unavailable();
  const url = new URL(source.endpoint);
  if (url.username || url.password || url.hash) throw unavailable();
  const names = z.array(z.string()).max(MAX_TOOLS_PER_AGENT).safeParse(source.tools);
  const tools = z.array(connectorManifestToolSchema).safeParse(source.manifest);
  if (!names.success || names.data.filter(name => name === toolName).length !== 1 || !tools.success) throw unavailable();
  const matches = tools.data.filter(tool => tool.name === parsed.remoteName);
  if (matches.length !== 1) throw unavailable();
  const tool = matches[0];
  const meta = deriveConnectorToolMeta(tool.name, tool.description, tool.inputSchema, tool.riskHint);
  const { runnable } = await filterRunnableAgentTools({
    tenantId, role: source.role, stored: [toolName], db: tx, connectorTools: new Map([[toolName, meta]]),
  });
  if (runnable.length !== 1 || runnable[0] !== toolName) throw unavailable();
  return digest([version, tenantId, accountId, companyId, agentId, installationId, toolName,
    source.pin, await resolveToolPlan(tenantId, tx)]);
}

// A read-only restriction snapshot, never a dispatch token. The independent
// issuer must verify the provider account against this exact source revision.
export async function readToolAuthority(actor: { tenantId: string; userId: string }, params: unknown) {
  if (process.env.MCP_AUTHORITY_READ !== "true") throw unavailable();
  const { tenantId, userId: accountId } = actor;
  const target = { ...query.parse(params), tenantId, accountId };
  return tenantTx(tx => restrictionSnapshot(tx, target), { isolationLevel: "RepeatableRead" });
}

async function restrictionSnapshot(tx: Tx, target: Target, remember?: (ref: string) => void) {
  const { tenantId, accountId, agentId, installationId, toolName } = target;
  const source = await observeMcpTarget(tx, target);
  const [binding] = await tx.$queryRaw<Array<{
    id: string; stamp: string; baseline: "deny" | "require-approval"; restriction: string; ref: string;
  }>>`
    SELECT id, xmin::text AS stamp, baseline, restriction, provider_account_ref AS ref
    FROM mcp_bindings WHERE tenant_id = ${tenantId} AND account_id = ${accountId}
      AND agent_id = ${agentId} AND installation_id = ${installationId} AND tool_name = ${toolName}
      AND source_revision = ${source} AND expires_at > clock_timestamp()`;
  if (!binding) throw unavailable();
  remember?.(binding.ref);
  const { baseline, restriction } = binding;
  const authorizationRevision = digest([version, source, binding.id, binding.stamp, binding.ref, baseline, restriction]);
  const config: McpRestrictions = {
    agentId, installationId, authorizationRevision, baseline, runnable: [toolName],
    policy: { version: 1, tenantId, agentId, rules: [{ toolName, restriction }] },
  };
  const effective = mcpRestriction(config, tenantId, toolName, new Map([[toolName, { name: toolName }]]));
  return { version, ...target, authorizationRevision, baseline, effective };
}

type RunScope = { claimMs: number; runId: string; runStepId: string; companyId: string; tenantId: string };
export type RunToolPin = RunScope & {
  toolName: string;
  installationId: string;
  agentId: string;
  authorizationRevision: string;
};

// Resolve the actor from the manual start, not the reassignable delivery owner
// or model arguments. The persisted step is the authority for the acting agent.
async function pinRunTool(scope: RunScope, toolName: string): Promise<{ ref: string; pin: RunToolPin; tool: ToolDefinition }> {
  const parsed = parseConnectorToolName(toolName);
  if (process.env.MCP_RUN_AUTHORITY !== "true" || !Number.isSafeInteger(scope.claimMs) || !parsed ||
      ![scope.runId, scope.runStepId, scope.tenantId, scope.companyId].every(v => id.safeParse(v).success)) {
    throw unavailable();
  }
  const { runId, runStepId, tenantId, companyId } = scope;
  return tenantTx(async tx => {
    const step = await tx.runStep.findFirst({
      where: {
        id: runStepId, runId, status: "RUNNING", startedAt: new Date(scope.claimMs),
        run: {
          tenantId, workspaceId: companyId, status: "RUNNING", trigger: "manual",
          pipeline: { companyId, pipelineType: "SEQUENTIAL", company: { tenantId } },
        },
      },
      select: { agentId: true, run: { select: { mcpActor: { select: { userId: true, tenantId: true } }, ownerUserId: true } } },
    });
    const accountId = step?.run.mcpActor?.userId;
    if (!step?.agentId || step.run.mcpActor?.tenantId !== tenantId || !accountId || accountId !== step.run.ownerUserId) throw unavailable();
    const install = await tx.tenantConnector.findFirst({
      where: { tenantId, ...(parsed.installationId ? { id: parsed.installationId, profile: { not: "default" } } : { profile: "default" }), connector: { slug: parsed.slug }, isEnabled: true, revokedAt: null },
      select: { id: true, profile: true, cachedToolsManifest: true, connector: { select: { name: true, authMethod: true } } },
    });
    // OAuth refresh can rotate credentials during dispatch. No implicit rebind.
    if (!install || install.connector.authMethod === "OAUTH2") throw unavailable();
    const request = query.parse({ companyId, toolName, agentId: step.agentId, installationId: install.id });
    let ref = "";
    const snapshot = await restrictionSnapshot(tx, { ...request, tenantId, accountId }, value => { ref = value; });
    if (snapshot.effective !== "require-approval") throw unavailable();
    // Build the exact descriptor from the same snapshot that authorized it.
    const remote = z.array(connectorManifestToolSchema).parse(install.cachedToolsManifest)
      .find(tool => tool.name === parsed.remoteName);
    if (!remote) throw unavailable();
    const meta = deriveConnectorToolMeta(remote.name, remote.description, remote.inputSchema, remote.riskHint);
    return {
      ref, pin: { claimMs: scope.claimMs, runId, runStepId, tenantId, ...request, authorizationRevision: snapshot.authorizationRevision },
      tool: {
        name: toolName, description: ("[" + install.connector.name + (parsed.installationId ? " / " + install.profile : "") + "] " + remote.description).slice(0, 1000),
        inputSchema: remote.inputSchema, meta: Object.freeze(meta),
        remote: Object.freeze({
          name: remote.name, description: remote.description, declaredCapability: remote.capability,
          connectorSlug: parsed.slug, connectorName: install.connector.name,
        }),
        handler: async () => { throw unavailable(); },
      },
    };
  }, { isolationLevel: "RepeatableRead" });
}

export async function recheckRunTool(pin: RunToolPin): Promise<void> {
  if (!issued.has(pin)) throw unavailable();
  const { pin: current } = await pinRunTool(pin, pin.toolName);
  if (current.installationId !== pin.installationId || current.agentId !== pin.agentId ||
      current.authorizationRevision !== pin.authorizationRevision) throw unavailable();
}

// Keep pins off the model-facing definition and out of serialized checkpoints.
const issued = new WeakMap<RunToolPin, string>();
const pins = new WeakMap<object, RunToolPin>();

export async function bindRunTools(
  scope: RunScope, actingAgentId: string, tools: ToolDefinition[],
): Promise<ToolDefinition[]> {
  const available: ToolDefinition[] = [];
  for (const tool of tools) {
    try {
      const parsed = parseConnectorToolName(tool.name);
      if (!parsed || tool.remote?.connectorSlug !== parsed.slug || tool.remote.name !== parsed.remoteName) continue;
      const { pin, ref, tool: bound } = await pinRunTool(scope, tool.name);
      if (pin.agentId !== actingAgentId) continue;
      Object.freeze(pin);
      issued.set(pin, ref);
      Object.freeze(bound);
      pins.set(bound, pin);
      available.push(bound);
    } catch {
      // Unavailable, malformed, expired or revoked: never fall back to the unbound tool.
    }
  }
  return available;
}

export function boundRunTool(tool: object): RunToolPin | undefined {
  return pins.get(tool);
}

export async function verifyDispatchSubject(
  pin: RunToolPin,
  install: Parameters<typeof import("./github-subject").githubSubject>[0],
  credentials: unknown,
): Promise<void> {
  const ref = issued.get(pin);
  if (!ref) throw unavailable();
  const { githubSubject } = await import("./github-subject");
  if (await githubSubject(install, credentials) !== ref) throw unavailable();
  await recheckRunTool(pin);
}
