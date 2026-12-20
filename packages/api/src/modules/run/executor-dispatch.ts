import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import {
  claimSchema, effectHash, enrollSchema, fresh, reportSchema, settleSchema, statement, uuidSchema, verifyStatement,
  type Actor, type AttemptBinding,
} from "./executor-contract";
import { current, enabled as assignmentsEnabled, reportIn, reserveIn, scoped } from "./execution-assignment";

// BRA-428 G21 executor contract. Internal and unmounted: no route, no
// client, no worker calls this yet. The caller passes `actor` from a
// server-authenticated owner session (req.auth) and, for claims, the
// attempt binding from server state, never from the executor's body.
// Every executor statement is ES256 signed by the enrolled computer key.
// Location, assignment, dispatch and settlement grant no spend, approval
// or review authority and are not a paired decision.
type Tx = Prisma.TransactionClient;
export const executorContractEnabled = () => assignmentsEnabled() && process.env.EXECUTOR_CONTRACT === "true";

const audit = (tx: Tx, a: Actor, action: string, ref: string) => tx.activityLog.create({ select: { id: true }, data: {
  tenantId: a.tenantId, actor: a.userId, action: "executor." + action, resource: "executor",
  resourceId: createHash("sha256").update("braavo.audit.executor.v1:" + ref).digest("hex"),
} });

const code = (err: unknown) => err as { code?: string; meta?: { code?: string } } | undefined;
const unique = (err: unknown) => code(err)?.code === "P2002";
const conflict = (err: unknown) => {
  const e = code(err);
  return e?.code === "P2034" || (e?.code === "P2010" && (e.meta?.code === "40001" || e.meta?.code === "40P01"));
};

// Share-locks the active credential row for the rest of the transaction
// without writing it. A revocation that commits first makes this return
// null or fail with a serialization error. A revocation that starts later
// waits for this transaction, then (read committed) ends what it created.
async function lockedKey(tx: Tx, a: Actor, computerId: string, keyId: string) {
  const [row] = await tx.$queryRaw<{ public_key: string }[]>`
    SELECT public_key FROM executor_credentials
    WHERE computer_id = ${computerId}::uuid AND key_id = ${keyId} AND tenant_id = ${a.tenantId}
      AND user_id = ${a.userId} AND revoked_at IS NULL
    FOR SHARE`;
  return row?.public_key ?? null;
}

// Lost races and duplicates fail closed as null. A null is never success
// and never permission to dispatch again; settle and report may be resent
// safely because both are once-only in the database.
function guarded<T>(tenantId: string, work: (tx: Tx) => Promise<T | null>) {
  return scoped(tenantId, work).catch(err => {
    if (unique(err) || conflict(err)) return null;
    throw err;
  });
}

