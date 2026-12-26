/**
 * MOB-12 (BRA-435): Watch decisions on the schema batch 2 tables (#809).
 *
 * A Watch key is enrolled with the signature of the user's live, enrolled phone key
 * (watch-enrollment.ts) and its live phone pairing session; the phone asks for one short single-use grant per
 * paired approval and Watch key; the Watch signs the exact input below with its
 * own key; the server verifies ES256 over that input rebuilt from its own rows
 * and spends the grant once.
 *
 *   ["braavo.watch-decision",1,"ES256",tenantId,userId,watchDeviceId,watchKeyId,
 *    grantId,approvalId,actionHash,nonce,expiresAtMs,decision]
 *
 * commit_watch_decision (MOB-12 part 2) records the Watch decision (wr1_ receipt) and decides
 * the approval in one transaction. On a database without it consume_watch_grant only records:
 * the receipt then says committed:false, which the phone never shows as a decision.
 *
 * What a Watch may decide (watchMay): it may refuse a review, and with WATCH_APPROVALS (its own
 * switch, OFF) allow one that can be read on a wrist. A click's picture, an effect with a
 * readable review, a site permission and an external control stay with the phone.
 *
 * Everything runs in the pairing executor's transaction (aicos_pairing, tenant
 * bound). Every refusal is null; callers answer one generic 404.
 * Flag WATCH_DECISIONS (literal "true"), OFF by default.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { roleCan } from "../../lib/rbac";
import { grantClockIn } from "../approval/grant-clock";
import { phonePermissionTool } from "../approval/phone-permission";
import { needsReadableScreen } from "../run/effect-review";
import type { Scope } from "./contract";
import { enrollSchema, verifyEnrollment, verifyEs256 } from "./watch-enrollment";

export const WATCH_FLAG = "WATCH_DECISIONS";
export const watchDecisionsEnabled = (env: NodeJS.ProcessEnv = process.env) => env[WATCH_FLAG] === "true";
/** A Watch may also say yes. Without it a Watch can only refuse. */
export const watchApprovalsEnabled = (env: NodeJS.ProcessEnv = process.env) => env.WATCH_APPROVALS === "true";

/** The phone's verdict on these is copied by phone-signed code of its own, so a Watch may not even refuse them. */
const phoneOnly = new Set<unknown>([phonePermissionTool, "external_control.n8n.v1"]);
export function watchMay(action: { toolName?: unknown; input: unknown }, choice: "APPROVED" | "REJECTED"): boolean {
  if (typeof action.toolName !== "string" || phoneOnly.has(action.toolName)) return false;
  return choice === "REJECTED" || (watchApprovalsEnabled() && !needsReadableScreen(action));
}

export const WATCH_PROTOCOL = "braavo.watch-decision";
/** Grant lifetime asked of the issuer; the table and the phone allow at most 120 s (20 s for phone clock skew). */
export const WATCH_GRANT_MS = 100_000;
/** A grant shorter than this is not worth issuing (the Watch needs a user gesture). */
export const MIN_GRANT_MS = 10_000;

const watchDeviceId = z.string().regex(/^watch:[a-f0-9]{32}$/);
const watchKeyId = z.string().regex(/^wkey:[a-f0-9]{32}$/);
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const approvalId = z.string().regex(new RegExp("^p16_" + uuid + "$"));
const grantId = z.string().regex(new RegExp("^wg1_" + uuid + "$"));
const decision = z.enum(["APPROVED", "REJECTED"]);
/** Tenant and user ids the phone accepts in a grant (mobile scopeIdSource): never a device namespace, in any case. */
const scopeId = /^(?!(phone|key|watch|wkey):)[A-Za-z0-9_:-]{1,200}$/i;

