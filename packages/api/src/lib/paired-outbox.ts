import { signedApproval } from "@braavo/core";
import type { Scope } from "../modules/device-pairing/contract";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { AuthorityTransaction } from "./device-credential-store";
import { currentTenantId } from "./tenant-context";
import { buildApprovalStamp, canonicalAction, computeActionHash, isExactActionApprovalEnabled, type ExactAction } from "../modules/approval/exact-action";
import type { PairedApprovalBinding, PairedApprovalSource } from "../modules/approval/paired-approval";
import { grantClockIn } from "../modules/approval/grant-clock";
import { needsReadableScreen } from "../modules/run/effect-review";
import { createRedisRegistryStore, type RegistryRedis } from "../modules/relay/registry-store";

type Tx = Prisma.TransactionClient;
type Original = Omit<PairedApprovalBinding, "approvalId" | "expiresAt" | "claimedAt" | "revokedAt">;
type Host = Pick<Original, "tenantId" | "recipientUserId" | "surface" | "relaySessionId">;

function enabled() {
  return process.env.PAIRED_APPROVAL_OUTBOX === "true" &&
    process.env.PAIRING_PASSWORD_SESSIONS === "true" && isExactActionApprovalEnabled();
}

// "ended" only for a host really seen to end: this exact session of this user
// and surface, with the host's own end marker or an ended registry record (a
// delivered kill). Anything else that is not active (no record, another user or
// surface, an unknown marker) is "unavailable" and never counts as a host end.
async function hostState(host: Host): Promise<"active" | "ended" | "unavailable"> {
  const { redis } = await import("./redis");
  const { relayHostEnd } = await import("../modules/relay/bus");
  const { tenantId, relaySessionId } = host;
  const registry = createRedisRegistryStore(redis as unknown as RegistryRedis);
  const session = await registry.load(tenantId, relaySessionId);
  if (!session || session.tenantId !== tenantId || session.sessionId !== relaySessionId ||
      session.userId !== host.recipientUserId || session.surface !== host.surface) return "unavailable";
  const marker = await redis.get(relayHostEnd(tenantId, relaySessionId));
  if (session.status === "ended" || marker === "ended") return "ended";
  return session.status === "active" && marker === null ? "active" : "unavailable";
}

const hostActive = async (host: Host) => await hostState(host) === "active";

// Retires a delivery whose host is not active. Final for every decision. Only a
// host end leaves the mark that lets a signed Stop be recorded for 120 s more.
async function hostGone(tx: Tx, b: Host & { approvalId: string }): Promise<boolean> {
  const state = await hostState(b);
  if (state === "active") return false;
  if (state === "ended")
    await tx.$queryRaw`SELECT public.end_paired_delivery(${b.approvalId},${b.tenantId},${b.recipientUserId})`;
  // No row is left to change after a marked end; without one this is permanent.
  await tx.pairedApproval.updateMany({ where: { approvalId: b.approvalId, tenantId: b.tenantId, revokedAt: null },
    data: { revokedAt: new Date() } });
  return true;
}

// Only an independent execution authority may supply this callback. Never
// accept an event, push registration, job input or user-supplied binding.
// No external endpoint. A missing attestation cannot create an approval.
export type TaskAttestation = (tx: Tx) => Promise<{
  original: Original;
  action: ExactAction;
  description: string;
} | null>;

export async function issuePairedGrant(transaction: AuthorityTransaction, attest: TaskAttestation) {
  if (!enabled()) return null;
  return transaction(async tx => {
    const verified = await attest(tx);
    if (!verified) return null;
    const original = { ...verified.original };
    const { description } = verified;
    const review = canonicalAction(verified.action);
    if (Buffer.byteLength(review) > 65536) return null;
    const action = parseReview(review);
    if (!action) return null;
    if (!description || action.type !== "SPEND" || currentTenantId() !== original.tenantId ||
        action.tenantId !== original.tenantId || action.runId !== original.runId) return null;
    const stamp = buildApprovalStamp(action, await grantClockIn(tx));
    if (original.actionHash !== stamp.actionHash || !await hostActive(original)) return null;
    const approvalId = "p16_" + randomUUID();
    const proof = JSON.stringify({ ...original, approvalId });
    await tx.$queryRaw`SELECT set_config('app.paired_grant', ${proof}, true), set_config('app.paired_review', ${review}, true)`;
    // Database defaults force PENDING. No general notification or broadcast.
    await tx.$executeRaw`INSERT INTO approvals
      (id, tenant_id, run_id, description, amount_usd, action_hash, expires_at, nonce, created_at)
      SELECT ${approvalId},${action.tenantId},${action.runId},${description},${action.amountUsd},
        ${stamp.actionHash},least(${stamp.expiresAt}::timestamptz, o.expires_at, f.expires_at,
          r.deadline AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',${stamp.nonce},clock_timestamp() AT TIME ZONE 'UTC'
      FROM pairing_sessions o, pairing_sessions f, runs r
      WHERE o.id = ${original.ownerSessionId} AND f.id = ${original.phoneSessionId} AND r.id = ${action.runId}`;
    const bound = await tx.pairedApproval.findUniqueOrThrow({ where: { approvalId } });
    if (bound.expiresAt <= await grantClockIn(tx)) throw new Error("Expired paired approval");
    return approvalId;
  });
}

