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
  // Legacy, tampered or orphaned (decision cascaded away with its run).
  // Still listed so its owner can revoke it by id.
  verified: false;
});

/**
 * Pure check. Every binding must agree: owner, decision, the decision's
 * stored action hash and the permission's stored scope hash.
 */
export function verifySiteEntry(row: StoredPermission, decision: StoredDecision | undefined): SiteEntry | null {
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
 * caller's tenant transaction. Never returns another user's rows. Revoke with
 * revokePermission(tx, principal, decisionId); revoke needs no current role.
 */
export async function listSitePermissions(tx: Tx, input: unknown, cursor: unknown = {}):
  Promise<{ entries: SiteEntry[]; truncated: boolean; next: string | null }> {
  const { tenantId, userId } = principal.parse(input);
  const { after } = page.parse(cursor);
  const { grantClockIn } = await import("./grant-clock");
  const now = await grantClockIn(tx);
  const rows = await tx.scopedPermission.findMany({
    where: { tenantId, userId, revokedAt: null, expiresAt: { gt: now }, ...(after ? { decisionId: { gt: after } } : {}) },
    // Stable key order so a truncated list can be continued with `next`.
    orderBy: { decisionId: "asc" },
    take: SITE_INVENTORY_LIMIT + 1,
    select: { decisionId: true, tenantId: true, userId: true, scopeHash: true, duration: true,
      surface: true, expiresAt: true },
  });
  const truncated = rows.length > SITE_INVENTORY_LIMIT;
  if (truncated) rows.length = SITE_INVENTORY_LIMIT;
  const next = truncated ? rows[rows.length - 1].decisionId : null;
  if (rows.length === 0) return { entries: [], truncated, next };
  const decisions = await tx.approval.findMany({
    where: { tenantId, decidedBy: userId, id: { in: rows.map(r => r.decisionId) } },
    select: { id: true, tenantId: true, runId: true, consumedAt: true, decidedBy: true, status: true,
      actionHash: true, metadata: true },
  });
  const byId = new Map(decisions.map(d => [d.id, d]));
  return { entries: rows.flatMap(row => verifySiteEntry(row, byId.get(row.decisionId)) ?? []), truncated, next };
}
