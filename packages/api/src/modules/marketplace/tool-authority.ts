import { currentPolicyRevision, mandatoryFloor } from "../approval/scoped-policy";
import { orderedRead, orderedRulesOn, orderedVerdict } from "../approval/ordered-verdict";
import { randomUUID, createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { connectorManifestToolSchema } from "@ai-company-os/connector-sdk";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { AppError } from "../../middleware/error";
import type { ToolDefinition } from "../agent/registry";
import { filterRunnableAgentTools, resolveToolPlan } from "../agent/tool-policy";
import { type McpRestrictions, MAX_TOOLS_PER_AGENT, mcpRestriction } from "../agent/tool-policy-config";
import { deriveConnectorToolMeta } from "./connector-tool-risk";
import { checkConnectorCallAllowed } from "./connector-lifecycle";
import { closedWithoutMark, connectorCallCeilingUsd, freeMarkAsked, mcpSpendParityEnabled, pricedConnectorMeta, ungovernedConnectorRefusal } from "./connector-spend";
import { connectorSpentUsd, livePrice, readConnectorSpend } from "./connector-spend-store";
import { parseConnectorToolName } from "./dynamic-tools";

import { id, query, type issuerTarget } from "./authority-target";

const version = "mcp-authority.v1";
type Target = z.infer<typeof issuerTarget>;
type Tx = Prisma.TransactionClient;
const unavailable = () => new AppError(404, "Tool authority unavailable");
const digest = (values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

// Internal observation for an independent issuer. This is not proof of a remote
// account. Never allow a CLI, manifest, model or tenant API to mint a binding.
// Use a single repeatable-read snapshot. Tuple versions invalidate old pins even
// on disable/re-enable and role reversals. Unrelated updates can require reissue.
// The person's row has its own version, which every change raises except a bare
// sign-out (raise_authority_version, docs/sign-in-security.md).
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
        COALESCE(u.authority_version, 0), m.xmin::text, co.xmin::text, a.xmin::text, c.xmin::text, i.xmin::text,
        u.role, m.id, m.role, a.role, a.autonomy, a.tools, c.id, c.slug, c.version,
        c.mcp_server_url, c.auth_method, i.encrypted_credentials, i.audience, i.scopes, i.cached_tools_manifest
      )::text, 'UTF8')), 'hex') AS pin
    FROM users u
    JOIN tenants tenant ON tenant.id = u.tenant_id
    JOIN company_members m ON m.user_id = u.id AND m.tenant_id = u.tenant_id
    JOIN companies co ON co.id = m.company_id AND co.tenant_id = u.tenant_id
    JOIN agents a ON a.company_id = co.id
    JOIN tenant_connectors i ON i.tenant_id = u.tenant_id
    JOIN tenant_connector_spend s ON s.installation_id = i.id AND s.tenant_id = i.tenant_id
    JOIN connectors c ON c.id = i.connector_id
    WHERE u.tenant_id = ${tenantId} AND u.id = ${accountId} AND co.id = ${companyId}
      AND co.status = 'ACTIVE' AND m.role IN ('MEMBER','OWNER') AND a.id = ${agentId}
      AND ((i.profile = 'default' AND ${parsed.installationId ?? ""} = '')
        OR (i.profile <> 'default' AND i.id = ${parsed.installationId ?? ""}))
      AND i.id = ${installationId} AND i.is_enabled AND i.revoked_at IS NULL
      AND i.audience IS NOT NULL AND i.encrypted_credentials <> ''
      AND (i.spend_cap_usd IS NULL OR s.spend_usd < i.spend_cap_usd)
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
  const risk = deriveConnectorToolMeta(tool.name, tool.description, tool.inputSchema, tool.riskHint);
  // ENT-06 b: the role and plan bar of a priced tool is the one it had when it was put on the agent (money-touching).
  const priced = mcpSpendParityEnabled()
    ? connectorCallCeilingUsd(await tx.tenantConnector.findFirstOrThrow({ where: { id: installationId, tenantId }, select: { spendCapUsd: true } })) : null;
  const meta = priced === null ? risk : pricedConnectorMeta(risk, { ceilingUsd: priced });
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

