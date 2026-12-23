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

/**
 * What each account may do through each connector tool of these agents. Renewing a binding with the same limits keeps the
 * digest; the row ids, the expiry and the source revision are checked live by the tool gate (marketplace/tool-authority.ts).
 */
export async function authorityDigest(
  db: Pick<Prisma.TransactionClient, "mcpBinding" | "mcpPreference">, tenantId: string, agentIds: string[],
): Promise<string> {
  const where = { tenantId, agentId: { in: agentIds } };
  const target = { accountId: true, agentId: true, installationId: true, toolName: true } as const;
  const bindings = await db.mcpBinding.findMany({ where, select: { ...target, baseline: true, restriction: true, providerAccountRef: true } });
  const preferences = await db.mcpPreference.findMany({ where, select: { ...target, mode: true } });
  const sorted = (rows: object[]) => rows.map(canonicalJson).sort();
  return digestOf({ bindings: sorted(bindings), preferences: sorted(preferences) });
}

/** True when a binding was issued, replaced or revoked, or a preference saved, for one of these agents after `since`. */
export async function authorityChangedSince(
  db: Pick<Prisma.TransactionClient, "mcpBindingGrant" | "activityLog">, tenantId: string, agentIds: string[], since: Date,
): Promise<boolean> {
  // The ledger is append-only; a preference and its activity row commit together.
  return !!(await db.mcpBindingGrant.findFirst({
    where: { tenantId, agentId: { in: agentIds }, recordedAt: { gt: since } }, select: { id: true },
  })) || !!(await db.activityLog.findFirst({
    where: { tenantId, action: "marketplace.tool-preference", resource: "agent", resourceId: { in: agentIds }, createdAt: { gt: since } },
    select: { id: true },
  }));
}

export interface WorkspacePins { agentsDigest: string; settingsDigest: string; authorityDigest: string }

/** The workspace as it is now; null when it is not one of this tenant. */
export async function workspacePins(
  db: Pick<Prisma.TransactionClient, "company" | "mcpBinding" | "mcpPreference">, tenantId: string, companyId: string,
): Promise<WorkspacePins | null> {
  const company = await db.company.findFirst({
    where: { id: companyId, tenantId }, select: { ...SETTINGS_SELECT, agents: { select: { id: true, updatedAt: true } } },
  });
  return company && {
    agentsDigest: agentsDigest(company.agents), settingsDigest: settingsDigest(company),
    authorityDigest: await authorityDigest(db, tenantId, company.agents.map((a) => a.id)),
  };
}
