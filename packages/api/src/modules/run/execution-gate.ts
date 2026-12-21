import { pairingAuthority, type AuthorityTransaction } from "../../lib/device-credential-store";
import { runWithTenant } from "../../lib/tenant-context";
import { computeActionHash } from "../approval/exact-action";
import { consumeExecutionGrant, executionAction, type Effect } from "./execution-grant";
import { uuidSchema, type Actor } from "./executor-contract";
import { readAssignedWork, readSettlement } from "./executor-dispatch";
import { scoped } from "./execution-assignment";

// BRA-428 MOB-04 b: the executor side of the MOB-02 execution grant. While
// EXECUTION_GRANTS is "true" a dispatched effect reaches its computer only
// after the owner's phone-approved grant for exactly that effect has been
// consumed once in the database (consume_execution_grant, keyed by the
// effect), and a settlement is recorded, or a settled outcome believed, only
// when such a consumed grant binds that same effect. Anything else refuses:
// no grant, a grant for another effect, computer or assignment, a replayed
// or revoked grant, no pairing executor. Flag off: the MOB-04 contract is
// unchanged. Fail closed: an unproven effect stays unknown, never success.
export const executionGrantsRequired = () => process.env.EXECUTION_GRANTS === "true";

type Readback = NonNullable<Awaited<ReturnType<typeof readSettlement>>>;
type Bound = Pick<Readback, "effectId" | "effectHash" | "assignmentId" | "computerId" | "runId" | "stepId" | "attempt" |
  "sessionId">;

const effectOf = (r: Bound): Effect => ({ effectId: r.effectId, effectHash: r.effectHash, assignmentId: r.assignmentId,
  computerId: r.computerId, runId: r.runId, stepId: r.stepId, attemptMs: Date.parse(r.attempt), sessionId: r.sessionId });

type Grant = {
  approvalId: string; runId: string; relaySessionId: string; localActionId: string; actionHash: string;
  expiresAt: Date; revokedAt: Date | null; approval: { status: string; consumedAt: Date | null };
};

// The owner's grants for one assignment, read by the pairing role (the only
// role that sees paired_approvals). At most a handful: one live grant per
// assignment is enforced at issue.
function grantsFor(transaction: AuthorityTransaction, actor: Actor, assignmentId: string): Promise<Grant[]> {
  return runWithTenant(actor.tenantId, () => transaction(tx => tx.pairedApproval.findMany({
    where: { tenantId: actor.tenantId, recipientUserId: actor.userId, localTaskId: assignmentId },
    select: { approvalId: true, runId: true, relaySessionId: true, localActionId: true, actionHash: true,
      expiresAt: true, revokedAt: true, approval: { select: { status: true, consumedAt: true } } },
    orderBy: { approvalId: "asc" }, take: 16,
  })));
}

// The grant's stored action hash equals the execution review rebuilt from
// this exact server effect: tool, tenant, approval run, relay session, local
// ids and every effect field (id, hash, assignment, computer, run, step,
// attempt, work session). Any other effect gives other bytes.
export function grantBindsEffect(tenantId: string, grant: Pick<Grant, "runId" | "relaySessionId" | "localActionId" |
  "actionHash">, effect: Bound): boolean {
  try {
    const e = effectOf(effect);
    return computeActionHash(executionAction(tenantId, grant.runId, { op: "execute", relaySessionId: grant.relaySessionId,
      localTaskId: e.assignmentId, localActionId: grant.localActionId, effect: e })) === grant.actionHash;
  } catch {
    return false;
  }
}

// consumed_at on an execution grant is stamped only by the pairing role's
// definer, together with the effect-keyed consumption row.
const consumed = (g: Grant) => g.approval.status === "APPROVED" && g.approval.consumedAt !== null;

async function consumedGrantFor(transaction: AuthorityTransaction, actor: Actor, effect: Bound) {
  const grants = await grantsFor(transaction, actor, effect.assignmentId);
  return grants.find(g => consumed(g) && grantBindsEffect(actor.tenantId, g, effect)) ?? null;
}

// The executor assignment lease (executor-contract.md: 15 s).
const leaseMs = 15_000;
const minDate = (...d: Date[]) => new Date(Math.min(...d.map(x => x.getTime())));

export type ReleasedWork = NonNullable<Awaited<ReturnType<typeof readAssignedWork>>> & {
  grant?: { approvalId: string; startBy: string };
};

