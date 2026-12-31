import { pairingAuthority, type AuthorityTransaction } from "../../lib/device-credential-store";
import { runWithTenant } from "../../lib/tenant-context";
import { computeActionHash } from "../approval/exact-action";
import { consumeExecutionGrant, executionAction, grantReviews, signedInputs, type Effect } from "./execution-grant";
import { uuidSchema, type Actor } from "./executor-contract";
import { readAssignedWork, readSettlement, signDispatch, verifyFetch, withoutSeat } from "./executor-dispatch";
import { effectInputRefused, effectInputSchema, effectReviewed, grantShows, isEffect } from "./effect-input";
import { grantClockIn } from "../approval/grant-clock";
import { closeGrantAnchor } from "./execution-grant-request";
import { scoped } from "./execution-assignment";
import { isProposal, liveProposal } from "./proposal-run";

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

// MOB-04 c: the dedicated run-worker process (worker.ts) believes a settled
// result only through the pairing executor (resultBound). With grants
// required it configures the same aicos_pairing executor as the API
// (PAIRING_DATABASE_URL, bootstrapPairing) or refuses to start, so a
// settled result is never left unbound there for want of an executor.
// Returns how to close that executor's connections after the last job.
export async function bootstrapWorkerPairing(
  bootstrap = async () => (await import("../../lib/pairing-bootstrap")).bootstrapPairing()) {
  if (!executionGrantsRequired()) return null;
  const opened = pairingAuthority() ? null : await bootstrap();
  if (!pairingAuthority()) throw new Error("Execution grants require the pairing executor");
  return { disconnect: async () => { await opened?.disconnect(); } };
}

type Readback = NonNullable<Awaited<ReturnType<typeof readSettlement>>>;
type Bound = Pick<Readback, "effectId" | "effectHash" | "assignmentId" | "computerId" | "runId" | "stepId" | "attempt" |
  "sessionId">;

const effectOf = (r: Bound): Effect => ({ effectId: r.effectId, effectHash: r.effectHash, assignmentId: r.assignmentId,
  computerId: r.computerId, runId: r.runId, stepId: r.stepId, attemptMs: Date.parse(r.attempt), sessionId: r.sessionId });

type Grant = {
  approvalId: string; runId: string; relaySessionId: string; localActionId: string; actionHash: string;
  expiresAt: Date; revokedAt: Date | null; approval: { status: string; consumedAt: Date | null };
  // BIL-02: the readable review the grant carries, if any. Private text.
  review?: unknown;
};

// The owner's grants for one assignment, read by the pairing role (the only
// role that sees paired_approvals). At most a handful: one live grant per
// assignment is enforced at issue.
function grantsFor(transaction: AuthorityTransaction, actor: Actor, assignmentId: string): Promise<Grant[]> {
  return runWithTenant(actor.tenantId, () => transaction(async tx => {
    const rows = await tx.pairedApproval.findMany({
    where: { tenantId: actor.tenantId, recipientUserId: actor.userId, localTaskId: assignmentId },
    select: { approvalId: true, runId: true, relaySessionId: true, localActionId: true, actionHash: true,
      expiresAt: true, revokedAt: true, approval: { select: { status: true, consumedAt: true } } },
    // Newest first: old rejected or expired grants never hide a new one.
    orderBy: { approval: { createdAt: "desc" } }, take: 16,
    });
    const reviews = await grantReviews(tx, actor.tenantId, rows.map(row => row.approvalId));
    return rows.map(row => ({ ...row, review: reviews.get(row.approvalId) }));
  }));
}

// The grant's stored action hash equals the execution review rebuilt from
// this exact server effect: tool, tenant, approval run, relay session, local
// ids and every effect field (id, hash, assignment, computer, run, step,
// attempt, work session), with the readable review it was issued with. Any
// other effect gives other bytes.
export function grantBindsEffect(tenantId: string, grant: Pick<Grant, "runId" | "relaySessionId" | "localActionId" |
  "actionHash" | "review">, effect: Bound): boolean {
  try {
    const e = effectOf(effect);
    return computeActionHash(executionAction(tenantId, grant.runId, { op: "execute", relaySessionId: grant.relaySessionId,
      localTaskId: e.assignmentId, localActionId: grant.localActionId, effect: e,
      ...(grant.review === undefined ? {} : { review: grant.review }) })) === grant.actionHash;
  } catch {
    return false;
  }
}