const edit = query.extend({
  authorizationRevision: z.string().regex(/^[a-f0-9]{64}$/),
  mode: z.enum(["allow", "ask", "deny"]),
});

function preferenceKey({ tenantId, accountId, agentId, installationId, toolName }: Target) {
  return { tenantId, accountId, agentId, installationId, toolName };
}

type Actor = { tenantId: string; userId: string };

// The v1 read contract stays strict. Preferences require the guarded runner,
// and never create a provider binding, a standing grant or an approval.
export async function toolPreference(actor: Actor, params: unknown, write: boolean) {
  if (process.env.MCP_AUTHORITY_READ !== "true" || process.env.MCP_RUN_AUTHORITY !== "true" ||
      process.env.MCP_TOOL_PREFERENCES !== "true") throw unavailable();
  const { tenantId, userId: accountId } = actor;
  const change = write ? edit.parse(params) : undefined;
  const target = { ...query.parse(change ? {
    companyId: change.companyId, agentId: change.agentId, installationId: change.installationId, toolName: change.toolName,
  } : params), tenantId, accountId };
  const key = preferenceKey(target);
  return tenantTx(async tx => {
    // ENT-01 organization authority, read from the database in this serializable
    // transaction, never from the token or body: a current tenant ADMIN/OWNER who
    // is also an OWNER member of the target ACTIVE company. A demotion that races
    // a change orders as change-then-demotion; the demotion moves the source
    // revision (user, member and company row versions), so no earlier
    // authorizationRevision is accepted after it. Members cannot clear a saved
    // restriction; it stays a floor (restrictive only) until an authority acts.
    const authority = await tx.companyMember.findFirst({
      where: {
        tenantId, userId: accountId, companyId: target.companyId, role: "OWNER",
        user: { tenantId, role: { in: ["ADMIN", "OWNER"] } },
        company: { tenantId, status: "ACTIVE" },
      },
      select: { id: true },
    });
    if (!authority) throw unavailable();
    // The trusted grant this change is made under: a designated, unrevoked
    // issuer operator and its exact ledger entry (ONY-14). restrictionSnapshot
    // already refuses without one; the check below is defensive.
    const seen: { grant?: McpGrantProvenance } = {};
    const current = await restrictionSnapshot(tx, target, (_ref, grant) => Object.assign(seen, { grant }));
    const { grant } = seen;
    if (!grant) throw unavailable();
    const install = await tx.tenantConnector.findFirstOrThrow({
      where: { tenantId, id: target.installationId }, select: { connector: { select: { authMethod: true } } },
    });
    const modes = install.connector.authMethod === "API_KEY" ? ["deny", "ask"] : ["deny", "ask", "allow"];
    if (change) {
      if (!modes.includes(change.mode)) throw new AppError(400, "Unsupported preference");
      if (current.authorizationRevision !== change.authorizationRevision) throw new AppError(409, "Refresh tool authority");
      const data = { mode: change.mode, revision: randomUUID() };
      await tx.mcpPreference.upsert({
        where: { tenantId_accountId_agentId_installationId_toolName: key }, create: { ...key, ...data }, update: data,
      });
      await tx.activityLog.create({ data: {
        tenantId, actor: accountId, resource: "agent", resourceId: target.agentId, action: "marketplace.tool-preference",
        details: { installationId: target.installationId, toolName: target.toolName, mode: change.mode,
          companyId: target.companyId, organizationAuthority: authority.id,
          grant: { operator: grant.operator, grantRef: grant.grantRef, ledgerId: grant.ledgerId } },
      } });
    }
    const saved = await tx.mcpPreference.findFirst({ where: key });
    return { authority: change ? await restrictionSnapshot(tx, target) : current, mode: saved && modes.includes(saved.mode) ? saved.mode : null, modes };
  }, { isolationLevel: "Serializable" }).catch(error => {
    if (error?.code === "P2034" || error?.code === "P2002") throw new AppError(409, "Refresh tool authority");
    throw error;
  });
}