export const revokeSchema = z.strictObject({ watchKeyId, confirmed: z.literal(true) });
export const grantSchema = z.strictObject({ approvalId, watchKeyId });
export const envelopeSchema = z.strictObject({
  protocol: z.literal(WATCH_PROTOCOL),
  version: z.literal(1),
  algorithm: z.literal("ES256"),
  payload: z.strictObject({
    grantId,
    approvalId,
    tenantId: z.string().min(1).max(200),
    userId: z.string().min(1).max(200),
    watchDeviceId,
    watchKeyId,
    actionHash: z.string().regex(/^v1:[a-f0-9]{64}$/),
    nonce: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
    expiresAtMs: z.number().int().positive(),
    decision,
  }),
  signature: z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/),
});
export const decideSchema = z.strictObject({ approvalId, envelope: envelopeSchema });
export const receiptSchema = z.strictObject({ approvalId });

export interface WatchGrant {
  grantId: string;
  approvalId: string;
  tenantId: string;
  userId: string;
  watchDeviceId: string;
  watchKeyId: string;
  actionHash: string;
  nonce: string;
  expiresAtMs: number;
}

export interface WatchReceipt {
  receiptId: string;
  grantId: string;
  approvalId: string;
  actionHash: string;
  watchKeyId: string;
  decision: "APPROVED" | "REJECTED";
  decidedAtMs: number;
  /** The approval itself carries this decision (read back, not assumed). */
  committed: boolean;
}

/** The exact bytes the Watch signs (mobile lib/watchDecision.ts watchInput). */
export function watchInput(g: WatchGrant, choice: "APPROVED" | "REJECTED"): string {
  return JSON.stringify([WATCH_PROTOCOL, 1, "ES256", g.tenantId, g.userId, g.watchDeviceId, g.watchKeyId,
    g.grantId, g.approvalId, g.actionHash, g.nonce, g.expiresAtMs, choice]);
}

export const verifyWatchSignature = verifyEs256;

type Tx = Prisma.TransactionClient;
type PairedFacts = { approvalId: string; actionHash: string; runId: string; companyId: string; pipelineId: string;
  ownerSessionId: string };

/**
 * The same live prerequisites the signed phone decision requires
 * (paired-approval.ts active()): a verified member who may decide approvals in
 * the company, both pairing sessions live, and a pending, unexpired approval of
 * a run that waits for it. Returns the approval expiry or null.
 */
async function decidable(tx: Tx, actor: Scope, b: PairedFacts, now: Date): Promise<Date | null> {
  const { tenantId, userId } = actor;
  const user = await tx.user.findFirst({
    where: { id: userId, tenantId, emailVerifiedAt: { not: null },
      companyMemberships: { some: { tenantId, companyId: b.companyId } } },
    select: { role: true },
  });
  if (!user || !roleCan(user.role, "approval:decide")) return null;
  const sessions = await tx.pairingSession.count({ where: {
    tenantId, userId, revokedAt: null, authenticatedAt: { lte: now }, expiresAt: { gt: now },
    OR: [{ id: b.ownerSessionId, side: "owner" }, { id: actor.sessionId, side: "phone" }],
  } });
  if (sessions !== 2 || b.ownerSessionId === actor.sessionId) return null;
  const approval = await tx.approval.findFirst({
    where: { id: b.approvalId, tenantId, runId: b.runId, actionHash: b.actionHash, status: "PENDING",
      consumedAt: null, decidedAt: null, decidedBy: null, expiresAt: { gt: now }, createdAt: { lte: now },
      run: { tenantId, ownerUserId: userId, workspaceId: b.companyId, pipelineId: b.pipelineId,
        status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", completedAt: null,
        OR: [{ deadline: null }, { deadline: { gt: now } }],
        pipeline: { companyId: b.companyId, company: { tenantId } } } },
    select: { expiresAt: true },
  });
  return approval?.expiresAt ?? null;
}

const pairedSelect = { approvalId: true, actionHash: true, expiresAt: true, runId: true, companyId: true,
  pipelineId: true, ownerSessionId: true } as const;

/** A failed statement aborts the executor transaction: refuse outside it. */
async function refuseOnError<T>(work: () => Promise<T | null>): Promise<T | null> {
  try {
    return await work();
  } catch {
    return null;
  }
}

