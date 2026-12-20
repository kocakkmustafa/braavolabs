// Internal only. Neither a request body nor an agent may supply authority.
// Resolve fresh, non-repeating role/policy revisions and the actual surface
// server-side for each call. No browser issuer or dispatch bypass is enabled.
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { canonicalize, computeActionHash, consumeGrant } from "./exact-action";


const id = z.string().regex(/^[a-zA-Z0-9_:-]{1,200}$/);
const actor = z.strictObject({ tenantId: id, userId: id });
const floor = z.enum(["inherit", "require-approval", "deny"]);
const money = z.number().int().nonnegative().safe();
const authority = actor.extend({
  companyId: id, agentId: id, runId: id, planVersion: z.number().int().positive().max(2147483647), role: z.enum(["OWNER", "ADMIN", "MEMBER"]),
  authorizationRevision: id, policyRevision: id,
  toolName: z.literal("browser.read"),
  origin: z.string().max(512).refine(value => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && url.origin === value && !value.includes("*");
    } catch { return false; }
  }),
  baseline: floor, restriction: floor, mode: z.enum(["ask", "auto", "deny"]),
  costMicros: money, thresholdMicros: money,
});
const choice = z.strictObject({
  duration: z.enum(["once", "task", "always"]),
  surface: z.enum(["desktop", "cli", "phone"]),
  actionHash: z.string().regex(/^v1:[a-f0-9]{64}$/),
  expiresAt: z.number().int().positive().max(8640000000000000),
}).refine(c => c.surface !== "phone" || c.duration !== "always");
type Authority = z.infer<typeof authority>;
export const PERMISSION_RECORD = "scopedPermission";
export const permissionAuthority = authority;

/** Never return the record (origin, revisions, role) through generic approval payloads. */
export function withoutPermissionRecord<T extends { metadata: unknown }>(approval: T): T {
  const meta = approval.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta) || !(PERMISSION_RECORD in meta)) return approval;
  const { [PERMISSION_RECORD]: _record, ...rest } = meta as Record<string, unknown>;
  return { ...approval, metadata: rest };
}
export const permissionChoice = choice;
type Choice = z.infer<typeof choice>;
type Tx = Prisma.TransactionClient;

export function mandatoryFloor(baseline: unknown, restriction: unknown) {
  const levels = z.tuple([floor, floor]).safeParse([baseline, restriction]);
  if (!levels.success || levels.data.includes("deny")) return "deny";
  return levels.data.includes("require-approval") ? "require-approval" : "inherit";
}

export function scopedPolicy(input: unknown) {
  const parsed = authority.safeParse(input);
  if (!parsed.success) return "deny";
  const a = parsed.data;
  const required = mandatoryFloor(a.baseline, a.restriction);
  if (required === "deny" || a.mode === "deny") return "deny";
  // Even below a configured threshold, paid operations keep their spend gate.
  if (required === "require-approval" || a.mode === "ask" ||
      a.costMicros >= a.thresholdMicros || a.costMicros > 0) return "require-approval";
  return "eligible";
}

// Domain-separated from ordinary tool approvals. A one-shot approval cannot
// become a task/standing permission by changing the choice after the decision.
export function permissionAction(input: unknown, selection: unknown) {
  const a = authority.parse(input);
  const c = choice.parse(selection);
  return { tenantId: a.tenantId, runId: a.runId, type: "scoped-permission.v1",
    toolName: a.toolName, amountUsd: null, input: { authority: a, choice: c } };
}

// Exported for the restorable site inventory (site-inventory.ts) only.
export function permissionScopeHash(a: Authority, duration: Choice["duration"]) {
  return createHash("sha256").update(canonicalize({
    version: 1, ...a, runId: duration === "always" ? null : a.runId,
    duration,
  })).digest("hex");
}

// Snapshot only, never evidence that the browser or the caller is trusted.
// A separate trusted policy revision must cover assignments and role epochs.
export async function observePermissionRole(tx: Tx, target: {
  tenantId: string; userId: string; companyId: string; agentId: string; runId: string; planVersion: number;
}) {
  const { tenantId, userId, companyId, agentId, runId, planVersion } = target;
  [tenantId, userId, companyId, agentId, runId].forEach(value => id.parse(value));
  const [member] = await tx.$queryRaw<Array<{ revision: string }>>`
    SELECT encode(sha256(convert_to(jsonb_build_array(
      u.id, u.xmin::text, u.role, m.id, m.xmin::text, m.role,
      c.id, c.xmin::text, a.id, a.xmin::text, a.role, a.autonomy, a.tools
    )::text, 'UTF8')), 'hex') AS revision
    FROM users u
    JOIN company_members m ON m.user_id = u.id AND m.tenant_id = u.tenant_id
    JOIN companies c ON c.id = m.company_id AND c.tenant_id = u.tenant_id
    JOIN agents a ON a.company_id = c.id
    JOIN runs r ON r.tenant_id = u.tenant_id AND r.workspace_id = c.id
    JOIN pipelines p ON p.id = r.pipeline_id AND p.company_id = c.id
    WHERE r.id = ${runId} AND r.status = 'RUNNING' AND r.completed_at IS NULL
      AND (r.state IS NULL OR r.state = 'RUNNING') AND r.plan_version = ${planVersion}
      AND u.tenant_id = ${tenantId} AND u.id = ${userId} AND c.id = ${companyId}
      AND a.id = ${agentId} AND m.role IN ('OWNER','MEMBER') AND c.status = 'ACTIVE'
    FOR SHARE OF u, m, c, a, r, p`;
  return member?.revision ?? null;
}