async function lockGrant(tx: Tx, approvalId: string, tenantId: string, userId: string) {
  // Serialize before taking a shared approval lock. Two concurrent decisions
  // must not both hold SHARE and then try to upgrade it to UPDATE.
  const locked = await tx.$queryRaw<{ approval_id: string }[]>`
    SELECT approval_id FROM paired_approvals WHERE approval_id = ${approvalId}
      AND tenant_id = ${tenantId} AND recipient_user_id = ${userId} FOR UPDATE`;
  if (!locked.length) return null;
  const [result] = await tx.$queryRaw<{ live: boolean }[]>`
    SELECT public.lock_paired_grant(${approvalId},${tenantId},${userId}) AS live`;
  if (!result?.live) return null;
  // hostEndedAt is not part of the binding: bindingSchema is strict and refuses unknown fields.
  const row = await tx.pairedApproval.findFirst({ where: { approvalId, tenantId, recipientUserId: userId, revokedAt: null },
    omit: { hostEndedAt: true } });
  if (!row || (row.surface !== "cli" && row.surface !== "desktop")) return null;
  const binding: PairedApprovalBinding = { ...row, surface: row.surface, revokedAt: null };
  if (await hostGone(tx, binding)) return null;
  return binding.expiresAt > await grantClockIn(tx) ? binding : null;
}

export function pairedOutbox(transaction: AuthorityTransaction): PairedApprovalSource {
  return {
    transaction,
    async lock(tx, actor, lookup) {
      if (!enabled() || actor.tenantId !== currentTenantId()) return null;
      const found = await tx.pairedApproval.findFirst({
        where: { tenantId: actor.tenantId, recipientUserId: actor.userId, revokedAt: null,
          ...(lookup.side === "owner" ? { relaySessionId: lookup.relaySessionId, localActionId: lookup.localActionId,
            ownerSessionId: actor.sessionId } : { approvalId: lookup.approvalId, phoneSessionId: actor.sessionId }) },
        select: { approvalId: true },
      });
      return found && lockGrant(tx, found.approvalId, actor.tenantId, actor.userId);
    },
    async claimAndEnqueue(tx, row, data) {
      if (!enabled() || data.kind !== "approval" || data.id !== row.approvalId ||
          currentTenantId() !== row.tenantId || !await hostActive(row)) return false;
      const where = { approvalId: row.approvalId, tenantId: row.tenantId };
      const claim = await tx.pairedApproval.updateMany({
        where: { ...where, claimedAt: null, revokedAt: null },
        data: { claimedAt: new Date() },
      });
      if (!claim.count) return false;
      // The trigger chooses the device from the locked credential. Missing
      // trigger or queue insertion must roll back the claim as well.
      await tx.pairedOutbox.findFirstOrThrow({ where });
      return true;
    },
  };
}

// Read authorization for a single dispatch attempt, never a reusable token.
// A delivery worker still needs independent proof connecting this exact
// credential to a transport destination. No fallback to account-wide push.
export async function readPairedDestination(transaction: AuthorityTransaction, approvalId: string) {
  const tenantId = currentTenantId();
  if (!enabled() || !tenantId) return null;
  return transaction(async tx => {
    const queued = await tx.pairedOutbox.findFirst({ where: { approvalId, tenantId },
      select: { deviceId: true, keyId: true, binding: { select: { recipientUserId: true } } } });
    if (!queued) return null;
    const live = await lockGrant(tx, approvalId, tenantId, queued.binding.recipientUserId);
    if (!live?.claimedAt) return null;
    return { userId: live.recipientUserId, deviceId: queued.deviceId, keyId: queued.keyId,
      publicKey: live.publicKey, data: { kind: "approval", id: approvalId } as const };
  });
}

