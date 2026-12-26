import { createHash, type webcrypto } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { stopGateEnabled } from "../governance/scope-stop";
import {
  abandonedResultHash, abandonSchema, claimSchema, computerIdFor, effectHash, enrollSchema, fetchSchema, fresh, reportSchema,
  settleSchema, statement, uuidSchema, verifyStatement, dispatchProofTtlMs, dispatchStatement, dispatchVersion, stepDigest,
  type Actor, type AttemptBinding, type DispatchClaims,
} from "./executor-contract";
import { enrollmentCodeEnabled, spendEnrollmentCode } from "./enrollment-code";
import { effectInputRefused } from "./effect-input";
import { firstFetchUse } from "./fetch-once";
import { isSight } from "./look-input";
import { liveProposal } from "./proposal-run";
import { mayRunUseComputer } from "../team-seats/gate";
import { teamSeatsEnabled } from "../team-seats/settings";
import { current, enabled as assignmentsEnabled, endedBy, reportIn, reserveIn, scoped } from "./execution-assignment";

// BRA-428 G21 executor contract. Internal and unmounted: no route, no
// client, no worker calls this yet. The caller passes `actor` from a
// server-authenticated owner session (req.auth) and, for claims, the
// attempt binding from server state, never from the executor's body.
// Every executor statement is ES256 signed by the enrolled computer key.
// Location, assignment, dispatch and settlement grant no spend, approval
// or review authority and are not a paired decision.
type Tx = Prisma.TransactionClient;
export const executorContractEnabled = () => assignmentsEnabled() && process.env.EXECUTOR_CONTRACT === "true";

export const audit = (tx: Tx, a: Actor, action: string, ref: string) => tx.activityLog.create({ select: { id: true }, data: {
  tenantId: a.tenantId, actor: a.userId, action: "executor." + action, resource: "executor",
  resourceId: createHash("sha256").update("braavo.audit.executor.v1:" + ref).digest("hex"),
} });

const code = (err: unknown) => err as { code?: string; meta?: { code?: string } } | undefined;
const unique = (err: unknown) => code(err)?.code === "P2002";
export const conflict = (err: unknown) => {
  const e = code(err);
  return e?.code === "P2034" || (e?.code === "P2010" && (e.meta?.code === "40001" || e.meta?.code === "40P01"));
};

// Share-locks the active credential row for the rest of the transaction
// without writing it. A revocation that commits first makes this return
// null or fail with a serialization error. A revocation that starts later
// waits for this transaction, then (read committed) ends what it created.
export async function lockedKey(tx: Tx, a: Actor, computerId: string, keyId: string) {
  const [row] = await tx.$queryRaw<{ public_key: string }[]>`
    SELECT public_key FROM executor_credentials
    WHERE computer_id = ${computerId}::uuid AND key_id = ${keyId} AND tenant_id = ${a.tenantId}
      AND user_id = ${a.userId} AND revoked_at IS NULL
    FOR SHARE`;
  return row?.public_key ?? null;
}

// ONY-05: a global Stop or an agent lock covers this run (or its state cannot
// be read), so a computer gets nothing new of it: no claim, no dispatch, no
// released effect, no question to the phone. What a computer already did is
// still settled and reported. Always false while the switch is off.
export async function runStopped(tenantId: string, runId: string): Promise<boolean> {
  if (!stopGateEnabled()) return false;
  const { scopeStopRefusal } = await import("../governance/engine");
  return await runWithTenant(tenantId, () => scopeStopRefusal(runId, tenantId)) !== null;
}

// EK4-04: this run began by itself and the person whose computer it would use has no seat (any more). Asked anew at
// every step on the way to the computer, not remembered. Always false while TEAM_SEATS is off.
export const withoutSeat = async (actor: Actor, runId: string): Promise<boolean> =>
  teamSeatsEnabled() && !await scoped(actor.tenantId, tx => mayRunUseComputer(actor, runId, tx));

/** A computer gets nothing new of this run. */
export const runRefused = async (actor: Actor, runId: string): Promise<boolean> =>
  await runStopped(actor.tenantId, runId) || await withoutSeat(actor, runId);