// consumed_at on an execution grant is stamped only by the pairing role's
// definer, together with the effect-keyed consumption row.
const consumed = (g: Grant) => g.approval.status === "APPROVED" && g.approval.consumedAt !== null;

async function consumedGrantFor(transaction: AuthorityTransaction, actor: Actor, effect: Bound,
  binds = (g: Grant) => grantBindsEffect(actor.tenantId, g, effect)) {
  const grants = await grantsFor(transaction, actor, effect.assignmentId);
  return grants.find(g => consumed(g) && binds(g)) ?? null;
}

/** What the phone said about one assignment so far (BIL-02). "used": the grant was consumed
 * and the work handed out, whatever became of it. Read by the pairing role; null: unreadable. */
export async function assignmentConsent(actor: Actor, assignmentId: string,
  transaction: AuthorityTransaction | undefined = pairingAuthority()): Promise<"open" | "used" | "declined" | "stopped" | "expired" | null> {
  if (!transaction) return null;
  const grants = await grantsFor(transaction, actor, assignmentId);
  if (grants.some(consumed)) return "used";
  const [last] = grants;
  if (!last) return "open";
  if (last.approval.status === "REJECTED") return "declined";
  if (last.revokedAt) return "stopped";
  return last.expiresAt <= await dbClock(actor.tenantId) ? "expired" : "open";
}

// The executor assignment lease (executor-contract.md: 15 s).
const leaseMs = 15_000;
const minDate = (...d: Date[]) => new Date(Math.min(...d.map(x => x.getTime())));

export type ReleasedWork = NonNullable<Awaited<ReturnType<typeof readAssignedWork>>> & {
  grant?: { approvalId: string; startBy: string; startWithinMs: number };
  proof?: Awaited<ReturnType<typeof signDispatch>>;
};

// MOB-04 c: the horizon is compared with the database clock (the clock the
// definer computed it with), never the API host's.
const dbClock = (tenantId: string) => scoped(tenantId, grantClockIn);

