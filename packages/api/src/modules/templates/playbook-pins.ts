/**
 * EK1-08 (BRA-445) — what a playbook pins of its workspace besides its own steps: the agents, the settings that steer
 * them, and the MCP permissions of those agents. See playbook.md, "Inheritance".
 *
 * The ONY-06 policy epoch is not used as the pin: it is one counter for the whole tenant and moves whenever any member
 * joins or an agent of ANY workspace is edited, which would end every playbook of the tenant each time. The digests below
 * cover the same inputs (agents, team approval floor, bindings, preferences), only for the playbook's own workspace, plus
 * the settings, which the epoch does not see.
 */
import crypto from "node:crypto";
import type { Prisma } from "@prisma/client";
import { audienceOf } from "../marketplace/connector-lifecycle";
import { parseConnectorToolName } from "../marketplace/dynamic-tools";

/** Stable JSON: object keys sorted at every depth, so jsonb read-back order never changes a digest. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.keys(value as Record<string, unknown>).sort()
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export const digestOf = (value: unknown) => crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");

/** The company's agent set as the runner resolves roles from it. Any add, remove or edit changes it. */
export function agentsDigest(agents: ReadonlyArray<{ id: string; updatedAt: Date }>): string {
  return digestOf([...agents].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((a) => [a.id, a.updatedAt.toISOString()]));
}

/**
 * Settings that do not steer an agent: secrets of the incoming webhooks, which a playbook never uses, and the workspace's
 * monthly limit, which is enforced live on every call. Every other key counts, also one added later.
 */
const NOT_PINNED = new Set(["webhookSecret", "intakeSources", "providerSignatures", "monthlyBudgetUsd"]);

export interface PinnedSettings {
  config: unknown;
  teamApprovalFloor?: string | null;
  description?: string | null;
  primitives?: unknown;
}
export const SETTINGS_SELECT = { config: true, teamApprovalFloor: true, description: true, primitives: true } as const;

export function settingsDigest(c: PinnedSettings): string {
  const config = c.config && typeof c.config === "object" && !Array.isArray(c.config)
    ? Object.fromEntries(Object.entries(c.config).filter(([k]) => !NOT_PINNED.has(k))) : c.config ?? {};
  return digestOf({ config, floor: c.teamApprovalFloor ?? null, description: c.description ?? null, primitives: c.primitives ?? null });
}

/** The connectors these agents can reach: a connector tool is opened by its exact name in the agent's list only. */
function namedConnectors(agents: ReadonlyArray<PinnedAgent>): { slugs: string[]; profiles: string[]; tools: Set<string> } {
  const named = agents.flatMap((a) => Array.isArray(a.tools) ? a.tools : [])
    .flatMap((n) => typeof n === "string" ? parseConnectorToolName(n) ?? [] : []);
  return {
    slugs: [...new Set(named.map((n) => n.slug))],
    profiles: [...new Set(named.flatMap((n) => n.installationId ?? []))],
    tools: new Set(named.map((n) => n.remoteName)),
  };
}

export interface PinnedAgent { id: string; tools?: unknown }

/**
 * What these agents may do through their connectors, as it was for the owner of the source run: that account's bindings
 * and preferences, the installed connectors themselves (which credentials, scopes and server, and how the server describes
 * the tools they name: the approval class comes from that), and the saved connections of the workspace. Another member's
 * binding is that member's own authority and stays with the live tool gate (marketplace/tool-authority.ts), so issuing one
 * never ends the playbook. Renewing a binding with the same limits keeps the digest; expiry, pause and revocation of an
 * installation only take access away and are checked live.
 */