// Who granted the authority. Bound into authorizationRevision, never a grant.
export type McpGrantProvenance = { operator: string; grantRef: string; grantedAt: string; ledgerId: string };

// EK2-03: the inputs the effective restriction was built from, for the
// ordered-rules verdict in the same transaction. Never a grant.
export type RestrictionDetail = {
  baseline: "deny" | "require-approval";
  restriction: McpRestrictions["baseline"];
  preference: { revision: string; mode: string } | null;
};

export async function orderedRestrictionSource(tx: Tx, target: Target) {
  const seen: { detail?: RestrictionDetail } = {};
  const snapshot = await restrictionSnapshot(tx, target, undefined, detail => Object.assign(seen, { detail }));
  if (!seen.detail) throw unavailable();
  return { snapshot, detail: seen.detail };
}

async function restrictionSnapshot(
  tx: Tx, target: Target, remember?: (ref: string, grant: McpGrantProvenance) => void,
  inspect?: (detail: RestrictionDetail) => void,
) {
  const { tenantId, accountId, agentId, installationId, toolName } = target;
  const source = await observeMcpTarget(tx, target);
  const [binding] = await tx.$queryRaw<Array<{
    id: string; stamp: string; baseline: "deny" | "require-approval"; restriction: string; ref: string;
    by: string; grant: string; at: Date; ledger: string; operator: string;
  }>>`
    SELECT b.id, b.xmin::text AS stamp, b.baseline, b.restriction, b.provider_account_ref AS ref,
      b.granted_by AS by, b.grant_ref AS grant, b.granted_at AS at, g.id AS ledger, o.xmin::text AS operator
    FROM mcp_bindings b
    JOIN mcp_binding_grants g ON g.tenant_id = b.tenant_id AND g.binding_id = b.id AND g.action = 'issue'
      AND g.operator_id = b.granted_by AND g.grant_ref = b.grant_ref AND g.recorded_at = b.granted_at
      AND g.account_id = b.account_id AND g.agent_id = b.agent_id AND g.installation_id = b.installation_id
      AND g.tool_name = b.tool_name AND g.source_revision = b.source_revision
      AND g.provider_account_ref = b.provider_account_ref AND g.baseline = b.baseline
      AND g.restriction = b.restriction AND b.expires_at <= g.expires_at
    JOIN mcp_issuer_operators o ON o.tenant_id = b.tenant_id AND o.id = b.granted_by AND o.revoked_at IS NULL
    WHERE b.tenant_id = ${tenantId} AND b.account_id = ${accountId}
      AND b.agent_id = ${agentId} AND b.installation_id = ${installationId} AND b.tool_name = ${toolName}
      AND b.source_revision = ${source} AND b.expires_at > clock_timestamp()
      AND NOT EXISTS (SELECT 1 FROM mcp_binding_grants later WHERE later.tenant_id = b.tenant_id
        AND later.account_id = b.account_id AND later.agent_id = b.agent_id
        AND later.installation_id = b.installation_id AND later.tool_name = b.tool_name
        AND (later.recorded_at, later.id) > (g.recorded_at, g.id))`;
  if (!binding) throw unavailable();
  const grant = { operator: binding.by, grantRef: binding.grant, grantedAt: binding.at.toISOString(), ledgerId: binding.ledger };
  remember?.(binding.ref, grant);
  const { baseline, restriction } = binding;
  const preference = await tx.mcpPreference.findFirst({ where: preferenceKey(target) });
  const authorizationRevision = digest([version, source, binding.id, binding.stamp, binding.ref, baseline, restriction,
    binding.by, binding.grant, grant.grantedAt, binding.ledger, binding.operator,
    ...(preference ? [preference.revision, preference.mode] : [])]);
  const config: McpRestrictions = {
    agentId, installationId, authorizationRevision, baseline, runnable: [toolName],
    policy: { version: 1, tenantId, agentId, rules: [{ toolName, restriction }] },
  };
  const restrictionResult = mcpRestriction(config, tenantId, toolName, new Map([[toolName, { name: toolName }]]));
  // Allow means inherit. Neither issuer floor can be relaxed by the account.
  const mode = preference?.mode ?? "allow";
  const effective = mandatoryFloor(mandatoryFloor(baseline, restrictionResult),
    mode === "allow" ? "inherit" : mode === "ask" ? "require-approval" : "deny");
  inspect?.({ baseline, restriction: restrictionResult,
    preference: preference ? { revision: preference.revision, mode: preference.mode } : null });
  return { version, ...target, authorizationRevision, baseline, effective };
}