// GET /assignments/:id/effect. Flag off: `query.computerId` only (MOB-04).
// With grants required the query is the signed `fetch` proof of the enrolled
// computer key for the connection its claim signed (verifyFetch); a bare or
// forged connection id gets nothing. The work is returned only after a grant
// bound to this effect was consumed once for this computer and connection,
// together with `grant.startBy` (a database-clock instant) and
// `grant.startWithinMs` (startBy minus the database clock at reply): the
// computer must not begin the effect at or after either. A repeated read by
// the same connection after a lost reply gets the same work under the
// already consumed grant (never a second consumption). With a dispatch key
// configured the reply carries the platform's proof, which names that grant;
// nothing is signed without one. null (204) while no
// approved grant exists or on any refusal.
export async function releaseAssignedWork(actor: Actor, assignmentId: string, query: Record<string, unknown>,
  transaction: AuthorityTransaction | undefined = pairingAuthority(),
  clock: () => Promise<Date> = () => dbClock(actor.tenantId)): Promise<ReleasedWork | null> {
  if (!executionGrantsRequired()) {
    const open = await readAssignedWork(actor, assignmentId, String(query.computerId ?? ""));
    // Without grants nobody was shown a text, keys or a scroll: never handed out.
    return open && effectInputRefused(open.step.input) ? null : open;
  }
  if (!transaction) return null;
  const channel = await verifyFetch(actor, assignmentId, query);
  if (!channel) return null;
  const { computerId, connectionId } = channel;
  const work = await readAssignedWork(actor, assignmentId, computerId);
  if (!work || work.assignmentId !== assignmentId || work.computerId !== computerId) return null;
  const lease = await scoped(actor.tenantId, tx => tx.executionAssignment.findFirst({ where: {
    id: assignmentId, tenantId: actor.tenantId, userId: actor.userId, computerId, connectionId, ended: false,
  }, select: { expiresAt: true } }));
  if (!lease) return null;
  // BIL-02: a click whose point or picture is not the one the phone approved
  // is never released, and its execution grant is not spent on it.
  if (!await effectReviewed(transaction, actor, computerId, work.effectId, work.step.input)) return null;
  // BIL-02: and a text, keys or a scroll only under a grant that shows exactly them.
  const binds = (g: Grant) => grantBindsEffect(actor.tenantId, g, work) && grantShows(work.step.input, g.review);
  const serve = async (approvalId: string, startBy: Date): Promise<ReleasedWork | null> => {
    // The consumption locks the run of the action, not the run of the agent that asked: a Stop there, a scope taken
    // back or a seat that went (EK4-04) since the first look. The grant is spent, nothing is handed out. Asked for every
    // way out: a second fetch at the same moment may be served under the grant the first one used.
    if (isProposal(work.runId) && !await scoped(actor.tenantId, tx => liveProposal(tx, actor, work.runId))) return null;
    if (await withoutSeat(actor, work.runId)) return null;
    const within = startBy.getTime() - (await clock()).getTime();
    if (within <= 0) return null;
    const grant = { approvalId, startBy: startBy.toISOString(), startWithinMs: within };
    const proof = await signDispatch(actor, work, grant);
    return { ...work, grant, ...(proof ? { proof } : {}) };
  };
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
  const done = grants.find(g => consumed(g) && binds(g));
  if (done) return reread(done);
  for (const g of grants) {
    // A revoked or rejected grant can never be consumed: close its anchor.
    if (g.revokedAt || g.approval.status === "REJECTED") await closeGrantAnchor(actor, g.runId);
    if (g.revokedAt || g.approval.status !== "APPROVED" || g.approval.consumedAt || !binds(g)) continue;
    const horizon = await runWithTenant(actor.tenantId, () => consumeExecutionGrant(transaction, {
      owner: actor, approvalId: g.approvalId, effectId: work.effectId, computerId, connectionId }));
    if (horizon) {
      // The approval anchor run is needed WAITING_APPROVAL only up to this
      // commit; close it so it no longer holds the pipeline's scheduled ticks.
      await closeGrantAnchor(actor, g.runId);
      return serve(g.approvalId, horizon);
    }
  }
  // A concurrent read (another grant for the same effect) may have consumed
  // first: the effect's one consumption then covers this connection too.
  return reread(await consumedGrantFor(transaction, actor, work, binds));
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

/**
 * Was this carried out effect only sent to the app, without a look at what the app did with it? The same rule as in the
 * desktop (`reads_back`, computer_focus.rs): it counts a click, a scroll and keys in the background as done only when the
 * app showed the change; a text, and everything in front, is done when it was sent. The settlement is the same for both, so
 * the server takes the kind of action from its step and the background from what the phone signed. What cannot be read counts as
 * only sent. Other work (a command, a plain step) reports its own result: false.
 */
export async function onlySent(actor: Actor, effectId: string,
  transaction: AuthorityTransaction | undefined = pairingAuthority()): Promise<boolean> {
  try {
    const r = await readSettlement(actor, effectId);
    const row = r && await scoped(actor.tenantId, tx => tx.runStep.findFirst({ where: { id: r.stepId, runId: r.runId,
      run: { tenantId: actor.tenantId } }, select: { input: true } }));
    if (!r || !row) return true;
    if (!isEffect(row.input)) return false;
    const step = effectInputSchema.parse(row.input);
    if (step.op === "type" || !transaction) return true;
    // A click has its own review, with its picture; keys and a scroll have theirs in the consumed grant.
    if (step.op !== "click") {
      const grant = await consumedGrantFor(transaction, actor, r);
      return (grant?.review as { target?: { background?: unknown } } | undefined)?.target?.background !== true;
    }
    const approvalId = step.approvalId!;
    const signed = await runWithTenant(actor.tenantId, () => transaction(async tx => await tx.pairedApproval.count({ where: {
      approvalId, tenantId: actor.tenantId, recipientUserId: actor.userId } }) ? (await signedInputs(tx, actor.tenantId, [approvalId])).get(approvalId) : null));
    return (signed as { background?: unknown } | null | undefined)?.background !== true;
  } catch {
    return true;
  }
}
