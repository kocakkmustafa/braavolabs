// BRA-474 ONY-06 c. Authenticated site-permission surface for the desktop
// SiteReadHost (BIL-03) and site session (BIL-09), mounted at
// /api/v1/site-permissions/v1. Contract: site-permission-api.md.
// Tenant and user always come from req.auth, never from a body. The policy
// revision returned is the server epoch (currentPolicyRevision), read in the
// same tenant transaction as the list, check or revoke. Nothing here grants:
// claims stay with claimPermission in the supervised operation.
// 404 for everything while EXECUTOR_CONTRACT or EXACT_ACTION_APPROVAL is off
// (the decision channel stamp and the grant window both depend on them).
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { currentTenantId } from "../../lib/tenant-context";
import { authMiddleware } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rateLimit";
import { executorContractEnabled } from "../run/executor-dispatch";
import { isExactActionApprovalEnabled } from "./exact-action";
import {
  checkPermission, currentPolicyRevision, observePermissionRole, permissionAuthority, revokePermission,
} from "./scoped-policy";
import { listSitePermissions } from "./site-inventory";

type Tx = Parameters<Parameters<typeof tenantTx>[0]>[0];
type Actor = { tenantId: string; userId: string };

const id = z.string().regex(/^[a-zA-Z0-9_:-]{1,200}$/);
// The run binding a desktop principal is observed under (BIL-03 listTrustedSites).
const context = z.strictObject({
  companyId: id, agentId: id, runId: id, planVersion: z.number().int().positive().max(2147483647),
});
const listBody = z.strictObject({ after: id.optional(), context: context.optional() });
// Identity is never part of the body: the authority is completed from req.auth.
const checkBody = z.strictObject({
  decisionId: id,
  authority: permissionAuthority.omit({ tenantId: true, userId: true }),
});
const revokeBody = z.strictObject({ decisionId: id });

export function sitePermissionsEnabled() {
  return executorContractEnabled() && isExactActionApprovalEnabled();
}

const notFound = (res: Response) => res.status(404).json({ error: "Not found" });
const noStore = (_req: Request, res: Response, next: NextFunction) => {
  res.set("Cache-Control", "private, no-store");
  next();
};

/**
 * The caller's current principal for one run: the user's role, the role
 * snapshot revision and the tenant policy epoch, all observed under share
 * locks in this transaction. Null when the caller is not a live member of
 * that run's company and agent (nothing to bind a grant to).
 */
async function principalFor(tx: Tx, actor: Actor, c: z.infer<typeof context>, policyRevision: string) {
  const authorizationRevision = await observePermissionRole(tx, { ...actor, ...c });
  if (!authorizationRevision) return null;
  const user = await tx.user.findFirst({ where: { tenantId: actor.tenantId, id: actor.userId }, select: { role: true } });
  if (!user) return null;
  return { ...actor, ...c, role: user.role, authorizationRevision, policyRevision };
}

type Handler = (tx: Tx, actor: Actor, body: unknown) => Promise<object | null>;

export function sitePermissionRouter() {
  const r = Router();
  r.use((_req, res, next) => (sitePermissionsEnabled() ? next() : notFound(res)));
  r.use(authMiddleware, noStore, rateLimit({ keyPrefix: "rl:site-permissions", windowMs: 60_000, maxRequests: 300,
    identify: req => req.auth?.userId ?? req.ip ?? "anonymous" }));

  const route = (path: string, h: Handler) => r.post(path, (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth || currentTenantId() !== req.auth.tenantId) return notFound(res);
    if (!req.is("application/json")) return res.status(415).json({ error: "JSON required" });
    const actor: Actor = { tenantId: req.auth.tenantId, userId: req.auth.userId };
    tenantTx(tx => h(tx, actor, req.body)).then(
      out => (out ? res.json(out) : res.status(400).json({ error: "Invalid request" })),
      next,
    );
  });

  // The caller's own unrevoked, unexpired standing permissions, plus the
  // epoch and (with `context`) the principal a grant must match right now.
  route("/list", async (tx, actor, body) => {
    const parsed = listBody.safeParse(body ?? {});
    if (!parsed.success) return null;
    const policyRevision = await currentPolicyRevision(tx, actor.tenantId);
    if (policyRevision === null) throw new Error("policy epoch unavailable");
    const { entries, truncated, next } = await listSitePermissions(tx, actor, { after: parsed.data.after });
    const principal = parsed.data.context ? await principalFor(tx, actor, parsed.data.context, policyRevision) : null;
    return {
      policyRevision,
      principal,
      entries: entries.map(e => ({ ...e, expiresAt: e.expiresAt.getTime() })),
      truncated,
      next,
    };
  });

  // Per read. checkPermission re-derives the role snapshot, the epoch, the
  // stored scope hash and the channel; any mismatch is `allowed: false`.
  route("/check", async (tx, actor, body) => {
    const parsed = checkBody.safeParse(body);
    if (!parsed.success) return null;
    const allowed = await checkPermission(tx, { ...parsed.data.authority, ...actor }, parsed.data.decisionId);
    return { allowed, policyRevision: await currentPolicyRevision(tx, actor.tenantId) };
  });

  // Actor-only: needs no current role, so a demoted user can still revoke.
  // A revoked row is refused at the next check (revoked_at is read directly).
  route("/revoke", async (tx, actor, body) => {
    const parsed = revokeBody.safeParse(body);
    if (!parsed.success) return null;
    const revoked = await revokePermission(tx, actor, parsed.data.decisionId);
    if (revoked) {
      await tx.activityLog.create({ select: { id: true }, data: {
        tenantId: actor.tenantId, actor: actor.userId, action: "site_permission.revoke",
        resource: "scoped_permission", resourceId: parsed.data.decisionId,
      } });
    }
    return { revoked, policyRevision: await currentPolicyRevision(tx, actor.tenantId) };
  });

  return r;
}