// Proof of possession by the same owner eligibility as device pairing
// (verified email, ADMIN or OWNER). An independent provisioning issuer is
// still open (executor-contract.md); keep EXECUTOR_CONTRACT off until then.
export async function enrollExecutor(actor: Actor, body: unknown, now = Date.now()) {
  if (!executorContractEnabled()) return null;
  const parsed = enrollSchema.safeParse(body);
  if (!parsed.success || !fresh(parsed.data.issuedAtMs, now)) return null;
  const b = parsed.data;
  if (!await verifyStatement(b.publicKey, b.signature, statement.enroll(actor, b))) return null;
  return guarded(actor.tenantId, async tx => {
    const [owner] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM users WHERE id = ${actor.userId} AND tenant_id = ${actor.tenantId}
        AND email_verified_at IS NOT NULL AND role IN ('ADMIN','OWNER') FOR SHARE`;
    if (!owner) return null;
    await tx.executorCredential.create({ data: {
      computerId: b.computerId, keyId: b.keyId, publicKey: b.publicKey, tenantId: actor.tenantId, userId: actor.userId,
    } });
    await audit(tx, actor, "enroll", b.computerId);
    return { computerId: b.computerId, keyId: b.keyId };
  });
}

// Permanent. Read committed so the second statement sees every assignment
// committed by an operation that held the credential lock. Ends all live
// assignments of the computer; unsettled effects stay unknown and are never
// re-dispatched. "conflict" means not revoked yet: the caller retries.
export async function revokeExecutor(actor: Actor, computerId: string): Promise<"revoked" | "absent" | "conflict" | null> {
  if (!executorContractEnabled() || !uuidSchema.safeParse(computerId).success) return null;
  const { tenantId, userId } = actor;
  for (let tries = 0; tries < 3; tries++) {
    try {
      return await runWithTenant(tenantId, () => tenantTx(async tx => {
        const done = await tx.executorCredential.updateMany({
          where: { computerId, tenantId, userId, revokedAt: null }, data: { revokedAt: new Date() },
        });
        if (done.count !== 1) return "absent" as const;
        await tx.executionAssignment.updateMany({ where: { tenantId, userId, computerId, ended: false }, data: { ended: true } });
        await audit(tx, actor, "revoke", computerId);
        return "revoked" as const;
      }, { isolationLevel: "ReadCommitted" }));
    } catch (err) {
      if (!conflict(err)) throw err;
    }
  }
  return "conflict";
}

// Single assignment: at most one computer per exact step attempt, never
// reassigned. Signed over tenant, user, run, step, attempt, session and revision.
export async function claimAssignment(actor: Actor, attempt: AttemptBinding, body: unknown, now = Date.now()) {
  if (!executorContractEnabled() || attempt.tenantId !== actor.tenantId || attempt.userId !== actor.userId) return null;
  const parsed = claimSchema.safeParse(body);
  if (!parsed.success || !fresh(parsed.data.issuedAtMs, now)) return null;
  const b = parsed.data;
  return guarded(actor.tenantId, async tx => {
    const key = await lockedKey(tx, actor, b.computerId, b.keyId);
    if (!key || !await verifyStatement(key, b.signature, statement.claim(attempt, b))) return null;
    const id = await reserveIn(tx, attempt, { ...actor, computerId: b.computerId, connectionId: b.connectionId });
    if (id) await audit(tx, actor, "claim", id);
    return id;
  });
}

export async function reportAssignment(actor: Actor, body: unknown, now = Date.now()) {
  if (!executorContractEnabled()) return false;
  const parsed = reportSchema.safeParse(body);
  if (!parsed.success || !fresh(parsed.data.issuedAtMs, now)) return false;
  const b = parsed.data;
  return (await guarded(actor.tenantId, async tx => {
    const key = await lockedKey(tx, actor, b.computerId, b.keyId);
    if (!key || !await verifyStatement(key, b.signature, statement.report(actor, b))) return null;
    const channel = { ...actor, computerId: b.computerId, connectionId: b.connectionId };
    if (!await reportIn(tx, channel, b.assignmentId, b.sequence, b.event)) return null;
    if (b.event === "end") await audit(tx, actor, "end", b.assignmentId);
    return true;
  })) === true;
}

// Exact effect dispatcher. Server side only, after the executor has
// acknowledged the live assignment. One effect per assignment, and none
// while an earlier attempt of the same step is still unsettled: unknown is
// never permission to run the step's effect again. A timeout or an
// ambiguous transport never dispatches again; use readDispatch.
export async function dispatchEffect(actor: Actor, assignmentId: string) {
  if (!executorContractEnabled() || !uuidSchema.safeParse(assignmentId).success) return null;
  const { tenantId, userId } = actor;
  return guarded(tenantId, async tx => {
    // Lock order matches revoke, report and the run/step triggers: key, then
    // run/step/session (current), then the assignment row last.
    const seen = await tx.executionAssignment.findFirst({ where: { id: assignmentId, tenantId, userId, ended: false },
      select: { computerId: true } });
    if (!seen) return null;
    const credential = await tx.executorCredential.findFirst({ where: {
      computerId: seen.computerId, tenantId, userId, revokedAt: null,
    }, select: { keyId: true } });
    if (!credential || !await lockedKey(tx, actor, seen.computerId, credential.keyId)) return null;
    const pre = await tx.executionAssignment.findFirst({ where: { id: assignmentId, tenantId, userId, ended: false } });
    if (!pre || !await current(tx, { ...actor, runId: pre.runId, stepId: pre.stepId, attempt: pre.attempt,
      sessionId: pre.sessionId, revision: Number(pre.revision) })) return null;
    const [a] = await tx.$queryRaw<{ id: string; run_id: string; step_id: string; attempt: Date; session_id: string;
      revision: bigint; computer_id: string }[]>`
      SELECT id, run_id, step_id, attempt, session_id, revision, computer_id FROM execution_assignments
      WHERE id = ${assignmentId}::uuid AND tenant_id = ${tenantId} AND user_id = ${userId}
        AND computer_id = ${seen.computerId}::uuid AND revision = ${pre.revision}
        AND NOT ended AND sequence > 0 AND expires_at > clock_timestamp()
      FOR UPDATE`;
    if (!a) return null;
    const binding: AttemptBinding = { ...actor, runId: a.run_id, stepId: a.step_id, attempt: a.attempt,
      sessionId: a.session_id, revision: Number(a.revision) };
    if (await tx.executionEffect.findFirst({ where: { tenantId, settledAt: null,
      assignment: { tenantId, runId: a.run_id, stepId: a.step_id } }, select: { id: true } })) return null;
    const step = await tx.runStep.findFirst({ where: { id: a.step_id, runId: a.run_id, run: { tenantId } },
      select: { stepIndex: true, name: true, input: true } });
    if (!step) return null;
    const hash = effectHash(binding, step);
    const effect = await tx.executionEffect.create({ data: { tenantId, assignmentId: a.id, effectHash: hash },
      select: { id: true } });
    await audit(tx, actor, "dispatch", effect.id);
    return { effectId: effect.id, effectHash: hash, assignmentId: a.id, computerId: a.computer_id,
      runId: a.run_id, stepId: a.step_id, attempt: a.attempt.toISOString(), sessionId: a.session_id,
      revision: binding.revision, step: { stepIndex: step.stepIndex, name: step.name, input: step.input } };
  });
}

// Once-only settlement by the same computer, key and connection that hold
// the assignment. The effect hash is read from the server, never the body.
export async function settleEffect(actor: Actor, body: unknown, now = Date.now()) {
  if (!executorContractEnabled()) return null;
  const parsed = settleSchema.safeParse(body);
  if (!parsed.success || !fresh(parsed.data.issuedAtMs, now)) return null;
  const b = parsed.data;
  return guarded(actor.tenantId, async tx => {
    const effect = await tx.executionEffect.findFirst({ where: {
      id: b.effectId, tenantId: actor.tenantId, settledAt: null,
      assignment: { tenantId: actor.tenantId, userId: actor.userId, computerId: b.computerId, connectionId: b.connectionId },
    }, select: { id: true, effectHash: true, assignmentId: true } });
    if (!effect) return null;
    const key = await lockedKey(tx, actor, b.computerId, b.keyId);
    if (!key || !await verifyStatement(key, b.signature, statement.settle(actor, {
      ...b, assignmentId: effect.assignmentId, effectHash: effect.effectHash,
    }))) return null;
    const done = await tx.executionEffect.updateMany({ where: { id: effect.id, tenantId: actor.tenantId, settledAt: null },
      data: { settledAt: new Date(), outcome: b.outcome, resultHash: b.resultHash } });
    if (done.count !== 1) return null;
    await tx.executionAssignment.updateMany({ where: { id: effect.assignmentId, tenantId: actor.tenantId, ended: false },
      data: { ended: true } });
    await audit(tx, actor, "settle", effect.id);
    return readIn(tx, actor, { id: effect.id });
  });
}

async function readIn(tx: Tx, actor: Actor, by: { id: string } | { assignmentId: string }) {
  const e = await tx.executionEffect.findFirst({ where: {
    ...by, tenantId: actor.tenantId, assignment: { tenantId: actor.tenantId, userId: actor.userId },
  }, include: { assignment: true } });
  if (!e) return null;
  const a = e.assignment;
  const base = { effectId: e.id, effectHash: e.effectHash, assignmentId: a.id, computerId: a.computerId,
    runId: a.runId, stepId: a.stepId, attempt: a.attempt.toISOString(), sessionId: a.sessionId,
    dispatchedAt: e.dispatchedAt.toISOString() };
  // Unsettled is unknown, never success, failure or permission to retry.
  if (!e.settledAt || !e.outcome || !e.resultHash) return { status: "unknown" as const, ...base };
  return { status: "settled" as const, ...base, outcome: e.outcome as "succeeded" | "failed",
    resultHash: e.resultHash, settledAt: e.settledAt.toISOString() };
}

// Settlement readback for consumers (MOB-02 execution grant, MOB-05, OTO-06, EK2-04).
export async function readSettlement(actor: Actor, effectId: string) {
  if (!executorContractEnabled() || !uuidSchema.safeParse(effectId).success) return null;
  return guarded(actor.tenantId, tx => readIn(tx, actor, { id: effectId }));
}

// Recovery after a lost dispatch reply: the effect of one assignment, if any.
export async function readDispatch(actor: Actor, assignmentId: string) {
  if (!executorContractEnabled() || !uuidSchema.safeParse(assignmentId).success) return null;
  return guarded(actor.tenantId, tx => readIn(tx, actor, { assignmentId }));
}
