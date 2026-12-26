// BRA-474 ONY-06 c. Authenticated site-permission surface for the desktop
// SiteReadHost (BIL-03) and site session (BIL-09), mounted at
// /api/v1/site-permissions/v1. Contract: site-permission-api.md.
// Tenant and user always come from req.auth, never from a body. The policy
// revision returned is the server epoch (currentPolicyRevision), read in the
// same tenant transaction as the list, check or revoke. /request asks the user
// and /claim takes their answer (site-permission-request.ts); neither grants
// without a decision whose channel the server stamped.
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
  PERMISSION_RECORD, checkPermission, currentPolicyRevision, observePermissionRole, permissionAuthority,
  permissionChoice, revokePermission,
} from "./scoped-policy";
import { listSitePermissions, type SiteEntry } from "./site-inventory";
import { askSitePermission, claimSitePermission, permissionContext as context, permissionRequest } from "./site-permission-request";
import { openSiteQuestion, withdrawSiteQuestion } from "./site-question-open";
import { approvalsWait } from "./wait-switch";
import { capturePairingHandle } from "../device-pairing/handle";

type Tx = Parameters<Parameters<typeof tenantTx>[0]>[0];
type Actor = { tenantId: string; userId: string };

const id = z.string().regex(/^[a-zA-Z0-9_:-]{1,200}$/);
// `context` is the run binding a desktop principal is observed under (BIL-03 listTrustedSites).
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
 * The caller's role and role snapshot revision for one run, observed under
 * share locks in this transaction (before the epoch is read). Null when the
 * caller is not a live member of that run's company and agent (nothing to
 * bind a grant to).
 */
async function roleFor(tx: Tx, actor: Actor, c: z.infer<typeof context>) {
  const authorizationRevision = await observePermissionRole(tx, { ...actor, ...c });
  if (!authorizationRevision) return null;
  const user = await tx.user.findFirst({ where: { tenantId: actor.tenantId, id: actor.userId }, select: { role: true } });
  if (!user) return null;
  return { role: user.role, authorizationRevision };
}

const record = z.object({ authority: permissionAuthority, choice: permissionChoice });

/**
 * The stored grant-time values `/check` must echo (they are bound by the
 * scope hash), read from each verified entry's own decision record. Null
 * when the decision is gone (an "always" restored from durable columns):
 * such a grant can still be listed and revoked, but not checked.
 */
async function checkBindings(tx: Tx, actor: Actor, entries: SiteEntry[]) {
  const ids = entries.filter(e => e.verified).map(e => e.decisionId);
  const out = new Map<string, object>();
  if (ids.length === 0) return out;
  const rows = await tx.approval.findMany({
    where: { tenantId: actor.tenantId, decidedBy: actor.userId, id: { in: ids } },
    select: { id: true, actionHash: true, metadata: true },
  });
  for (const row of rows) {
    const meta = row.metadata;
    if (!row.actionHash || !meta || typeof meta !== "object" || Array.isArray(meta)) continue;
    const parsed = record.safeParse((meta as Record<string, unknown>)[PERMISSION_RECORD]);
    if (!parsed.success) continue;
    const a = parsed.data.authority;
    if (a.tenantId !== actor.tenantId || a.userId !== actor.userId) continue;
    out.set(row.id, {
      runId: a.runId, planVersion: a.planVersion, role: a.role, authorizationRevision: a.authorizationRevision,
      policyRevision: a.policyRevision, baseline: a.baseline, restriction: a.restriction, mode: a.mode,
      costMicros: a.costMicros, thresholdMicros: a.thresholdMicros, actionHash: row.actionHash,
    });
  }
  return out;
}

type Handler = (tx: Tx, actor: Actor, body: unknown) => Promise<object | null>;
type Direct = (actor: Actor, req: Request) => Promise<object | null>;