/** Enrol a Watch key: signed by this phone session's own live phone key and by the Watch key itself. */
export function enrollWatchKey(transaction: AuthorityTransaction, actor: Scope, body: unknown) {
  const input = enrollSchema.safeParse(body).data;
  if (!input || input.publicKey === input.phonePublicKey || !scopeId.test(actor.tenantId) || !scopeId.test(actor.userId)) {
    return Promise.resolve(null);
  }
  return refuseOnError(() => transaction(async tx => {
    const now = await grantClockIn(tx);
    const phone = await tx.deviceCredential.findFirst({
      where: { publicKey: input.phonePublicKey, tenantId: actor.tenantId, userId: actor.userId,
        phoneSession: actor.sessionId, enrolledAt: { lte: now }, revokedAt: null },
      select: { publicKey: true, deviceId: true, keyId: true },
    });
    if (!phone) return null;
    const signed = { tenantId: actor.tenantId, userId: actor.userId, phoneDeviceId: phone.deviceId, phoneKeyId: phone.keyId,
      watchDeviceId: input.watchDeviceId, watchKeyId: input.watchKeyId, publicKey: input.publicKey,
      validForSec: input.validForSec, expiresAtMs: input.expiresAtMs };
    if (!await verifyEnrollment(signed, phone.publicKey, input, now.getTime())) return null;
    // The guard trigger re-checks the phone key and live phone session and stamps enrolled_at.
    const row = await tx.watchCredential.create({
      data: { publicKey: input.publicKey, tenantId: actor.tenantId, userId: actor.userId,
        phonePublicKey: phone.publicKey, phoneSession: actor.sessionId, deviceId: input.watchDeviceId,
        keyId: input.watchKeyId, validUntil: new Date(now.getTime() + input.validForSec * 1000),
        phoneSignature: input.phoneSignature },
      select: { deviceId: true, keyId: true, validUntil: true },
    });
    return { watchDeviceId: row.deviceId, watchKeyId: row.keyId, validUntilMs: row.validUntil.getTime(),
      approvals: watchApprovalsEnabled() };
  }));
}