async function current(tx: Tx, a: Authority) {
  const { tenantId, userId, role } = a;
  return await observePermissionRole(tx, a) === a.authorizationRevision &&
    !!await tx.user.findFirst({ where: { tenantId, id: userId, role }, select: { id: true } });
}

// Call inside the same tenant transaction as the supervised action. Propagate
// errors to abort the transaction. No result is a reusable dispatch token.
export async function claimPermission(tx: Tx, input: unknown, selection: unknown, decisionId: string,
  verifiedDecisionSurface: Choice["surface"]) {
  const action = permissionAction(input, selection);
  const { authority: a, choice: c } = action.input;
  // Independent decision-channel proof, never inferred from the challenge.
  if (verifiedDecisionSurface !== c.surface) return false;
  const policy = scopedPolicy(a);
  if (policy === "deny" || a.costMicros !== 0 || (policy !== "eligible" && c.duration !== "once")) return false;
  const { tenantId, runId, userId } = a;
  const approval = await tx.approval.findFirst({
    where: { id: id.parse(decisionId), tenantId, runId, decidedBy: userId },
    select: { id: true },
  });
  if (!approval || !await current(tx, a)) return false;
  const { grantClockIn } = await import("./grant-clock");
  const now = await grantClockIn(tx);
  if (c.expiresAt <= now.getTime()) return false;
  const result = await consumeGrant(tx, { tenantId, runId, actionHash: computeActionHash(action) },
    now, { approvalId: decisionId, useWindow: true });
  if (!result.ok) return false;
  if (c.duration !== "once") {
    // ONY-06. Keep the hashed action beside the decision so the site list can
    // be restored server-side. Display only: checkPermission never reads it.
    // Re-read after the CAS: the spent row is locked, so no concurrent key is lost.
    const spent = await tx.approval.findFirst({ where: { id: approval.id, tenantId, runId }, select: { metadata: true } });
    const prior = spent?.metadata && typeof spent.metadata === "object" && !Array.isArray(spent.metadata)
      ? spent.metadata as Prisma.JsonObject : {};
    const recorded = await tx.approval.updateMany({ where: { id: approval.id, tenantId, runId }, data: {
      metadata: { ...prior, [PERMISSION_RECORD]: { authority: a, choice: c } } as Prisma.InputJsonObject,
    } });
    // Abort the whole claim rather than mint a permission without its record.
    if (recorded.count !== 1) throw new Error("scoped permission record not written");
    await tx.scopedPermission.create({ data: {
      decisionId, tenantId, userId, duration: c.duration, surface: c.surface,
      expiresAt: new Date(c.expiresAt), scopeHash: permissionScopeHash(a, c.duration),
    } });
  }
  return true;
}

export async function checkPermission(tx: Tx, input: unknown, decisionId: string) {
  const parsed = authority.safeParse(input);
  if (!parsed.success || scopedPolicy(parsed.data) !== "eligible") return false;
  const a = parsed.data;
  if (!await current(tx, a)) return false;
  const key = id.parse(decisionId);
  const [row] = await tx.$queryRaw<Array<{
    duration: string; surface: string; scopeHash: string; expiresAt: Date;
  }>>`
    SELECT duration, surface, scope_hash AS "scopeHash", expires_at AS "expiresAt"
    FROM scoped_permissions WHERE tenant_id = ${a.tenantId} AND user_id = ${a.userId}
      AND decision_id = ${key} AND revoked_at IS NULL FOR SHARE`;
  const { grantClockIn } = await import("./grant-clock");
  if (!row || (row.duration !== "task" && row.duration !== "always") ||
      (row.surface === "phone" && row.duration === "always") ||
      row.scopeHash !== permissionScopeHash(a, row.duration)) return false;
  return row.expiresAt > await grantClockIn(tx);
}

export async function revokePermission(tx: Tx, principal: unknown, decisionId: string) {
  const { grantClockIn } = await import("./grant-clock");
  const where = { ...actor.parse(principal), decisionId: id.parse(decisionId), revokedAt: null };
  return (await tx.scopedPermission.updateMany({ where, data: { revokedAt: await grantClockIn(tx) } })).count === 1;
}