type RunScope = { claimMs: number; runId: string; runStepId: string; companyId: string; tenantId: string };
export type RunToolPin = RunScope & {
  toolName: string;
  installationId: string;
  agentId: string;
  authorizationRevision: string;
  grant: McpGrantProvenance;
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
  // EK2-03 (ORDERED_RULES_READ): the tenant's policy epoch is read too, so an unrelated edit can overtake this read; it is then
  // started again. Off: one attempt, as before.
  const read = <T>(fn: (tx: Tx) => Promise<T>) => orderedRulesOn() ? orderedRead(fn) : tenantTx(fn, { isolationLevel: "RepeatableRead" });
  // The runner is a queue worker without a tenant: unbound, the policies of the bindings and of the spend show no row.
  return runWithTenant(tenantId, () => read(async tx => {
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
      select: { id: true, profile: true, cachedToolsManifest: true, spendCapUsd: true, markedFree: true, costReported: true, connector: { select: { name: true, authMethod: true } } },
    });
    // OAuth refresh can rotate credentials during dispatch. No implicit rebind.
    if (!install || install.connector.authMethod === "OAUTH2") throw unavailable();
    const request = query.parse({ companyId, toolName, agentId: step.agentId, installationId: install.id });
    const seen: { ref?: string; grant?: McpGrantProvenance; detail?: RestrictionDetail } = {};
    const target = { ...request, tenantId, accountId };
    const snapshot = await restrictionSnapshot(tx, target, (ref, grant) => Object.assign(seen, { ref, grant }), detail => Object.assign(seen, { detail }));
    const { ref, grant, detail } = seen;
    if (!ref || !grant) throw unavailable();
    if (snapshot.effective !== "require-approval") throw unavailable();
    // EK2-03: offering the tool, asking for it and sending the approved call all come through here, so each one asks the ordered
    // rules on the epoch of that moment. The epoch itself is not pinned: it moves with every agent of the tenant, while
    // authorizationRevision moves with every input of this tool.
    if (orderedRulesOn() && (!detail ||
        orderedVerdict(target, snapshot, detail, await currentPolicyRevision(tx, tenantId)) !== "require-approval")) throw unavailable();
    // Build the exact descriptor from the same snapshot that authorized it.
    const remote = z.array(connectorManifestToolSchema).parse(install.cachedToolsManifest)
      .find(tool => tool.name === parsed.remoteName);
    if (!remote) throw unavailable();
    const risk = deriveConnectorToolMeta(remote.name, remote.description, remote.inputSchema, remote.riskHint);
    // ENT-06 b: a priced install stays a governed paid tool on the pinned path (same rules as listConnectorToolsForTenant).
    const parity = mcpSpendParityEnabled();
    const spentUsd = parity || freeMarkAsked() ? connectorSpentUsd(await readConnectorSpend(tenantId, [install.id], tx), install.id) : 0;
    if (closedWithoutMark(install, spentUsd)) throw unavailable();
    const ceiling = parity ? connectorCallCeilingUsd(install, spentUsd) : null;
    if (parity && (ceiling === null ? spentUsd > 0
      : ungovernedConnectorRefusal() !== null || ceiling <= 0)) throw unavailable();
    const meta = ceiling === null ? risk : pricedConnectorMeta(risk, livePrice(tenantId, install.id, ceiling));
    return {
      ref, pin: { claimMs: scope.claimMs, runId, runStepId, tenantId, ...request, authorizationRevision: snapshot.authorizationRevision, grant: Object.freeze(grant) },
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
  }));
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
