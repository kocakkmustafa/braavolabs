import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import {
  claimSchema, effectHash, enrollSchema, fresh, reportSchema, settleSchema, statement, verifyStatement,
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
const uuid = z.string().uuid();
export const executorContractEnabled = () => assignmentsEnabled() && process.env.EXECUTOR_CONTRACT === "true";

const audit = (tx: Tx, a: Actor, action: string, ref: string) => tx.activityLog.create({ select: { id: true }, data: {
  tenantId: a.tenantId, actor: a.userId, action: "executor." + action, resource: "executor",
  resourceId: createHash("sha256").update("braavo.audit.executor.v1:" + ref).digest("hex"),
} });

const unique = (err: unknown) => (err as { code?: string })?.code === "P2002";

// Locks the active credential row for the rest of the transaction (no-op
// write). A concurrent revocation either waits for us and then ends the
// assignment we created, or commits first and makes this fail. Never read
// a key outside the transaction that uses it.
async function lockedKey(tx: Tx, a: Actor, computerId: string, keyId: string) {
  const where = { computerId, keyId, tenantId: a.tenantId, userId: a.userId, revokedAt: null };
  if ((await tx.executorCredential.updateMany({ where, data: { keyId } })).count !== 1) return null;
  return (await tx.executorCredential.findFirst({ where, select: { publicKey: true } }))?.publicKey ?? null;
}

function guarded<T>(tenantId: string, work: (tx: Tx) => Promise<T | null>) {
  return scoped(tenantId, work).catch(err => {
    if (unique(err)) return null;
    // Serialization failure or lost lock race: fail closed, caller must not retry blindly.
    const e = err as { code?: string; meta?: { code?: string } };
    if (e?.code === "P2034" || (e?.code === "P2010" && (e.meta?.code === "40001" || e.meta?.code === "40P01"))) return null;
    throw err;
  });
}

// Proof of possession only. The enrolling authority is the authenticated
// owner session. An independent provisioning issuer is still open (see
// executor-contract.md); keep EXECUTOR_CONTRACT off until it exists.
export async function enrollExecutor(actor: Actor, body: unknown, now = Date.now()) {
  if (!executorContractEnabled()) return null;
  const parsed = enrollSchema.safeParse(body);
  if (!parsed.success || !fresh(parsed.data.issuedAtMs, now)) return null;
  const b = parsed.data;
  if (!await verifyStatement(b.publicKey, b.signature, statement.enroll(actor, b))) return null;
  return guarded(actor.tenantId, async tx => {
    if (!await tx.user.findFirst({ where: { id: actor.userId, tenantId: actor.tenantId }, select: { id: true } })) return null;
    await tx.executorCredential.create({ data: {
      computerId: b.computerId, keyId: b.keyId, publicKey: b.publicKey, tenantId: actor.tenantId, userId: actor.userId,
    } });
    await audit(tx, actor, "enroll", b.computerId);
    return { computerId: b.computerId, keyId: b.keyId };
  });
}

// Permanent. Ends every live assignment of the computer. Unsettled effects
// stay dispatched and read back as unknown. Never re-dispatched.
export async function revokeExecutor(actor: Actor, computerId: string) {
  if (!executorContractEnabled() || !uuid.safeParse(computerId).success) return false;
  return (await guarded(actor.tenantId, async tx => {
    const done = await tx.executorCredential.updateMany({ where: {
      computerId, tenantId: actor.tenantId, userId: actor.userId, revokedAt: null,
    }, data: { revokedAt: new Date() } });
    if (done.count !== 1) return null;
    await tx.executionAssignment.updateMany({ where: { tenantId: actor.tenantId, computerId, ended: false }, data: { ended: true } });
    await audit(tx, actor, "revoke", computerId);
    return true;
  })) === true;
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
    return await reportIn(tx, channel, b.assignmentId, b.sequence, b.event) || null;
  })) === true;
}

// Exact effect dispatcher. Server side only, after the executor has
// acknowledged the live assignment. One effect per assignment: a second
// call, an ambiguous transport or a timeout never dispatches again.
export async function dispatchEffect(actor: Actor, assignmentId: string) {
  if (!executorContractEnabled() || !uuid.safeParse(assignmentId).success) return null;
  return guarded(actor.tenantId, async tx => {
    const a = await tx.executionAssignment.findFirst({ where: {
      id: assignmentId, tenantId: actor.tenantId, userId: actor.userId, ended: false,
      sequence: { gt: 0 }, expiresAt: { gt: new Date() },
    } });
    if (!a) return null;
    // The credential must still be live and is locked through the insert.
    const credential = await tx.executorCredential.findFirst({ where: {
      computerId: a.computerId, tenantId: actor.tenantId, userId: actor.userId, revokedAt: null,
    }, select: { keyId: true } });
    if (!credential || !await lockedKey(tx, actor, a.computerId, credential.keyId)) return null;
    const binding: AttemptBinding = { ...actor, runId: a.runId, stepId: a.stepId, attempt: a.attempt,
      sessionId: a.sessionId, revision: Number(a.revision) };
    if (!await current(tx, binding)) return null;
    const step = await tx.runStep.findFirst({ where: { id: a.stepId, runId: a.runId, run: { tenantId: actor.tenantId } },
      select: { stepIndex: true, name: true, input: true } });
    if (!step) return null;
    const hash = effectHash(binding, step);
    const effect = await tx.executionEffect.create({ data: { tenantId: actor.tenantId, assignmentId: a.id, effectHash: hash },
      select: { id: true } });
    await audit(tx, actor, "dispatch", effect.id);
    return { effectId: effect.id, effectHash: hash, assignmentId: a.id, computerId: a.computerId,
      runId: a.runId, stepId: a.stepId, attempt: a.attempt.toISOString(), sessionId: a.sessionId,
      revision: Number(a.revision), step: { stepIndex: step.stepIndex, name: step.name, input: step.input } };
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
    return readIn(tx, actor, effect.id);
  });
}

async function readIn(tx: Tx, actor: Actor, effectId: string) {
  const e = await tx.executionEffect.findFirst({ where: {
    id: effectId, tenantId: actor.tenantId, assignment: { tenantId: actor.tenantId, userId: actor.userId },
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
  if (!executorContractEnabled() || !uuid.safeParse(effectId).success) return null;
  return guarded(actor.tenantId, tx => readIn(tx, actor, effectId));
}
