// BRA-474 ONY-06. Internal only, unmounted, no flag reads. Restores the
// caller's own standing site permissions from server records. The list is
// display and revoke input only: it never grants, and checkPermission
// re-derives every binding on each read.
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { computeActionHash } from "./exact-action";
import {
  PERMISSION_RECORD, permissionAction, permissionAuthority, permissionChoice, permissionScopeHash,
} from "./scoped-policy";

type Tx = Prisma.TransactionClient;

const id = z.string().regex(/^[a-zA-Z0-9_:-]{1,200}$/);
const principal = z.strictObject({ tenantId: id, userId: id });
const page = z.strictObject({ after: id.optional() });
const record = z.object({ authority: permissionAuthority, choice: permissionChoice });

const DURATIONS = ["task", "always"] as const;
const SURFACES = ["desktop", "cli", "phone"] as const;

/** Bounded so one caller cannot turn a list into an unbounded scan. */
export const SITE_INVENTORY_LIMIT = 200;

export interface StoredPermission {
  decisionId: string;
  tenantId: string;
  userId: string;
  scopeHash: string;
  duration: string;
  surface: string;
  expiresAt: Date;
  // ONY-06 durable inventory, written by claimPermission. Null on legacy rows.
  companyId?: string | null;
  agentId?: string | null;
  toolName?: string | null;
  origin?: string | null;
  policyEpoch?: bigint | null;
  decidedChannel?: string | null;
  clientId?: string | null;
}

export interface StoredDecision {
  id: string;
  tenantId: string | null;
  runId: string;
  consumedAt: Date | null;
  decidedBy: string | null;
  status: string;
  actionHash: string | null;
  metadata: unknown;
  decidedChannel?: string | null;
  decidedClientId?: string | null;
}

/**
 * `verified` proves only that the record matches its decision. It does not
 * say the permission is usable now: an ended run, a changed role or policy
 * revision still fail checkPermission. Show it as granted, not as active.
 */
export type SiteEntry = {
  decisionId: string;
  duration: "task" | "always";
  surface: "desktop" | "cli" | "phone";
  expiresAt: Date;
} & ({
  verified: true;
  origin: string;
  toolName: "browser.read";
  companyId: string;
  agentId: string;
  /** Null for "always": the scope is not bound to one run. */
  runId: string | null;
} | {
  // Legacy, tampered, or a task row whose decision cascaded away with its run.
  // Still listed so its owner can revoke it by id.
  verified: false;
});

/** The durable columns, when complete and consistent; null for legacy rows. */
function durable(row: StoredPermission) {
  const { companyId, agentId, toolName, origin, policyEpoch, decidedChannel, clientId } = row;
  if (!companyId || !agentId || toolName !== "browser.read" || !origin || !policyEpoch || policyEpoch <= 0n ||
      decidedChannel !== row.surface || !clientId ||
      !permissionAuthority.shape.origin.safeParse(origin).success) return null;
  return { companyId, agentId, toolName, origin } as const;
}

/**
 * Pure check. While the decision exists every binding must agree: owner,
 * decision, the decision's stored action hash, the permission's stored scope
 * hash and (when present) the durable columns. Once the decision is gone an
 * "always" row is restored from its durable columns alone; a task row is not,
 * since its run is gone with it.
 */
export function verifySiteEntry(row: StoredPermission, decision: StoredDecision | undefined): SiteEntry | null {
  const fromDecision = verifyAgainstDecision(row, decision);
  if (!fromDecision) return null;
  const kept = durable(row);
  const unverified = (): SiteEntry => {
    const { decisionId, duration, surface, expiresAt } = fromDecision;
    return { decisionId, duration, surface, expiresAt, verified: false };
  };
  if (!kept) {
    // Only a true legacy row (no durable column at all) falls back to the decision.
    const touched = [row.companyId, row.agentId, row.toolName, row.origin, row.policyEpoch, row.decidedChannel, row.clientId]
      .some(value => value !== null && value !== undefined);
    return touched ? unverified() : fromDecision;
  }
  if (!decision) {
    return row.duration === "always" ? { ...fromDecision, verified: true, ...kept, runId: null } : fromDecision;
  }
  if (!fromDecision.verified || fromDecision.origin !== kept.origin || fromDecision.companyId !== kept.companyId ||
      fromDecision.agentId !== kept.agentId || fromDecision.toolName !== kept.toolName ||
      decision.decidedChannel !== row.decidedChannel || decision.decidedClientId !== row.clientId) return unverified();
  return fromDecision;
}