// Snapshot the exact bytes used for the grant, never an editable draft.
// This material belongs only in authenticated review, never push or logs.
function parseReview(json: string): ExactAction | null {
  const { tenantId, runId, type, toolName, input, amountUsd } = JSON.parse(json);
  const action = { tenantId, runId, type, toolName, input, amountUsd };
  if (type !== "SPEND" || typeof toolName !== "string" || !toolName.trim() ||
      (amountUsd !== null && (typeof amountUsd !== "number" || amountUsd < 0 ||
        Number(amountUsd.toFixed(2)) !== amountUsd)) || canonicalAction(action) !== json) return null;
  return action;
}

export async function readPairedReview(tx: Tx, actor: Scope, approvalId: string) {
  if (!enabled() || actor.tenantId !== currentTenantId()) return null;
  const binding = await lockGrant(tx, approvalId, actor.tenantId, actor.userId);
  if (!binding?.claimedAt || binding.phoneSessionId !== actor.sessionId) return null;
  const [row] = await tx.$queryRaw<{ review: string | null; nonce: string; deviceId: string; keyId: string }[]>`
    SELECT b.review_json AS review, a.nonce, q.device_id AS "deviceId", q.key_id AS "keyId"
    FROM paired_approvals b JOIN approvals a ON a.id = b.approval_id
    JOIN paired_outbox q ON q.approval_id = b.approval_id AND q.tenant_id = b.tenant_id
    JOIN device_credentials d ON d.public_key = b.public_key AND d.device_id = q.device_id AND d.key_id = q.key_id
    WHERE b.approval_id = ${approvalId} AND b.tenant_id = ${actor.tenantId}
      AND b.expires_at = a.expires_at AT TIME ZONE 'UTC'`;
  if (!row?.review) return null;
  const action = parseReview(row.review);
  if (!action || action.tenantId !== binding.tenantId || action.runId !== binding.runId ||
      computeActionHash(action) !== binding.actionHash) return null;
  return { binding, action, nonce: row.nonce, deviceId: row.deviceId, keyId: row.keyId };
}

// Caller supplies only authenticated phone scope and a choice to compare.
// Rebuild every signed field from the locked original even after preflight.
export async function commitPairedDecision(tx: Tx, actor: Scope, approvalId: string,
  decision: "APPROVED" | "REJECTED", envelope: unknown, shown = false) {
  const review = await readPairedReview(tx, actor, approvalId);
  if (!review) return false;
  // BIL-02: a yes to a readable review counts only from a client that says it shows one.
  if (decision === "APPROVED" && !shown && needsReadableScreen(review.action)) return false;
  const { binding: b, nonce, deviceId, keyId } = review;
  const key = await crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(b.publicKey, "hex")),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const expected = { tenantId: b.tenantId, userId: b.recipientUserId, sessionId: b.ownerSessionId,
    deviceId, keyId, runId: b.runId, approvalId, actionId: b.localActionId, actionHash: b.actionHash,
    nonce, expiresAtMs: b.expiresAt.getTime(), decision };
  const verified = await signedApproval.verifySignature(envelope, expected, key, (await grantClockIn(tx)).getTime());
  if (!verified) return false;
  // OTO-02: a yes for which the run has no budget is not taken: it throws, nothing is signed off and the control stays open.
  if (review.action.toolName === "external_control.n8n.v1" && decision === "APPROVED") {
    await (await import("../modules/approval/phone-control")).requireRunBudget(b.tenantId, review.action);
  }
  // A host end observed during verification must survive marker expiry.
  if (await hostGone(tx, b)) return false;
  const [result] = await tx.$queryRaw<{ committed: boolean }[]>`
    SELECT public.commit_signed_paired_decision(${approvalId},${b.tenantId},${b.recipientUserId},${verified.sessionId},${b.phoneSessionId},
      ${b.publicKey},${verified.deviceId},${verified.keyId},${b.localActionId},${b.actionHash},${nonce},${BigInt(verified.expiresAtMs)},${verified.decision}) AS committed`;
  if (result?.committed !== true) return false;
  // OTO-02: the signature counts only together with the control it answers. Lapsed, changed or answered elsewhere: both roll back.
  if (review.action.toolName === "external_control.n8n.v1") {
    const [control] = await tx.$queryRaw<{ verdict: string | null }[]>`
      SELECT public.apply_external_control_decision(${b.tenantId},${b.recipientUserId},${approvalId},${canonicalAction(review.action)}) AS verdict`;
    if (control?.verdict !== decision) throw new Error("Control unavailable");
    const { recordPhoneControl } = await import("../modules/approval/phone-control");
    await recordPhoneControl(tx, { tenantId: b.tenantId, userId: b.recipientUserId }, approvalId, review.action, decision);
  }
  return true;
}
