import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { AuthorityTransaction } from "./device-credential-store";
import { currentTenantId } from "./tenant-context";
import { buildApprovalStamp, isExactActionApprovalEnabled, type ExactAction } from "../modules/approval/exact-action";
import type { PairedApprovalBinding, PairedApprovalSource } from "../modules/approval/paired-approval";
import { grantClockIn } from "../modules/approval/grant-clock";
import { createRedisRegistryStore, type RegistryRedis } from "../modules/relay/registry-store";

type Tx = Prisma.TransactionClient;
type Original = Omit<PairedApprovalBinding, "approvalId" | "expiresAt" | "claimedAt" | "revokedAt">;
type Host = Pick<Original, "tenantId" | "recipientUserId" | "surface" | "relaySessionId">;

function enabled() {
  return process.env.PAIRED_APPROVAL_OUTBOX === "true" &&
    process.env.PAIRING_PASSWORD_SESSIONS === "true" && isExactActionApprovalEnabled();
}

async function hostActive(host: Host) {
  const { redis } = await import("./redis");
  const { relayHostEnd } = await import("../modules/relay/bus");
  const { tenantId, relaySessionId } = host;
  const registry = createRedisRegistryStore(redis as unknown as RegistryRedis);
  const session = await registry.load(tenantId, relaySessionId);
  return session?.status === "active" && session.tenantId === tenantId &&
    session.sessionId === relaySessionId && session.userId === host.recipientUserId &&
    session.surface === host.surface && await redis.get(relayHostEnd(tenantId, relaySessionId)) === null;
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
    const { original, action, description } = verified;
    if (!description || action.type !== "SPEND" || currentTenantId() !== original.tenantId ||
        action.tenantId !== original.tenantId || action.runId !== original.runId) return null;
    const stamp = buildApprovalStamp(action, await grantClockIn(tx));
    if (original.actionHash !== stamp.actionHash || !await hostActive(original)) return null;
    const approvalId = "p16_" + randomUUID();
    const proof = JSON.stringify({ ...original, approvalId });
    await tx.$queryRaw`SELECT set_config('app.paired_grant', ${proof}, true)`;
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
  const [result] = await tx.$queryRaw<{ live: boolean }[]>`
    SELECT public.lock_paired_grant(${approvalId},${tenantId},${userId}) AS live`;
  if (!result?.live) return null;
  const row = await tx.pairedApproval.findFirst({ where: { approvalId, tenantId, recipientUserId: userId, revokedAt: null } });
  if (!row || (row.surface !== "cli" && row.surface !== "desktop")) return null;
  const binding: PairedApprovalBinding = { ...row, surface: row.surface, revokedAt: null };
  if (!await hostActive(binding)) {
    await tx.pairedApproval.updateMany({ where: { approvalId, tenantId, revokedAt: null }, data: { revokedAt: new Date() } });
    return null;
  }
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