function verifyAgainstDecision(row: StoredPermission, decision: StoredDecision | undefined): SiteEntry | null {
  const duration = DURATIONS.find(value => value === row.duration);
  const surface = SURFACES.find(value => value === row.surface);
  // Phone can never hold a standing permission. Such a row is never listed as usable.
  if (!duration || !surface || (surface === "phone" && duration === "always")) return null;
  const base = { decisionId: row.decisionId, duration, surface, expiresAt: row.expiresAt };
  const unverified: SiteEntry = { ...base, verified: false };
  if (!decision || decision.id !== row.decisionId || decision.tenantId !== row.tenantId ||
      decision.decidedBy !== row.userId || decision.status !== "APPROVED" || !decision.actionHash ||
      !decision.consumedAt) return unverified;
  const meta = decision.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return unverified;
  const parsed = record.safeParse((meta as Record<string, unknown>)[PERMISSION_RECORD]);
  if (!parsed.success) return unverified;
  const { authority: a, choice: c } = parsed.data;
  if (a.tenantId !== row.tenantId || a.userId !== row.userId || a.runId !== decision.runId || c.duration !== duration ||
      c.surface !== surface || c.expiresAt !== row.expiresAt.getTime()) return unverified;
  try {
    if (computeActionHash(permissionAction(a, c)) !== decision.actionHash) return unverified;
  } catch {
    return unverified;
  }
  if (permissionScopeHash(a, duration) !== row.scopeHash) return unverified;
  return {
    ...base, verified: true, origin: a.origin, toolName: a.toolName, companyId: a.companyId,
    agentId: a.agentId, runId: duration === "always" ? null : a.runId,
  };
}

/**
 * Lists the principal's unrevoked, unexpired standing permissions inside the
 * caller's tenant transaction, without those an earlier revoke of the same user
 * ended. Never returns another user's rows. Revoke with
 * revokePermission(tx, principal, decisionId); revoke needs no current role.
 */
export async function listSitePermissions(tx: Tx, input: unknown, cursor: unknown = {}):
  Promise<{ entries: SiteEntry[]; truncated: boolean; next: string | null }> {
  const { tenantId, userId } = principal.parse(input);
  const { after } = page.parse(cursor);
  const { grantClockIn } = await import("./grant-clock");
  const now = await grantClockIn(tx);
  // No counter row yet means no revoke yet (starting value 1). Display only: no lock.
  const counter = await tx.permissionRevokeEpoch.findUnique({
    where: { tenantId_userId: { tenantId, userId } }, select: { epoch: true },
  });
  const rows = await tx.scopedPermission.findMany({
    where: { tenantId, userId, revokedAt: null, revokeEpoch: counter?.epoch ?? 1n, expiresAt: { gt: now }, ...(after ? { decisionId: { gt: after } } : {}) },
    // Stable key order so a truncated list can be continued with `next`.
    orderBy: { decisionId: "asc" },
    take: SITE_INVENTORY_LIMIT + 1,
    select: { decisionId: true, tenantId: true, userId: true, scopeHash: true, duration: true,
      surface: true, expiresAt: true, companyId: true, agentId: true, toolName: true, origin: true,
      policyEpoch: true, decidedChannel: true, clientId: true },
  });
  const truncated = rows.length > SITE_INVENTORY_LIMIT;
  if (truncated) rows.length = SITE_INVENTORY_LIMIT;
  const next = truncated ? rows[rows.length - 1].decisionId : null;
  if (rows.length === 0) return { entries: [], truncated, next };
  const decisions = await tx.approval.findMany({
    // No decidedBy filter: a decision that exists but disagrees must fail
    // verification, not look deleted (verifyAgainstDecision checks decidedBy).
    where: { tenantId, id: { in: rows.map(r => r.decisionId) } },
    select: { id: true, tenantId: true, runId: true, consumedAt: true, decidedBy: true, status: true,
      actionHash: true, metadata: true, decidedChannel: true, decidedClientId: true },
  });
  const byId = new Map(decisions.map(d => [d.id, d]));
  return { entries: rows.flatMap(row => verifySiteEntry(row, byId.get(row.decisionId)) ?? []), truncated, next };
}
