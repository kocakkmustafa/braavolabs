import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { connectorManifestToolSchema } from "@ai-company-os/connector-sdk";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { filterRunnableAgentTools, resolveToolPlan } from "../agent/tool-policy";
import { CONNECTOR_TOOL_NAME_PATTERN, MAX_TOOLS_PER_AGENT, mcpRestriction } from "../agent/tool-policy-config";
import { deriveConnectorToolMeta } from "./connector-tool-risk";
import { checkConnectorCallAllowed } from "./connector-lifecycle";
import { parseConnectorToolName } from "./dynamic-tools";

const version = "mcp-authority.v1";
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const query = z.strictObject({
  companyId: id, agentId: id, installationId: id, toolName: z.string().regex(CONNECTOR_TOOL_NAME_PATTERN),
});
type Target = z.infer<typeof query> & { tenantId: string; accountId: string };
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
  const { agentId, installationId, toolName } = target;
  return tenantTx(async tx => {
    const source = await observeMcpTarget(tx, target);
    const [binding] = await tx.$queryRaw<Array<{
      id: string; stamp: string; baseline: "deny" | "require-approval"; restriction: string; ref: string;
    }>>`
      SELECT id, xmin::text AS stamp, baseline, restriction, provider_account_ref AS ref
      FROM mcp_bindings WHERE tenant_id = ${tenantId} AND account_id = ${accountId}
        AND agent_id = ${agentId} AND installation_id = ${installationId} AND tool_name = ${toolName}
        AND source_revision = ${source} AND expires_at > clock_timestamp()`;
    if (!binding) throw unavailable();
    const { baseline, restriction } = binding;
    const authorizationRevision = digest([version, source, binding.id, binding.stamp, binding.ref, baseline, restriction]);
    const effective = mcpRestriction({
      agentId, installationId, authorizationRevision, baseline, runnable: [toolName],
      policy: { version: 1, tenantId, agentId, rules: [{ toolName, restriction }] },
    }, tenantId, toolName, new Map([[toolName, { name: toolName }]]));
    return { version, ...target, authorizationRevision, baseline, effective };
  }, { isolationLevel: "RepeatableRead" });
}