// GET /assignments/:id/effect. With grants required, the computer names its
// connection (the one it signed the claim with); the work is returned only
// after a grant bound to this effect was consumed once for this computer and
// connection, together with `grant.startBy`: the computer must not begin the
// effect at or after it. A repeated read by the same connection after a lost
// reply gets the same work under the already consumed grant (never a second
// consumption). null (204) while no approved grant exists or on any refusal.
export async function releaseAssignedWork(actor: Actor, assignmentId: string, computerId: string, connectionId: string,
  transaction: AuthorityTransaction | undefined = pairingAuthority(), now = () => Date.now()): Promise<ReleasedWork | null> {
  if (!executionGrantsRequired()) return readAssignedWork(actor, assignmentId, computerId);
  if (!transaction || !uuidSchema.safeParse(connectionId).success) return null;
  const work = await readAssignedWork(actor, assignmentId, computerId);
  if (!work || work.assignmentId !== assignmentId || work.computerId !== computerId) return null;
  const lease = await scoped(actor.tenantId, tx => tx.executionAssignment.findFirst({ where: {
    id: assignmentId, tenantId: actor.tenantId, userId: actor.userId, computerId, connectionId, ended: false,
  }, select: { expiresAt: true } }));
  if (!lease) return null;
  const serve = (approvalId: string, startBy: Date): ReleasedWork | null =>
    startBy.getTime() > now() ? { ...work, grant: { approvalId, startBy: startBy.toISOString() } } : null;
  // Re-read after a lost reply: the grant was consumed for this effect and is
  // not revoked since. The definer's horizon is not stored, so the re-read
  // never extends past what it can have been: the grant expiry, the current
  // lease and one lease length after the consumption (the definer's horizon
  // includes the assignment lease as it was then). Session and run deadlines
  // are not re-evaluated here.
  const reread = (g: Grant | null) => g && !g.revokedAt && g.approval.consumedAt
    ? serve(g.approvalId, minDate(g.expiresAt, lease.expiresAt, new Date(g.approval.consumedAt.getTime() + leaseMs)))
    : null;

  const grants = await grantsFor(transaction, actor, assignmentId);
  const done = grants.find(g => consumed(g) && grantBindsEffect(actor.tenantId, g, work));
  if (done) return reread(done);
  for (const g of grants) {
    if (g.revokedAt || g.approval.status !== "APPROVED" || g.approval.consumedAt ||
        !grantBindsEffect(actor.tenantId, g, work)) continue;
    const horizon = await runWithTenant(actor.tenantId, () => consumeExecutionGrant(transaction, {
      owner: actor, approvalId: g.approvalId, effectId: work.effectId, computerId, connectionId }));
    if (horizon) return serve(g.approvalId, horizon);
  }
  // A concurrent read (another grant for the same effect) may have consumed
  // first: the effect's one consumption then covers this connection too.
  return reread(await consumedGrantFor(transaction, actor, work));
}

// settleEffect: the computer may record a result only for an effect that is
// still unknown, assigned to that computer, and released under a consumed
// grant bound to exactly that effect. A later revocation of the grant does
// not block recording what happened.
export async function settlementBound(actor: Actor, effectId: string, computerId: string,
  transaction: AuthorityTransaction | undefined = pairingAuthority()): Promise<boolean> {
  if (!transaction) return false;
  try {
    const r = await readSettlement(actor, effectId);
    if (!r || r.status !== "unknown" || r.effectId !== effectId || r.computerId !== computerId) return false;
    return (await consumedGrantFor(transaction, actor, r)) !== null;
  } catch {
    return false;
  }
}

// Worker: a settled result counts only if a consumed grant binds the same
// effect (id, hash, assignment, computer, attempt). Otherwise the effect and
// the result record do not match and the outcome is not believed. null: a
// transient read error, decide on a later poll (never success meanwhile).
export async function resultBound(actor: Actor, effectId: string,
  transaction: AuthorityTransaction | undefined = pairingAuthority()): Promise<boolean | null> {
  if (!transaction) return false;
  try {
    const r = await readSettlement(actor, effectId);
    if (!r || r.status !== "settled" || r.effectId !== effectId) return false;
    return (await consumedGrantFor(transaction, actor, r)) !== null;
  } catch {
    return null;
  }
}