// Same owner eligibility as device pairing: verified email, ADMIN or OWNER,
// share-locked for the rest of the transaction.
export async function eligibleOwner(tx: Tx, a: Actor) {
  const [owner] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE id = ${a.userId} AND tenant_id = ${a.tenantId}
      AND email_verified_at IS NOT NULL AND role IN ('ADMIN','OWNER') FOR SHARE`;
  return Boolean(owner);
}

// Lost races and duplicates fail closed as null. A null is never success
// and never permission to dispatch again; settle and report may be resent
// safely because both are once-only in the database.
export function guarded<T>(tenantId: string, work: (tx: Tx) => Promise<T | null>) {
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
  if (b.computerId !== computerIdFor(actor, b.publicKey)) return null;
  if (!await verifyStatement(b.publicKey, b.signature, statement.enroll(actor, b))) return null;
  if (enrollmentCodeEnabled()) {
    if (!b.code) return { error: "code_required" as const };
    if (!await spendEnrollmentCode(actor, b.computerId, b.code)) return { error: "code_invalid" as const };
  }
  return guarded(actor.tenantId, async tx => {
    if (!await eligibleOwner(tx, actor)) return null;
    await tx.executorCredential.create({ data: {
      computerId: b.computerId, keyId: b.keyId, publicKey: b.publicKey, tenantId: actor.tenantId, userId: actor.userId,
      app: b.app ?? null,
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
        await tx.executionAssignment.updateMany({ where: { tenantId, userId, computerId, ended: false }, data: endedBy("revoked") });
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
  if (await runRefused(actor, attempt.runId)) return null;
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

// One effect per step. A retry, resume or recovery opens a new run_steps
// row, and a pipeline edit can move a step to another position, so the
// block does not key on the row or the position:
// the rule keys on run and step name (computer steps must have unique names
// in their pipeline, enforced by executeStep and the offers):
// - while an effect of that step is unknown, it is not dispatched again;
// - once an effect of that step succeeded (also a late success), it is never
//   dispatched again; the worker adopts the earlier success instead.
// Failed and owner-abandoned effects do not block. Residual: renaming a step
// lifts its block, and two attempts live at the same instant are not
// serialized here (the runner opens a new row only after the previous one
// stopped running).
async function priorIn(tx: Tx, actor: Actor, runId: string, name: string) {
  const { tenantId } = actor;
  const unknown = await tx.executionEffect.findFirst({ where: { tenantId, settledAt: null,
    assignment: { tenantId, runId, step: { runId, name } } }, select: { id: true } });
  const done = await tx.executionEffect.findFirst({ where: { tenantId, outcome: "succeeded",
    assignment: { tenantId, runId, step: { runId, name } } }, orderBy: { settledAt: "asc" }, select: { id: true } });
  const succeeded = done ? await readIn(tx, actor, { id: done.id }) : null;
  return { unknown: Boolean(unknown), succeeded: succeeded?.status === "settled" ? succeeded : null };
}

// Earlier effects that decide a step's attempt (worker side).
export async function stepPrior(actor: Actor, runId: string, stepId: string) {
  if (!executorContractEnabled()) return null;
  return guarded(actor.tenantId, async tx => {
    const step = await tx.runStep.findFirst({ where: { id: stepId, runId, run: { tenantId: actor.tenantId } },
      select: { name: true } });
    return step ? priorIn(tx, actor, runId, step.name) : null;
  });
}

export async function assignmentRefused(actor: Actor, assignmentId: string): Promise<boolean> {
  if (!stopGateEnabled() && !teamSeatsEnabled()) return false;
  const a = await scoped(actor.tenantId, tx => tx.executionAssignment.findFirst({ where: { id: assignmentId,
    tenantId: actor.tenantId, userId: actor.userId }, select: { runId: true } }));
  return a !== null && runRefused(actor, a.runId);
}

// Exact effect dispatcher. Server side only, after the executor has
// acknowledged the live assignment. One effect per assignment, and none
// while an earlier attempt of the same step is still unsettled: unknown is
// never permission to run the step's effect again. A timeout or an
// ambiguous transport never dispatches again; use readDispatch.
export async function dispatchEffect(actor: Actor, assignmentId: string) {
  if (!executorContractEnabled() || !uuidSchema.safeParse(assignmentId).success) return null;
  const { tenantId, userId } = actor;
  if (await assignmentRefused(actor, assignmentId)) return null;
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
    const step = await tx.runStep.findFirst({ where: { id: a.step_id, runId: a.run_id, run: { tenantId } },
      select: { stepIndex: true, name: true, input: true } });
    if (!step || isSight(step.input) || effectInputRefused(step.input)) return null;
    const prior = await priorIn(tx, actor, a.run_id, step.name);
    if (prior.unknown || prior.succeeded) return null;
    const hash = effectHash(binding, step);
    const effect = await tx.executionEffect.create({ data: { tenantId, assignmentId: a.id, effectHash: hash },
      select: { id: true } });
    await audit(tx, actor, "dispatch", effect.id);
    return { effectId: effect.id, effectHash: hash, assignmentId: a.id, computerId: a.computer_id,
      runId: a.run_id, stepId: a.step_id, attempt: a.attempt.toISOString(), sessionId: a.session_id,
      revision: binding.revision, step: { stepIndex: step.stepIndex, name: step.name, input: step.input } };
  });
}

/**
 * EK4-04: closes a dispatched effect that never left the server, because the seat is gone. Only when that is proven:
 * grants are required and none was used. Effect and assignment are locked first, in the order the use of a grant and
 * a settlement lock them, so a yes cannot be used any more once this has looked. False: it was handed out, or nobody can tell; then only the
 * computer's settlement decides. Closed like an effect its owner gave up: never success, and it blocks no retry.
 */
export async function takeBackEffect(actor: Actor, effectId: string, assignmentId: string): Promise<boolean> {
  const gate = await import("./execution-gate");
  if (!executorContractEnabled() || !gate.executionGrantsRequired()) return false;
  const { tenantId, userId } = actor;
  return runWithTenant(tenantId, () => tenantTx(async tx => {
    await tx.$queryRaw`SELECT id FROM execution_effects
      WHERE id = ${effectId}::uuid AND assignment_id = ${assignmentId}::uuid AND tenant_id = ${tenantId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM execution_assignments
      WHERE id = ${assignmentId}::uuid AND tenant_id = ${tenantId} AND user_id = ${userId} FOR UPDATE`;
    const consent = await gate.assignmentConsent(actor, assignmentId);
    if (consent === null || consent === "used") return false;
    const done = await tx.executionEffect.updateMany({ where: { id: effectId, tenantId, settledAt: null,
      assignment: { id: assignmentId, tenantId, userId } },
    data: { settledAt: new Date(), outcome: "failed", resultHash: abandonedResultHash } });
    if (done.count !== 1) return false;
    await tx.executionAssignment.updateMany({ where: { id: assignmentId, tenantId, ended: false }, data: endedBy("settled") });
    await audit(tx, actor, "without_seat", effectId);
    return true;
  }, { isolationLevel: "ReadCommitted" }));
}

// Once-only settlement by the same computer, key and connection that hold
// the assignment. The effect hash is read from the server, never the body.
export async function settleEffect(actor: Actor, body: unknown, now = Date.now()) {
  if (!executorContractEnabled()) return null;
  const parsed = settleSchema.safeParse(body);
  if (!parsed.success || !fresh(parsed.data.issuedAtMs, now)) return null;
  const b = parsed.data;
  // MOB-04 b: with EXECUTION_GRANTS on, only an effect released under a
  // consumed grant bound to exactly this effect and computer may be settled.
  const gate = await import("./execution-gate");
  if (gate.executionGrantsRequired() && !await gate.settlementBound(actor, b.effectId, b.computerId)) return null;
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
      data: endedBy("settled") });
    await audit(tx, actor, "settle", effect.id);
    return readIn(tx, actor, { id: effect.id });
  });
}

async function readIn(tx: Tx, actor: Actor, by: { id: string } | { assignmentId: string }) {
  const e = await tx.executionEffect.findFirst({ where: {
    ...by, tenantId: actor.tenantId, assignment: { tenantId: actor.tenantId, userId: actor.userId },
  }, include: { assignment: true } });
  return e && readbackOf(e);
}
function readbackOf(e: Prisma.ExecutionEffectGetPayload<{ include: { assignment: true } }>) {
  const a = e.assignment;
  const base = { effectId: e.id, effectHash: e.effectHash, assignmentId: a.id, computerId: a.computerId,
    runId: a.runId, stepId: a.stepId, attempt: a.attempt.toISOString(), sessionId: a.sessionId,
    dispatchedAt: e.dispatchedAt.toISOString() };
  // Unsettled is unknown, never success, failure or permission to retry.
  if (!e.settledAt || !e.outcome || !e.resultHash) return { status: "unknown" as const, ...base };
  // The owner gave up waiting: whether the effect happened stays unknown.
  // Never success, never a failure report from the computer.
  if (e.resultHash === abandonedResultHash) return { status: "abandoned" as const, ...base, settledAt: e.settledAt.toISOString() };
  return { status: "settled" as const, ...base, outcome: e.outcome as "succeeded" | "failed",
    resultHash: e.resultHash, settledAt: e.settledAt.toISOString() };
}

// Settlement readback for consumers (MOB-02 execution grant, MOB-05, OTO-06, EK2-04).
export async function readSettlement(actor: Actor, effectId: string) {
  if (!executorContractEnabled() || !uuidSchema.safeParse(effectId).success) return null;
  return guarded(actor.tenantId, tx => readIn(tx, actor, { id: effectId }));
}

// EK2-04: the unsettled effects of one of the owner's runs, so that a computer that will not run its step
// (or its owner) can name the effect it releases. One per step at most, so all of them are read.
export async function readOpenEffects(actor: Actor, runId: string) {
  if (!executorContractEnabled()) return [];
  return guarded(actor.tenantId, async tx => (await tx.executionEffect.findMany({ where: { tenantId: actor.tenantId, settledAt: null,
    assignment: { tenantId: actor.tenantId, userId: actor.userId, runId } }, include: { assignment: true }, orderBy: { dispatchedAt: "asc" } }))
    .map(readbackOf));
}

// Recovery after a lost dispatch reply: the effect of one assignment, if any.
export async function readDispatch(actor: Actor, assignmentId: string) {
  if (!executorContractEnabled() || !uuidSchema.safeParse(assignmentId).success) return null;
  return guarded(actor.tenantId, tx => readIn(tx, actor, { assignmentId }));
}

// Platform dispatch key: P-256 PKCS#8 (base64url) in EXECUTOR_DISPATCH_KEY
// with its id in EXECUTOR_DISPATCH_KID, provisioned by the operator. Absent
// or invalid means no proof is issued, and executors refuse to arm.
const kidSchema = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/);
let signer: { raw: string; kid: string; key: Promise<webcrypto.CryptoKey | null> } | undefined;
function dispatchSigner() {
  const raw = process.env.EXECUTOR_DISPATCH_KEY ?? "";
  const kid = process.env.EXECUTOR_DISPATCH_KID ?? "";
  if (!raw || !kidSchema.safeParse(kid).success) return null;
  if (signer?.raw !== raw || signer.kid !== kid) {
    signer = { raw, kid, key: crypto.subtle.importKey("pkcs8", new Uint8Array(Buffer.from(raw, "base64url")),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]).catch(() => null) };
  }
  return signer;
}

type AssignedWork = NonNullable<Awaited<ReturnType<typeof readAssignedWork>>>;

// The platform's signature over released work. The one caller is the
// execution gate, after it consumed the phone grant named here: without a
// consumed grant nothing is ever signed. The proof ends with the grant's start
// window, so whoever holds the reply cannot stretch it.
export async function signDispatch(actor: Actor, released: AssignedWork, grant: { approvalId: string; startWithinMs: number }) {
  const s = dispatchSigner();
  const key = s && await s.key;
  if (!s || !key) return undefined;
  const issuedAtMs = Date.now();
  const { computerId, assignmentId, effectId, effectHash: hash, runId, stepId, attempt, sessionId, step } = released;
  const claims: DispatchClaims = { computerId, assignmentId, effectId, effectHash: hash, runId, stepId, attempt, sessionId,
    kid: s.kid, stepDigest: stepDigest(step), grantApprovalId: grant.approvalId, startWithinMs: grant.startWithinMs, issuedAtMs,
    expiresAtMs: issuedAtMs + Math.min(dispatchProofTtlMs, grant.startWithinMs) };
  const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key,
    new TextEncoder().encode(dispatchStatement(actor, claims)))).toString("base64url");
  return { version: dispatchVersion, alg: "ES256" as const, kid: s.kid, stepDigest: claims.stepDigest, issuedAtMs, expiresAtMs: claims.expiresAtMs,
    signature };
}

// Work for the assigned computer: the dispatched effect with the exact
// server step snapshot it is bound to, only while it is still unknown, the
// computer still holds the assignment and the step is still that attempt
// (a step's input only changes together with a new attempt, which ends the
// assignment). It is not signed here: only the execution gate signs, under a
// consumed grant (signDispatch). The executor sends nothing back but its
// signed settlement.
export async function readAssignedWork(actor: Actor, assignmentId: string, computerId: string) {
  if (!executorContractEnabled() || !uuidSchema.safeParse(assignmentId).success ||
      !uuidSchema.safeParse(computerId).success) return null;
  if (await assignmentRefused(actor, assignmentId)) return null;
  return guarded(actor.tenantId, async tx => {
    const live = await tx.executionAssignment.findFirst({ where: { id: assignmentId, tenantId: actor.tenantId,
      userId: actor.userId, computerId, ended: false }, select: { id: true } });
    if (!live) return null;
    const e = await readIn(tx, actor, { assignmentId });
    if (!e || e.status !== "unknown" || !await liveProposal(tx, actor, e.runId)) return null;
    const step = await tx.runStep.findFirst({ where: { id: e.stepId, runId: e.runId, status: "RUNNING",
      startedAt: new Date(e.attempt), run: { tenantId: actor.tenantId } },
    select: { stepIndex: true, name: true, input: true } });
    return step ? { ...e, step } : null;
  });
}

// MOB-04 c: proof of possession for GET /assignments/:id/effect while
// EXECUTION_GRANTS is on. The `fetch` statement must verify under the active
// enrolled key of the named computer (share-locked, as for every executor
// statement), be fresh, and name the live assignment's own computer and
// connection (the ones its claim signed). Returns that verified channel or
// null. Once-only (fetch-once.ts): the proof travels in the URL, where a log
// may keep it. A valid proof is used up by its first use, whatever that use
// answers; the computer signs a new one for every poll. If the use cannot be
// recorded, nothing is released.
export async function verifyFetch(actor: Actor, assignmentId: string, query: unknown, now = Date.now(), once = firstFetchUse) {
  if (!executorContractEnabled() || !uuidSchema.safeParse(assignmentId).success) return null;
  const parsed = fetchSchema.safeParse(query);
  if (!parsed.success || !fresh(parsed.data.issuedAtMs, now)) return null;
  const b = parsed.data;
  const channel = await guarded(actor.tenantId, async tx => {
    const key = await lockedKey(tx, actor, b.computerId, b.keyId);
    if (!key || !await verifyStatement(key, b.signature, statement.fetch(actor, { ...b, assignmentId }))) return null;
    const live = await tx.executionAssignment.findFirst({ where: { id: assignmentId, tenantId: actor.tenantId,
      userId: actor.userId, computerId: b.computerId, connectionId: b.connectionId, ended: false }, select: { id: true } });
    return live ? { computerId: b.computerId, connectionId: b.connectionId } : null;
  });
  // The statement, not the signature: an ES256 signature has a second valid form.
  return channel && await once(statement.fetch(actor, { ...b, assignmentId })) ? channel : null;
}

// Owner abandon of an effect left unknown, for example after its computer
// was revoked or its step timed out. Only the owner of the effect with the
// enrollment eligibility, naming the exact effect hash, and only once the
// computer can no longer report it live: its assignment has ended or its
// credential is revoked. Recorded once, in place of a settlement; a late
// settlement then loses. Readback says "abandoned", never success, and the
// step may be dispatched again. The original effect may still have
// happened: the owner accepts that by abandoning it.
export async function abandonEffect(actor: Actor, effectId: string, body: unknown) {
  if (!executorContractEnabled() || !uuidSchema.safeParse(effectId).success) return null;
  const parsed = abandonSchema.safeParse(body);
  if (!parsed.success) return null;
  return guarded(actor.tenantId, async tx => {
    if (!await eligibleOwner(tx, actor)) return null;
    const effect = await tx.executionEffect.findFirst({ where: {
      id: effectId, tenantId: actor.tenantId, settledAt: null, effectHash: parsed.data.effectHash,
      assignment: { tenantId: actor.tenantId, userId: actor.userId },
    }, select: { id: true, assignment: { select: { ended: true, computerId: true } } } });
    if (!effect) return null;
    if (!effect.assignment.ended && await tx.executorCredential.findFirst({ where: {
      computerId: effect.assignment.computerId, tenantId: actor.tenantId, revokedAt: null,
    }, select: { computerId: true } })) return null;
    const done = await tx.executionEffect.updateMany({ where: { id: effect.id, tenantId: actor.tenantId, settledAt: null },
      data: { settledAt: new Date(), outcome: "failed", resultHash: abandonedResultHash } });
    if (done.count !== 1) return null;
    await audit(tx, actor, "abandon", effect.id);
    return readIn(tx, actor, { id: effect.id });
  });
}