export async function authorityDigest(
  db: Pick<Prisma.TransactionClient, "mcpBinding" | "mcpPreference" | "tenantConnector" | "integration">, tenantId: string,
  companyId: string, agents: ReadonlyArray<PinnedAgent>, accountId: string,
): Promise<string> {
  const where = { tenantId, accountId, agentId: { in: agents.map((a) => a.id) } };
  const target = { agentId: true, installationId: true, toolName: true } as const;
  const bindings = await db.mcpBinding.findMany({ where, select: { ...target, baseline: true, restriction: true, providerAccountRef: true } });
  const preferences = await db.mcpPreference.findMany({ where, select: { ...target, mode: true } });
  const { slugs, profiles, tools } = namedConnectors(agents);
  const installs = !slugs.length ? [] : await db.tenantConnector.findMany({
    where: { tenantId, connector: { slug: { in: slugs } }, OR: [{ profile: "default" }, { id: { in: profiles } }] },
    select: {
      id: true, accountRevision: true, scopes: true, audience: true, cachedToolsManifest: true,
      connector: { select: { mcpServerUrl: true, authMethod: true } },
    },
  });
  // Saving a connection encrypts it anew; testing one leaves the stored text alone. Only its hash goes into the digest.
  const connections = await db.integration.findMany({ where: { companyId, company: { tenantId } }, select: { id: true, credentials: true } });
  const sorted = (rows: object[]) => rows.map(canonicalJson).sort();
  return digestOf({
    bindings: sorted(bindings), preferences: sorted(preferences),
    installs: sorted(installs.map(({ connector, cachedToolsManifest, ...i }) => ({
      ...i, ...connector, scopes: [...i.scopes].sort(),
      // An older installation gets its audience written at the first use: the same server before and after.
      audience: i.audience ?? audienceOf(connector.mcpServerUrl),
      tools: sorted((Array.isArray(cachedToolsManifest) ? cachedToolsManifest : []).filter((t): t is Prisma.JsonObject =>
        !!t && typeof t === "object" && !Array.isArray(t) && typeof t.name === "string" && tools.has(t.name))),
    }))),
    connections: sorted(connections.map((c) => ({ id: c.id, saved: digestOf(c.credentials) }))),
  });
}

/**
 * True when, after `since`, a binding of this account was issued, replaced or revoked or a preference saved for one of these
 * agents, a connector they name was installed again, refreshed, revoked or removed, or a connection of the workspace saved.
 * A publisher's new path on the same host is not dated anywhere and is seen only from the save on.
 */
export async function authorityChangedSince(
  db: Pick<Prisma.TransactionClient, "mcpBindingGrant" | "activityLog" | "tenantConnector" | "integration">, tenantId: string,
  companyId: string, agents: ReadonlyArray<PinnedAgent>, accountId: string, since: Date,
): Promise<boolean> {
  const agentIds = agents.map((a) => a.id);
  const { slugs } = namedConnectors(agents);
  // The ledger is append-only; a preference and its activity row commit together. Removing a connector revokes it first.
  return !!(await db.mcpBindingGrant.findFirst({
    where: { tenantId, accountId, agentId: { in: agentIds }, recordedAt: { gt: since } }, select: { id: true },
  })) || !!(slugs.length && await db.tenantConnector.findFirst({
    // Written with the installation and with every refresh of its tools.
    where: { tenantId, connector: { slug: { in: slugs } }, OR: [{ createdAt: { gt: since } }, { cachedAt: { gt: since } }] }, select: { id: true },
  })) || !!(await db.integration.findFirst({
    // A save clears the last test, so a tested connection is found by its activity row below.
    where: { companyId, company: { tenantId }, OR: [{ createdAt: { gt: since } }, { updatedAt: { gt: since }, lastTestedAt: null }] }, select: { id: true },
  })) || !!(await db.activityLog.findFirst({
    where: {
      tenantId, createdAt: { gt: since },
      OR: [
        { action: "marketplace.tool-preference", actor: accountId, resource: "agent", resourceId: { in: agentIds } },
        { action: "integration.save", resource: "integration", details: { path: ["companyId"], equals: companyId } },
        ...slugs.map((slug) => ({
          action: { in: ["marketplace.install", "marketplace.revoke"] }, resource: "tenant_connector",
          details: { path: ["slug"], equals: slug },
        })),
      ],
    },
    select: { id: true },
  }));
}

export interface WorkspacePins { agentsDigest: string; settingsDigest: string; authorityDigest: string }

/** The workspace as it is now, with the connector permissions of `accountId`; null when it is not one of this tenant. */
export async function workspacePins(
  db: Pick<Prisma.TransactionClient, "company" | "mcpBinding" | "mcpPreference" | "tenantConnector" | "integration">,
  tenantId: string, companyId: string, accountId: string,
): Promise<WorkspacePins | null> {
  const company = await db.company.findFirst({
    where: { id: companyId, tenantId }, select: { ...SETTINGS_SELECT, agents: { select: { id: true, updatedAt: true, tools: true } } },
  });
  return company && {
    agentsDigest: agentsDigest(company.agents), settingsDigest: settingsDigest(company),
    authorityDigest: await authorityDigest(db, tenantId, companyId, company.agents, accountId),
  };
}