/** Revoke one of this user's Watch keys enrolled through this phone session (one way). */
export function revokeWatchKey(transaction: AuthorityTransaction, actor: Scope, body: unknown) {
  const input = revokeSchema.safeParse(body).data;
  if (!input) return Promise.resolve(null);
  return refuseOnError(() => transaction(async tx => {
    const { count } = await tx.watchCredential.updateMany({
      where: { tenantId: actor.tenantId, userId: actor.userId, keyId: input.watchKeyId,
        phoneSession: actor.sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return count === 1 ? { revoked: true as const } : null;
  }));
}

/**
 * Issue one grant for a paired approval delivered to this phone session and one
 * live Watch key enrolled through the same phone key. A previous live grant for
 * the same approval and Watch is revoked first.
 */
export function issueWatchGrant(transaction: AuthorityTransaction, actor: Scope, body: unknown) {
  const input = grantSchema.safeParse(body).data;
  if (!input || !scopeId.test(actor.tenantId) || !scopeId.test(actor.userId)) return Promise.resolve(null);
  return refuseOnError(() => transaction(async (tx): Promise<WatchGrant | null> => {
    // The paired approval before its grants, as every decision takes them (commit_watch_decision, paired-outbox.ts).
    await tx.$queryRaw`SELECT approval_id FROM paired_approvals WHERE approval_id = ${input.approvalId}
      AND tenant_id = ${actor.tenantId} AND recipient_user_id = ${actor.userId} FOR UPDATE`;
    const now = await grantClockIn(tx);
    const watch = await tx.watchCredential.findFirst({
      where: { tenantId: actor.tenantId, userId: actor.userId, keyId: input.watchKeyId,
        phoneSession: actor.sessionId, phoneSignature: { not: null }, revokedAt: null, validUntil: { gt: now } },
      select: { publicKey: true, phonePublicKey: true, deviceId: true, keyId: true },
    });
    if (!watch) return null;
    const paired = await tx.pairedApproval.findFirst({
      where: { approvalId: input.approvalId, tenantId: actor.tenantId, recipientUserId: actor.userId,
        phoneSessionId: actor.sessionId, publicKey: watch.phonePublicKey, revokedAt: null,
        claimedAt: { not: null, lte: now }, expiresAt: { gt: now } },
      select: pairedSelect,
    });
    if (!paired) return null;
    const approvalExpiry = await decidable(tx, actor, paired, now);
    if (!approvalExpiry) return null;
    const expiresAt = new Date(Math.min(now.getTime() + WATCH_GRANT_MS, paired.expiresAt.getTime(),
      approvalExpiry.getTime()));
    if (expiresAt.getTime() - now.getTime() < MIN_GRANT_MS) return null;
    await tx.watchDecisionGrant.updateMany({
      where: { approvalId: paired.approvalId, watchPublicKey: watch.publicKey, tenantId: actor.tenantId,
        consumedAt: null, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const grant = await tx.watchDecisionGrant.create({
      data: { grantId: "wg1_" + randomUUID(), tenantId: actor.tenantId, approvalId: paired.approvalId,
        watchPublicKey: watch.publicKey, actionHash: paired.actionHash,
        nonce: randomBytes(24).toString("base64url"), expiresAt },
      select: { grantId: true, approvalId: true, actionHash: true, nonce: true, expiresAt: true },
    });
    return { grantId: grant.grantId, approvalId: grant.approvalId, tenantId: actor.tenantId, userId: actor.userId,
      watchDeviceId: watch.deviceId, watchKeyId: watch.keyId, actionHash: grant.actionHash, nonce: grant.nonce,
      expiresAtMs: grant.expiresAt.getTime() };
  }));
}

/**
 * Verify the Watch's signature over the input rebuilt from the server's own
 * grant and key rows (every relayed field must match them), then spend the
 * grant once. Returns the recorded receipt, read back in a fresh transaction.
 */
export async function decideWithWatch(transaction: AuthorityTransaction, actor: Scope, body: unknown) {
  const input = decideSchema.safeParse(body).data;
  if (!input) return null;
  const { payload: p, signature } = input.envelope;
  if (p.approvalId !== input.approvalId || p.tenantId !== actor.tenantId || p.userId !== actor.userId) return null;
  const receiptId = await refuseOnError(() => transaction(async tx => {
    const now = await grantClockIn(tx);
    const grant = await tx.watchDecisionGrant.findFirst({
      where: { grantId: p.grantId, tenantId: actor.tenantId, approvalId: input.approvalId,
        consumedAt: null, revokedAt: null, expiresAt: { gt: now },
        watch: { tenantId: actor.tenantId, userId: actor.userId, phoneSession: actor.sessionId,
          keyId: p.watchKeyId, deviceId: p.watchDeviceId, phoneSignature: { not: null }, revokedAt: null,
          validUntil: { gt: now } } },
      select: { grantId: true, approvalId: true, actionHash: true, nonce: true, expiresAt: true, watchPublicKey: true,
        watch: { select: { deviceId: true, keyId: true } } },
    });
    if (!grant) return null;
    const expected: WatchGrant = { grantId: grant.grantId, approvalId: grant.approvalId, tenantId: actor.tenantId,
      userId: actor.userId, watchDeviceId: grant.watch.deviceId, watchKeyId: grant.watch.keyId,
      actionHash: grant.actionHash, nonce: grant.nonce, expiresAtMs: grant.expiresAt.getTime() };
    if (p.actionHash !== expected.actionHash || p.nonce !== expected.nonce || p.expiresAtMs !== expected.expiresAtMs) {
      return null;
    }
    if (!await verifyWatchSignature(grant.watchPublicKey, watchInput(expected, p.decision), signature)) return null;
    const paired = await tx.pairedApproval.findFirst({
      where: { approvalId: grant.approvalId, tenantId: actor.tenantId, recipientUserId: actor.userId,
        phoneSessionId: actor.sessionId, actionHash: grant.actionHash, revokedAt: null, expiresAt: { gt: now } },
      select: pairedSelect,
    });
    if (!paired || !await decidable(tx, actor, paired, now)) return null;
    const [ready] = await tx.$queryRaw<{ commits: boolean }[]>`
      SELECT coalesce(has_function_privilege(
        to_regprocedure('public.commit_watch_decision(text,text,text,text,text)'), 'EXECUTE'), false) AS commits`;
    if (ready?.commits === true) {
      // The same locked, hash-checked review and live computer as a phone decision.
      const { readPairedReview } = await import("../../lib/paired-outbox");
      const review = await readPairedReview(tx, actor, grant.approvalId);
      if (!review || review.binding.actionHash !== grant.actionHash || !watchMay(review.action, p.decision)) return null;
      const [done] = await tx.$queryRaw<{ receipt: string | null }[]>`
        SELECT public.commit_watch_decision(${grant.grantId}, ${actor.tenantId}, ${grant.watchPublicKey},
          ${p.decision}, ${signature}) AS receipt`;
      return done?.receipt ?? null;
    }
    // Only recorded here, and there is one record per approval: so never a yes that was not checked above.
    if (p.decision !== "REJECTED") return null;
    const [row] = await tx.$queryRaw<{ receipt: string | null }[]>`
      SELECT public.consume_watch_grant(${grant.grantId}, ${actor.tenantId}, ${grant.watchPublicKey},
        ${p.decision}, ${signature}) AS receipt`;
    return row?.receipt ?? null;
  }));
  if (!receiptId) return null;
  const receipt = await readWatchReceipt(transaction, actor, { approvalId: input.approvalId });
  return receipt?.receiptId === receiptId ? receipt : null;
}

/**
 * Why a grant or a decision was refused, told only to the phone session that had received this approval:
 * it was decided before. Never for a decision of the very grant that was sent, whose own record is read instead.
 */
export function decidedBefore(transaction: AuthorityTransaction, actor: Scope, body: unknown): Promise<boolean> {
  const asked = z.object({ approvalId, envelope: z.object({ payload: z.object({ grantId }) }).optional() }).safeParse(body).data;
  if (!asked) return Promise.resolve(false);
  return refuseOnError(() => transaction(async tx => {
    const paired = await tx.pairedApproval.count({ where: { approvalId: asked.approvalId, tenantId: actor.tenantId,
      recipientUserId: actor.userId, phoneSessionId: actor.sessionId, claimedAt: { not: null } } });
    if (paired !== 1) return false;
    const own = asked.envelope ? await tx.watchDecision.count({ where: { approvalId: asked.approvalId, tenantId: actor.tenantId,
      grantId: asked.envelope.payload.grantId } }) : 0;
    return own === 0 && await tx.approval.count({ where: { id: asked.approvalId, tenantId: actor.tenantId,
      status: { in: ["APPROVED", "REJECTED"] }, decidedAt: { not: null } } }) === 1;
  })).then(found => found === true);
}

/** The recorded Watch decision for an approval of this user, via this phone session's Watch. */
export function readWatchReceipt(transaction: AuthorityTransaction, actor: Scope, body: unknown) {
  const input = receiptSchema.safeParse(body).data;
  if (!input) return Promise.resolve(null);
  return refuseOnError(() => transaction(async (tx): Promise<WatchReceipt | null> => {
    const row = await tx.watchDecision.findFirst({
      where: { approvalId: input.approvalId, tenantId: actor.tenantId,
        grant: { tenantId: actor.tenantId, watch: { tenantId: actor.tenantId, userId: actor.userId,
          phoneSession: actor.sessionId } } },
      select: { receiptId: true, grantId: true, approvalId: true, actionHash: true, watchKeyId: true,
        decision: true, decidedAt: true },
    });
    if (!row || (row.decision !== "APPROVED" && row.decision !== "REJECTED")) return null;
    const decided = await tx.approval.count({ where: { id: row.approvalId, tenantId: actor.tenantId,
      actionHash: row.actionHash, status: row.decision, decidedBy: actor.userId, decidedAt: row.decidedAt } });
    return { receiptId: row.receiptId, grantId: row.grantId, approvalId: row.approvalId, actionHash: row.actionHash,
      watchKeyId: row.watchKeyId, decision: row.decision, decidedAtMs: row.decidedAt.getTime(), committed: decided === 1 };
  }));
}