export function sitePermissionRouter() {
  const r = Router();
  r.use((_req, res, next) => (sitePermissionsEnabled() ? next() : notFound(res)));
  r.use(capturePairingHandle);
  r.use(authMiddleware, noStore, rateLimit({ keyPrefix: "rl:site-permissions", windowMs: 60_000, maxRequests: 300,
    identify: req => req.auth?.userId ?? req.ip ?? "anonymous" }));

  const direct = (path: string, h: Direct) => r.post(path, (req: Request, res: Response, next: NextFunction) => {
    if (!req.auth || currentTenantId() !== req.auth.tenantId) return notFound(res);
    if (!req.is("application/json")) return res.status(415).json({ error: "JSON required" });
    const actor: Actor = { tenantId: req.auth.tenantId, userId: req.auth.userId };
    h(actor, req).then(
      out => (out ? res.json(out) : res.status(400).json({ error: "Invalid request" })),
      next,
    );
  });
  const route = (path: string, h: Handler) => direct(path, (actor, req) => tenantTx(tx => h(tx, actor, req.body)));

  // The caller's own unrevoked, unexpired standing permissions, plus the
  // epoch and (with `context`) the principal a grant must match right now.
  route("/list", async (tx, actor, body) => {
    const parsed = listBody.safeParse(body ?? {});
    if (!parsed.success) return null;
    // Lock order as the writers and checkPermission: authority rows first,
    // then the epoch row (their AFTER triggers bump it), so no deadlock.
    const role = parsed.data.context ? await roleFor(tx, actor, parsed.data.context) : null;
    const policyRevision = await currentPolicyRevision(tx, actor.tenantId);
    if (policyRevision === null) throw new Error("policy epoch unavailable");
    const { entries, truncated, next } = await listSitePermissions(tx, actor, { after: parsed.data.after });
    const bindings = await checkBindings(tx, actor, entries);
    const principal = role && parsed.data.context ? { ...actor, ...parsed.data.context, ...role, policyRevision } : null;
    return {
      policyRevision,
      principal,
      entries: entries.map(e => ({ ...e, expiresAt: e.expiresAt.getTime(),
        ...(e.verified ? { check: bindings.get(e.decisionId) ?? null } : {}) })),
      truncated,
      next,
    };
  });

  // Per read. checkPermission re-derives the role snapshot, the epoch, the
  // stored scope hash, the channel and the user's revoke counter; any mismatch
  // is `allowed: false`.
  route("/check", async (tx, actor, body) => {
    const parsed = checkBody.safeParse(body);
    if (!parsed.success) return null;
    const allowed = await checkPermission(tx, { ...parsed.data.authority, ...actor }, parsed.data.decisionId);
    return { allowed, policyRevision: await currentPolicyRevision(tx, actor.tenantId) };
  });

  // Actor-only: needs no current role, so a demoted user can still revoke.
  // Ends every permission the caller saved so far (per-user revoke counter). The
  // policy revision and the other users' permissions do not move.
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

  // Asks the user on this computer or on their paired phone. `asked: null` is one
  // answer for every refusal (no live run, supervised agent, open question, no phone).
  direct("/request", async (actor, req) => {
    const parsed = permissionRequest.safeParse(req.body);
    return parsed.success ? { asked: await askSitePermission(req, actor, parsed.data) } : null;
  });

  // The answer of the caller's own question, taken once.
  direct("/claim", async (actor, req) => {
    const parsed = revokeBody.safeParse(req.body);
    return parsed.success ? await claimSitePermission(actor, parsed.data.decisionId) : null;
  });

  // OTO-02 (APPROVALS_WAIT, OFF = 404): a question that waits is opened for each try of an answer, and taken back by who asked.
  r.post(["/open", "/withdraw"], (_req, res, next) => (approvalsWait() ? next() : notFound(res)));
  direct("/open", async (actor, req) => {
    const parsed = revokeBody.safeParse(req.body);
    return parsed.success ? { opened: await openSiteQuestion(actor, parsed.data.decisionId) } : null;
  });
  direct("/withdraw", async (actor, req) => {
    const parsed = revokeBody.safeParse(req.body);
    return parsed.success ? { withdrawn: await withdrawSiteQuestion(actor, parsed.data.decisionId) } : null;
  });

  return r;
}
