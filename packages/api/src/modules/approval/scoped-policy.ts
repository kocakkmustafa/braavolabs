// Internal only. Neither a request body nor an agent may supply authority.
// The policy revision is the server's epoch (currentPolicyRevision) and the
// decision surface is the channel stamped on the approval by the server. No browser issuer or dispatch bypass is enabled.
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { PERMISSION_QUESTION } from "./open-gate";
import { SIGNED_OUT_EVERYWHERE } from "../../lib/session-version";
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
export { PERMISSION_QUESTION };
export const permissionAuthority = authority;

/** Never return the record (origin, revisions, role) through generic approval payloads. */
export function withoutPermissionRecord<T extends { metadata: unknown }>(approval: T): T {
  const meta = approval.metadata;
  if (!meta || typeof meta !== "object" || Array.isArray(meta) || !(PERMISSION_RECORD in meta || PERMISSION_QUESTION in meta)) return approval;
  const { [PERMISSION_RECORD]: _record, [PERMISSION_QUESTION]: _question, ...rest } = meta as Record<string, unknown>;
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
      u.id, COALESCE(u.authority_version, 0), u.role, m.id, m.xmin::text, m.role,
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

/**
 * ONY-06. The bound tenant's policy epoch as a decimal string, share-locked
 * until the transaction ends. Bumped by database triggers on every authority
 * input (users, members, companies, agents, MCP bindings, grants and
 * preferences). Use it as `policyRevision`; never accept one from a caller.
 */
export async function currentPolicyRevision(tx: Tx, tenantId?: string) {
  const [row] = await tx.$queryRaw<Array<{ epoch: string | null; tenant: string | null }>>`
    SELECT permission_policy_epoch()::text AS epoch, current_tenant_id() AS tenant`;
  // Only the bound tenant's epoch; never another tenant's (owner role has no RLS).
  if (!row?.tenant || (tenantId !== undefined && row.tenant !== tenantId)) return null;
  return row.epoch ?? null;
}

/**
 * ONY-06. The user's own revoke counter as a decimal string, share-locked until
 * the transaction ends, so a revoke at the same moment either orders before this
 * use (and is seen) or after it (and ends the permission from then on). It moves
 * only when this user revokes one of their permissions. Null (deny) without the
 * bound tenant or for a user of another tenant.
 */
async function currentRevokeRevision(tx: Tx, a: { tenantId: string; userId: string }) {
  const [row] = await tx.$queryRaw<Array<{ epoch: string | null }>>`
    SELECT permission_revoke_epoch(${a.userId})::text AS epoch WHERE current_tenant_id() = ${a.tenantId}`;
  return row?.epoch ?? null;
}

// Lock order matches the writers: authority rows first, then the epoch row
// (their AFTER triggers bump it), so a check and an admin change never deadlock.
async function current(tx: Tx, a: Authority) {
  const { tenantId, userId, role } = a;
  if (await observePermissionRole(tx, a) !== a.authorizationRevision) return false;
  const epoch = await currentPolicyRevision(tx, tenantId);
  return epoch !== null && epoch === a.policyRevision &&
    !!await tx.user.findFirst({ where: { tenantId, id: userId, role }, select: { id: true } });
}

// Call inside the same tenant transaction as the supervised action. Propagate
// errors to abort the transaction. No result is a reusable dispatch token.
// The decision channel is the one stamped on the approval, never an argument:
// a computer from a verified client proof in the decide route
// (decision-client.ts), the phone from its signed decision (phone-permission.ts).
export async function claimPermission(tx: Tx, input: unknown, selection: unknown, decisionId: string) {
  const action = permissionAction(input, selection);
  const { authority: a, choice: c } = action.input;
  const policy = scopedPolicy(a);
  if (policy === "deny" || a.costMicros !== 0 || (policy !== "eligible" && c.duration !== "once")) return false;
  const { tenantId, runId, userId } = a;
  const approval = await tx.approval.findFirst({
    where: { id: id.parse(decisionId), tenantId, runId, decidedBy: userId },
    select: { id: true, decidedAt: true, decidedChannel: true, decidedClientId: true },
  });
  // Independent decision-channel proof, never inferred from the challenge.
  if (!approval || !approval.decidedChannel || !approval.decidedClientId ||
      approval.decidedChannel !== c.surface || !await current(tx, a)) return false;
  // The insert below stamps the counter at claim time, so a permission decided
  // before the user's last revoke must not outlive it by being claimed later:
  // compare the decision time too. Counter first: a revoke in progress is then
  // either finished (and read here) or waits for this claim and ends it. A
  // one-shot decision saves nothing.
  if (c.duration !== "once" && (!approval.decidedAt || await currentRevokeRevision(tx, a) === null ||
      await tx.scopedPermission.findFirst({ where: { tenantId, userId, revokedAt: { gte: approval.decidedAt } },
        select: { decisionId: true } }))) return false;
  // GUV-02: an answer may come from the device that was lost. current() holds the user row, so a sign-out on all
  // devices is either finished and read here, or it waits for this claim and ends the permission.
  if (!approval.decidedAt || await tx.activityLog.findFirst({
    where: { tenantId, actor: userId, action: SIGNED_OUT_EVERYWHERE, createdAt: { gte: approval.decidedAt } }, select: { id: true },
  })) return false;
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
    // Durable inventory: survives deletion of the run and this decision.
    await tx.scopedPermission.create({ data: {
      decisionId, tenantId, userId, duration: c.duration, surface: c.surface,
      expiresAt: new Date(c.expiresAt), scopeHash: permissionScopeHash(a, c.duration),
      companyId: a.companyId, agentId: a.agentId, toolName: a.toolName, origin: a.origin,
      policyEpoch: BigInt(a.policyRevision), decidedChannel: approval.decidedChannel,
      clientId: approval.decidedClientId,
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
    duration: string; surface: string; scopeHash: string; expiresAt: Date; policyEpoch: string | null;
    companyId: string | null; agentId: string | null; toolName: string | null; origin: string | null;
    decidedChannel: string | null; revokeEpoch: string;
  }>>`
    SELECT duration, surface, scope_hash AS "scopeHash", expires_at AS "expiresAt",
      policy_epoch::text AS "policyEpoch", company_id AS "companyId", agent_id AS "agentId",
      tool_name AS "toolName", origin, decided_channel AS "decidedChannel", revoke_epoch::text AS "revokeEpoch"
    FROM scoped_permissions WHERE tenant_id = ${a.tenantId} AND user_id = ${a.userId}
      AND decision_id = ${key} AND revoked_at IS NULL FOR SHARE`;
  const { grantClockIn } = await import("./grant-clock");
  // Legacy rows (no epoch or channel) never authorize.
  if (!row || (row.duration !== "task" && row.duration !== "always") ||
      (row.surface === "phone" && row.duration === "always") ||
      row.policyEpoch !== a.policyRevision || row.decidedChannel !== row.surface ||
      row.companyId !== a.companyId || row.agentId !== a.agentId || row.toolName !== a.toolName ||
      row.origin !== a.origin || row.scopeHash !== permissionScopeHash(a, row.duration)) return false;
  // After the row lock, in the order of a revoke (its row, then the counter).
  // One check per transaction: a second one would lock its row after the counter.
  if (await currentRevokeRevision(tx, a) !== row.revokeEpoch) return false;
  return row.expiresAt > await grantClockIn(tx);
}

// Ends every permission this user saved so far, not only the named one: a
// database trigger moves the user's revoke counter. The other users of the
// tenant keep theirs.
export async function revokePermission(tx: Tx, principal: unknown, decisionId: string) {
  const { grantClockIn } = await import("./grant-clock");
  const where = { ...actor.parse(principal), decisionId: id.parse(decisionId), revokedAt: null };
  return (await tx.scopedPermission.updateMany({ where, data: { revokedAt: await grantClockIn(tx) } })).count === 1;
}
